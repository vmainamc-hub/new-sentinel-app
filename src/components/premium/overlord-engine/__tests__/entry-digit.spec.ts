import { describe, expect, test } from 'bun:test';
import { EntryDigitLab } from '../../ai-intel/entry-lab';
import { entryGate, entryHeadline, isEntrySide, type OverlordEntry, OverlordEntryLab, overlordSpec } from '../entry-digit';

// Uniform noise with one habit that can be switched: right after a 5 the next digit is `rule`.
const gen = (seed: number) => {
    let a = seed;
    let last = -1;
    return (rule: number | null): number => {
        a = (a * 1103515245 + 12345) & 0x7fffffff;
        let d = (a >> 8) % 10;
        if (rule !== null && last === 5) d = rule;
        last = d;
        return d;
    };
};
const history = (n: number, seed: number, rule: number | null) => {
    const g = gen(seed);
    return Array.from({ length: n }, () => g(rule));
};

const entryOf = (side: string, barrier: number, rule: number, strict = false, params = {}) => {
    const lab = new OverlordEntryLab(params);
    expect(lab.load('A', history(2000, 7, rule))).toBe(true);
    return { lab, entry: lab.entry('A', side, barrier, 1, strict) };
};

describe('overlordSpec', () => {
    test('Over and Under barriers Deriv sells, with their winning digits and fair rate', () => {
        expect(overlordSpec('OVER', 4)).toEqual({ label: 'Over 4', winners: [5, 6, 7, 8, 9], fair: 0.5 });
        expect(overlordSpec('UNDER', 5)).toEqual({ label: 'Under 5', winners: [0, 1, 2, 3, 4], fair: 0.5 });
        expect(overlordSpec('OVER', 0)?.fair).toBeCloseTo(0.9);
        expect(overlordSpec('UNDER', 9)?.fair).toBeCloseTo(0.9);
    });
    test('Even and Odd', () => {
        expect(overlordSpec('EVEN', 0)).toEqual({ label: 'Even', winners: [0, 2, 4, 6, 8], fair: 0.5 });
        expect(overlordSpec('ODD', 0)).toEqual({ label: 'Odd', winners: [1, 3, 5, 7, 9], fair: 0.5 });
    });
    test('a contract with no digit entry has no spec', () => {
        expect(overlordSpec('OVER', 9)).toBeUndefined();
        expect(overlordSpec('UNDER', 0)).toBeUndefined();
        expect(overlordSpec('OVER', 2.5)).toBeUndefined();
        expect(overlordSpec('OVER', Number.NaN)).toBeUndefined();
        expect(overlordSpec('RISE', 0)).toBeUndefined();
        expect(overlordSpec('MATCHES', 3)).toBeUndefined();
        expect(isEntrySide('OVER') && isEntrySide('EVEN') && isEntrySide('UNDER') && isEntrySide('ODD')).toBe(true);
        expect(isEntrySide('RISE')).toBe(false);
    });
});

