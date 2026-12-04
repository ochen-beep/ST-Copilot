import { DEFAULT_SYSTEM_PROMPT, EXT_DISPLAY } from '.././constants.js';
import { state, invalidateSystemPromptCache, decideSystemPromptCache } from '.././state.js';
import { getEffectiveSettings, getCurrentSession, saveSessionsToMetadata, addMessage } from '.././session.js';
import { _dbgAdd } from '.././utils/util-debug.js';
import { escHtml } from '.././utils/util-dom.js';
import { _ensureWrapped, normalizeCharNamesInBlock } from '.././utils/util-text.js';
import { cacheKey, fnv1a32 } from '.././utils/util-hash.js';
import { getCharInfo, getUserPersona, getGenStamp } from '.././utils/util-st.js';
import { recordStat, SM } from '.././features/feature-stats.js';
import { _mergeContent } from '.././features/feature-attachments.js';

import { _getAspectEvolutiaPersonaFields } from '.././integrations/integ-evolutia.js';
import { _getSummaryceptionSummary } from '.././integrations/integ-summaryception.js';
import { applyRegexIfEnabled } from '.././integrations/integ-regex.js';

import { buildLorebookContextBlock, buildLBAIInstructions, expandOutletsAsync } from '.././features/feature-lorebook-engine.js';
import { buildCharacterContextBlock, buildCharEditAIInstructions } from '.././features/feature-character-engine.js';
import { buildChatEditAIInstructions } from '.././features/feature-chatedit-engine.js';
import { buildMemoryContextBlock, buildMemoryAIInstructions, processMemoryUpdates, stripMemoryBlock } from '.././features/feature-memory.js';
import { buildToolCallsSystemBlock, parseToolCallsFromText, stripToolCallsFromText, executeTool, getEnabledTools, toOpenAITools, extractProviderToolCalls, findToolCallCut } from '.././features/feature-tools-engine.js';

import { updateMsgCount, smartScrollToBottom, setGeneratingState, showGenerationError, _renderMsgBodyContent, _refreshSwipeBars, appendMsgEl } from '.././ui/ui-chat.js';
import { getDisplayContent, extractToolCallPlaceholders, renderMarkdown, postProcessHTMLBlocks } from '.././ui/ui-chat.js';
import { createStreamRenderer } from '.././ui/render/stream-renderer.js';
import { postProcessToolCalls, executeAskUser } from '.././features/feature-tools-ui.js';
import { playCompletionSound } from '.././ui/ui-widgets.js';

// ─── Journal of last outgoing requests (inspector) ───
// Secret-bearing keys are redacted by field name; long strings (base64
// attachments) collapse to a size. ST API keys live in headers — they never
// reach this journal; the regex is a safety net for custom endpoints.
const _SECRET_KEY_RE = /pass(word)?$|password|secret|(^|_)token$|api[_-]?key|authorization/i;

export function redactRequestBody(v, depth = 0) {
    if (v == null || depth > 8) return v;
    if (typeof v === 'string') {
        return v.length > 4000 ? `… (${Math.round(v.length / 1024)} KB)` : v;
    }
    if (Array.isArray(v)) return v.map(x => redactRequestBody(x, depth + 1));
    if (typeof v === 'object') {
        const out = {};
        for (const [k, val] of Object.entries(v)) {
            out[k] = _SECRET_KEY_RE.test(k) ? '***REDACTED***' : redactRequestBody(val, depth + 1);
        }
        return out;
    }
    return v;
}

export function logOutgoingRequest(url, body) {
    try {
        const entry = { ts: Date.now(), url: String(url).split('?')[0].slice(0, 200), body: redactRequestBody(body) };
        state.requestLog.push(entry);
        if (state.requestLog.length > 5) state.requestLog.shift();
        return entry;
    } catch (_) { return null; }
}

// ─── SSE stream observer ───
// Raw-transport eye on generation streams. ST core's SSE generator parses events
// and never surfaces finish_reason/[DONE]/in-band errors to callers, and a clean
// upstream close is indistinguishable from a successful end — both look like
// "generation finished". The observer watches the raw byte stream and emits one
// GEN_HTTP_TAIL aggregate at stream end: the discriminator between "provider cut
// the stream" (seenDone=false) and a normal completion, plus in-band provider
// errors and per-request timing. Fail-open: any observer fault must never break
// the generation itself.
let _lastHttpObs = null;

