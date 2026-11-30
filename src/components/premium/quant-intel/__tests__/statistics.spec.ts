import {
    benjaminiHochberg, chiSquareSurvival, digitHomogeneityTest, digitUniformityTest, effectiveSampleSize, meanDifference, mulberry32,
    normalSurvival, runsTest, sampleDigitPosterior, serialDependenceTest, spearman, wilsonBounds, winRateAbove,
} from '../statistics';

const randomDigits = (n: number, seed: number) => { const r = mulberry32(seed); return Array.from({ length: n }, () => Math.floor(r() * 10)); };

describe('distribution tails', () => {
    it('matches textbook chi-square critical values', () => {
        expect(chiSquareSurvival(3.841, 1)).toBeCloseTo(0.05, 2);
        expect(chiSquareSurvival(16.919, 9)).toBeCloseTo(0.05, 2);
        expect(chiSquareSurvival(21.666, 9)).toBeCloseTo(0.01, 2);
        expect(chiSquareSurvival(0, 9)).toBe(1);
        expect(chiSquareSurvival(103.0, 81)).toBeCloseTo(0.05, 1);
    });
    it('matches the normal tail', () => {
        expect(normalSurvival(0)).toBeCloseTo(0.5, 6);
        expect(normalSurvival(1.645)).toBeCloseTo(0.05, 3);
        expect(normalSurvival(-1.645)).toBeCloseTo(0.95, 3);
    });
});

describe('seeded generator', () => {
    it('is reproducible and different across seeds', () => {
        expect(randomDigits(50, 7)).toEqual(randomDigits(50, 7));
        expect(randomDigits(50, 7)).not.toEqual(randomDigits(50, 8));
    });
});

describe('digit uniformity', () => {
    it('does not reject fair digits and rejects a skewed market', () => {
        expect(digitUniformityTest(randomDigits(5000, 11)).p).toBeGreaterThan(0.01);
        const skew = randomDigits(5000, 12).map((d, i) => (i % 5 === 0 ? 9 : d));
        const t = digitUniformityTest(skew);
        expect(t.p).toBeLessThan(1e-6);
        expect(t.z[9]).toBeGreaterThan(5);
    });
    it('reports no evidence below 50 ticks', () => {
        expect(digitUniformityTest([1, 2, 3]).p).toBe(1);
    });
});

describe('serial dependence', () => {
    it('finds none in fair digits and finds a planted lag-1 dependence', () => {
        expect(serialDependenceTest(randomDigits(6000, 21), 1)!.p).toBeGreaterThan(0.01);
        const r = mulberry32(22);
        const dep: number[] = [5];
        for (let i = 1; i < 6000; i += 1) dep.push(r() < 0.4 ? dep[i - 1] : Math.floor(r() * 10));
        expect(serialDependenceTest(dep, 1)!.p).toBeLessThan(1e-6);
    });
    it('needs enough ticks to fill the table', () => {
        expect(serialDependenceTest(randomDigits(300, 1), 1)).toBeNull();
    });
});

describe('homogeneity and runs', () => {
    it('detects a distribution shift between two windows', () => {
        const a = randomDigits(600, 31), b = randomDigits(600, 32).map((d, i) => (i % 3 === 0 ? 0 : d));
        expect(digitHomogeneityTest(a, b)!.p).toBeLessThan(0.001);
        expect(digitHomogeneityTest(a, randomDigits(600, 33))!.p).toBeGreaterThan(0.01);
    });
    it('flags clustered outcomes', () => {
        const clustered = Array.from({ length: 200 }, (_, i) => Math.floor(i / 20) % 2 === 0);
        expect(runsTest(clustered)!.z).toBeLessThan(-5);
        const r = mulberry32(5);
        expect(runsTest(Array.from({ length: 2000 }, () => r() < 0.6))!.p).toBeGreaterThan(0.01);
    });
});

describe('win-rate test against the payout break-even', () => {
    it('is not significant at fair odds when break-even is above them', () => {
        // Under 8 fair 80%, break-even ~84.2% with a 5% margin: a fair 80% win rate must not look like an edge.
        expect(winRateAbove(4000, 5000, 0.842).p).toBeGreaterThan(0.99);
    });
    it('is significant for a real gap and shrinks with effective sample size', () => {
        const strong = winRateAbove(4450, 5000, 0.842);
        expect(strong.p).toBeLessThan(1e-6);
        expect(winRateAbove(4450, 5000, 0.842, 200).p).toBeGreaterThan(strong.p);
    });
});

describe('multiple testing', () => {
    it('Benjamini-Hochberg keeps input order and is monotone', () => {
        const q = benjaminiHochberg([0.01, 0.04, 0.03, 0.9]);
        expect(q[0]).toBeCloseTo(0.04, 6);
        expect(q[2]).toBeCloseTo(0.0533333, 5);
        expect(q[1]).toBeCloseTo(0.0533333, 5);
        expect(q[3]).toBeCloseTo(0.9, 6);
        expect(benjaminiHochberg([])).toEqual([]);
    });
});

describe('intervals and dependence', () => {
    it('Wilson interval brackets the estimate', () => {
        const w = wilsonBounds(60, 100);
        expect(w.low).toBeLessThan(0.6);
        expect(w.high).toBeGreaterThan(0.6);
        expect(wilsonBounds(0, 0)).toEqual({ low: 0, high: 1 });
    });
    it('effective sample size drops for sticky outcomes', () => {
        const sticky = Array.from({ length: 400 }, (_, i) => Math.floor(i / 10) % 2 === 0);
        expect(effectiveSampleSize(sticky)).toBeLessThan(120);
        const r = mulberry32(3);
        expect(effectiveSampleSize(Array.from({ length: 4000 }, () => r() < 0.7))).toBeGreaterThan(3000);
    });
});

describe('rank correlation and mean difference', () => {
    it('Spearman recovers a monotone relation and a null one', () => {
        const x = Array.from({ length: 60 }, (_, i) => i);
        expect(spearman(x, x.map(v => v * 2 + 1))!.rho).toBeCloseTo(1, 6);
        const r = mulberry32(9);
        const noise = spearman(x, x.map(() => r()))!;
        expect(Math.abs(noise.rho)).toBeLessThan(0.4);
        expect(spearman([1, 2], [1, 2])).toBeNull();
    });
    it('detects a shifted mean', () => {
        const r = mulberry32(4);
        const a = Array.from({ length: 200 }, () => r()), b = Array.from({ length: 200 }, () => r() + 0.3);
        expect(meanDifference(a, b)!.p).toBeLessThan(0.001);
    });
});

describe('Dirichlet posterior', () => {
    it('sums to one and centres on the observed shares', () => {
        const rng = mulberry32(1);
        const counts = [50, 50, 50, 50, 50, 50, 50, 50, 50, 450];
        const draws = Array.from({ length: 300 }, () => sampleDigitPosterior(counts, rng));
        for (const d of draws.slice(0, 5)) expect(d.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
        const mean9 = draws.reduce((s, d) => s + d[9], 0) / draws.length;
        expect(mean9).toBeGreaterThan(0.4);
        expect(mean9).toBeLessThan(0.5);
    });
});
