import { CONTRACTS } from '../quant-engine';
import { EXPECTED_LOSS_COUNT, jointLossProfile, jointPosterior, lossCountOfDigit, marketGate, structuralCorrelation, UNIFORM_CORRELATION } from '../joint';
import { mulberry32 } from '../statistics';

const fair = (n: number, seed: number) => { const r = mulberry32(seed); return Array.from({ length: n }, () => Math.floor(r() * 10)); };
const breakEven = Object.fromEntries(CONTRACTS.map(c => [c.id, c.baseline / 0.95])) as Record<(typeof CONTRACTS)[number]['id'], number>;

describe('six contracts are one digit', () => {
    it('counts how many contracts each digit loses', () => {
        expect([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(lossCountOfDigit)).toEqual([3, 3, 2, 1, 0, 0, 1, 2, 3, 3]);
        expect(EXPECTED_LOSS_COUNT[3]).toBeCloseTo(0.4, 9);
        expect(EXPECTED_LOSS_COUNT.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
    });
    it('nested contracts are correlated by construction on perfectly fair digits', () => {
        const u8o3 = UNIFORM_CORRELATION[2][5];
        const u6u7 = UNIFORM_CORRELATION[0][1];
        expect(u6u7).toBeGreaterThan(0.7);
        expect(u8o3).toBeLessThan(u6u7);
        expect(structuralCorrelation(Array(10).fill(0.1))[0][0]).toBe(1);
    });
    it('multi-loss share on fair digits matches the 40% structure, not a rarity', () => {
        const j = jointLossProfile(fair(8000, 3));
        expect(j.multiLossShare!).toBeGreaterThan(0.37);
        expect(j.multiLossShare!).toBeLessThan(0.43);
        expect(j.p!).toBeGreaterThan(0.01);
    });
    it('flags an excess of multi-contract losses', () => {
        const heavy = fair(2000, 4).map((d, i) => (i % 2 === 0 ? 9 : d));
        const j = jointLossProfile(heavy);
        expect(j.multiLossZ!).toBeGreaterThan(5);
        expect(j.p!).toBeLessThan(1e-6);
    });
});

describe('joint posterior over the six contracts', () => {
    it('finds no probable edge over the payout break-even on fair digits', () => {
        const post = jointPosterior(fair(5000, 8), breakEven)!;
        expect(post.pAnyEdge).toBeLessThan(0.25);
        for (const c of post.contracts) expect(c.pAboveBreakEven).toBeLessThan(0.2);
    });
    it('finds a planted edge and names the driver digit', () => {
        const planted = fair(5000, 9).map((d, i) => (i % 8 === 0 ? 4 : d));
        const post = jointPosterior(planted, breakEven)!;
        expect(post.pAnyEdge).toBeGreaterThan(0.9);
        expect(post.driverDigits.some(x => x.digit === 4)).toBe(true);
        expect(post.contracts.reduce((s, c) => s + c.pBest, 0)).toBeCloseTo(1, 6);
    });
    it('needs 200 ticks', () => { expect(jointPosterior(fair(100, 1), breakEven)).toBeNull(); });
});

describe('market gate', () => {
    it('opens only markets whose digits depart from uniform after multiple-testing control', () => {
        const g = marketGate([{ symbol: 'A', uniformityP: 1e-8 }, { symbol: 'B', uniformityP: 0.4 }, { symbol: 'C', uniformityP: null }]);
        expect(g.A.open).toBe(true);
        expect(g.B.open).toBe(false);
        expect(g.C.q).toBeNull();
    });
});
