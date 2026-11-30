import { CONTRACTS, createMarketState, processDigit } from '../quant-engine';
import { CUSUM_DESIGN, estimateArl0, readDeterioration, readMarketDeterioration, readPatternShift } from '../deterioration';
import { mulberry32 } from '../statistics';

const bernoulli = (n: number, lossRate: number, seed: number) => { const r = mulberry32(seed); return Array.from({ length: n }, () => r() >= lossRate); };
const digits = (n: number, seed: number, bias?: (i: number) => number | null) => {
    const r = mulberry32(seed);
    return Array.from({ length: n }, (_, i) => { const d = Math.floor(r() * 10); const b = bias?.(i); return b === null || b === undefined ? d : b; });
};

describe('loss deterioration detectors', () => {
    it('stays STABLE on fair outcomes across many seeds almost always', () => {
        let alarmed = 0;
        for (let seed = 1; seed <= 60; seed += 1) {
            if (readDeterioration(bernoulli(400, 0.2, seed), 0.8).level === 'ALERT') alarmed += 1;
        }
        expect(alarmed).toBeLessThanOrEqual(3);
    });
    it('flags a loss rate that steps up from 20% to 40% while the total is still small', () => {
        const series = [...bernoulli(300, 0.2, 5), ...bernoulli(60, 0.4, 6)];
        const read = readDeterioration(series, 0.8);
        expect(read.cusum).toBeGreaterThan(6);
        expect(['WATCH', 'WARNING', 'ALERT']).toContain(read.level);
        // the cumulative record still looks healthy: that is the point of looking at direction
        const losses = series.filter(v => !v).length / series.length;
        expect(losses).toBeLessThan(0.3);
    });
    it('names the current losing streak and its surprise', () => {
        const series = [...bernoulli(200, 0.2, 9), false, false, false, false, false, false, false, false];
        const read = readDeterioration(series, 0.8);
        expect(read.streak).toBeGreaterThanOrEqual(8);
        expect(read.streakSurprise).toBeGreaterThan(3);
        expect(read.level).not.toBe('STABLE');
    });
    it('sees losses arriving in bursts even when the average is fair', () => {
        const bursts = Array.from({ length: 400 }, (_, i) => !(Math.floor(i / 10) % 5 === 0));
        const read = readDeterioration(bursts, 0.8);
        expect(read.clusterP).not.toBeNull();
        expect(read.clusterP!).toBeLessThan(0.01);
        expect(read.signals.find(s => s.name === 'Clustering')!.active).toBe(true);
    });
    it('does not judge fewer than 30 trades', () => {
        expect(readDeterioration(bernoulli(20, 0.9, 1), 0.8).level).toBe('STABLE');
    });
});

describe('false alarm and detection delay are measured, not assumed', () => {
    it('raises a false alarm no more often than once per ~800 ticks on fair outcomes', () => {
        expect(estimateArl0(0.2, 0.2, { runs: 150, seed: 3 })).toBeGreaterThan(800);
        expect(estimateArl0(0.4, 0.4, { runs: 150, seed: 4 })).toBeGreaterThan(800);
    });
    it('detects a 15 point rise in the loss rate within a few hundred ticks', () => {
        expect(estimateArl0(0.2, 0.35, { runs: 150, seed: 5 })).toBeLessThan(200);
        expect(CUSUM_DESIGN.h).toBe(12);
    });
});

describe('digit pattern shift', () => {
    it('is quiet on stable digits and fires when the digit mix changes', () => {
        expect(readPatternShift(digits(800, 1)).shifted).toBe(false);
        const shifted = digits(800, 2, i => (i >= 700 && i % 2 === 0 ? 9 : null));
        const read = readPatternShift(shifted);
        expect(read.shifted).toBe(true);
        expect(read.risingDigit!.digit).toBe(9);
    });
});

describe('market level', () => {
    it('reads all six contracts and rolls up the worst level', () => {
        const state = createMarketState('R_100');
        const d = [...digits(300, 3), ...Array(40).fill(9)];
        d.forEach((digit, i) => processDigit(state, digit, 1000 + i * 2));
        const m = readMarketDeterioration(state, d);
        expect(m.contracts).toHaveLength(CONTRACTS.length);
        expect(m.contractsAffected).toBeGreaterThan(0);
        expect(m.level).not.toBe('STABLE');
    });
});
