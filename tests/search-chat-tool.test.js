// search_chat contract: message text is complete by default; a match that does not
// fit the result budget arrives as an excerpt around the match with a way to read it whole.
import { describe, it, expect, beforeEach } from 'vitest';

let engine;
const ctx = SillyTavern.getContext();

const bigMsg = 'A'.repeat(3000) + 'NEEDLE' + 'B'.repeat(3000);

beforeEach(async () => {
    engine = await import('../src/features/feature-tools-engine.js');
    ctx.extensionSettings['st_copilot'] = { toolsEnabled: true };
    ctx.chat = [
        { mes: 'short match one', is_user: true },
        { mes: bigMsg, is_user: false },
        { mes: 'no match here', is_user: true },
        { mes: 'match two', is_user: false },
        { mes: 'match three', is_user: true },
        { mes: 'match four', is_user: false },
        { mes: 'match five', is_user: true },
        { mes: 'match six', is_user: false },
    ];
});

describe('search_chat content', () => {
    it('returns long matches complete', async () => {
        const r = await engine.executeTool('search_chat', { queries: ['needle'] });
        expect(r.found).toBe(1);
        expect(r.results[0].content).toBe(bigMsg);
    });

    it('keeps short matches intact', async () => {
        const r = await engine.executeTool('search_chat', { queries: ['match two'] });
        expect(r.results[0].content).toBe('match two');
    });

    it('the legacy full flag changes nothing', async () => {
        const r = await engine.executeTool('search_chat', { queries: ['match'], full: true });
        expect(r.found).toBe(7);
        expect(r.results[0].content).toBe('short match one');
    });

    it('include_content:false returns indexes only', async () => {
        const r = await engine.executeTool('search_chat', { queries: ['match two'], include_content: false });
        expect(r.results[0].content).toBeUndefined();
    });

    it('reduces a match above the budget to an excerpt around the match', async () => {
        const long = 'x'.repeat(20000) + 'NEEDLE' + 'y'.repeat(20000);
        ctx.chat = [{ mes: long, is_user: false }];
        ctx.extensionSettings['st_copilot'].toolsResultBudget = 5000;
        const r = await engine.executeTool('search_chat', { queries: ['NEEDLE'] });
        const c = r.results[0].content;
        expect(c.length).toBeLessThan(5000);
        expect(c).toContain('NEEDLE');
        expect(c).toContain('[excerpt around the match; 40006 chars total. full text: get_recent_messages offset:0 count:1 from_end:false]');
    });

    it('returns whole matches first and excerpts the ones the budget cannot hold', async () => {
        const first = 'p'.repeat(30000) + 'NEEDLE';
        const second = 'NEEDLE' + 'q'.repeat(30000);
        ctx.chat = [{ mes: first, is_user: false }, { mes: second, is_user: false }];
        const r = await engine.executeTool('search_chat', { queries: ['NEEDLE'] });
        expect(r.results[0].content).toBe(first);
        const c = r.results[1].content;
        expect(c.length).toBeLessThan(21000);
        expect(c.startsWith('NEEDLE')).toBe(true);
        expect(c).toContain('excerpt around the match');
        expect(c).toContain('offset:1 count:1');
    });
});
