import { DEFAULT_SYSTEM_PROMPT, EXT_DISPLAY } from './constants.js';
import { state, invalidateSystemPromptCache, decideSystemPromptCache } from './state.js';
import { getEffectiveSettings, getCurrentSession, saveSessionsToMetadata, addMessage } from './session.js';
import { _dbgAdd } from './utils/util-debug.js';
import { genCoord } from './utils/util-coordinator.js';
import { escHtml } from './utils/util-dom.js';
import { _ensureWrapped, normalizeCharNamesInBlock } from './utils/util-text.js';
import { cacheKey, fnv1a32 } from './utils/util-hash.js';
import { getCharInfo, getUserPersona, getGenStamp } from './utils/util-st.js';
import { recordStat, SM } from './features/feature-stats.js';
import { _mergeContent } from './features/feature-attachments.js';

import { _getAspectEvolutiaPersonaFields } from './integrations/integ-evolutia.js';
import { _getSummaryceptionSummary } from './integrations/integ-summaryception.js';
import { applyRegexIfEnabled } from './integrations/integ-regex.js';

import { buildLorebookContextBlock, buildLBAIInstructions, expandOutletsAsync } from './features/feature-lorebook-engine.js';
import { buildCharacterContextBlock, buildCharEditAIInstructions } from './features/feature-character-engine.js';
import { buildChatEditAIInstructions } from './features/feature-chatedit-engine.js';
import { buildMemoryContextBlock, buildMemoryAIInstructions, processMemoryUpdates, stripMemoryBlock } from './features/feature-memory.js';
import { buildToolCallsSystemBlock, parseToolCallsFromText, stripToolCallsFromText, executeTool, getEnabledTools, toOpenAITools, extractProviderToolCalls, findToolCallCut, closeUnclosedToolCallFence, classifyToolError, MALFORMED_TOOL_CALL_ERROR } from './features/feature-tools-engine.js';

import { updateMsgCount, smartScrollToBottom, setGeneratingState, showGenerationError, _renderMsgBodyContent, _refreshSwipeBars, appendMsgEl } from './ui/ui-chat.js';
import { getDisplayContent, extractToolCallPlaceholders, renderMarkdown, postProcessHTMLBlocks } from './ui/ui-chat.js';
import { createStreamRenderer } from './ui/render/stream-renderer.js';
import { postProcessToolCalls, executeAskUser } from './features/feature-tools-ui.js';
import { playCompletionSound } from './ui/ui-widgets.js';

import { buildSystemContent, assembleMessages, estimateTokens, getMainChatSlice, _buildAiContextForHistoryMsg, formatPayloadAsText } from './api/prompt-builder.js';
import { redactRequestBody, logOutgoingRequest, _patchFetchForGeneration, _unpatchFetchForGeneration, getLastHttpTail, resetLastHttpTail } from './api/request-inspector.js';

export { buildSystemContent, assembleMessages, estimateTokens, getMainChatSlice, _buildAiContextForHistoryMsg, formatPayloadAsText, _computeSystemPromptSignature } from './api/prompt-builder.js';
export { redactRequestBody, logOutgoingRequest } from './api/request-inspector.js';

// Per-tool-call timeout: network tools (search_web/read_url) must not hang the
// whole round. A constant instead of a setting — no scenario has needed otherwise.
const TOOL_TIMEOUT_MS = 60000;


function withTimeout(promise, ms = TOOL_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`Tool did not respond within ${Math.round(ms / 1000)}s`)), ms);
        promise.then(
            v => { clearTimeout(t); resolve(v); },
            e => { clearTimeout(t); reject(e); },
        );
    });
}

// Generation timeouts in a config object: fuzz/soak tests shrink them instead
// of waiting minutes. Defaults: ask_user 5 min, stream stall 5 min (owner
// decision 2026-11-10: 180 s was too little for slow/free providers),
// non-stream hard cap 10 min — a non-stream request is one opaque HTTP call,
// silence inside it is indistinguishable from progress, so its cap is a total
// duration, not a silence window.
export const _genTimeouts = { askUserMs: 300000, stallMs: 300000, nonStreamMs: 600000 };

// Phased recovery decision for a failed generation (pattern: OpenCode session
// runner). 'transparent' = nothing was streamed, retry the attempt as-is;
// 'continue' = partial output exists, keep it visible and continue from the
// cut; 'none' = give up (user stop, stale run, or retries exhausted).
export function planStreamRecovery({ resultNull, partialLen, retriesLeft, stopped, isCurrent }) {
    if (!resultNull || stopped || !isCurrent || retriesLeft <= 0) return 'none';
    return partialLen > 0 ? 'continue' : 'transparent';
}

export async function awaitAskUserAnswer(askPromise) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (v) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            clearInterval(poll);
            resolve(v);
        };
        const timer = setTimeout(() => finish({ __ask_timeout: true }), _genTimeouts.askUserMs);
        const poll = setInterval(() => {
            if (state.generationStopped) finish({ __ask_cancelled: true });
        }, 500);
        askPromise.then(finish);
    });
}

// Resolve the effective streaming mode once, shared by the watchdog (it needs
// to know whether chunks will ever arrive) and the request builder.
// Native function calling: ST's stream parser (getStreamingReply) drops
// delta.tool_calls, so native tool rounds must go non-streaming.
export function resolveUseStream(settings, nativeTools) {
    const ctx = SillyTavern.getContext();
    const streamSetting = settings.forceStreaming;
    let useStream;

    if (streamSetting === 'on' || streamSetting === true) {
        useStream = true;
    } else if (streamSetting === 'off') {
        useStream = false;
    } else {
        useStream = !!(document.getElementById('stream_toggle')?.checked
            ?? ctx.chatCompletionSettings?.stream_openai
            ?? ctx.textCompletionSettings?.streaming
            ?? true);
    }

    if (nativeTools && toOpenAITools().length === 0) nativeTools = false;
    if (nativeTools) useStream = false;
    return { useStream, nativeTools };
}