describe('OverlordEntryLab', () => {
    test('finds the digit that the market keeps following with a win (Over 4)', () => {
        const { entry } = entryOf('OVER', 4, 9);
        expect(entry?.digit).toBe(5);
        expect(entry?.holdsUp).toBe(true);
        expect(entry?.usable).toBe(true);
        expect(entry?.strength).toBe('confirmed');
        expect(entry?.label).toBe('Over 4');
    });
    test('works for Under and Even / Odd as well', () => {
        expect(entryOf('UNDER', 5, 0).entry?.digit).toBe(5);
        expect(entryOf('EVEN', 0, 0).entry?.digit).toBe(5);
        expect(entryOf('ODD', 0, 7).entry?.digit).toBe(5);
    });
    test('Strict stands aside when no digit holds up; otherwise the best digit is used and labelled weak', () => {
        const none = { zLead: 99, zConfirm: 99 };
        const strict = entryOf('OVER', 4, 9, true, none).entry;
        const loose = entryOf('OVER', 4, 9, false, none).entry;
        expect(strict?.holdsUp).toBe(false);
        expect(strict?.usable).toBe(false);
        expect(strict?.strength).toBe('weak');
        expect(loose?.digit).toBe(strict?.digit);
        expect(loose?.usable).toBe(true);
        expect(loose?.strength).toBe('weak');
    });
    test('no digit from too little history, junk history, or a contract with no digit entry', () => {
        const lab = new OverlordEntryLab();
        expect(lab.load('A', history(100, 3, null))).toBe(false);
        expect(lab.load('A', [...history(1999, 3, null), 12])).toBe(false);
        expect(lab.load('A', [...history(1999, 3, null), 2.5])).toBe(false);
        expect(lab.entry('A', 'OVER', 4, 1, false)).toBeNull();
        expect(lab.load('A', history(2000, 3, null))).toBe(true);
        expect(lab.entry('A', 'OVER', 9, 1, false)).toBeNull();
        expect(lab.entry('A', 'RISE', 0, 1, false)).toBeNull();
        expect(lab.entry('B', 'OVER', 4, 1, false)).toBeNull(); // a market that was never loaded
    });
    test('live ticks move the lab on, and a tick for an unloaded market is ignored', () => {
        const { lab } = entryOf('OVER', 4, 9);
        expect(lab.view('A', 'OVER', 4, 1)?.ticks).toBe(2000);
        for (const d of [1, 5, 9, 3, 5]) lab.observe('A', d);
        lab.observe('Z', 4);
        expect(lab.view('A', 'OVER', 4, 1)?.ticks).toBe(2005);
        expect(lab.view('A', 'OVER', 4, 1)?.rows).toHaveLength(10);
        expect(lab.has('Z')).toBe(false);
    });
    test('a digit that keeps losing real trades is benched and the lab picks again', () => {
        const { lab, entry } = entryOf('OVER', 4, 9);
        expect(entry?.digit).toBe(5);
        expect(lab.record('A', 'OVER', 4, 1, 5, true)).toBeNull();
        expect(lab.record('A', 'OVER', 4, 1, 5, false)).toBeNull();
        const line = lab.record('A', 'OVER', 4, 1, 5, false);
        expect(line === null || /benched/.test(line)).toBe(true); // two losses in a row bench it (the win above reset the count)
        const second = lab.record('A', 'OVER', 4, 1, 5, false);
        expect(/benched/.test(`${line ?? ''}${second ?? ''}`)).toBe(true);
        expect(lab.entry('A', 'OVER', 4, 1, false)?.digit).not.toBe(5);
    });
    test('reset forgets every market', () => {
        const { lab } = entryOf('OVER', 4, 9);
        lab.reset();
        expect(lab.has('A')).toBe(false);
        expect(lab.entry('A', 'OVER', 4, 1, false)).toBeNull();
    });
});

describe('Apex Intel keeps its own lab exactly as it was', () => {
    test('the default lab still reads only the six Over / Under contracts', () => {
        const lab = new EntryDigitLab();
        lab.load('A', history(2000, 7, 9));
        expect(lab.choose('A', { side: 'OVER', param: 2 }, 1)).not.toBeNull();
        expect(lab.choose('A', { side: 'OVER', param: 4 }, 1)).toBeNull();
        expect(lab.choose('A', { side: 'EVEN', param: 0 }, 1)).toBeNull();
    });
});

describe('entryGate', () => {
    const entry = (over: Partial<OverlordEntry> = {}): OverlordEntry => ({
        digit: 5,
        state: 'leading',
        strength: 'leading',
        holdsUp: true,
        usable: true,
        note: 'n',
        label: 'Over 4',
        ...over,
    });
    test('trades on the entry digit and only on it', () => {
        expect(entryGate(entry(), 5)).toEqual({ fire: true, reason: 'hit' });
        expect(entryGate(entry(), 4)).toEqual({ fire: false, reason: 'waiting' });
        expect(entryGate(entry({ digit: 0 }), 0).fire).toBe(true);
    });
    test('waits without an entry digit, without a readable tick, or when the digit may not be used', () => {
        expect(entryGate(null, 5)).toEqual({ fire: false, reason: 'no-entry' });
        expect(entryGate(entry(), null)).toEqual({ fire: false, reason: 'no-tick' });
        expect(entryGate(entry(), 5.5)).toEqual({ fire: false, reason: 'no-tick' });
        expect(entryGate(entry({ usable: false, holdsUp: false }), 5)).toEqual({ fire: false, reason: 'not-usable' });
    });
});

describe('entryHeadline', () => {
    const e = (over: Partial<OverlordEntry> = {}): OverlordEntry => ({
        digit: 7,
        state: 'confirmed',
        strength: 'confirmed',
        holdsUp: true,
        usable: true,
        note: 'n',
        label: 'Under 6',
        ...over,
    });
    test('says what the page and the log should say in each phase', () => {
        expect(entryHeadline('signal', e(), 'Under 6', 300)).toContain('Entry digit 7');
        expect(entryHeadline('signal', e(), 'Under 6', 300)).toContain('Run waits for a 7');
        expect(entryHeadline('waiting', e(), 'Under 6', 300)).toContain('Waiting for a 7');
        expect(entryHeadline('entered', e(), 'Under 6', 300)).toContain('A 7 printed');
        expect(entryHeadline('signal', null, 'Under 6', 300)).toContain('300+ ticks');
        expect(entryHeadline('waiting', e({ usable: false, holdsUp: false, strength: 'weak' }), 'Under 6', 300)).toContain('stands aside');
        expect(entryHeadline('waiting', e({ strength: 'weak' }), 'Under 6', 300)).toContain('not an edge');
    });
});
