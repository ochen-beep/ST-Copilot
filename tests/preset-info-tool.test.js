// get_preset_info: block content is complete by default; identifiers reads chosen
// blocks alone; blocks the budget cannot hold are clipped with a way to read them.
import { describe, it, expect, beforeEach } from 'vitest';
import { executeTool } from '../src/features/feature-tools-engine.js';

describe('get_preset_info tool contract', () => {
    beforeEach(() => {
        const c = SillyTavern.getContext();
        c.extensionSettings['st_copilot'] = { toolsEnabled: true };
        c.chatCompletionSettings = {
            preset_settings_openai: 'Preset',
            prompts: [
                { identifier: 'main', name: 'Main', role: 'system', content: 'M'.repeat(300) + ' TAIL', marker: false },
                { identifier: 'chatHistory', marker: true },
                { identifier: 'style', name: 'Style', role: 'system', content: 'write short', marker: false },
            ],
            prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
        };
    });

    it('returns every block complete and lists markers', async () => {
        const r = await executeTool('get_preset_info', {});
        expect(r.prompts.map(p => p.identifier)).toEqual(['main', 'style']);
        expect(r.prompts[0].content).toContain('TAIL');
        expect(r.prompts[0].enabled).toBe(true);
        expect(r.markers).toEqual(['chatHistory']);
    });

    it('identifiers reads chosen blocks alone and reports an unknown one', async () => {
        const r = await executeTool('get_preset_info', { identifiers: ['style'] });
        expect(r.prompts.map(p => p.identifier)).toEqual(['style']);
        expect((await executeTool('get_preset_info', { identifiers: ['nope'] })).error).toContain('nope');
    });

    it('clips a block above the budget instead of cutting it silently', async () => {
        const c = SillyTavern.getContext();
        c.extensionSettings['st_copilot'].toolsResultBudget = 1000;
        c.chatCompletionSettings.prompts[0].content = 'M'.repeat(3000) + ' TAIL';
        const r = await executeTool('get_preset_info', { identifiers: ['main'] });
        expect(r.prompts[0].content).toContain('the middle is omitted');
        expect(r.prompts[0].content).toContain('identifiers:["main"]');
    });
});