async function _callGenerateInner(session, settings, pendingText, onChunk, nativeTools = false, genOpts = {}) {
    const ctx = SillyTavern.getContext();
    const messages = await assembleMessages(session, settings, pendingText, null, genOpts);
    const maxTokens = parseInt(settings.maxTokens) || 8200;

    const abort = new AbortController();
    state.abortController = abort;

    const resolved = resolveUseStream(settings, nativeTools);
    let useStream = resolved.useStream;
    nativeTools = resolved.nativeTools;
    const toolsPayload = nativeTools ? { tools: toOpenAITools(), tool_choice: 'auto' } : {};

    // Text protocol: the tail after a closed tool_call is a model-fabricated
    // "tool result"; cut on ANY transport. The custom branch used to return
    // early and skipped this whole cut — fabricated text stayed in the message
    // (profile+streaming went through the generator where the cut existed).
    // An unclosed fence gets closed: without that the cut is powerless (it only
    // cuts closed blocks) and the display regex for an unclosed fence swallows
    // the entire continuing answer.
    const cutFabricatedTail = (t) => {
        if (!settings.toolsEnabled || nativeTools) return t;
        const cut = findToolCallCut(t);
        if (cut !== -1) {
            _dbgAdd('GEN_TOOL_CALL_CUT', { cutAt: cut, droppedTail: t.length - cut });
            return t.slice(0, cut).trim();
        }
        const closed = closeUnclosedToolCallFence(t);
        if (closed !== null && closed !== t) {
            _dbgAdd('GEN_TOOL_FENCE_CLOSED', {});
            return closed.trim();
        }
        return t;
    };

    function deepExtract(obj) {
        if (!obj || typeof obj !== 'object') return { t: '', r: null };
        let r = null;
        
        if (typeof obj.state?.reasoning === 'string' && obj.state.reasoning !== '') r = obj.state.reasoning;
        else if (typeof obj.reasoning === 'string' && obj.reasoning !== '') r = obj.reasoning;
        else if (typeof obj.reasoning_content === 'string' && obj.reasoning_content !== '') r = obj.reasoning_content;
        else if (typeof obj.thinking === 'string' && obj.thinking !== '') r = obj.thinking;

        else if (typeof obj.original_response?.choices?.[0]?.message?.reasoning === 'string' && obj.original_response.choices[0].message.reasoning !== '') r = obj.original_response.choices[0].message.reasoning;
        else if (typeof obj.original_response?.choices?.[0]?.message?.reasoning_content === 'string' && obj.original_response.choices[0].message.reasoning_content !== '') r = obj.original_response.choices[0].message.reasoning_content;
        else if (typeof obj.choices?.[0]?.message?.reasoning === 'string' && obj.choices[0].message.reasoning !== '') r = obj.choices[0].message.reasoning;
        else if (typeof obj.choices?.[0]?.message?.reasoning_content === 'string' && obj.choices[0].message.reasoning_content !== '') r = obj.choices[0].message.reasoning_content;
        else if (typeof obj.choices?.[0]?.delta?.reasoning === 'string' && obj.choices[0].delta.reasoning !== '') r = obj.choices[0].delta.reasoning;
        else if (typeof obj.choices?.[0]?.delta?.reasoning_content === 'string' && obj.choices[0].delta.reasoning_content !== '') r = obj.choices[0].delta.reasoning_content;

        if (!r) {
            const getGeminiThoughts = (src) => {
                if (Array.isArray(src?.responseContent?.parts)) return src.responseContent.parts;
                if (Array.isArray(src?.candidates?.[0]?.content?.parts)) return src.candidates[0].content.parts;
                return [];
            };
            const geminiParts = [...getGeminiThoughts(obj), ...getGeminiThoughts(obj.original_response)];
            const geminiThoughts = geminiParts.filter(p => p.thought || p.thought === null).map(p => p.text).filter(Boolean);
            if (geminiThoughts.length > 0) r = geminiThoughts.join('\n\n');
        }
        
        if (!r) {
            const getClaudeThoughts = (src) => Array.isArray(src?.content) ? src.content : [];
            const claudeParts = [...getClaudeThoughts(obj), ...getClaudeThoughts(obj.original_response)];
            const claudeThoughts = claudeParts.filter(p => p.type === 'thinking').map(p => p.thinking).filter(Boolean);
            if (claudeThoughts.length > 0) r = claudeThoughts.join('\n\n');
        }
            
        if (!r) {
            const getMistralContent = (src) => Array.isArray(src?.choices?.[0]?.message?.content) ? src.choices[0].message.content : [];
            const mistralParts = [...getMistralContent(obj), ...getMistralContent(obj.original_response)];
            let mistralThoughts = [];
            for (const part of mistralParts) {
                if (Array.isArray(part.thinking)) mistralThoughts.push(...part.thinking.map(t => t.text).filter(Boolean));
                else if (part.type === 'thinking' || part.thinking) mistralThoughts.push(typeof part.thinking === 'string' ? part.thinking : part.text);
            }
            if (mistralThoughts.length > 0) r = mistralThoughts.join('\n\n');
        }

        let t = '';
        if (typeof obj.text === 'string' && obj.text !== '') t = obj.text;
        else if (typeof obj.content === 'string' && obj.content !== '') t = obj.content;
        else if (Array.isArray(obj.content)) {
            const textParts = obj.content.filter(p => p.type === 'text' || (p.text && !p.thought && p.type !== 'thinking')).map(p => p.text).filter(Boolean);
            if (textParts.length > 0) t = textParts.join('\n');
        }
        else if (Array.isArray(obj.responseContent?.parts)) {
            const textParts = obj.responseContent.parts.filter(p => !p.thought && p.thought !== null).map(p => p.text).filter(Boolean);
            if (textParts.length > 0) t = textParts.join('\n');
        }
        else if (typeof obj.message?.content === 'string' && obj.message.content !== '') t = obj.message.content;
        else if (typeof obj.original_response?.choices?.[0]?.message?.content === 'string' && obj.original_response.choices[0].message.content !== '') t = obj.original_response.choices[0].message.content;
        else if (typeof obj.choices?.[0]?.message?.content === 'string' && obj.choices[0].message.content !== '') t = obj.choices[0].message.content;
        else if (typeof obj.choices?.[0]?.delta?.content === 'string' && obj.choices[0].delta.content !== '') t = obj.choices[0].delta.content;
        else if (typeof obj.choices?.[0]?.text === 'string' && obj.choices[0].text !== '') t = obj.choices[0].text;
        else if (typeof obj.results?.[0]?.text === 'string' && obj.results[0].text !== '') t = obj.results[0].text;
        else if (Array.isArray(obj.original_response?.candidates?.[0]?.content?.parts)) {
            const textParts = obj.original_response.candidates[0].content.parts.filter(p => !p.thought && p.thought !== null).map(p => p.text).filter(Boolean);
            if (textParts.length > 0) t = textParts.join('\n');
        }
        else if (Array.isArray(obj.candidates?.[0]?.content?.parts)) {
            const textParts = obj.candidates[0].content.parts.filter(p => !p.thought && p.thought !== null).map(p => p.text).filter(Boolean);
            if (textParts.length > 0) t = textParts.join('\n');
        }

        // Proxies (Elysium and the like) return content in a tool_call round
        // serialized as an empty JSON string: '""'. That is not reply text.
        if (t === '""' || t === "''") t = '';

        return { t, r };
    }

    if (settings.connectionSource === 'custom') {
        let text = '';
        let reasoning = null;
        let reasoningStartMs = null;
        let reasoningDone = false;
        // Set from streamed SSE chunks; consumed by the post-try return below.
        let customFinishReason = null;

        try {
            const url = (settings.customUrl || 'http://localhost:5000/v1').replace(/\/+$/, '') + '/chat/completions';
            const payload = {
                model: settings.customModel || 'gpt-3.5-turbo',
                messages: messages,
                max_tokens: maxTokens,
                stream: useStream,
                ...toolsPayload,
            };
            const headers = { 'Content-Type': 'application/json' };
            if (settings.customKey) headers['Authorization'] = `Bearer ${settings.customKey}`;

            const res = await fetch(url, {
                method: 'POST',
                headers,
                body: JSON.stringify(payload),
                signal: abort.signal
            });

            if (!res.ok) {
                const errText = await res.text().catch(() => res.statusText);
                throw new Error(`Custom API Error ${res.status}: ${errText}`);
            }

            if (useStream) {
                const reader = res.body.getReader();
                const decoder = new TextDecoder("utf-8");
                let buffer = "";
                // Direct-to-provider fetch (bypasses ST backends, so the fetch-patch
                // SSE observer never sees it): track the same aggregate locally.
                const customStartTs = Date.now();
                let customChunks = 0;
                let customBytes = 0;
                let customTtfbMs = null;
                let customSeenDone = false;
                let customParseErrors = 0;
                const emitCustomTail = (endReason) => {
                    _dbgAdd('GEN_HTTP_TAIL', {
                        run: state.lastGenRunToken ?? null,
                        path: 'custom',
                        endReason,
                        seenDone: customSeenDone,
                        chunks: customChunks,
                        bytes: customBytes,
                        ttfbMs: customTtfbMs,
                        durationMs: Date.now() - customStartTs,
                        parseErrors: customParseErrors || undefined,
                    });
                };

                while (true) {
                    if (abort.signal.aborted) { if (state.abortController === abort) state.abortController = null; emitCustomTail('aborted'); return null; }
                    const { done, value } = await reader.read();
                    if (done) { emitCustomTail('closed'); break; }

                    customBytes += value?.byteLength || 0;
                    if (customChunks === 0) customTtfbMs = Date.now() - customStartTs;
                    customChunks++;

                    buffer += decoder.decode(value, { stream: true });
                    const lines = buffer.split('\n');
                    buffer = lines.pop();

                    for (const line of lines) {
                        const l = line.trim();
                        if (!l || l.startsWith(':') || l === 'data: [DONE]') {
                            if (l === 'data: [DONE]') customSeenDone = true;
                            continue;
                        }
                        if (l.startsWith('data: ')) {
                            try {
                                const data = JSON.parse(l.slice(6));
                                if (customFinishReason === null && typeof data?.choices?.[0]?.finish_reason === 'string') {
                                    customFinishReason = data.choices[0].finish_reason;
                                }
                                const ext = deepExtract(data);
                                if (ext.t) text += ext.t;
                                if (ext.r) {
                                    if (reasoningStartMs === null) reasoningStartMs = performance.now();
                                    reasoning = (reasoning || '') + ext.r;
                                }
                                if (text && !reasoningDone && reasoning) {
                                    reasoningDone = true;
                                    data._finalReasoningMs = performance.now() - reasoningStartMs;
                                }
                                if (typeof onChunk === 'function') {
                                    const rMs = reasoningDone && data._finalReasoningMs ? data._finalReasoningMs : (reasoningStartMs !== null ? performance.now() - reasoningStartMs : null);
                                    onChunk(text, reasoning, rMs, reasoningDone);
                                }
                            } catch (e) { customParseErrors++; }
                        }
                    }
                }
                if (customParseErrors > 0) _dbgAdd('GEN_SSE_PARSE_ERRORS', { count: customParseErrors });
            } else {
                const data = await res.json();
                const ext = deepExtract(data);
                text = ext.t || '';
                reasoning = ext.r;
                const prov = extractProviderToolCalls(data);
                const fr = data?.choices?.[0]?.finish_reason;
                if (state.abortController === abort) state.abortController = null;
                return { text: cutFabricatedTail(text.trim()), reasoning, isMaxTokens: fr === 'length' || fr === 'max_tokens' || fr === 'stop_limit', toolCalls: prov?.calls || null, rawToolCalls: prov?.raw || null };
            }
        } catch (e) {
            if (state.abortController === abort) state.abortController = null;
            // A foreign AbortError (network/browser killed the fetch without our
            // signal) is not swallowed — rethrow to the error handler, otherwise
            // the request died silently: no reply, no dialog, partial text lost.
            if (abort.signal.aborted) return null;
            if (useStream) {
                _dbgAdd('GEN_HTTP_TAIL', {
                    run: state.lastGenRunToken ?? null,
                    path: 'custom',
                    endReason: 'error',
                    msg: e?.message || String(e),
                });
            }
            throw e;
        }

        if (state.abortController === abort) state.abortController = null;
        return { text: cutFabricatedTail(text.trim()), reasoning, isMaxTokens: customFinishReason === 'length' || customFinishReason === 'max_tokens' || customFinishReason === 'stop_limit', toolCalls: null, rawToolCalls: null };
    }

    const service = ctx.ConnectionManagerRequestService;
    let profiles = [];
    if (service && typeof service.getSupportedProfiles === 'function') {
        profiles = service.getSupportedProfiles();
    } else {
        profiles = ctx.extensionSettings?.connectionManager?.profiles || [];
    }

    let useConnectionManager = false;
    let profileId = null;

    if (settings.connectionSource === 'profile') {
        if (settings.connectionProfileId) {
            const found = profiles.find(p =>
                p.id === settings.connectionProfileId || p.name === settings.connectionProfileId
            );
            if (found) {
                profileId = found.id;
                useConnectionManager = true;
            } else {
                throw new Error(`Connection profile "${settings.connectionProfileId}" not found. Available: ${profiles.map(p => p.name).join(', ') || 'None'}`);
            }
        } else {
            throw new Error('No profile selected in ST-Copilot settings.');
        }
    } else if (settings.connectionSource !== 'custom') {
        const domSelect = document.getElementById('connection_profiles');
        if (domSelect && domSelect.value) {
            profileId = domSelect.value;
        } else if (ctx.extensionSettings?.connectionManager?.selectedProfile) {
            profileId = ctx.extensionSettings.connectionManager.selectedProfile;
        }
        
        if (profileId) {
            useConnectionManager = true;
        }
    }

    let asyncGeneratorFn;

    // window.fetch interception during request INITIATION (sendRequest/processRequest
    // fetch internally): normalize the body (reasoning_effort etc.) and record it
    // in the inspector journal. Scope narrowed to ST generation backend endpoints
    // so foreign requests are untouched; the nesting counter keeps restore correct
    // for overlapping generations (an outer finally used to kill the inner patch).
    _patchFetchForGeneration();

    try {
        if (useConnectionManager && service && typeof service.sendRequest === 'function') {
            asyncGeneratorFn = await service.sendRequest(profileId, messages, maxTokens, {
                stream: useStream,
                signal: abort.signal,
                extractData: false,
                includePreset: true
            }, toolsPayload);
        } else {
            const mainApi = ctx.mainApi || document.getElementById('main_api')?.value;
            if (mainApi === 'openai' && ctx.ChatCompletionService) {
                const oaiSettings = window.oai_settings || ctx.oai_settings || {};
                asyncGeneratorFn = await ctx.ChatCompletionService.processRequest({
                    messages: messages,
                    max_tokens: maxTokens,
                    stream: useStream,
                    ...toolsPayload
                }, { presetName: oaiSettings.preset_settings_openai }, false, abort.signal);
            } else if (mainApi === 'textgenerationwebui' && ctx.TextCompletionService) {
                const textGenSettings = window.textgenerationwebui_settings || ctx.textgenerationwebui_settings || {};
                asyncGeneratorFn = await ctx.TextCompletionService.processRequest({
                    prompt: messages,
                    max_tokens: maxTokens,
                    stream: useStream,
                    ...toolsPayload
                }, { presetName: textGenSettings.preset_settings_textgenerationwebui }, false, abort.signal);
            } else {
                throw new Error('No active API connection found. Please select a profile in Connection Manager or configure the main API.');
            }
        }
    } catch (e) {
        if (useStream && !abort.signal.aborted && e?.name !== 'AbortError' && e?.message !== 'userStopped') {
            console.warn(`[${EXT_DISPLAY}] Streaming failed, falling back to non-streaming:`, e);
            _dbgAdd('GEN_STREAM_FALLBACK', { error: e.message || String(e) });
            useStream = false;
            try {
                if (useConnectionManager && service && typeof service.sendRequest === 'function') {
                    asyncGeneratorFn = await service.sendRequest(profileId, messages, maxTokens, {
                        stream: false,
                        signal: abort.signal,
                        extractData: false,
                        includePreset: true
                    }, toolsPayload);
                } else {
                    const mainApi = ctx.mainApi || document.getElementById('main_api')?.value;
                    if (mainApi === 'openai' && ctx.ChatCompletionService) {
                        const oaiSettings = window.oai_settings || ctx.oai_settings || {};
                        asyncGeneratorFn = await ctx.ChatCompletionService.processRequest({
                            messages: messages,
                            max_tokens: maxTokens,
                            stream: false,
                            ...toolsPayload
                        }, { presetName: oaiSettings.preset_settings_openai }, false, abort.signal);
                    } else if (mainApi === 'textgenerationwebui' && ctx.TextCompletionService) {
                        const textGenSettings = window.textgenerationwebui_settings || ctx.textgenerationwebui_settings || {};
                        asyncGeneratorFn = await ctx.TextCompletionService.processRequest({
                            prompt: messages,
                            max_tokens: maxTokens,
                            stream: false,
                            ...toolsPayload
                        }, { presetName: textGenSettings.preset_settings_textgenerationwebui }, false, abort.signal);
                    }
                }
            } catch (err2) {
            if (state.abortController === abort) state.abortController = null;
                if (abort.signal.aborted || err2?.message === 'userStopped') return null;
                if (err2.cause) err2.message = `${err2.message} — CAUSE: ${err2.cause.message || String(err2.cause)}`;
                throw err2;
            }
        } else {
            if (state.abortController === abort) state.abortController = null;
            if (abort.signal.aborted || e?.message === 'userStopped') return null;
            if (e.cause) e.message = `${e.message} — CAUSE: ${e.cause.message || String(e.cause)}`;
            throw e;
        }
    } finally {
        _unpatchFetchForGeneration();
    }

    let text = '';
    let reasoning = null;
    let reasoningStartMs = null;
    let reasoningDone = false;

    const isGen = typeof asyncGeneratorFn === 'function' ||
        (asyncGeneratorFn != null && typeof asyncGeneratorFn[Symbol.asyncIterator] === 'function') ||
        (asyncGeneratorFn != null && typeof asyncGeneratorFn.next === 'function');

    let lastValue = null;

    if (!isGen) {
        const value = asyncGeneratorFn;
        let toolCalls = null;
        let rawToolCalls = null;
        if (typeof value === 'string') {
            text = value.trim();
        } else {
            const ext = deepExtract(value);
            text = ext.t.trim();
            reasoning = ext.r;
            lastValue = value;
            const prov = extractProviderToolCalls(value);
            toolCalls = prov?.calls || null;
            rawToolCalls = prov?.raw || null;
        }

        const finishReason = lastValue?.finish_reason || lastValue?.state?.finish_reason || lastValue?.stop_reason || lastValue?.choices?.[0]?.finish_reason;
        const isMaxTokens = finishReason === 'length' || finishReason === 'max_tokens' || finishReason === 'stop_limit';

        // Text protocol: the same cut on any transport (see cutFabricatedTail).
        text = cutFabricatedTail(text);

        if (state.abortController === abort) state.abortController = null;
        return { text, reasoning, isMaxTokens, toolCalls, rawToolCalls };
    }

    const gen = typeof asyncGeneratorFn === 'function' ? asyncGeneratorFn() : asyncGeneratorFn;

    // Streaming + text protocol: as soon as a tool_call block closes and the model
    // starts writing on — abort the generation, otherwise it will hallucinate the
    // tool "result". The answer is returned truncated at the cut point.
    const tcCutEnabled = !!settings.toolsEnabled && !nativeTools;
    let tcCutAt = null;
    const cutResult = () => tcCutAt === null ? undefined
        : { text: text.slice(0, tcCutAt).trim(), reasoning, isMaxTokens: false, toolCalls: null, rawToolCalls: null };

    try {
        while (true) {
            if (abort.signal.aborted) { if (state.abortController === abort) state.abortController = null; const c = cutResult(); if (c) return c; return null; }
            const { value, done } = await gen.next();
            if (done) {
                if (value) lastValue = value;
                break;
            }
            lastValue = value;

            const ext = deepExtract(value);
            text = ext.t;
            const newReasoning = ext.r;

            if (newReasoning) {
                if (reasoningStartMs === null) reasoningStartMs = performance.now();
                reasoning = newReasoning;
            }
            if (text && !reasoningDone && reasoning) {
                reasoningDone = true;
                lastValue._finalReasoningMs = performance.now() - reasoningStartMs;
            }

            if (typeof onChunk === 'function') {
                const reasoningMs = reasoningDone && lastValue?._finalReasoningMs 
                    ? lastValue._finalReasoningMs 
                    : (reasoningStartMs !== null ? performance.now() - reasoningStartMs : null);
                onChunk(text, reasoning, reasoningMs, reasoningDone);
            }

            if (tcCutEnabled && tcCutAt === null) {
                const cutIdx = findToolCallCut(text);
                if (cutIdx !== -1) {
                    tcCutAt = cutIdx;
                    _dbgAdd('GEN_TOOL_CALL_CUT', { cutAt: cutIdx, droppedTail: text.length - cutIdx });
                    abort.abort();
                }
            }
        }
    } catch (e) {
        if (state.abortController === abort) state.abortController = null;
        if (tcCutAt !== null) { const c = cutResult(); if (c) return c; }
        if (abort.signal.aborted || e?.message === 'userStopped') return null;
        throw e;
    }

    // ST's StreamResponse never carries finish_reason (its state holds only
    // reasoning/images/signature), so the lastValue reads below are dead on this
    // transport. The fetch-patch SSE observer sees the raw wire — its tail is set
    // during THIS call's stream and is the only live source here.
    const finishReason = lastValue?.finish_reason || lastValue?.state?.finish_reason || lastValue?.stop_reason || lastValue?.choices?.[0]?.finish_reason
        || getLastHttpTail()?.finishReason || null;
    const isMaxTokens = finishReason === 'length' || finishReason === 'max_tokens' || finishReason === 'stop_limit';

    if (state.abortController === abort) state.abortController = null;
    return { text: cutFabricatedTail(text.trim()), reasoning, isMaxTokens, toolCalls: null, rawToolCalls: null };
}

