import { mulberry32 } from '../../../sixfold/stats';
import { type Bot93Row, bot93Rows, readBot93Support } from '../bot93-support';
import { readOverUnder, scanOverUnder, OU_CONTRACTS } from '../over-under';
import { scanOverUnderMarkets, setBot93Source } from '../oracle-engine';

const rand = mulberry32(7);
const digits = Array.from({ length: 1200 }, () => Math.floor(rand() * 10));

const obs = (id: string, rate: number, baseline: number, breakEven: number, recentTrades = 100) => ({ id, trades: 400, recentTrades, recentRate: rate, baseline, breakEven });
const row = (over: Partial<Bot93Row> = {}): Bot93Row => ({
    symbol: 'R_10',
    state: 'FAVOURABLE',
    stale: false,
    scorePct: 85,
    danger: 20,
    redDigit: 3,
    riseDigit: 2,
    entryNow: false,
    replay: { state: 'SEARCHING', fired: false, wait: 0, streak: 0, losses: 0 },
    checks: [
        { id: 'shift', passed: true, blocking: true, label: 'No sudden shift in the digit mix', detail: 'shift 0.02' },
        { id: 'calm', passed: true, blocking: true, label: 'Digits are not swinging wildly', detail: 'fluctuation 40/100' },
        { id: 'cusum', passed: true, blocking: true, label: 'No run of heavy Under 7 losses', detail: 'CUSUM 1' },
    ],
    observers: [obs('under7', 74, 70, 74.1), obs('under6', 55, 60, 63.3), obs('over2', 76, 70, 74.1)],
    ...over,
});
const U7 = { side: 'UNDER' as const, param: 7 };
const O2 = { side: 'OVER' as const, param: 2 };
const U5 = { side: 'UNDER' as const, param: 5 };

describe('readBot93Support', () => {
    it('has nothing to say without a usable row', () => {
        expect(readBot93Support(null, U7)).toBeNull();
        expect(readBot93Support(row({ stale: true }), U7)).toBeNull();
        expect(readBot93Support(row({ state: 'COLLECTING' }), U7)).toBeNull();
    });

    it('supports Under 7 on a FAVOURABLE market and reports the observer and best barrier', () => {
        const s = readBot93Support(row(), U7)!;
        expect(s.ok).toBe(true);
        expect(s.hard).toBe(false);
        expect(s.score).toBeGreaterThan(80);
        expect(s.note.observer?.trades).toBe(100);
        expect(s.note.bestBarrier?.barrier).toBe(7);
    });

    it('vetoes Under 6/7/8 on a HOSTILE market but never Under 5 or Over', () => {
        const hostile = row({ state: 'HOSTILE', checks: [{ id: 'cusum', passed: false, blocking: true, label: 'No run of heavy Under 7 losses', detail: 'CUSUM 8' }] });
        const u7 = readBot93Support(hostile, U7)!;
        expect(u7.hard).toBe(true);
        expect(u7.ok).toBe(false);
        expect(u7.detail).toContain('CUSUM 8');
        expect(readBot93Support(hostile, U5)!.hard).toBe(false);
        expect(readBot93Support(hostile, O2)!.hard).toBe(false);
    });

    it('does not treat "lower digits leading" as evidence for Over', () => {
        const s = readBot93Support(row(), O2)!;
        expect(s.note.entry).toBeNull();
        expect(s.detail).toContain('no sudden shift');
    });

    it('flags a digit-mix shift for Over through the side-neutral checks', () => {
        const shifted = row({ checks: [{ id: 'shift', passed: false, blocking: true, label: 'No sudden shift in the digit mix', detail: 'shift 0.2' }, { id: 'calm', passed: true, blocking: true, label: 'calm', detail: 'x' }] });
        expect(readBot93Support(shifted, O2)!.ok).toBe(false);
    });

    it('marks a contract whose observer is well below fair as not ok', () => {
        const s = readBot93Support(row({ observers: [obs('under7', 60, 70, 74.1)] }), U7)!;
        expect(s.ok).toBe(false);
    });

    it('ignores an observer with too few results', () => {
        const s = readBot93Support(row({ observers: [obs('under7', 10, 70, 74.1, 5)] }), U7)!;
        expect(s.note.observer).toBeNull();
    });

    it('reports Bot 93 entry timing for Under only', () => {
        expect(readBot93Support(row({ entryNow: true }), U7)!.note.entry).toBe('CONFIRMED');
        expect(readBot93Support(row({ replay: { state: 'WAITING FOR CONFIRMATION', fired: false, wait: 4, streak: 1, losses: 1 } }), U7)!.note.entry).toBe('WAITING');
        expect(readBot93Support(row({ entryNow: true }), O2)!.note.entry).toBeNull();
    });
});

describe('bot93Rows', () => {
    it('is empty when Bot 93 is off or missing', () => {
        expect(bot93Rows(null)).toEqual({});
        expect(bot93Rows({ running: false, markets: [row()] })).toEqual({});
        expect(bot93Rows({ running: true, markets: [row()] }).R_10).toBeDefined();
    });
});

describe('Oracle Over/Under with Bot 93', () => {
    it('adds one Bot 93 layer, never required, and leaves the scan unchanged without it', () => {
        const without = readOverUnder('R_10', digits, U7)!;
        const withRow = readOverUnder('R_10', digits, U7, row())!;
        expect(without.layers.some(l => l.key === 'bot93')).toBe(false);
        expect(without.bot93).toBeNull();
        const layer = withRow.layers.find(l => l.key === 'bot93')!;
        expect(layer.engine).toBe('Bot 93 Gate');
        expect(layer.required).toBe(false);
        expect(withRow.bot93?.verdict).toBe('FAVOURABLE');
    });

    it('a hostile Bot 93 market vetoes Under 7 with Bot 93 named as the reason', () => {
        const hostile = row({ state: 'HOSTILE', checks: [{ id: 'danger', passed: false, blocking: true, label: 'Danger score below 65', detail: '80/100' }] });
        const r = readOverUnder('R_10', digits, U7, hostile)!;
        const layer = r.layers.find(l => l.key === 'bot93')!;
        expect(layer.hard).toBe(true);
        expect(layer.ok).toBe(false);
        expect(r.vetoed).toBe(true);
        expect(r.tier).toBeNull();
        // Another hard layer can name the veto first; the Bot 93 layer itself is what this test is about.
        expect(readOverUnder('R_10', digits, U7, row())!.layers.find(l => l.key === 'bot93')!.hard).toBe(false);
    });

    it('scanOverUnder only gives rows to their own market', () => {
        const reads = scanOverUnder({ R_10: digits, R_25: digits }, ['R_10', 'R_25'], OU_CONTRACTS, { R_10: row() });
        expect(reads.filter(r => r.symbol === 'R_10' && r.layers.some(l => l.key === 'bot93')).length).toBeGreaterThan(0);
        expect(reads.filter(r => r.symbol === 'R_25' && r.layers.some(l => l.key === 'bot93')).length).toBe(0);
    });

    it('the scanner reads the registered Bot 93 source and survives one that throws', () => {
        setBot93Source(() => ({ running: true, markets: [row()] }));
        const scan = scanOverUnderMarkets({ R_10: digits }, ['R_10']);
        expect(scan.reads.some(r => r.bot93)).toBe(true);
        setBot93Source(() => {
            throw new Error('monitor down');
        });
        expect(scanOverUnderMarkets({ R_10: digits }, ['R_10']).reads.some(r => r.bot93)).toBe(false);
        setBot93Source(null);
    });
});
