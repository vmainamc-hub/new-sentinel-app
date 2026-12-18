import { describe, expect, test } from 'bun:test';
import { EntryDigitLab } from '../../ai-intel/entry-lab';
import {
    entryGate,
    entryHeadline,
    isEntrySide,
    type OverlordEntry,
    OverlordEntryLab,
    overlordSpec,
    patternGate,
    patternHeadline,
    patternRule,
    patternRun,
} from '../entry-digit';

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

describe("Oracle's entry rule: Over enters on even digits, Under on odd digits", () => {
    const evens = [0, 2, 4, 6, 8];
    const odds = [1, 3, 5, 7, 9];

    test('the rule only exists when asked for, and only for Over / Under', () => {
        expect(overlordSpec('OVER', 4)?.entryDigits).toBeUndefined();
        expect(overlordSpec('OVER', 4, true)?.entryDigits).toEqual(evens);
        expect(overlordSpec('UNDER', 5, true)?.entryDigits).toEqual(odds);
        expect(overlordSpec('EVEN', 0, true)?.entryDigits).toBeUndefined();
        expect(overlordSpec('ODD', 0, true)?.entryDigits).toBeUndefined();
    });

    test('whatever digit the lab prefers, an Over signal gets an even one and an Under signal an odd one', () => {
        // A habit on every digit in turn: the lab's own favourite moves around, the rule must not. (A habit on 5 itself turns the
        // history into a run of 5s, so no other digit has any entries to read: that is not a market, so it is left out.)
        for (let rule = 0; rule <= 9; rule += 1) {
            if (rule === 5) continue;
            const over = new OverlordEntryLab({}, { parityEntry: true });
            const under = new OverlordEntryLab({}, { parityEntry: true });
            expect(over.load('A', history(2000, 7, rule))).toBe(true);
            expect(under.load('A', history(2000, 7, rule))).toBe(true);
            const o = over.entry('A', 'OVER', 4, 1, false);
            const u = under.entry('A', 'UNDER', 5, 1, false);
            expect(o && o.digit % 2 === 0).toBe(true);
            expect(u && u.digit % 2 === 1).toBe(true);
        }
    });

    test('without the rule nothing changes: the lab may still pick any digit', () => {
        const picks = new Set<number>();
        for (let rule = 0; rule <= 9; rule += 1) {
            const lab = new OverlordEntryLab();
            lab.load('A', history(2000, 7, rule));
            const e = lab.entry('A', 'OVER', 4, 1, false);
            if (e) picks.add(e.digit);
        }
        expect([...picks].some(d => d % 2 === 1)).toBe(true);
    });

    test('Even and Odd contracts are not bound by it', () => {
        const lab = new OverlordEntryLab({}, { parityEntry: true });
        lab.load('A', history(2000, 7, 3));
        const view = lab.view('A', 'EVEN', 0, 1);
        expect(view?.rows.some(r => r.excluded)).toBe(false);
    });

    test('the page sees the barred digits, flagged, and they are never the one in use', () => {
        const lab = new OverlordEntryLab({}, { parityEntry: true });
        lab.load('A', history(2000, 7, 3));
        const view = lab.view('A', 'OVER', 4, 1);
        expect(view?.rows.filter(r => r.excluded).map(r => r.digit)).toEqual(odds);
        expect(view?.current === null || (view?.current ?? 1) % 2 === 0).toBe(true);
    });
});

describe("Oracle's pattern entry: 3+ digits in a row in one band, then one confirmation digit in the other", () => {
    test('the bands: Under = 5-9 then 0-4, Over = 0-4 then 5-9, nothing for Even / Odd', () => {
        const under = patternRule('UNDER');
        expect(under?.need).toBe(3);
        expect(under?.against).toEqual([5, 6, 7, 8, 9]);
        expect(under?.confirm).toEqual([0, 1, 2, 3, 4]);
        const over = patternRule('OVER');
        expect(over?.against).toEqual([0, 1, 2, 3, 4]);
        expect(over?.confirm).toEqual([5, 6, 7, 8, 9]);
        expect(patternRule('EVEN')).toBeUndefined();
        expect(patternRule('ODD')).toBeUndefined();
    });

    test('the run is how many digits of the against band end the history, in a row', () => {
        expect(patternRun('UNDER', [1, 2, 7, 8, 9])).toBe(3);
        expect(patternRun('UNDER', [7, 8, 9, 2])).toBe(0);
        expect(patternRun('UNDER', [])).toBe(0);
        expect(patternRun('UNDER', [5, 5, 5, 5, 5])).toBe(5);
        expect(patternRun('OVER', [9, 9, 0, 3, 4])).toBe(3);
        expect(patternRun('EVEN', [1, 1, 1])).toBe(0);
    });

    test('Under fires on a 0-4 only after at least 3 digits in 5-9 in a row', () => {
        for (const digit of [0, 1, 2, 3, 4]) {
            expect(patternGate('UNDER', 3, digit)).toEqual({ fire: true, reason: 'hit' });
            expect(patternGate('UNDER', 7, digit).fire).toBe(true);
            expect(patternGate('UNDER', 2, digit)).toEqual({ fire: false, reason: 'broken' });
            expect(patternGate('UNDER', 0, digit).fire).toBe(false);
        }
        for (const digit of [5, 6, 7, 8, 9]) expect(patternGate('UNDER', 9, digit)).toEqual({ fire: false, reason: 'building' });
    });

    test('Over is the inverse', () => {
        for (const digit of [5, 6, 7, 8, 9]) {
            expect(patternGate('OVER', 3, digit).fire).toBe(true);
            expect(patternGate('OVER', 2, digit).fire).toBe(false);
        }
        for (const digit of [0, 1, 2, 3, 4]) expect(patternGate('OVER', 9, digit).fire).toBe(false);
    });

    test('no tick, or a side with no pattern, never fires', () => {
        expect(patternGate('UNDER', 5, null).fire).toBe(false);
        expect(patternGate('UNDER', 5, 2.5).fire).toBe(false);
        expect(patternGate('EVEN', 5, 2).fire).toBe(false);
    });

    test('the headline says how far the run is', () => {
        expect(patternHeadline('waiting', 'UNDER', 2, 'Under 6')).toContain('2 of 3 digits in a row between 5-9');
        expect(patternHeadline('waiting', 'UNDER', 3, 'Under 6')).toContain('next digit between 0-4 sends Under 6');
        expect(patternHeadline('waiting', 'OVER', 1, 'Over 3')).toContain('1 of 3 digits in a row between 0-4');
        expect(patternHeadline('signal', 'OVER', 0, 'Over 3')).toContain('then one between 5-9');
        expect(patternHeadline('entered', 'OVER', 0, 'Over 3')).toContain('Over 3 sent');
    });
});