// Watchdog: an open SSE connection without chunks used to hold generation
// forever (only manual Stop cleared it). Streaming requests re-arm the timer
// on every chunk; non-streaming requests never chunk, so they get a single
// longer total-duration cap instead (see _genTimeouts.nonStreamMs). Fire =
// abort + marked error so the UI shows it instead of hanging silently.

// Model name actually resolved for this generation's connection settings at
// GEN time. The debug dump can only show what the profile says later — the
// profile/model may have been switched since the failing request.
export function resolveModelName(settings) {
    try {
        if (settings.connectionSource === 'custom') return settings.customModel || null;
        if (settings.connectionSource === 'profile' && settings.connectionProfileId) {
            const ctx = SillyTavern.getContext();
            const service = ctx?.ConnectionManagerRequestService;
            let profiles = [];
            if (service && typeof service.getSupportedProfiles === 'function') profiles = service.getSupportedProfiles();
            else profiles = ctx?.extensionSettings?.connectionManager?.profiles || [];
            const found = profiles.find(p => p.id === settings.connectionProfileId || p.name === settings.connectionProfileId);
            return found?.model || null;
        }
        return null;
    } catch (_) { return null; }
}

export async function callGenerate(session, settings, pendingText, onChunk, nativeTools = false, genOpts = {}) {
    let stalled = false;
    let stallTimer = null;
    resetLastHttpTail();
    // ponytail: resolveUseStream reads the DOM/toggle again — cheap, and the
    // alternative is threading a flag through every callGenerate caller.
    const willStream = resolveUseStream(settings, nativeTools).useStream;
    const capMs = willStream ? _genTimeouts.stallMs : _genTimeouts.nonStreamMs;
    const pet = () => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
            stalled = true;
            _dbgAdd('GEN_STALL_TIMEOUT', { timeoutMs: capMs, streaming: willStream });
            try { state.abortController?.abort(); } catch (_) {}
        }, capMs);
    };
    pet();
    try {
        const result = await _callGenerateInner(session, settings, pendingText,
            typeof onChunk === 'function' ? (...a) => { pet(); onChunk(...a); } : onChunk,
            nativeTools, genOpts);
        if (result === null && stalled && !state.generationStopped) {
            const err = new Error(`Генерация зависла: провайдер не присылал данные ${Math.round(_genTimeouts.stallMs / 1000)} с подряд. Запрос прерван — проверьте соединение и повторите.`);
            err._stalled = true;
            throw err;
        }
        return result;
    } finally {
        clearTimeout(stallTimer);
    }
}

