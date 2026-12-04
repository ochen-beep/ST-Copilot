import { describe, it, expect, beforeEach } from 'vitest';
import { observeSseStream, getLastHttpTail, resetLastHttpTail, _observeGenResponse } from '../src/api/request-inspector.js';
import { DBG_STATE } from '../src/state.js';

// Collects the wrapped stream to its end; returns chunks and the thrown error
// (null when the stream closed cleanly).
async function drain(stream) {
    const reader = stream.getReader();
    const chunks = [];
    let error = null;
    for (;;) {
        try {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
        } catch (e) {
            error = e;
            break;
        }
    }
    return { chunks, error };
}

function byteStream(parts, { errorAfter = null } = {}) {
    // Pull-based: error() inside start() discards the queue per spec, so a
    // "chunk then error" source must deliver the chunks first and only fail
    // on the pull after the queue runs dry.
    return new ReadableStream({
        pull(controller) {
            if (parts.length) controller.enqueue(new TextEncoder().encode(parts.shift()));
            else if (errorAfter) controller.error(errorAfter);
            else controller.close();
        },
    });
}

const tailEvent = () => DBG_STATE.log.filter(e => e.type === 'GEN_HTTP_TAIL');

describe('observeSseStream', () => {
    beforeEach(() => { DBG_STATE.log.length = 0; });

    it('clean stream: seenDone, finishReason, endReason=closed, one tail event', async () => {
        const { stream, obs } = observeSseStream(byteStream([
            'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n',
        ]));
        const { chunks, error } = await drain(stream);
        expect(error).toBe(null);
        expect(chunks.length).toBe(3);
        expect(obs.seenDone).toBe(true);
        expect(obs.finishReason).toBe('stop');
        expect(obs.sawErrorPayload).toBe(false);
        expect(obs.endReason).toBe('closed');
        expect(obs.chunks).toBe(3);
        expect(obs.bytes).toBeGreaterThan(0);
        expect(obs.ttfbMs).toBeGreaterThanOrEqual(0);
        expect(obs.durationMs).toBeGreaterThanOrEqual(0);
        expect(tailEvent().length).toBe(1);
        expect(getLastHttpTail()).toBe(obs);
    });

    it('resetLastHttpTail clears the aggregate (stale-read guard)', async () => {
        const { stream } = observeSseStream(byteStream(['data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n']));
        await drain(stream);
        expect(getLastHttpTail()?.finishReason).toBe('stop');
        resetLastHttpTail();
        expect(getLastHttpTail()).toBe(null);
    });

    it('truncated stream (no [DONE]): seenDone=false — the provider-cut discriminator', async () => {
        const { stream, obs } = observeSseStream(byteStream([
            'data: {"choices":[{"delta":{"content":"par"}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"tial"}}]}\n\n',
        ]));
        await drain(stream);
        expect(obs.endReason).toBe('closed');
        expect(obs.seenDone).toBe(false);
        expect(obs.finishReason).toBe(null);
        expect(tailEvent()[0].payload.seenDone).toBe(false);
    });

    it('in-band provider error payload is detected', async () => {
        const { stream, obs } = observeSseStream(byteStream([
            'data: {"error":{"message":"upstream overloaded"}}\n\n',
        ]));
        await drain(stream);
        expect(obs.sawErrorPayload).toBe(true);
    });

    it('token split across chunk boundaries is still detected ([DO | NE])', async () => {
        const { stream, obs } = observeSseStream(byteStream([
            'data: {"choices":[{"delta":{"content":"x"}}]}\n\ndata: [DO',
            'NE]\n\n',
        ]));
        await drain(stream);
        expect(obs.seenDone).toBe(true);
    });

    it('pre-aborted signal: tail emits aborted immediately, stream still passes through', async () => {
        const ctl = new AbortController();
        ctl.abort();
        const { stream, obs } = observeSseStream(byteStream(['data: x\n\n']), { signal: ctl.signal });
        const { chunks } = await drain(stream);
        expect(chunks.length).toBe(1);
        expect(obs.endReason).toBe('aborted');
        expect(tailEvent().length).toBe(1);
    });

    it('source stream error: endReason=error, error propagates to the reader', async () => {
        const boom = new Error('network reset');
        const { stream, obs } = observeSseStream(byteStream(['data: {"a":1}\n\n'], { errorAfter: boom }));
        const { chunks, error } = await drain(stream);
        expect(chunks.length).toBe(1);
        expect(error).toBe(boom);
        expect(obs.endReason).toBe('error');
        expect(obs.chunks).toBe(1);
    });

    it('emit is single-shot: abort after close does not produce a second tail', async () => {
        const ctl = new AbortController();
        const { stream, obs } = observeSseStream(byteStream(['data: [DONE]\n\n']), { signal: ctl.signal });
        await drain(stream);
        expect(obs.endReason).toBe('closed');
        ctl.abort();
        expect(tailEvent().length).toBe(1);
        expect(obs.endReason).toBe('closed');
    });

    it('passthrough fidelity: bytes are forwarded unchanged', async () => {
        const raw = 'data: {"choices":[{"delta":{"content":"привет"}}]}\n\n';
        const { stream } = observeSseStream(byteStream([raw]));
        const { chunks } = await drain(stream);
        expect(new TextDecoder().decode(chunks[0])).toBe(raw);
    });
});

describe('_observeGenResponse wrap guard', () => {
    beforeEach(() => { DBG_STATE.log.length = 0; });

    // The real ST backend sends NO Content-Type on streaming replies — the guard
    // must wrap on ok+body alone, never gate on content-type.
    function fakeResponse({ ok = true, status = 200, body } = {}) {
        return {
            ok,
            status,
            statusText: 'OK',
            headers: new Headers(),
            body: body ?? byteStream(['data: {"choices":[{"delta":{}}]}\n\n']),
        };
    }

    it('wraps a successful generate response with no content-type and emits tail on close', async () => {
        const wrapped = _observeGenResponse(
            '/api/backends/chat-completions/generate',
            fakeResponse(),
            null,
            null,
        );
        expect(wrapped).toBeInstanceOf(Response);
        expect(wrapped.status).toBe(200);
        const { chunks } = await drain(wrapped.body);
        expect(chunks.length).toBe(1);
        const tail = DBG_STATE.log.filter(e => e.type === 'GEN_HTTP_TAIL');
        expect(tail.length).toBe(1);
        expect(tail[0].payload.endReason).toBe('closed');
    });

    it('skips failed responses', () => {
        const wrapped = _observeGenResponse(
            '/api/backends/chat-completions/generate',
            fakeResponse({ ok: false, status: 500 }),
            null,
            null,
        );
        expect(wrapped).toBeUndefined();
    });

    it('skips caption-image and non-generate URLs', () => {
        expect(_observeGenResponse(
            '/api/backends/chat-completions/caption-image',
            fakeResponse(),
            null,
            null,
        )).toBeUndefined();
        expect(_observeGenResponse(
            '/api/other/endpoint',
            fakeResponse(),
            null,
            null,
        )).toBeUndefined();
    });

    it('preserves status through the wrap and writes logEntry fields', () => {
        const logEntry = {};
        _observeGenResponse(
            '/api/backends/chat-completions/generate',
            fakeResponse({ status: 200 }),
            logEntry,
            null,
        );
        expect(logEntry.status).toBe(200);
        expect(logEntry.contentType).toBe(null);
        expect(logEntry.reqId).toBe(null);
    });
});
