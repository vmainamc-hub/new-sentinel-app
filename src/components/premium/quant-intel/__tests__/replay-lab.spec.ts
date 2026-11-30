import { fairDigitNull, labMinimumDigits, nextWindowStats, normalQuantile, runReplayLab, shuffled, summariseWatchlist, walkForward, watchlistWalkForward, LAB_DEFAULTS } from '../replay-lab';
import { mulberry32 } from '../statistics';

const BE = (_symbol: string, _id: string) => 0.7 / 0.95;
const planted = (n: number, seed: number) => {
    const rng = mulberry32(seed), weights = [0.7 / 6, 0.7 / 6, 0.7 / 6, 0.7 / 6, 0.7 / 6, 0.7 / 6, 0.075, 0.075, 0.075, 0.075];
    return Array.from({ length: n }, () => { let u = rng(), d = 0; while (d < 9 && u >= weights[d]) { u -= weights[d]; d += 1; } return d; });
};

describe('reference series', () => {
    it('shuffles keep the digits and are reproducible', () => {
        const base = fairDigitNull(500, mulberry32(1));
        const a = shuffled(base, mulberry32(9)), b = shuffled(base, mulberry32(9));
        expect(a).toEqual(b);
        expect([...a].sort()).toEqual([...base].sort());
        expect(a).not.toEqual(base);
    });
    it('normalQuantile inverts the normal tail', () => { expect(normalQuantile(0.025)).toBeCloseTo(1.96, 2); });
});

describe('what happened next', () => {
    it('reads a window of nines as 20 points of excess loss', () => {
        const stats = nextWindowStats(Array(50).fill(9))!;
        expect(stats.excessPp).toBeCloseTo(20, 8);
    });
});

describe('walk-forward replay is causal', () => {
    it('gives identical signals when only the future differs', () => {
        const head = fairDigitNull(900, mulberry32(4));
        const a = [...head, ...fairDigitNull(300, mulberry32(5))], b = [...head, ...Array(300).fill(9)];
        const sa = walkForward(a, 'R_100', LAB_DEFAULTS).filter(s => s.seen <= 900);
        const sb = walkForward(b, 'R_100', LAB_DEFAULTS).filter(s => s.seen <= 900);
        expect(sa.length).toBeGreaterThan(5);
        expect(sa.map(s => [s.danger, s.level, s.cusumAlarm])).toEqual(sb.map(s => [s.danger, s.level, s.cusumAlarm]));
    });
});

describe('watchlist rule out of sample', () => {
    it('detects a planted edge that persists on untouched blocks', () => {
        const markets = [{ symbol: 'A', digits: planted(4000, 21) }, { symbol: 'B', digits: fairDigitNull(4000, mulberry32(22)) }, { symbol: 'C', digits: fairDigitNull(4000, mulberry32(23)) }];
        const s = summariseWatchlist(watchlistWalkForward(markets, BE, LAB_DEFAULTS), 0.0167);
        expect(s.topPicks).toBeGreaterThanOrEqual(10);
        expect(s.winRate!).toBeGreaterThan(s.breakEven!);
        expect(s.p!).toBeLessThan(0.0167);
    });
    it('almost never promotes anything on fair digits', () => {
        let rate = 0;
        for (let seed = 0; seed < 10; seed += 1) {
            const markets = ['A', 'B', 'C'].map((symbol, i) => ({ symbol, digits: fairDigitNull(3000, mulberry32(500 + seed * 10 + i)) }));
            rate += summariseWatchlist(watchlistWalkForward(markets, BE, LAB_DEFAULTS), 0.0167).promotionRate ?? 0;
        }
        expect(rate / 10).toBeLessThan(0.05);
    });
    it('does the profit arithmetic per 1 staked', () => {
        const run = { blocks: 1, opportunities: 1, gateOpen: 1, promoted: [], baselineProfit: 0, baselineTrades: 0,
            top: [{ block: 0, symbol: 'A', contract: 'U6' as const, trainRate: 0.7, q: 0.01, breakEven: 0.5, testWins: 150, testN: 250 }] };
        const s = summariseWatchlist(run, 0.05);
        expect(s.evPerStake).toBeCloseTo((150 / 0.5 - 250) / 250, 10);
        expect(s.winRate).toBeCloseTo(0.6, 10);
    });
});

describe('runReplayLab', () => {
    const markets = ['A', 'B', 'C'].map((symbol, i) => ({ symbol, digits: fairDigitNull(2500, mulberry32(70 + i)) }));
    const small = { shuffles: 2, warmup: 200 };
    it('is reproducible, and will not give a verdict on too few shuffles', async () => {
        expect(labMinimumDigits({ ...LAB_DEFAULTS, ...small })).toBeLessThanOrEqual(2500);
        const one = await runReplayLab({ symbol: 'A', markets, breakEven: BE }, small);
        const two = await runReplayLab({ symbol: 'A', markets, breakEven: BE }, small);
        expect(JSON.stringify(one)).toEqual(JSON.stringify(two));
        expect(one!.danger.verdict).toBe('INCONCLUSIVE');
        expect(one!.deterioration.verdict).toBe('INCONCLUSIVE');
        expect(one!.limits.length).toBeGreaterThan(3);
    });
    it('can be cancelled and rejects too little data', async () => {
        expect(await runReplayLab({ symbol: 'A', markets, breakEven: BE }, small, { cancelled: () => true })).toBeNull();
        await expect(runReplayLab({ symbol: 'A', markets: [{ symbol: 'A', digits: [1, 2, 3] }], breakEven: BE }, small)).rejects.toThrow(/needs at least/);
    });
});