export async function runGenerate(session, userText, addUserMsg = true, processedAtts = null) {
    if (state.generating) return;
    // Run ownership via the coordinator: beginRun replaces the manual epoch
    // bookkeeping; the mini-try keeps a pre-try throw (settings/DOM) from
    // leaking state.generating (the stuck-flag incident class).
    const run = genCoord.beginRun();
    state.lastGenRunToken = run.token;
    state.generating = true;
    state.generationStopped = false;
    state.activeToolCalls = [];
    let settings;
    try {
        settings = getEffectiveSettings();
        setGeneratingState(true);
    } catch (e) {
        genCoord.endRun(run);
        state.generating = false;
        throw e;
    }

    let streamMsgId = null;
    let streamMsgEl = null;
    let streamContentEl = null;
    let streamReasoningBlockEl = null;
    let streamReasoningSummaryEl = null;
    let streamReasoningStatusEl = null;
    let streamReasoningContentEl = null;
    // Last reasoning duration seen in onChunk: the terminal pill flip needs it
    // when the final flush was canceled (see finalizeReasoningPill).
    let lastReasoningMs = null;
    let cursorEl = null;
    let isStreaming = false;
    let streamAccumText = '';
    let streamAccumReasoning = null;
    // Hoisted for the catch: a throw in tool round >=2 must not cost the
    // completed rounds' text — the catch salvages these into the message.
    let accumulatedText = '';
    let accumulatedReasoning = null;
    let lastRoundPartialText = '';
    let genToolRound = 0;
    // Streaming RAF throttle: previously every chunk (~50-100ms) ran a full
    // innerHTML = renderMarkdown(stripMemoryBlock(text)) → O(N²) over growing length.
    // DOM now updates at most at 60fps — CPU drops with no visual difference.
    // _rafScheduled debounces duplicate chunks within one frame.
    let _streamRafScheduled = false;
    let _streamPendingArgs = null;
    let streamRenderer = null;
    let reasoningRenderer = null;

    const cleanupCursor = () => {
        // Reset pending RAF: we are leaving the stream context, and an incidental
        // flush after removing the cursor element could throw or repaint stale DOM.
        _streamRafScheduled = false;
        _streamPendingArgs = null;
        if (streamRenderer) { streamRenderer.destroy(); streamRenderer = null; }
        if (reasoningRenderer) { reasoningRenderer.destroy(); reasoningRenderer = null; }
        if (cursorEl && cursorEl.parentNode) cursorEl.remove();
        cursorEl = null;
    };

    // Terminal pill states: a provider failure or user stop mid-thinking never
    // delivers the chunk that flips the pill to 'done', so every finalize path
    // marks it explicitly instead of leaving a stuck 'running' pill.
    const failReasoningPill = (label) => {
        if (!streamReasoningStatusEl) return;
        streamReasoningStatusEl.classList.remove('running');
        streamReasoningStatusEl.classList.add('error');
        streamReasoningStatusEl.textContent = label;
    };

    // Terminal pill invariant: a finalized message must never keep a 'running'
    // pill. The done-flip lives in the round-1 flush path only — its final RAF
    // flush can be canceled by cleanupCursor(), and rounds 2+ never touch the
    // pill — so the success path flips any surviving running pill explicitly.
    const finalizeReasoningPill = () => {
        if (!streamReasoningStatusEl) return;
        if (!streamReasoningStatusEl.classList.contains('running')) return;
        const secs = lastReasoningMs ? (lastReasoningMs / 1000).toFixed(1) : null;
        streamReasoningStatusEl.classList.remove('running');
        streamReasoningStatusEl.classList.add('done');
        streamReasoningStatusEl.textContent = secs ? `Думал ${secs} с` : 'Думал';
    };

    const onChunk = (text, reasoning, reasoningMs, reasoningDone) => {
        isStreaming = true;
        streamAccumText = text;
        streamAccumReasoning = reasoning;
        if (reasoningMs !== null && reasoningMs !== undefined) lastReasoningMs = reasoningMs;

        if (!streamMsgId) {
            const placeholder = { id: `msg_${Date.now()}`, role: 'assistant', content: '', reasoning: null, timestamp: Date.now() };
            session.messages.push(placeholder);
            streamMsgId = placeholder.id;

            appendMsgEl(placeholder, true);

            streamMsgEl = document.querySelector(`.scp-msg[data-id="${streamMsgId}"]`);
            if (streamMsgEl) {
                const body = streamMsgEl.querySelector('.scp-msg-body');
                streamContentEl = streamMsgEl.querySelector('.scp-msg-content');

                streamReasoningBlockEl = document.createElement('details');
                streamReasoningBlockEl.className = 'scp-reasoning-block';
                streamReasoningBlockEl.style.display = 'none';
                // Uniform tool accordion anatomy: [label] [status pill] [▶].
                // Pill/chevron classes are shared with 16-tool-calls.css.
                streamReasoningSummaryEl = document.createElement('summary');
                streamReasoningSummaryEl.className = 'scp-reasoning-summary';
                streamReasoningSummaryEl.innerHTML = '<span class="scp-reasoning-label">Размышления</span>'
                    + '<span class="scp-reasoning-status scp-tool-call-status running">Думаю…</span>'
                    + '<span class="scp-tc-group-chevron">▶</span>';
                streamReasoningStatusEl = streamReasoningSummaryEl.querySelector('.scp-reasoning-status');
                streamReasoningContentEl = document.createElement('div');
                streamReasoningContentEl.className = 'scp-reasoning-content';
                streamReasoningBlockEl.appendChild(streamReasoningSummaryEl);
                streamReasoningBlockEl.appendChild(streamReasoningContentEl);
                if (body) body.insertBefore(streamReasoningBlockEl, streamContentEl);

                cursorEl = document.createElement('span');
                cursorEl.className = 'scp-stream-cursor';

                streamRenderer = createStreamRenderer({
                    el: streamContentEl,
                    preprocessed: true,
                    onScroll: () => smartScrollToBottom(),
                });
                streamRenderer.setCursor(cursorEl);
                reasoningRenderer = createStreamRenderer({
                    el: streamReasoningContentEl,
                    preprocessed: true,
                });

                const bar = document.getElementById('scp-thinking-bar');
                if (bar) bar.style.display = 'flex';
            }
        }

        // RAF throttle: keep only the latest argument set, re-render at most 60fps.
        // Visually identical: each flush renders the whole current streamAccumText
        // (as before — no delta merge), just less often.
        _streamPendingArgs = { text, reasoning, reasoningMs, reasoningDone };
        if (!_streamRafScheduled && streamContentEl) {
            _streamRafScheduled = true;
            const schedule = (typeof requestAnimationFrame === 'function')
                ? requestAnimationFrame
                : (cb) => setTimeout(cb, 16);
            schedule(() => {
                _streamRafScheduled = false;
                const args = _streamPendingArgs;
                if (!args) return;
                _streamFlushChunk(args);
                _streamPendingArgs = null;
            });
        }
    };

    // Same render code as before, but invoked from the RAF callback.
    const _streamFlushChunk = ({ text, reasoning, reasoningMs, reasoningDone }) => {
        if (!streamContentEl) return;
        let procReasoning = reasoning || '';
        // Cheap guards: full-text replaces run only when markers are present.
        let procText = /```memory-update/i.test(text) ? stripMemoryBlock(text) : text;

        let tcIndex = 0;
        // Content first: executed tools map to content fences.
        if (/```tool_call/i.test(procText)) {
            const resC = extractToolCallPlaceholders(procText, tcIndex);
            procText = resC.text;
            tcIndex = resC.nextIndex;
        }
        if (procReasoning && /```tool_call/i.test(procReasoning)) {
            const resR = extractToolCallPlaceholders(procReasoning, tcIndex);
            procReasoning = resR.text;
            tcIndex = resR.nextIndex;
        }

        if (reasoning && streamReasoningBlockEl) {
            streamReasoningBlockEl.style.display = '';
            if (reasoningRenderer) reasoningRenderer.push(procReasoning);
            const secs = reasoningMs ? (reasoningMs / 1000).toFixed(1) : null;
            if (streamReasoningStatusEl) {
                streamReasoningStatusEl.textContent = reasoningDone
                    ? `Думал ${secs} с`
                    : secs ? `Думаю ${secs} с…` : 'Думаю…';
                streamReasoningStatusEl.classList.toggle('running', !reasoningDone);
                streamReasoningStatusEl.classList.toggle('done', reasoningDone);
            }
        }

        // Incremental render: the renderer commits the delta at safe markdown
        // boundaries and throttles via RAF — no full re-render per frame.
        streamRenderer.push(procText);

        if (state.activeToolCalls.length || tcIndex > 0) {
            const liveTCs = parseToolCallsFromText(text + '\n' + (reasoning || ''));
            const displayed = liveTCs.map((tc, i) => state.activeToolCalls[i] || {
                id: `live_${i}`, name: tc.name, input: tc.input, status: 'running', result: undefined
            });
            postProcessToolCalls(streamMsgEl, displayed);
        }
        smartScrollToBottom();
    };

    try {
        if (addUserMsg && (userText || (processedAtts && processedAtts.length))) {
            const msgObj = addMessage(session, 'user', userText, { 
                attachments: processedAtts || []
            });
            appendMsgEl(msgObj);
            recordStat(SM.msg);
        }

        const fullMessages = await assembleMessages(session, settings, null);
        const fullPromptText = fullMessages.map(m => typeof m.content === 'string' ? m.content
            : (Array.isArray(m.content) ? m.content.filter(p => p.type === 'text').map(p => p.text).join('\n') : '')).join('\n');
        const tokensIn = await estimateTokens(fullPromptText);

        const genStartTs = Date.now();
        _dbgAdd('GEN_START', {
            run: run.token,
            path: 'generate',
            src: settings.connectionSource,
            profile: settings.connectionProfileId || null,
            model: resolveModelName(settings),
            promptSig: fnv1a32(fullPromptText),
            maxTokens: settings.maxTokens,
            streaming: settings.forceStreaming,
            ctxDepth: settings.contextDepth,
            tokensIn
        });

        // Diagnostics, not enforcement: a prompt larger than the declared window
        // goes to the debug log for analysis (the provider may silently degrade,
        // see GEN_DONE chars:0).
        const stCtx = SillyTavern.getContext();
        const stWindow = stCtx.chatCompletionSettings?.openai_max_context
            || stCtx.textCompletionSettings?.max_context
            || window.token_max || 0;
        if (stWindow > 0 && tokensIn > stWindow) {
            _dbgAdd('GEN_OVER_WINDOW', { tokensIn, window: stWindow, maxTokens: settings.maxTokens });
        }

        const nativeTools = settings.toolsEnabled && settings.toolsProtocol === 'native';
        // Transparent retry for a failure before any streamed output (setting:
        // toolsGenRetryMax). A failure after output started is NOT retried here —
        // the partial stays visible and is handled by the null-result path below.
        const genRetryMax = Math.max(0, Math.min(3, parseInt(settings.toolsGenRetryMax ?? 1, 10) || 0));
        let result = await callGenerate(session, settings, null, onChunk, nativeTools);
        let initTries = genRetryMax;
        while (result === null && initTries-- > 0 && !state.generationStopped && genCoord.isCurrent(run)) {
            await new Promise(r => setTimeout(r, 1000));
            result = await callGenerate(session, settings, null, onChunk, nativeTools);
        }

        cleanupCursor();

        // Reasoning without text is a failure too (the provider swallowed an error
        // and returned an "empty success"). Empty text with native tool_calls is
        // normal (the model calls a tool right away); with the text protocol the
        // fence stays in text.
        if (result && !String(result.text || '').trim() && !(result.toolCalls || []).length) {
            toastr.warning('⚠ Генерация не удалась: ИИ вернул пустой ответ (только размышления). Попробуйте повторить или уменьшить контекст.', EXT_DISPLAY, { timeOut: 10000 });
        }

        if (result !== null && settings.toolsEnabled && getEnabledTools().length > 0) {
            const maxRounds = settings.toolsMaxRounds ?? 5;
            let roundText = result.text || '';
            let roundReasoning = result.reasoning;
            let roundToolCalls = result.toolCalls || null;
            let roundRawToolCalls = result.rawToolCalls || null;
            let extraHistory = [];
            let nativeHistory = [];
            // Anti-loop: fingerprints of successfully executed calls per generation.
            // A repeat with the same arguments is not executed — the model gets a
            // note and must clarify or answer. Errors never enter the Set: a retry is legitimate.
            const executedToolFingerprints = new Set();
            // Tool rounds (overwritten every round): the final no-tools pass uses
            // the last one to inject the results into the prompt.
            let roundEntries = [];

            accumulatedText = roundText;
            accumulatedReasoning = roundReasoning || null;
            // Current round text as of the last chunk: on Stop mid-round
            // nextResult=null, and without it the streamed piece vanished from the
            // final message although it was visible on screen.
            lastRoundPartialText = '';
            // Empty-continuation retry — one per generation, to avoid a loop.
            let emptyContinuationRetried = false;
            // Phased stream-failure retry budget (planStreamRecovery) for the whole generation.
            let streamRetriesLeft = genRetryMax;

            const _updateLiveUI = (tempText = '', tempReasoning = null) => {
                if (!streamMsgEl || !streamContentEl) return;
                let combinedText = tempText ? accumulatedText + '\n\n' + tempText : accumulatedText;
                let combinedReasoning = accumulatedReasoning || '';
                if (tempReasoning) {
                    combinedReasoning = combinedReasoning ? combinedReasoning + '\n\n' + tempReasoning : tempReasoning;
                }
                
                let procReasoning = combinedReasoning;
                let procText = /```memory-update/i.test(combinedText) ? stripMemoryBlock(combinedText) : combinedText;
                let tcIndex = 0;

                // Content first: see the comment in _streamFlushChunk.
                if (/```tool_call/i.test(procText)) {
                    const resC = extractToolCallPlaceholders(procText, tcIndex);
                    procText = resC.text;
                    tcIndex = resC.nextIndex;
                }
                if (procReasoning && /```tool_call/i.test(procReasoning)) {
                    const resR = extractToolCallPlaceholders(procReasoning, tcIndex);
                    procReasoning = resR.text;
                    tcIndex = resR.nextIndex;
                }

                // cleanupCursor() after round 1 destroyed the renderers — recreate
                // them, otherwise rounds 2+ stream blind (text never streams).
                // A recreated renderer with renderedLen=0 does a full innerHTML
                // replace on the first push — accumulated round-1 text repaints correctly.
                if (!streamRenderer && streamContentEl) {
                    streamRenderer = createStreamRenderer({ el: streamContentEl, preprocessed: true, onScroll: () => smartScrollToBottom() });
                }
                if (!reasoningRenderer && streamReasoningContentEl) {
                    reasoningRenderer = createStreamRenderer({ el: streamReasoningContentEl, preprocessed: true });
                }

                // Rounds 2+: the pill is owned by the round-1 flush path only —
                // re-open it while a later round streams fresh reasoning.
                if (tempReasoning && streamReasoningStatusEl) {
                    streamReasoningStatusEl.classList.remove('done', 'error');
                    streamReasoningStatusEl.classList.add('running');
                    streamReasoningStatusEl.textContent = 'Думаю…';
                }

                if (combinedReasoning && streamReasoningBlockEl) {
                    streamReasoningBlockEl.style.display = '';
                    if (reasoningRenderer) reasoningRenderer.push(procReasoning);
                }
                if (streamRenderer) streamRenderer.push(procText);

                if (state.activeToolCalls.length || tcIndex > 0) {
                    postProcessToolCalls(streamMsgEl, state.activeToolCalls);
                }
                smartScrollToBottom();
            };

            // ponytail: fixed per-generation search budget, make configurable when users ask
            let searchBudgetLeft = 3;

            for (let round = 0; round < maxRounds; round++) {
                genToolRound = round + 1;
                const tcs = nativeTools ? (roundToolCalls || []) : parseToolCallsFromText(roundText);
                if (!tcs.length) break;

                roundEntries = [];
                for (const tc of tcs) {
                    const tcId = `tc_${Date.now()}_${Math.random().toString(36).slice(2,7)}`;
                    const entry = { id: tcId, callId: tc.callId || null, name: tc.name, input: tc.input || {}, malformed: !!tc.malformed, status: 'running', result: undefined };
                    state.activeToolCalls.push(entry);
                    roundEntries.push(entry);
                }
                _updateLiveUI();

                const execEntry = async (entry) => {
                    if (state.generationStopped || state.abortController?.signal.aborted || !genCoord.isCurrent(run)) {
                        entry.result = { error: 'Generation stopped by user.' };
                        entry.status = 'error';
                        return;
                    }
                    // Malformed tool_call (unparseable JSON): never dispatched —
                    // the model gets an actionable parse error and can re-emit
                    // (same contract as is_error tool results).
                    if (entry.malformed) {
                        _dbgAdd('TOOL_CALL_MALFORMED', { toolName: entry.name });
                        entry.result = { error: MALFORMED_TOOL_CALL_ERROR };
                        entry.status = 'error';
                        return;
                    }
                    try {
                        const fingerprint = `${entry.name}:${JSON.stringify(entry.input)}`;
                        if (executedToolFingerprints.has(fingerprint)) {
                            _dbgAdd('TOOL_CALL_DUPLICATE_SKIPPED', { toolName: entry.name });
                            entry.result = { note: 'This exact call was already executed this generation — the result is above in context. Refine the arguments or answer the user now.' };
                            entry.status = 'done';
                            return;
                        }
                        if (entry.name === 'search_web') {
                            if (searchBudgetLeft <= 0) {
                                _dbgAdd('TOOL_CALL_SEARCH_BUDGET', {});
                                entry.result = { note: 'Search budget for this generation is exhausted (3 calls already made). Answer using the results collected above.' };
                                entry.status = 'done';
                                return;
                            }
                            searchBudgetLeft--;
                        }
                        const t0 = performance.now();
                        const res = await withTimeout(executeTool(entry.name, entry.input));
                        if (res?.__ask_user) {
                            if (!streamMsgEl) {
                                entry.result = { warning: 'ask_user requires streaming to be enabled.' };
                                entry.status = 'warning';
                            } else {
                                const answer = await awaitAskUserAnswer(executeAskUser(res, streamMsgEl));
                                if (answer?.__ask_timeout) {
                                    _dbgAdd('ASK_USER_TIMEOUT', {});
                                    entry.result = { error: 'Пользователь не ответил за 5 минут.' };
                                    entry.status = 'warning';
                                } else if (answer?.__ask_cancelled) {
                                    _dbgAdd('ASK_USER_CANCELLED', { reason: answer.reason });
                                    entry.result = { error: `Ожидание ответа прервано (${answer.reason}).` };
                                    entry.status = 'error';
                                } else {
                                    entry.result = answer;
                                    entry.status = 'done';
                                }
                            }
                        } else {
                            entry.result = res;
                            // Tools report failures via { error } instead of
                            // throwing (search_web provider fallback, guards) —
                            // those must show red, not the green success pill.
                            entry.status = (res && typeof res === 'object' && typeof res.error === 'string' && res.error.trim())
                                ? 'error'
                                : 'done';
                        }
                        // Successful executions were invisible in the debug log —
                        // the interruption diagnosis needs the full per-tool trail.
                        _dbgAdd('TOOL_EXECUTED', { run: run.token, toolName: entry.name, status: entry.status, ms: Math.round(performance.now() - t0) });
                        if (entry.status === 'done') executedToolFingerprints.add(fingerprint);
                    } catch (e) {
                        const { kind, userMessage } = classifyToolError(e);
                        _dbgAdd('TOOL_EXECUTION_FAILED', { toolName: entry.name, kind, error: e.message });
                        entry.result = { error: userMessage, kind };
                        entry.status = 'error';
                    }
                };

                // Everything in parallel except ask_user — its resolver is a DOM
                // singleton that blocks the loop until the human answers; it cannot be parallelized.
                await Promise.all(roundEntries.filter(e => e.name !== 'ask_user').map(execEntry));
                for (const entry of roundEntries.filter(e => e.name === 'ask_user')) {
                    await execEntry(entry);
                }
                _updateLiveUI();

                // Stop pressed while tools are executing: do not start the next
                // round — exit with whatever has been accumulated so far.
                if (state.generationStopped || !genCoord.isCurrent(run)) break;

                if (nativeTools) {
                    const rawCalls = roundRawToolCalls || roundEntries.map((e, i) => ({
                        id: e.callId || `call_${round}_${i}`,
                        type: 'function',
                        function: { name: e.name, arguments: JSON.stringify(e.input) },
                    }));
                    nativeHistory.push({ role: 'assistant', content: roundText || '', tool_calls: rawCalls, _round: round });
                    for (const e of roundEntries) {
                        nativeHistory.push({
                            role: 'tool',
                            tool_call_id: e.callId || `call_${round}_${roundEntries.indexOf(e)}`,
                            content: JSON.stringify(e.result ?? null),
                            _toolName: e.name,
                            _round: round,
                        });
                    }
                    // Compaction (Anthropic clear_tool_uses pattern): results of all
                    // rounds except the last executed one collapse into a placeholder.
                    // The freshest round must stay verbatim — otherwise the model never
                    // sees the results it called the tools for. assistant.tool_calls
                    // untouched: the API requires tool_calls → tool-message pairs.
                    for (const m of nativeHistory) {
                        if (m.role === 'tool' && m._round < round - 1) {
                            m.content = `[${m._toolName}: result removed from context to save tokens]`;
                        }
                    }
                    for (const eh of nativeHistory) {
                        session.messages.push({ id: `tc_hist_${round}_${nativeHistory.indexOf(eh)}`, role: eh.role, content: eh.content, tool_calls: eh.tool_calls, tool_call_id: eh.tool_call_id, timestamp: Date.now(), _tcTemp: true });
                    }
                } else {
                    extraHistory.push({ role: 'assistant', content: stripMemoryBlock(roundText) });
                    const toolResultsText = roundEntries.map(e =>
                        `<tool_result name="${e.name}" status="${e.status}">\n${typeof e.result === 'string' ? e.result : JSON.stringify(e.result, null, 2)}\n</tool_result>`
                    ).join("\n");

                    extraHistory.push({ role: 'user', content: `<tool_results>\n${toolResultsText}\n</tool_results>\n\nCONTINUE your response using these results. Write exactly where you left off.`, _round: round });

                    // Compaction as in the native branch: fresh results are mandatory,
                    // older rounds collapse into a placeholder.
                    for (const eh of extraHistory) {
                        if (eh._round !== undefined && eh._round < round - 1) {
                            eh.content = `[tool results from round ${eh._round + 1} removed from context to save tokens]`;
                        }
                    }

                    for (const eh of extraHistory) {
                        session.messages.push({ id: `tc_hist_${Date.now()}_${extraHistory.indexOf(eh)}_${round}`, role: eh.role, content: eh.content, timestamp: Date.now(), _tcTemp: true });
                    }
                }

                const thinkingText = document.getElementById('scp-thinking-text');
                if (thinkingText) thinkingText.textContent = `Раунд ${round + 2}/${maxRounds + 1}…`;
                const bar = document.getElementById('scp-thinking-bar');
                if (bar) bar.style.display = 'flex';

                isStreaming = false;
                streamAccumText = '';
                const cursor2 = document.createElement('span');
                cursor2.className = 'scp-stream-cursor';

                const tempSession = {
                    ...session,
                    messages: session.messages.filter(m => m.id !== streamMsgId)
                };

                lastRoundPartialText = '';
                // Last round: tell the model the budget is over BEFORE it spends
                // this generation on another tool call (pattern: OpenCode MAX_STEPS_PROMPT).
                const lastRoundNote = round === maxRounds - 1
                    ? '(system note: that was your last tool round — the tool budget is now exhausted. Write your complete final answer to the user now. Do not output any more tool_call blocks.)'
                    : null;
                let nextResult = await callGenerate(tempSession, settings, lastRoundNote, (t, r) => {
                    if (t) lastRoundPartialText = t;
                    _updateLiveUI(t, r);
                    if (streamContentEl) streamContentEl.appendChild(cursor2);
                }, nativeTools);

                // Empty continuation (no text, no new calls) — a typical stall after a
                // trivial tool result (e.g. an empty lorebook): the model silently stops
                // and the final text is a bare tool_call block. Give the model one chance
                // to continue with an explicit nudge.
                if (nextResult !== null
                    && !String(nextResult.text || '').trim()
                    && !(nextResult.toolCalls || []).length
                    && !emptyContinuationRetried) {
                    emptyContinuationRetried = true;
                    _dbgAdd('GEN_ROUND_EMPTY_RETRY', { round: round + 2 });
                    const retry = await callGenerate(tempSession, settings,
                        '(system note: your previous reply was empty. You MUST now write the actual answer to the user, using the tool results above. Do not call the same tool again.)',
                        (t, r) => {
                            _updateLiveUI(t, r);
                            if (streamContentEl) streamContentEl.appendChild(cursor2);
                        }, nativeTools);
                    if (retry !== null) {
                        nextResult.text = retry.text;
                        nextResult.reasoning = nextResult.reasoning || retry.reasoning;
                        nextResult.toolCalls = retry.toolCalls;
                        nextResult.rawToolCalls = retry.rawToolCalls;
                    }
                }

                session.messages = session.messages.filter(m => !m._tcTemp);
                cursor2.remove();

                _dbgAdd('GEN_TOOL_ROUND', {
                    round: round + 2,
                    textLen: (nextResult?.text || '').length,
                    toolCalls: (nextResult?.toolCalls || parseToolCallsFromText(nextResult?.text || '')).map(t => t.name),
                    empty: nextResult !== null && !String(nextResult?.text || '').trim(),
                });

                if (nextResult === null) {
                    // Round stream failure: phased recovery (OpenCode session-runner
                    // pattern). Nothing streamed — retry as-is; something streamed —
                    // keep the partial text and continue from the break point.
                    // The retry does not consume toolsMaxRounds.
                    const plan = planStreamRecovery({
                        resultNull: true,
                        partialLen: lastRoundPartialText.trim().length,
                        retriesLeft: streamRetriesLeft,
                        stopped: state.generationStopped,
                        isCurrent: genCoord.isCurrent(run),
                    });
                    if (plan === 'transparent') {
                        streamRetriesLeft--;
                        _dbgAdd('GEN_STREAM_RETRY', { phase: 'transparent', round: round + 2 });
                        await new Promise(r => setTimeout(r, 1000));
                        nextResult = await callGenerate(tempSession, settings, lastRoundNote, (t, r) => {
                            if (t) lastRoundPartialText = t;
                            _updateLiveUI(t, r);
                        }, nativeTools);
                    } else if (plan === 'continue') {
                        streamRetriesLeft--;
                        _dbgAdd('GEN_STREAM_RETRY', { phase: 'continue', round: round + 2 });
                        accumulatedText += '\n\n' + lastRoundPartialText.trim();
                        lastRoundPartialText = '';
                        await new Promise(r => setTimeout(r, 1000));
                        nextResult = await callGenerate(tempSession, settings,
                            '(system note: your previous reply was cut off mid-sentence by a connection failure. Continue seamlessly from exactly where it stopped. Do not repeat what was already written.)',
                            (t, r) => { _updateLiveUI(t, r); }, nativeTools);
                        if (nextResult === null || !String(nextResult.text || '').trim()) {
                            accumulatedText += '\n\n_⚠ Ответ оборван из-за сбоя соединения._';
                            nextResult = null;
                        }
                    }
                }
                if (nextResult === null) {
                    // Stop mid-round: keep the streamed round piece, otherwise it
                    // would be visible on screen yet lost from the saved text.
                    if (lastRoundPartialText.trim()) accumulatedText += '\n\n' + lastRoundPartialText;
                    result = { text: accumulatedText, reasoning: accumulatedReasoning };
                    break;
                }

                roundText = nextResult.text || '';
                roundReasoning = nextResult.reasoning || null;
                roundToolCalls = nextResult.toolCalls || null;
                roundRawToolCalls = nextResult.rawToolCalls || null;

                accumulatedText += '\n\n' + roundText;
                if (roundReasoning) {
                    accumulatedReasoning = accumulatedReasoning ? accumulatedReasoning + '\n\n' + roundReasoning : roundReasoning;
                }

                result = { text: accumulatedText, reasoning: accumulatedReasoning };
            }

            // Rounds exhausted (or the model keeps stalling) with still no text:
            // one final pass WITHOUT tools. Tool results are injected manually —
            // the _tcTemp history messages are already cleaned, and without them
            // the model could not answer on the merits.
            if (result !== null && state.activeToolCalls.length
                && !stripToolCallsFromText(result.text || '').trim()
                && !state.generationStopped && genCoord.isCurrent(run)) {
                _dbgAdd('GEN_FINAL_ANSWER_RETRY', {});
                const resultsText = roundEntries.map(e =>
                    `<tool_result name="${e.name}" status="${e.status}">\n${typeof e.result === 'string' ? e.result : JSON.stringify(e.result, null, 2)}\n</tool_result>`
                ).join('\n');
                const finalSession = { ...session, messages: session.messages.filter(m => m.id !== streamMsgId) };
                const retry = await callGenerate(finalSession, settings,
                    `<tool_results>\n${resultsText}\n</tool_results>\n\n(system note: your tool budget is exhausted. Using the tool results above, write your final answer to the user now. Do not attempt to call any more tools.)`,
                    (t, r) => _updateLiveUI(t, r), false, { noTools: true });
                const retryText = retry ? stripToolCallsFromText(retry.text || '').trim() : '';
                if (retryText) {
                    accumulatedText += '\n\n' + retryText;
                    if (retry.reasoning) {
                        accumulatedReasoning = accumulatedReasoning ? accumulatedReasoning + '\n\n' + retry.reasoning : retry.reasoning;
                    }
                    result = { text: accumulatedText, reasoning: accumulatedReasoning };
                }
            }
        }

        // Guard against a "silent" completion: the tools ran but the model never
        // wrote any text — the message must not render empty.
        if (result !== null && state.activeToolCalls.length && !stripToolCallsFromText(result.text || '').trim()) {
            _dbgAdd('GEN_EMPTY_FINAL_TEXT', { toolCalls: state.activeToolCalls.map(t => t.name) });
            result.text = (result.text || '') + '\n\n_Модель завершила ответ, не написав текст после вызова инструментов. Попробуйте переспросить или повторить запрос._';
        }

        if (result === null) {
            failReasoningPill('ОБРЫВ');
            // All callGenerate retries exhausted without any throw: the reply died
            // quietly. Without this event the path left no trace in the debug log
            // at all — the message got marked and that was it.
            _dbgAdd('GEN_INTERRUPTED', {
                run: run.token,
                path: 'generate',
                stopped: state.generationStopped,
                partialChars: streamAccumText?.length || 0,
                durationMs: Date.now() - genStartTs,
            });
            if (streamMsgId && isStreaming && streamAccumText) {
                const msg = session.messages.find(m => m.id === streamMsgId);
                // Failure (not Stop — that exits earlier): honestly mark the partial text.
                const orphanPartial = !state.generationStopped
                    ? streamAccumText + '\n\n_⚠ Ответ оборван из-за сбоя соединения._'
                    : streamAccumText;
                if (msg) { msg.content = orphanPartial; msg.reasoning = streamAccumReasoning || null; saveSessionsToMetadata(); }
                if (streamContentEl) { streamContentEl.innerHTML = renderMarkdown(orphanPartial); postProcessHTMLBlocks(streamContentEl); }
            } else if (streamMsgId) {
                const idx = session.messages.findIndex(m => m.id === streamMsgId);
                if (idx >= 0 && !session.messages[idx].content) {
                    session.messages.splice(idx, 1);
                    streamMsgEl?.remove();
                    updateMsgCount(session);
                }
            }
            return;
        }

        const { text: rawFullText, reasoning: fullReasoning, isMaxTokens } = result;
        // Parity with runContinue: a provider-side length cut must not look like a
        // normal end — without the toast a truncated reply reads as a complete one.
        if (isMaxTokens) {
            toastr.warning('Генерация остановлена: достигнут лимит максимальных токенов ответа.', EXT_DISPLAY, { timeOut: 10000 });
        }
        // Success with unfinished thinking (reasoning-only 'empty success'):
        // the reply effectively failed, the pill must not say done/running.
        // With text present the thinking effectively completed — flip the pill
        // (it may still show 'running': the final flush can have been canceled
        // by cleanupCursor, and rounds 2+ never touch it).
        if (!String(rawFullText || '').trim()) failReasoningPill('ОБРЫВ');
        else finalizeReasoningPill();
        const rawNormalized = normalizeCharNamesInBlock(rawFullText); 
        processMemoryUpdates(rawNormalized, streamMsgId);
        const fullText = stripMemoryBlock(rawNormalized);

        if (streamMsgId) {
            const msg = session.messages.find(m => m.id === streamMsgId);
            if (msg) {
                msg.content = fullText;
                msg.reasoning = fullReasoning || null;
                msg.toolCalls = state.activeToolCalls.length ? JSON.parse(JSON.stringify(state.activeToolCalls)) : undefined;
                msg.genStamp = getGenStamp(settings) || undefined;
                const metaEl = streamMsgEl?.querySelector('.scp-msg-meta');
                if (metaEl && msg.genStamp) metaEl.textContent = `${metaEl.textContent.split(' · ')[0]} · ${msg.genStamp}`;
            }
            saveSessionsToMetadata();

            if (msg && streamMsgEl) {
                _renderMsgBodyContent(streamMsgEl, msg);
            }

            if (msg) {
                msg.swipes = [{ content: fullText, reasoning: fullReasoning || null }];
                msg.swipeIndex = 0;
                saveSessionsToMetadata();
            }
        } else {
            const newMsg = addMessage(session, 'assistant', fullText, { reasoning: fullReasoning || null, toolCalls: state.activeToolCalls.length ? JSON.parse(JSON.stringify(state.activeToolCalls)) : undefined });
            newMsg.genStamp = getGenStamp(settings) || undefined;
            newMsg.swipes = [{ content: fullText, reasoning: fullReasoning || null }];
            newMsg.swipeIndex = 0;
            saveSessionsToMetadata();
            appendMsgEl(newMsg);
        }

        _refreshSwipeBars(session);
        state.activeToolCalls = [];

        if (tokensIn > 0) recordStat(SM.tokIn, tokensIn);
        const tokensOut = await estimateTokens(fullText);
        if (tokensOut > 0) recordStat(SM.tokOut, tokensOut);

        playCompletionSound();
        _dbgAdd('GEN_DONE', {
            run: run.token,
            chars: fullText?.length || 0,
            hasReasoning: !!fullReasoning,
            tokensOut,
            durationMs: Date.now() - genStartTs,
            finishReason: getLastHttpTail()?.finishReason ?? null,
        });

    } catch (err) {
        cleanupCursor();
        // Error path must drop the empty stream placeholder the same way the
        // result===null path does — otherwise an assistant message with
        // content:'' persists into the bucket on the next save.
        if (streamMsgId) {
            const idx = session.messages.findIndex(m => m.id === streamMsgId);
            // On a connection drop (foreign AbortError) the partial reply is kept as
            // a message — parity with Stop and the watchdog, so the streamed text
            // does not vanish together with the placeholder.
            if (idx >= 0 && !session.messages[idx].content && streamAccumText) {
                session.messages[idx].content = streamAccumText;
                session.messages[idx].reasoning = streamAccumReasoning || null;
                saveSessionsToMetadata();
                if (streamContentEl) {
                    streamContentEl.innerHTML = renderMarkdown(streamAccumText);
                    postProcessHTMLBlocks(streamContentEl);
                }
            }
            // A throw in tool round >=2 leaves streamAccumText empty (it resets
            // each round), so the splice below would also drop the completed
            // rounds' text and their tool results — same contract as Stop.
            const salvageText = streamAccumText
                || (lastRoundPartialText ? accumulatedText + '\n\n' + lastRoundPartialText : accumulatedText);
            if (idx >= 0 && !session.messages[idx].content && salvageText) {
                session.messages[idx].content = salvageText;
                session.messages[idx].reasoning = accumulatedReasoning || null;
                saveSessionsToMetadata();
                if (streamContentEl) {
                    streamContentEl.innerHTML = renderMarkdown(salvageText);
                    postProcessHTMLBlocks(streamContentEl);
                }
            }
            if (idx >= 0 && !session.messages[idx].content) {
                session.messages.splice(idx, 1);
                streamMsgEl?.remove();
            }
        }
        if (!err?._stalled && (state.abortController?.signal?.aborted || state.generationStopped || err?.message === 'userStopped')) {
            failReasoningPill('ОСТАНОВЛЕНО');
            if (genCoord.isCurrent(run)) {
                state.generating = false;
                setGeneratingState(false);
            }
            return;
        }

        const inputEl = document.getElementById('scp-input');
        if (inputEl && inputEl.value.trim() === '' && userText) {
            inputEl.value = userText;
        }

        _dbgAdd('GEN_ERROR', { run: run.token, msg: err?.message || String(err), stack: err?.stack, round: genToolRound, accumulatedChars: accumulatedText.length });
        console.error(`[${EXT_DISPLAY}] Generation failed:`, err);

        failReasoningPill('ОБРЫВ');
        showGenerationError(err);
    } finally {
        // Failure/stop mid tool-round: temp tool messages are purged from the live
        // session — they never hit disk anyway (_stripTempMessages), but in memory
        // they survived the error and rendered as ordinary messages.
        if (session.messages?.some(m => m._tcTemp)) session.messages = session.messages.filter(m => !m._tcTemp);
        // Stale tool chips after Stop/error: success clears them, error paths
        // did not — guarded so a zombie run's finally never wipes a newer run's.
        if (genCoord.isCurrent(run)) state.activeToolCalls = [];
        // A zombie generation (after a chat switch) must not touch the new generation's flags.
        if (genCoord.endRun(run)) {
            state.generating = false;
            setGeneratingState(false);
        }
    }
}

