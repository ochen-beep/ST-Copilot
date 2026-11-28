import { EXT_DISPLAY } from '../constants.js';
import { DBG_STATE, DBG_SKIP, state } from '../state.js';
import { getSettings, getCurrentSession, hasSessionOverrides } from '../session.js';
import { extVersion } from '../version.js';
import { dumpEventLog, recordEvent } from './util-eventlog.js';

let _lastDiffTs = 0;

// Fairness quota for the in-memory ring: a single noisy family must never
// evict the rest (the 2026-11-15 TEXT_REPLACE flood class). Aggregation at
// emit sites helps, but bulk operations (lorebook apply, memory clear) can
// still burst — so the ring itself drops the oldest same-type entry.
const DBG_TYPE_QUOTA = 50;

// Settings keys that toggle on every window open/close or drag: zero
// diagnostics value, filtered out of SETTINGS_CHANGED diffs.
const DBG_CHANGES_SKIP = new Set([
    'windowVisible', 'minimized', 'windowX', 'windowY', 'windowW', 'windowH',
    'iconX', 'iconY', 'opacity', 'ghostModeOpacity',
]);

export function _dbgStrip(s) {
    const r = {};
    for (const [k, v] of Object.entries(s)) { if (!DBG_SKIP.has(k)) r[k] = v; }
    return r;
}

export function _dbgAdd(type, payload) {
    const ts = Date.now();
    DBG_STATE.log.push({ ts, type, payload });
    let typeCount = 0;
    let oldestIdx = -1;
    for (let i = 0; i < DBG_STATE.log.length; i++) {
        if (DBG_STATE.log[i].type === type) {
            typeCount++;
            if (oldestIdx === -1) oldestIdx = i;
        }
    }
    if (typeCount > DBG_TYPE_QUOTA && oldestIdx !== -1) DBG_STATE.log.splice(oldestIdx, 1);
    if (DBG_STATE.log.length > DBG_STATE.MAX) DBG_STATE.log.splice(0, DBG_STATE.log.length - DBG_STATE.MAX);
    recordEvent(type, payload, ts);
}

export function _dbgSnapshotSettings() {
    try {
        const s = _dbgStrip(getSettings());
        DBG_STATE.snapshot = JSON.parse(JSON.stringify(s));
        _dbgAdd('SETTINGS_SNAPSHOT', s);
    } catch(_) {}
}

export function _dbgDiffSettings() {
    if (!DBG_STATE.snapshot) return;
    // Throttle: saveSettings() runs up to several times per generation; a full
    // stringify of every key per call is wasted work. Changes within the throttle
    // window are not lost: the snapshot only updates here.
    const now = Date.now();
    if (now - _lastDiffTs < 1000) return;
    _lastDiffTs = now;
    try {
        const cur = _dbgStrip(getSettings());
        const diff = {};
        const keys = new Set([...Object.keys(cur), ...Object.keys(DBG_STATE.snapshot)]);
        for (const k of keys) {
            if (DBG_CHANGES_SKIP.has(k)) continue;
            if (JSON.stringify(cur[k]) !== JSON.stringify(DBG_STATE.snapshot[k])) {
                diff[k] = { prev: DBG_STATE.snapshot[k], now: cur[k] };
            }
        }
        if (Object.keys(diff).length) {
            _dbgAdd('SETTINGS_CHANGED', diff);
            DBG_STATE.snapshot = JSON.parse(JSON.stringify(cur));
        }
    } catch(_) {}
}

export function _dbgSetupGlobalErrorHandlers() {
    const origErr = console.error;
    console.error = function(...a) {
        origErr.apply(console, a);
        try {
            _dbgAdd('CONSOLE_ERROR', a.map(x =>
                x instanceof Error ? (x.stack || x.message) :
                (typeof x === 'object' ? JSON.stringify(x) : String(x))
            ).join(' '));
        } catch(_) {}
    };
    window.addEventListener('error', e => {
        _dbgAdd('WINDOW_ERROR', { msg: e.message, src: e.filename, line: e.lineno, col: e.colno, stack: e.error?.stack });
    });
    window.addEventListener('unhandledrejection', e => {
        _dbgAdd('UNHANDLED_REJECTION', { msg: String(e.reason), stack: e.reason?.stack });
    });

    if (typeof toastr !== 'undefined') {
        // Own popups only (title === EXT_DISPLAY): the hook wraps global toastr,
        // and foreign extensions' popups (DS Comments etc.) fired every reload —
        // environment noise, not this extension's signal.
        const origToastrError = toastr.error;
        toastr.error = function(message, title, options) {
            try { if (title === EXT_DISPLAY) _dbgAdd('UI_ERROR_POPUP', { title, message: String(message) }); } catch(_) {}
            return origToastrError.apply(toastr, [message, title, options]);
        };

        const origToastrWarning = toastr.warning;
        toastr.warning = function(message, title, options) {
            try { if (title === EXT_DISPLAY) _dbgAdd('UI_WARNING_POPUP', { title, message: String(message) }); } catch(_) {}
            return origToastrWarning.apply(toastr, [message, title, options]);
        };
    }
}

