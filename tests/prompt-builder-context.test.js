// roleplay_context numbers messages from zero for any chat length.
import { describe, it, expect, beforeEach } from 'vitest';
import { assembleMessages } from '../src/api/prompt-builder.js';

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