export function _joinContinuation(existing, continuation) {
    if (!continuation) return existing;
    const trimmed = existing.trimEnd();
    const needsSpace = /[\w.,!?;:'")\]}>]$/.test(trimmed);
    return trimmed + (needsSpace ? ' ' : '') + continuation;
}

export async function runContinue(session, targetMsgId) {
    if (state.generating) return;
    const targetMsg = session.messages.find(m => m.id === targetMsgId);
    if (!targetMsg || targetMsg.role !== 'assistant') return;

    const run = genCoord.beginRun();
    state.lastGenRunToken = run.token;
    state.generating = true;
    state.generationStopped = false;
    state.activeToolCalls = [];
    let settings;
    try {
        settings = getEffectiveSettings();
        setGeneratingState(true);
    } catch (e) {
        genCoord.endRun(run);
        state.generating = false;
        throw e;
    }

    const CONTINUE_PROMPT = 'Continue your response exactly from where you left off. Do not repeat any previously written text.';

    let streamContentEl = null;
    let cursorEl = null;
    let isStreaming = false;
    let streamAccumContinuation = '';
    const originalContent = targetMsg.content;
    // RAF throttle (see runGenerate for the rationale).
    let _contRafScheduled = false;
    let _contPendingText = null;
    let streamRenderer = null;

    const targetEl = document.querySelector(`.scp-msg[data-id="${targetMsgId}"]`);
    if (targetEl) streamContentEl = targetEl.querySelector('.scp-msg-content');

    const cleanupCursor = () => {
        // Same as runGenerate: reset pending RAF on cleanup.
        _contRafScheduled = false;
        _contPendingText = null;
        if (streamRenderer) { streamRenderer.destroy(); streamRenderer = null; }
        if (cursorEl && cursorEl.parentNode) cursorEl.remove();
        cursorEl = null;
    };

    const _contFlush = (text) => {
        if (!cursorEl) {
            cursorEl = document.createElement('span');
            cursorEl.className = 'scp-stream-cursor';
            const bar = document.getElementById('scp-thinking-bar');
            if (bar) bar.style.display = 'flex';
        }
        if (!streamRenderer && streamContentEl) {
            streamRenderer = createStreamRenderer({ el: streamContentEl, preprocessed: true, onScroll: () => smartScrollToBottom() });
            streamRenderer.setCursor(cursorEl);
        }
        const combined = _joinContinuation(originalContent, text);
        let tcIndex = 0;
        let procText = /```memory-update/i.test(combined) ? stripMemoryBlock(combined) : combined;
        let resC = { text: procText, nextIndex: 0 };
        if (/```tool_call/i.test(procText)) {
            resC = extractToolCallPlaceholders(procText, tcIndex);
            procText = resC.text;
            tcIndex = resC.nextIndex;
        }

        const { content: disp } = getDisplayContent(procText, settings);
        if (streamRenderer) {
            streamRenderer.push(disp);

            if (resC.nextIndex > 0) {
                const liveTCs = parseToolCallsFromText(combined);
                const displayed = liveTCs.map((tc, i) => targetMsg.toolCalls?.[i] || {
                    id: `live_${i}`, name: tc.name, input: tc.input, status: 'done', result: undefined
                });
                postProcessToolCalls(targetEl, displayed);
            }
        }
        smartScrollToBottom();
    };

    const onChunk = (text) => {
        isStreaming = true;
        streamAccumContinuation = text;
        _contPendingText = text;
        if (!_contRafScheduled && streamContentEl) {
            _contRafScheduled = true;
            const schedule = (typeof requestAnimationFrame === 'function')
                ? requestAnimationFrame
                : (cb) => setTimeout(cb, 16);
            schedule(() => {
                _contRafScheduled = false;
                const t = _contPendingText;
                if (t == null) return;
                _contPendingText = null;
                _contFlush(t);
            });
        }
    };

    const _applyFinalContinuation = (fullCombined) => {
        const { content: disp } = getDisplayContent(fullCombined, settings);
        if (streamContentEl) { streamContentEl.innerHTML = renderMarkdown(disp); postProcessHTMLBlocks(streamContentEl); }
        _renderMsgBodyContent(targetEl, targetMsg);
    };

    try {
        // Continuation runs without the tools loop: tools are not advertised in the
        // prompt, otherwise the model tries to call them and gets cut by GEN_TOOL_CALL_CUT mid-text.
        const fullMessages = await assembleMessages(session, settings, CONTINUE_PROMPT, null, { noTools: true });
        const fullPromptText = fullMessages.map(m => typeof m.content === 'string' ? m.content
            : (Array.isArray(m.content) ? m.content.filter(p => p.type === 'text').map(p => p.text).join('\n') : '')).join('\n');
        
        const tokensIn = await estimateTokens(fullPromptText);

        const genStartTs = Date.now();
        _dbgAdd('CONTINUE_START', {
            run: run.token,
            path: 'continue',
            targetMsgId,
            src: settings.connectionSource,
            model: resolveModelName(settings),
            promptSig: fnv1a32(fullPromptText),
            maxTokens: settings.maxTokens,
            streaming: settings.forceStreaming,
            ctxDepth: settings.contextDepth,
            tokensIn
        });

        const result = await callGenerate(session, settings, CONTINUE_PROMPT, onChunk);
        cleanupCursor();

        if (result === null) {
            if (isStreaming && streamAccumContinuation) {
                const combined = _joinContinuation(originalContent, streamAccumContinuation);
                targetMsg.content = combined;
                if (targetMsg.swipes && targetMsg.swipeIndex !== undefined) {
                    targetMsg.swipes[targetMsg.swipeIndex] = { content: combined, reasoning: targetMsg.reasoning || null };
                }
                saveSessionsToMetadata();
                _applyFinalContinuation(combined);
            }
            return;
        }

        const { text: rawContinuation, isMaxTokens } = result;
        processMemoryUpdates(rawContinuation, targetMsgId);
        const continuation = stripMemoryBlock(rawContinuation);
        const combined = _joinContinuation(originalContent, continuation);

        if (isMaxTokens) {
            toastr.warning('Генерация остановлена: достигнут лимит максимальных токенов ответа.', EXT_DISPLAY, { timeOut: 10000 });
        }
        // Empty continuation (reasoning without text — the provider's "empty success"):
        // without a warning the user sees a click into the void. A joined single
        // glue space does not count.
        if (!continuation.trim() && combined.trimEnd().length <= originalContent.trimEnd().length + 1) {
            toastr.warning('⚠ ИИ не вернул продолжение (пустой ответ). Попробуйте ещё раз.', EXT_DISPLAY, { timeOut: 10000 });
        }

        targetMsg.content = combined;

        if (targetMsg.swipes && targetMsg.swipeIndex !== undefined) {
            targetMsg.swipes[targetMsg.swipeIndex] = { content: combined, reasoning: targetMsg.reasoning || null };
        }
        saveSessionsToMetadata();
        _applyFinalContinuation(combined);

        if (tokensIn > 0) recordStat(SM.tokIn, tokensIn);
        
        const tokensOut = await estimateTokens(continuation);
        if (tokensOut > 0) recordStat(SM.tokOut, tokensOut);

        updateMsgCount(session);
        playCompletionSound();
        _dbgAdd('CONTINUE_DONE', { run: run.token, chars: continuation?.length || 0, tokensOut, durationMs: Date.now() - genStartTs });

    } catch (err) {
        cleanupCursor();
        if (!err?._stalled && (state.abortController?.signal?.aborted || state.generationStopped || err?.message === 'userStopped')) {
            if (genCoord.isCurrent(run)) {
                state.generating = false;
                setGeneratingState(false);
            }
            return;
        }
        _dbgAdd('GEN_ERROR', { run: run.token, path: 'continue', msg: err?.message || String(err), stack: err?.stack });
        console.error(`[${EXT_DISPLAY}] Continuation failed:`, err);

        showGenerationError(err);
    } finally {
        if (genCoord.endRun(run)) {
            state.generating = false;
            setGeneratingState(false);
        }
    }
}