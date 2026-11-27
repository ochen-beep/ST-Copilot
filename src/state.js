export const state = {
    generating: false,
    copilotActive: false,
    configDirty: false,
    themeDirty: false,
    activeToolCalls: [],
    searchQuery: '',
    searchMatches: [],
    searchIdx: -1,
    searchOpen: false,
    searchWholeWord: false,
    pendingAttachments: [],
    lbActiveBook: null,
    lbSearchQuery: '',
    lbEntryDetailEntry: null,
    lbEntryDetailBook: null,
    lastChatLen: -1,
    userScrolledUp: false,
    savedScrollTop: 0,
    abortController: null,
    // Last real request bodies (after ST substitutions), secrets redacted.
    // Inspector ("Sent") only; capped at 5, never persisted.
    requestLog: [],
    // Stop flag that outlives abortController: the controller is nulled after
    // every callGenerate, so Stop between tool rounds used to get lost without it.
    generationStopped: false,
    // Token of the live generation run (genCoord.beginRun). The fetch-patch SSE
    // observer stamps GEN_HTTP_TAIL with it: the observer fires outside the run's
    // scope, so it cannot receive the token as a parameter.
    lastGenRunToken: null,
    htmlBlockCounter: 0,
    htmlBlockRegistry: new Map(),
    tokenCountCache: new Map(),
    tokenCountPromises: new Map(),

    // buildSystemContent() system prompt cache with dirty-flag invalidation.
    // buildSystemContent actually rebuilds async lorebook context (a WI fetch per
    // active book) and a typical single generation calls it at least twice
    // (assembleMessages for fullPromptText and the actual send). The Promise is
    // cached so that:
    //   - between invalidations the rebuild runs exactly once per epoch;
    //   - concurrent calls do 1 async job instead of N.
    //   _systemPromptCache        : Promise<string> | null
    //   _systemPromptSig          : 8-char hex signature of relevant inputs (light
    //                                guard against a forgotten invalidate; see
    //                                _computeSystemPromptSignature in api.js).
    //   _systemPromptDirty        : true → the next call definitely rebuilds the prompt.
    //   _systemPromptEpoch        : grows monotonically on each invalidation (debug/metrics).
    systemPromptCache: null,
    systemPromptSig: null,
    systemPromptDirty: true,
    systemPromptEpoch: 0,

    // Message/progress of the last invalidation (for _dbgAdd in the invalidate wrapper).
    systemPromptInvalidateReason: 'init'
};

/**
 * Sets the system prompt cache dirty flag and drops the cached Promise.
 * Called point-wise from every place that changes any input shaping the system
 * prompt: settings, memories, active lorebooks, chat/character, session pick,
 * bucket load/recovery. Safe to call repeatedly; _epoch age grows each call.
 *
 * @param {string} [reason] — short description of the invalidation source (for _dbgAdd).
 */
export function invalidateSystemPromptCache(reason = 'unspec') {
    state.systemPromptDirty = true;
    state.systemPromptEpoch = (state.systemPromptEpoch + 1) >>> 0;
    state.systemPromptCache = null;
    state.systemPromptSig = null;
    state.systemPromptInvalidateReason = String(reason);
}

/**
 * Pure decision function for applying the system prompt cache.
 * Exported separately so the logic can be unit-tested without pulling in the
 * ST context or triggering a prompt rebuild.
 *
 * @param {object} st        — state object (with _systemPromptCache/_systemPromptSig/_systemPromptDirty)
 * @param {string} curSig    — signature of the current inputs, computed before the cache call
 * @returns {{useCache: boolean, reason: string}}
 */
export function decideSystemPromptCache(st, curSig) {
    if (st.systemPromptDirty) return { useCache: false, reason: 'dirty-flag' };
    if (!st.systemPromptCache) return { useCache: false, reason: 'cache-empty' };
    if (st.systemPromptSig !== curSig) return { useCache: false, reason: 'sig-mismatch' };
    return { useCache: true, reason: 'hit' };
}

export const DBG_STATE = {
    log: [],
    MAX: 3000,
    sessionStart: new Date().toISOString(),
    snapshot: null,
    diffTid: null
};

export const DBG_SKIP = new Set([
    'customTheme','savedThemes','sessions','starredMessages',
    'stats','quickPromptSets','customSounds','completionSoundData',
    'quickPrompts','profiles','promptPresets','altGreetingIndices',
    'memories',
    // Secrets: the debug dump leaves the machine (shared bug reports), the
    // key must never travel with it.
    'customKey',
]);