// A proposal aimed at a book ST has never heard of must not materialize that
// book: the model mistyped a book name on a patch and the apply created an
// empty lorebook file under the misspelled name. Only 'add' may create a book.
import { describe, it, expect, beforeEach } from 'vitest';

let engine;

beforeEach(async () => {
    window.selected_world_info = [];
    window.world_names = [];
    engine = await import('../src/features/feature-lorebook-engine.js');
});

describe('canAutoBindBook', () => {
    it("'add' may create a book ST does not know yet", () => {
        expect(engine.canAutoBindBook('Brand New Category', 'add')).toBe(true);
    });

    it('a book ST already has may be bound for any action', () => {
        window.world_names = ['Existing Book'];
        expect(engine.canAutoBindBook('Existing Book', 'patch')).toBe(true);
    });

    it('an unknown book name on a patch is refused', () => {
        expect(engine.canAutoBindBook('Heaton & Honey Branch 1', 'patch')).toBe(false);
    });
});

describe('nearestLorebookName', () => {
    it('a one-letter slip in a book name resolves to the real book', () => {
        window.selected_world_info = ['Keaton & Honey Branch 1', 'Totally Different Tome'];
        expect(engine.nearestLorebookName('Heaton & Honey Branch 1')).toBe('Keaton & Honey Branch 1');
    });

    it('two equally close books give no hint', () => {
        window.selected_world_info = ['Grimoire Vol. 2', 'Grimoire Vol. 3'];
        expect(engine.nearestLorebookName('Grimoire Vol. 1')).toBeNull();
    });

    it('a distant name gives no hint', () => {
        window.selected_world_info = ['Keaton & Honey Branch 1'];
        expect(engine.nearestLorebookName('Completely Unrelated Grimoire')).toBeNull();
    });

    it('a short name gives no hint (distance is meaningless there)', () => {
        window.selected_world_info = ['Aria'];
        expect(engine.nearestLorebookName('Aris')).toBeNull();
    });
});
