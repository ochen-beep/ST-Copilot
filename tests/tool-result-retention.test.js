// Tool results stay verbatim by total size: the oldest closed round becomes a stub
// first, and the current round is never stubbed.
import { describe, it, expect } from 'vitest';
import { compactToolResults } from '../src/features/feature-tools-engine.js';

const result = (round, size, extra = {}) => ({ role: 'tool', _round: round, _toolName: 'tool', content: 'x'.repeat(size), ...extra });

describe('tool result retention', () => {
    it('keeps results within the budget and stubs the oldest round first', () => {
        const entries = [result(0, 600), { role: 'assistant', content: 'a'.repeat(100), _round: 1 }, result(1, 600), result(2, 600)];
        const stubbed = compactToolResults(entries, 2, 1500);
        expect([...stubbed]).toEqual([0]);
        expect(entries[0].content).toContain('removed from context');
        expect(entries[2].content).toHaveLength(600);
        expect(entries[3].content).toHaveLength(600);
    });

    it('never stubs the current round', () => {
        const entries = [result(0, 1000), result(1, 1000)];
        expect([...compactToolResults(entries, 1, 100)]).toEqual([0]);
        expect(entries[1].content).toHaveLength(1000);
    });

    it('text protocol results (user messages carrying a round) are retained the same way', () => {
        const entries = [{ role: 'assistant', content: 'a'.repeat(50) }, { role: 'user', _round: 0, content: 'x'.repeat(1000) }, { role: 'user', _round: 1, content: 'y'.repeat(1000) }];
        compactToolResults(entries, 1, 500);
        expect(entries[1].content).toContain('tool results');
        expect(entries[2].content).toHaveLength(1000);
    });
});