export function observeSseStream(source, { signal = null, run = null } = {}) {
    const startedAt = Date.now();
    const obs = {
        run: run ?? null,
        reqId: null,
        rlReq: null,
        rlTok: null,
        chunks: 0,
        bytes: 0,
        ttfbMs: null,
        durationMs: null,
        seenDone: false,
        finishReason: null,
        sawErrorPayload: false,
        endReason: null,
    };
    _lastHttpObs = obs;

    const decoder = new TextDecoder('utf-8', { stream: true });
    // Chunks are arbitrary byte splits: carry a small tail so a token split across
    // chunk boundaries ("[DO" | "NE]") is still detected on the next pass.
    let pending = '';
    const scan = (value) => {
        const text = pending + decoder.decode(value, { stream: true });
        pending = text.slice(-24);
        if (!obs.seenDone && /(^|\r?\n)data:\s*\[DONE\]/.test(text)) obs.seenDone = true;
        if (obs.finishReason === null) {
            const m = text.match(/"finish_reason"\s*:\s*"([^"]*)"/);
            if (m) obs.finishReason = m[1];
        }
        if (!obs.sawErrorPayload && /"error"\s*:/.test(text)) obs.sawErrorPayload = true;
    };

    const emit = (endReason) => {
        if (obs.endReason !== null) return;
        obs.endReason = endReason;
        obs.durationMs = Date.now() - startedAt;
        try {
            _dbgAdd('GEN_HTTP_TAIL', {
                run: obs.run,
                endReason: obs.endReason,
                seenDone: obs.seenDone,
                finishReason: obs.finishReason,
                sawErrorPayload: obs.sawErrorPayload,
                chunks: obs.chunks,
                bytes: obs.bytes,
                ttfbMs: obs.ttfbMs,
                durationMs: obs.durationMs,
                reqId: obs.reqId,
                rlReq: obs.rlReq,
                rlTok: obs.rlTok,
            });
        } catch (_) { /* never break the stream */ }
    };

    if (signal) {
        if (signal.aborted) emit('aborted');
        else signal.addEventListener('abort', () => emit('aborted'), { once: true });
    }

    const reader = source.getReader();
    const stream = new ReadableStream({
        async pull(controller) {
            let res;
            try {
                res = await reader.read();
            } catch (e) {
                emit(signal?.aborted ? 'aborted' : 'error');
                controller.error(e);
                return;
            }
            const { done, value } = res;
            if (done) { controller.close(); emit('closed'); return; }
            try {
                obs.bytes += value?.byteLength || 0;
                if (obs.chunks === 0) obs.ttfbMs = Date.now() - startedAt;
                obs.chunks++;
                scan(value);
            } catch (_) { /* fail-open: scan faults never break the stream */ }
            controller.enqueue(value);
        },
        cancel() {
            emit('canceled');
            try { reader.cancel(); } catch (_) {}
        },
    });
    return { stream, obs };
}

// Aggregate of the most recently initiated observed stream (live object —
// fields fill in as the stream progresses). null before the first SSE request.
export function getLastHttpTail() {
    return _lastHttpObs;
}

// Stale-tail guard: transports that bypass the fetch patch (direct custom
// connections) never replace _lastHttpObs, so GEN_DONE would read the previous
// generation's finishReason. callGenerate resets it at entry — every tail read
// then belongs to the latest initiated stream or is null.
export function resetLastHttpTail() {
    _lastHttpObs = null;
}

// Response-level enrichment + SSE wrap. Returns a wrapped Response for generation
// endpoints, or undefined to use the original response untouched.
export function _observeGenResponse(requestUrl, response, logEntry, signal) {
    const contentType = response.headers?.get?.('content-type') || null;
    const reqId = response.headers?.get?.('x-request-id')
        || response.headers?.get?.('cf-ray')
        || response.headers?.get?.('anthropic-request-id')
        || null;
    // Provider throttling is an invisible cause of stream cuts: remaining
    // request/token quotas travel in headers on most OpenAI-compatible backends.
    const rlReq = response.headers?.get?.('x-ratelimit-remaining-requests')
        ?? response.headers?.get?.('anthropic-ratelimit-requests-remaining')
        ?? null;
    const rlTok = response.headers?.get?.('x-ratelimit-remaining-tokens')
        ?? response.headers?.get?.('anthropic-ratelimit-tokens-remaining')
        ?? null;
    if (logEntry) {
        logEntry.status = response.status;
        logEntry.contentType = contentType;
        logEntry.reqId = reqId ? String(reqId).slice(0, 48) : null;
        logEntry.rlReq = rlReq;
        logEntry.rlTok = rlTok;
    }

    if (!_GEN_STREAM_RE.test(requestUrl)) return undefined;
    // The ST backend does NOT set Content-Type on streaming replies (verified
    // live: null) — content-type cannot discriminate SSE from JSON here. Wrap
    // every successful generate response instead: the scan is a byte-pass
    // through for JSON bodies and only streams produce a meaningful tail.
    if (!response.ok || !response.body) return undefined;

    const wrapped = observeSseStream(response.body, { signal, run: state.lastGenRunToken ?? null });
    wrapped.obs.reqId = logEntry?.reqId ?? null;
    wrapped.obs.rlReq = rlReq;
    wrapped.obs.rlTok = rlTok;
    return new Response(wrapped.stream, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
    });
}

