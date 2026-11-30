// SIXFOLD INTELLIGENCE: THE SIX CONTRACTS STUDIED TOGETHER. Pure.
//
// Under 6 / 7 / 8 and Over 1 / 2 / 3 are not six games. Every one of them is a yes/no question about the SAME final digit, and
// they are nested: a digit that wins Under 6 also wins Under 7 and Under 8, a digit that wins Over 3 also wins Over 2 and Over 1.
// So:
//   * their outcomes are strongly correlated by construction (not by any market behaviour), and a "mean correlation" of six
//     nested contracts only measures that construction;
//   * six separate win-rate tests are one ten-cell question asked six ways. The honest unit of evidence is the digit
//     distribution (9 degrees of freedom), then what it implies for each contract, with all six read from one joint posterior.
//   * the number of contracts that lose together has a known distribution on fair digits (40% of ticks lose three or more,
//     not a rare event), so "multi-contract losses" only mean something as an EXCESS over that.
import { CONTRACTS, contractWins, type ContractId } from './quant-engine';
import { chiSquareSurvival, digitUniformityTest, mulberry32, sampleDigitPosterior, benjaminiHochberg } from './statistics';

export const DIGITS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] as const;
export const winningDigitsOf = (id: ContractId): number[] => DIGITS.filter(d => contractWins(id, d));
export const losingDigitsOf = (id: ContractId): number[] => DIGITS.filter(d => !contractWins(id, d));
/** Number of the six contracts a digit loses. */
export const lossCountOfDigit = (digit: number): number => CONTRACTS.filter(c => !contractWins(c.id, digit)).length;

/** Distribution of "how many of the six lose" on fair digits: index = contracts lost. */
export const EXPECTED_LOSS_COUNT: readonly number[] = (() => {
    const out = Array(CONTRACTS.length + 1).fill(0) as number[];
    DIGITS.forEach(d => { out[lossCountOfDigit(d)] += 0.1; });
    return out;
})();

/** Correlation matrix of the six win/lose outcomes implied by a digit distribution (theory, no sampling). */
export function structuralCorrelation(pDigits: readonly number[]): number[][] {
    const win = CONTRACTS.map(c => winningDigitsOf(c.id));
    const p = win.map(w => w.reduce((s, d) => s + pDigits[d], 0));
    return CONTRACTS.map((_, i) => CONTRACTS.map((__, j) => {
        if (i === j) return 1;
        const both = win[i].filter(d => win[j].includes(d)).reduce((s, d) => s + pDigits[d], 0);
        const den = Math.sqrt(p[i] * (1 - p[i]) * p[j] * (1 - p[j]));
        return den > 0 ? (both - p[i] * p[j]) / den : 0;
    }));
}
export const UNIFORM_CORRELATION = structuralCorrelation(Array(10).fill(0.1));

export type JointLossProfile = {
    n: number;
    observed: number[];
    expected: readonly number[];
    chiSquare: number;
    p: number | null;
    /** Share of ticks that lost three or more of the six, against the 40% that fair digits produce. */
    multiLossShare: number | null;
    multiLossExpected: number;
    multiLossZ: number | null;
};

export function jointLossProfile(digits: readonly number[]): JointLossProfile {
    const counts = Array(CONTRACTS.length + 1).fill(0) as number[];
    for (const d of digits) if (d >= 0 && d <= 9) counts[lossCountOfDigit(d)] += 1;
    const n = counts.reduce((a, b) => a + b, 0);
    const bins = EXPECTED_LOSS_COUNT.map((e, k) => ({ k, e })).filter(b => b.e > 0);
    const chiSquare = n ? bins.reduce((s, b) => s + (counts[b.k] - n * b.e) ** 2 / (n * b.e), 0) : 0;
    const multi = counts.slice(3).reduce((a, b) => a + b, 0);
    const multiExpected = EXPECTED_LOSS_COUNT.slice(3).reduce((a, b) => a + b, 0);
    return {
        n, observed: counts.map(c => (n ? c / n : 0)), expected: EXPECTED_LOSS_COUNT, chiSquare,
        p: n >= 50 ? chiSquareSurvival(chiSquare, bins.length - 1) : null,
        multiLossShare: n ? multi / n : null, multiLossExpected: multiExpected,
        multiLossZ: n ? (multi / n - multiExpected) / Math.sqrt((multiExpected * (1 - multiExpected)) / n) : null,
    };
}

