// isMaxTokens must be live on every transport: the custom branch reads
// finish_reason from parsed SSE chunks / the JSON body, the profile streaming
// branch falls back to the SSE observer tail (see api.js finishReason sites).
// The prompt-build chain is mocked — the custom branch never consults it.
import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/api/prompt-builder.js', async (importOriginal) => {
    const mod = await importOriginal();
    return { ...mod, assembleMessages: async () => [{ role: 'user', content: 'hi' }] };
});

import { callGenerate } from '../src/api.js';

function sseResponse(events) {
    const body = events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
    return new Response(body, { status: 200 });
}

const baseSettings = {
    connectionSource: 'custom',
    customUrl: 'http://localhost:9999/v1',
    customModel: 'test-model',
    toolsEnabled: false,
    toolsProtocol: 'text',
    toolsGenRetryMax: 0,
};

const session = { messages: [{ role: 'user', content: 'hi' }] };

describe('callGenerate isMaxTokens (custom branch)', () => {
    it('streaming finish_reason=length → isMaxTokens true', async () => {
        const orig = globalThis.fetch;
        globalThis.fetch = async () => sseResponse([
            { choices: [{ delta: { content: 'partial answer' } }] },
            { choices: [{ delta: {}, finish_reason: 'length' }] },
        ]);
        try {
            const result = await callGenerate(session, { ...baseSettings, forceStreaming: 'on' }, null, null);
            expect(result.isMaxTokens).toBe(true);
        } finally { globalThis.fetch = orig; }
    });

    it('streaming finish_reason=stop → isMaxTokens false', async () => {
        const orig = globalThis.fetch;
        globalThis.fetch = async () => sseResponse([
            { choices: [{ delta: { content: 'full answer' } }] },
            { choices: [{ delta: {}, finish_reason: 'stop' }] },
        ]);
        try {
            const result = await callGenerate(session, { ...baseSettings, forceStreaming: 'on' }, null, null);
            expect(result.isMaxTokens).toBe(false);
        } finally { globalThis.fetch = orig; }
    });

    it('non-stream JSON finish_reason=max_tokens → isMaxTokens true', async () => {
        const orig = globalThis.fetch;
        globalThis.fetch = async () => new Response(
            JSON.stringify({ choices: [{ message: { content: 'done' }, finish_reason: 'max_tokens' }] }),
            { status: 200 });
        try {
            const result = await callGenerate(session, { ...baseSettings, forceStreaming: 'off' }, null, null);
            expect(result.isMaxTokens).toBe(true);
        } finally { globalThis.fetch = orig; }
    });
});
