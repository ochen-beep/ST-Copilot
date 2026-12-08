// Prompt builder context blocks: chat indices stay valid for any chat length, and the
// alternate swipes of the last assistant message are the newest that fit the budget.
import { describe, it, expect, beforeEach } from 'vitest';
import { assembleMessages } from '../src/api/prompt-builder.js';
import { ALT_SWIPES_BUDGET } from '../src/constants.js';

const ctx = SillyTavern.getContext();

async function build(chat, settings = {}) {
    ctx.chat = chat;
    const crud = await import('../src/session.js');
    const sess = crud.createSession('ctx', false, false);
    crud.setActiveSession(sess.id);
    const out = await assembleMessages(sess, { contextDepth: 5, localHistoryLimit: 50, applyRegexToContext: false, includeSummaryception: false, ...settings }, null);
    return out.filter(m => m.role === 'user').map(m => String(m.content)).join('\n');
}

describe('roleplay_context', () => {
    beforeEach(() => {
        ctx.extensionSettings['st_copilot'] = { includeCharacterCard: false, includeUserPersonality: false, includeSystemPrompt: false, lorebookAutoKeyword: false, sessions: {} };
    });

    it('numbers messages from zero when the chat is shorter than the depth', async () => {
        const out = await build([{ mes: 'a', is_user: true }, { mes: 'b', is_user: false }]);
        expect(out).toContain('<msg index="0"');
        expect(out).toContain('<msg index="1"');
    });

    it('numbers the tail correctly when the chat is longer than the depth', async () => {
        const out = await build(Array.from({ length: 8 }, (_, i) => ({ mes: `m${i}`, is_user: i % 2 === 0 })));
        expect(out).toContain('<msg index="3"');
        expect(out).not.toContain('<msg index="2"');
    });
});

describe('alternate_swipes block', () => {
    beforeEach(() => {
        ctx.extensionSettings['st_copilot'] = { includeCharacterCard: false, includeUserPersonality: false, includeSystemPrompt: false, lorebookAutoKeyword: false, sessions: {} };
    });

    it('keeps every swipe while the block fits the budget', async () => {
        const texts = ['a'.repeat(1000), 'b'.repeat(1000), 'c'.repeat(1000)];
        const out = await build([{ mes: texts[1], is_user: false, swipe_id: 1, swipes: texts }], { includeAlternateSwipes: true });
        expect(out).toContain('<swipe index="0">');
        expect(out).toContain('<swipe index="2">');
        expect(out).not.toContain('not shown');
    });

    it('keeps the newest swipes that fit and notes the rest', async () => {
        const unit = Math.floor(ALT_SWIPES_BUDGET / 4) + 10;
        const texts = Array.from({ length: 5 }, (_, i) => String(i).repeat(unit));
        const out = await build([{ mes: texts[4], is_user: false, swipe_id: 4, swipes: texts }], { includeAlternateSwipes: true });
        const kept = [...out.matchAll(/<swipe index="(\d+)">/g)].map(m => Number(m[1]));
        expect(kept).toEqual([1, 2, 3]);
        expect(out).toContain('<note>1 older swipe(s) not shown</note>');
    });
});
