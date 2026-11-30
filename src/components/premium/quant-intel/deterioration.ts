// SIXFOLD INTELLIGENCE: EARLY DETERIORATION DETECTION. Pure.
//
// Accumulated losses tell you a bad run has already happened. These detectors look at how the LOSS PATTERN is changing, so a
// shift can be flagged while it is still small:
//
//   CUSUM      Page's one-sided cumulative sum on the loss indicator, in standard deviations of the expected loss rate. It
//              adds up small, persistent excesses that no single window shows. Parameters are chosen by simulation, see
//              CUSUM_DESIGN and estimateArl0: on fair digits it raises a false alarm about once per 2,000-4,000 ticks per
//              contract, and it catches a 15 point jump in the loss rate in roughly 60-100 ticks.
//   EWMA       exponentially weighted loss rate against its control limit (fast, smooth confirmation).
//   STREAK     how surprising the current losing streak is, given the expected loss rate and the number of trades.
//   CLUSTERING variance of loss counts across blocks of ten: losses arriving in bursts, not evenly.
//   PATTERN    did the DIGITS that are doing the losing change, recent against reference?
//
// None of these predicts the next digit. They say that the recent loss pattern no longer looks like the fair-digit pattern.
import { CONTRACTS, type ContractId, type MarketState } from './quant-engine';
import { chiSquareSurvival, digitHomogeneityTest, mulberry32 } from './statistics';

/** Reference value (in standard deviations) and decision threshold of the CUSUM, fixed by the simulation in estimateArl0. */
export const CUSUM_DESIGN = { k: 0.25, h: 12, falseAlarmTicks: '2,000 to 4,000' } as const;
const EWMA_LAMBDA = 0.1;
const EWMA_LIMIT = 2.5;
const BLOCK = 10;
const CLUSTER_BLOCKS = 20;

export type DeteriorationLevel = 'STABLE' | 'WATCH' | 'WARNING' | 'ALERT';
export type DeteriorationSignal = { name: string; active: boolean; detail: string };
export type DeteriorationRead = {
    id?: ContractId;
    n: number;
    level: DeteriorationLevel;
    expectedLossRate: number;
    recentLossRate: number | null;
    /** CUSUM statistic in standard deviations, and the threshold it is compared with. */
    cusum: number;
    cusumThreshold: number;
    ewmaZ: number | null;
    streak: number;
    streakSurprise: number;
    clusterP: number | null;
    signals: DeteriorationSignal[];
};

const clampLevel = (cusum: number, ewmaZ: number | null, streakSurprise: number, clusterP: number | null): DeteriorationLevel => {
    const h = CUSUM_DESIGN.h;
    if (cusum >= h && (ewmaZ ?? 0) >= EWMA_LIMIT) return 'ALERT';
    if (cusum >= 0.75 * h) return 'WARNING';
    if (cusum >= 0.5 * h || streakSurprise >= 3 || (clusterP !== null && clusterP < 0.01)) return 'WATCH';
    return 'STABLE';
};

/** Reads one contract's win/loss series against its fair-odds loss rate. `outcomes` is oldest to newest, true = win. */
export function readDeterioration(outcomes: readonly boolean[], baseline: number): DeteriorationRead {
    const q0 = 1 - baseline;
    const sd = Math.sqrt(q0 * (1 - q0));
    const n = outcomes.length;
    let cusum = 0;
    let ewma = q0;
    const ewmaSd = sd * Math.sqrt(EWMA_LAMBDA / (2 - EWMA_LAMBDA));
    for (let i = Math.max(0, n - 600); i < n; i += 1) {
        const loss = outcomes[i] ? 0 : 1;
        cusum = Math.max(0, cusum + (loss - q0) / sd - CUSUM_DESIGN.k);
        ewma = EWMA_LAMBDA * loss + (1 - EWMA_LAMBDA) * ewma;
    }
    const ewmaZ = n >= 30 ? (ewma - q0) / ewmaSd : null;
    let streak = 0;
    for (let i = n - 1; i >= 0 && !outcomes[i]; i -= 1) streak += 1;
    const streakProbability = streak === 0 ? 1 : Math.min(1, n * (1 - q0) * q0 ** streak);
    const streakSurprise = streak === 0 ? 0 : -Math.log10(Math.max(1e-12, streakProbability));

    let clusterP: number | null = null;
    if (n >= BLOCK * CLUSTER_BLOCKS) {
        const recent = outcomes.slice(-BLOCK * CLUSTER_BLOCKS);
        const counts: number[] = [];
        for (let b = 0; b < CLUSTER_BLOCKS; b += 1) counts.push(recent.slice(b * BLOCK, (b + 1) * BLOCK).filter(v => !v).length);
        const mean = counts.reduce((a, c) => a + c, 0) / counts.length;
        const variance = counts.reduce((a, c) => a + (c - mean) ** 2, 0);
        const expectedVar = BLOCK * q0 * (1 - q0);
        clusterP = chiSquareSurvival(variance / expectedVar, CLUSTER_BLOCKS - 1);
    }
    const recentWindow = outcomes.slice(-50);
    const recentLossRate = recentWindow.length ? recentWindow.filter(v => !v).length / recentWindow.length : null;
    const level = n < 30 ? 'STABLE' : clampLevel(cusum, ewmaZ, streakSurprise, clusterP);
    const signals: DeteriorationSignal[] = [
        { name: 'CUSUM', active: cusum >= 0.5 * CUSUM_DESIGN.h, detail: `${cusum.toFixed(1)} of ${CUSUM_DESIGN.h}` },
        { name: 'EWMA', active: (ewmaZ ?? 0) >= EWMA_LIMIT, detail: ewmaZ === null ? 'needs 30 trades' : `z ${ewmaZ.toFixed(1)} of ${EWMA_LIMIT}` },
        { name: 'Streak', active: streakSurprise >= 3, detail: `${streak} in a row, surprise ${streakSurprise.toFixed(1)}` },
        { name: 'Clustering', active: clusterP !== null && clusterP < 0.01, detail: clusterP === null ? 'needs 200 trades' : `p ${clusterP.toFixed(3)}` },
    ];
    return { n, level, expectedLossRate: q0, recentLossRate, cusum, cusumThreshold: CUSUM_DESIGN.h, ewmaZ, streak, streakSurprise, clusterP, signals };
}