// Dump-side request-log redaction: bodies were secret-redacted at capture time,
// but message/prompt content is RP data — collapse it to sizes so the dump can
// be shared in issue reports without leaking the roleplay. Field whitelist, not
// a blacklist: unknown body fields stay out of the dump.
function _redactRequestLogDump(log) {
    try {
        return (log || []).map(e => {
            const b = e.body || {};
            const out = {
                ts: e.ts,
                url: e.url,
                status: e.status,
                contentType: e.contentType,
                reqId: e.reqId,
                model: b.model,
                max_tokens: b.max_tokens,
                stream: b.stream,
            };
            if (Array.isArray(b.messages)) {
                out.messages = b.messages.map(m => ({
                    role: m?.role,
                    chars: typeof m?.content === 'string' ? m.content.length
                        : (m?.content == null ? 0 : JSON.stringify(m.content).length),
                }));
            }
            if (typeof b.prompt === 'string') out.promptChars = b.prompt.length;
            return out;
        });
    } catch (_) { return null; }
}

export function dbgDownload() {
    const ctx = SillyTavern.getContext();
    
    let activeId = ctx.extensionSettings?.connectionManager?.selectedProfile;
    if (!activeId) {
        const domSelect = document.getElementById('connection_profiles');
        if (domSelect && domSelect.value) {
            activeId = domSelect.value;
        }
    }

    let profiles = [];
    if (ctx.ConnectionManagerRequestService && typeof ctx.ConnectionManagerRequestService.getSupportedProfiles === 'function') {
        profiles = ctx.ConnectionManagerRequestService.getSupportedProfiles();
    } else {
        profiles = ctx.extensionSettings?.connectionManager?.profiles || [];
    }

    let activeProfileName = 'default';
    let activeProfileData = null;
    if (activeId && activeId !== 'default' && activeId !== 'gui') {
        const found = profiles.find(p => p.id === activeId);
        activeProfileName = found ? found.name : activeId;
        if (found) {
            activeProfileData = JSON.parse(JSON.stringify(found));
            if (activeProfileData['secret-id']) activeProfileData['secret-id'] = '***REDACTED***';
        }
    }

    let sessionMsgs = 0;
    try { sessionMsgs = getCurrentSession()?.messages?.length || 0; } catch(_) {}

    const disabledExts = ctx.extensionSettings?.disabledExtensions || [];
    const allExts = Object.keys(ctx.extensionSettings || {}).filter(k => k !== 'disabledExtensions' && typeof ctx.extensionSettings[k] === 'object');
    const enabledExtensions = allExts.filter(ext => !disabledExts.includes(ext));

    // The generation used the COPILOT connection profile (settings.connectionProfileId),
    // which differs from the active ST profile above — dump its config too, otherwise
    // the connection a failed request actually went through is missing from the dump.
    let copilotProfileData = null;
    try {
        const copilotSettings = getSettings();
        if (copilotSettings.connectionSource === 'profile' && copilotSettings.connectionProfileId) {
            const found = profiles.find(p =>
                p.id === copilotSettings.connectionProfileId || p.name === copilotSettings.connectionProfileId
            );
            if (found) {
                copilotProfileData = JSON.parse(JSON.stringify(found));
                if (copilotProfileData['secret-id']) copilotProfileData['secret-id'] = '***REDACTED***';
            }
        }
    } catch (_) {}

    let lastApiError = null;
    try {
        const e = window.last_api_error;
        if (e) lastApiError = typeof e === 'object' ? JSON.stringify(e).slice(0, 2000) : String(e).slice(0, 2000);
    } catch (_) {}

    const stEnv = {
        stVersion: document.getElementById('st_version')?.textContent?.trim() || document.querySelector('.drawer-version')?.textContent?.trim() || window.system_version || 'unknown',
        userAgent: navigator.userAgent,
        mainApi: ctx.api_server || document.getElementById('main_api')?.value || 'unknown',
        stMaxContext: ctx.chatCompletionSettings?.openai_max_context || ctx.textCompletionSettings?.max_context || window.token_max || 'unknown',
        stStreamingEnabled: ctx.textCompletionSettings?.streaming || ctx.chatCompletionSettings?.stream_openai || false,
        enabledExtensions: enabledExtensions,
        characterId: ctx.characterId,
        chatId: ctx.chatId,
        stChatLength: ctx.chat?.length || 0,
        copilotSessionMsgs: sessionMsgs,
        hasActiveSessionOverrides: hasSessionOverrides(),
        activeConnectionProfile: activeProfileName,
        activeConnectionProfileData: activeProfileData,
        copilotConnectionProfileData: copilotProfileData,
        lastApiError,
        requestLog: _redactRequestLogDump(state.requestLog),
        connectionProfiles: profiles.map(p => ({
            id: p.id,
            name: p.name,
            type: p.type || p.api || 'unknown',
        }))
    };

    const lines = [
        '=== ST-Copilot Debug Log ===',
        `Version: ${extVersion} | Session Start: ${DBG_STATE.sessionStart} | Downloaded: ${new Date().toISOString()}`,
        `Entries: ${DBG_STATE.log.length} / ${DBG_STATE.MAX} max`,
        '='.repeat(70),
        '=== SillyTavern Global Environment ===',
        JSON.stringify(stEnv, null, 2),
        '='.repeat(70),
        '=== Event Log (persisted, crosses F5) ===',
        dumpEventLog(),
        '='.repeat(70), ''
    ];
    for (const e of DBG_STATE.log) {
        const d = new Date(e.ts);
        const t = `${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}:${String(d.getSeconds()).padStart(2,'0')}.${String(d.getMilliseconds()).padStart(3,'0')}`;
        lines.push(`[${t}] ── ${e.type}`);
        lines.push(typeof e.payload === 'string' ? e.payload : JSON.stringify(e.payload, null, 2));
        lines.push('');
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `st-copilot-debug-${Date.now()}.txt`;
    a.click();
    URL.revokeObjectURL(url);
    toastr.success('Журнал отладки скачан.', EXT_DISPLAY);
}