// Generation backend endpoints. Request bodies here are rewritten on the fly
// (reasoning_effort normalization etc.); caption-image is logged but never rewritten.
const _GEN_BACKEND_RE = /\/api\/backends\/(chat-completions|text-completions)\/(generate|caption-image)(?:\?|$)/;
// SSE-generating endpoints only: stream observation must not touch caption-image.
const _GEN_STREAM_RE = /\/api\/backends\/(chat-completions|text-completions)\/generate(?:\?|$)/;

let _fetchPatchDepth = 0;
let _fetchPatchOrig = null;

export function _patchFetchForGeneration() {
    if (_fetchPatchDepth++ > 0) return; // outer call already patched
    _fetchPatchOrig = window.fetch;
    window.fetch = async function(...args) {
        const requestUrl = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url ? args[0].url : '');
        const isGenBackend = _GEN_BACKEND_RE.test(requestUrl);
        let logEntry = null;
        if (isGenBackend && args[1] && typeof args[1].body === 'string') {
            try {
                let reqBody = JSON.parse(args[1].body);
                logEntry = logOutgoingRequest(requestUrl, reqBody);
                let changed = false;

                if (reqBody.reasoning_effort === 'auto') { delete reqBody.reasoning_effort; changed = true; }
                else if (reqBody.reasoning_effort === 'min') { reqBody.reasoning_effort = 'low'; changed = true; }
                else if (reqBody.reasoning_effort === 'max') { reqBody.reasoning_effort = 'high'; changed = true; }

                if (reqBody.reasoning && typeof reqBody.reasoning === 'object') {
                    if (reqBody.reasoning.effort === 'auto') { delete reqBody.reasoning.effort; changed = true; }
                    else if (reqBody.reasoning.effort === 'min') { reqBody.reasoning.effort = 'low'; changed = true; }
                    else if (reqBody.reasoning.effort === 'max') { reqBody.reasoning.effort = 'high'; changed = true; }
                }

                if (reqBody.custom_prompt_post_processing === '') { delete reqBody.custom_prompt_post_processing; changed = true; }
                if (reqBody.request_image_resolution === '') { delete reqBody.request_image_resolution; changed = true; }
                if (reqBody.request_image_aspect_ratio === '') { delete reqBody.request_image_aspect_ratio; changed = true; }

                if (reqBody.chat_completion_source === 'zai' || (typeof reqBody.model === 'string' && reqBody.model.toLowerCase().includes('glm'))) {
                    if (reqBody.reasoning_effort !== undefined) { delete reqBody.reasoning_effort; changed = true; }
                    if (reqBody.reasoning !== undefined) { delete reqBody.reasoning; changed = true; }
                    if (Array.isArray(reqBody.messages)) {
                        reqBody.messages.forEach(m => { if (m.name !== undefined) { delete m.name; changed = true; } });
                    }
                }

                if (changed) args[1].body = JSON.stringify(reqBody);
            } catch(_) {}
        }
        const response = await _fetchPatchOrig.apply(this, args);
        if (isGenBackend) {
            // Fail-open: observation faults must never break the generation.
            try {
                const wrapped = _observeGenResponse(requestUrl, response, logEntry, args[1]?.signal ?? null);
                if (wrapped) return wrapped;
            } catch (_) {}
        }
        return response;
    };
}

export function _unpatchFetchForGeneration() {
    if (--_fetchPatchDepth > 0) return;
    _fetchPatchDepth = 0;
    if (_fetchPatchOrig) {
        window.fetch = _fetchPatchOrig;
        _fetchPatchOrig = null;
    }
}

// ask_user waits for a live human: without external guards an unsent answer or
// a chat switch left runGenerate hanging forever with state.generating stuck.
const ASK_USER_TIMEOUT_MS = 300000;