export type ContractPosterior = {
    id: ContractId; label: string; baseline: number; breakEven: number;
    mean: number; low: number; high: number;
    /** Posterior probability that the true win probability exceeds the payout break-even rate. */
    pAboveBreakEven: number;
    /** Posterior probability that this contract has the best expected value of the six. */
    pBest: number;
};
export type JointPosterior = {
    n: number; draws: number; contracts: ContractPosterior[];
    /** Probability that AT LEAST ONE of the six truly beats its break-even rate. */
    pAnyEdge: number;
    uniformityP: number;
    /** Digits that carry the evidence (|z| >= 2), with the contracts each one pushes up or down. */
    driverDigits: { digit: number; share: number; z: number; helps: ContractId[]; hurts: ContractId[] }[];
};

/**
 * All six contracts from ONE Dirichlet posterior over the ten digits, so the contracts are judged jointly and their shared
 * structure is respected. `breakEven` is askPrice / payout from a real Deriv proposal; where it is missing the caller passes
 * a conservative stand-in and says so.
 */
export function jointPosterior(digits: readonly number[], breakEven: Record<ContractId, number>, opts: { draws?: number; seed?: number } = {}): JointPosterior | null {
    const { draws = 1500, seed = 7 } = opts;
    const uniformity = digitUniformityTest(digits);
    if (uniformity.n < 200) return null;
    const rng = mulberry32(seed);
    const samples = CONTRACTS.map(() => [] as number[]);
    const aboveCounts = Array(CONTRACTS.length).fill(0) as number[];
    const bestCounts = Array(CONTRACTS.length).fill(0) as number[];
    let anyEdge = 0;
    const win = CONTRACTS.map(c => winningDigitsOf(c.id));
    for (let r = 0; r < draws; r += 1) {
        const p = sampleDigitPosterior(uniformity.counts, rng);
        let bestValue = -Infinity, bestIndex = 0, any = false;
        CONTRACTS.forEach((c, i) => {
            const pc = win[i].reduce((s, d) => s + p[d], 0);
            samples[i].push(pc);
            const ratio = pc / breakEven[c.id];
            if (ratio > 1) { aboveCounts[i] += 1; any = true; }
            if (ratio > bestValue) { bestValue = ratio; bestIndex = i; }
        });
        bestCounts[bestIndex] += 1;
        if (any) anyEdge += 1;
    }
    const quantile = (v: number[], q: number) => { const s = [...v].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.max(0, Math.floor(q * s.length)))]; };
    const contracts: ContractPosterior[] = CONTRACTS.map((c, i) => ({
        id: c.id, label: c.label, baseline: c.baseline, breakEven: breakEven[c.id],
        mean: samples[i].reduce((a, b) => a + b, 0) / draws, low: quantile(samples[i], 0.05), high: quantile(samples[i], 0.95),
        pAboveBreakEven: aboveCounts[i] / draws, pBest: bestCounts[i] / draws,
    }));
    const driverDigits = DIGITS.filter(d => Math.abs(uniformity.z[d]) >= 2).map(d => ({
        digit: d, share: uniformity.shares[d], z: uniformity.z[d],
        helps: CONTRACTS.filter(c => contractWins(c.id, d)).map(c => c.id),
        hurts: CONTRACTS.filter(c => !contractWins(c.id, d)).map(c => c.id),
    }));
    return { n: uniformity.n, draws, contracts, pAnyEdge: anyEdge / draws, uniformityP: uniformity.p, driverDigits };
}

/** Hierarchical gate: contract edges are only entertained in markets whose digits depart from uniform at BH q <= alpha. */
export function marketGate(markets: readonly { symbol: string; uniformityP: number | null }[], alpha = 0.1): Record<string, { q: number | null; open: boolean }> {
    const testable = markets.filter(m => m.uniformityP !== null);
    const q = benjaminiHochberg(testable.map(m => m.uniformityP as number));
    const out: Record<string, { q: number | null; open: boolean }> = {};
    markets.forEach(m => { out[m.symbol] = { q: null, open: false }; });
    testable.forEach((m, i) => { out[m.symbol] = { q: q[i], open: q[i] <= alpha }; });
    return out;
}