export type PatternShift = {
    p: number | null;
    /** The digit whose share rose the most, recent against reference, in percentage points. */
    risingDigit: { digit: number; deltaPp: number } | null;
    shifted: boolean;
};

/** Did the digit mix change? Recent window against the reference window before it. */
export function readPatternShift(series: readonly number[], recent = 100, reference = 400): PatternShift {
    const a = series.slice(-recent), b = series.slice(-(recent + reference), -recent);
    const test = digitHomogeneityTest(b, a);
    if (!test) return { p: null, risingDigit: null, shifted: false };
    const share = (v: readonly number[], d: number) => (v.length ? (v.filter(x => x === d).length / v.length) * 100 : 0);
    let best = { digit: 0, deltaPp: -Infinity };
    for (let d = 0; d <= 9; d += 1) {
        const delta = share(a, d) - share(b, d);
        if (delta > best.deltaPp) best = { digit: d, deltaPp: delta };
    }
    return { p: test.p, risingDigit: best, shifted: test.p < 0.01 };
}

export type MarketDeterioration = {
    level: DeteriorationLevel;
    contracts: DeteriorationRead[];
    pattern: PatternShift;
    /** Number of contracts at WATCH or worse. Six nested contracts move together, so this is context, not six alarms. */
    contractsAffected: number;
};

const ORDER: DeteriorationLevel[] = ['STABLE', 'WATCH', 'WARNING', 'ALERT'];
export const levelRank = (level: DeteriorationLevel) => ORDER.indexOf(level);

export function readMarketDeterioration(state: MarketState, series: readonly number[]): MarketDeterioration {
    const contracts = CONTRACTS.map(spec => ({ ...readDeterioration(state.ledgers[spec.id].outcomes, spec.baseline), id: spec.id }));
    const pattern = readPatternShift(series);
    let level = contracts.reduce<DeteriorationLevel>((worst, c) => (levelRank(c.level) > levelRank(worst) ? c.level : worst), 'STABLE');
    // A confirmed change in the digit mix raises a quiet market to WATCH, never higher on its own.
    if (pattern.shifted && level === 'STABLE') level = 'WATCH';
    return { level, contracts, pattern, contractsAffected: contracts.filter(c => c.level !== 'STABLE').length };
}

/**
 * Average run length to a CUSUM alarm, by simulation on i.i.d. losses with probability `trueLossRate`. With the true rate
 * equal to the expected one this is the false-alarm interval, with a higher one it is the detection delay. Seeded.
 */
export function estimateArl0(expectedLossRate: number, trueLossRate: number, opts: { runs?: number; maxTicks?: number; seed?: number } = {}): number {
    const { runs = 300, maxTicks = 20000, seed = 1 } = opts;
    const rng = mulberry32(seed);
    const sd = Math.sqrt(expectedLossRate * (1 - expectedLossRate));
    let total = 0;
    for (let r = 0; r < runs; r += 1) {
        let s = 0, t = 0;
        for (; t < maxTicks; t += 1) {
            s = Math.max(0, s + ((rng() < trueLossRate ? 1 : 0) - expectedLossRate) / sd - CUSUM_DESIGN.k);
            if (s >= CUSUM_DESIGN.h) break;
        }
        total += t + 1;
    }
    return total / runs;
}
