// SIXFOLD INTELLIGENCE: REPLAY AND OUT-OF-SAMPLE LAB. Pure and deterministic.
//
// The engine can show how a conclusion is built. This file asks the harder question: does any of it still hold on ticks the
// engine had not yet seen? Three claims are put to the test, each against a reference built the same way:
//
//   1. DANGER SCORE    does a higher danger score come before a worse next window? (rank correlation, then calibrated by band)
//   2. DETERIORATION   do the CUSUM / EWMA / streak / clustering alarms come before worse windows than calm periods do?
//   3. WATCHLIST RULE  contracts the rule promotes from a training block: do they beat the payout break-even on the NEXT,
//                      untouched block?
//
// Method. Every signal is computed by the SAME engine code that runs live (processDigit, analyzeMarket,
// readMarketDeterioration), one tick at a time, from the digits up to that tick and nothing later. The realised outcome is then
// read from the digits AFTER it. Nothing in the danger score or the detectors is fitted, so a causal replay is already out of
// sample; the watchlist rule does estimate from data, so it is run in rolling train -> test blocks.
//
// The reference ("what chance alone produces") comes from re-running the identical procedure on shuffled copies of the same real
// digits (marginal frequencies kept, time order destroyed) and, for the rule's false-positive rate, on fair-die digits. Those
// references are seeded SIMULATIONS used only to calibrate p-values. They are never shown as market data and never feed a signal.
import {
    analyzeMarket, CONTRACTS, contractWins, createMarketState, processDigit, seriesOf, validDigit, type ContractId, type MarketIntelligence,
} from './quant-engine';
import { levelRank, readMarketDeterioration, type DeteriorationLevel } from './deterioration';
import { marketGate } from './joint';
import {
    benjaminiHochberg, digitUniformityTest, effectiveSampleSize, mulberry32, normalSurvival, spearman, wilsonBounds, winRateAbove,
} from './statistics';

export type LabMarket = { symbol: string; digits: readonly number[] };
export type BreakEvenFn = (symbol: string, id: ContractId) => number;
export type LabVerdict = 'EVIDENCE' | 'NO EVIDENCE' | 'INCONCLUSIVE';
export type DangerBand = MarketIntelligence['dangerBand'];

export type LabOptions = {
    /** Ticks read after each evaluation point to see what happened next. */
    horizon: number;
    /** Spacing of evaluation points. At least `horizon` keeps the windows from overlapping. */
    step: number;
    /** Ticks given to the engine before the first evaluation, so its windows have matured. */
    warmup: number;
    /** Shuffled replicates, and fair-die replicates, behind every reference distribution. */
    shuffles: number;
    seed: number;
    /** Family-wise level for the three headline tests; each one gets alpha / 3. */
    alpha: number;
    /** Rolling blocks for the watchlist rule: estimate on `train` ticks, judge on the next `test`. */
    train: number;
    test: number;
    /** The watchlist rule's own thresholds, as on the page: BH q for contracts, BH level for the market gate. */
    ruleQ: number;
    ruleGateAlpha: number;
};

export const LAB_DEFAULTS: LabOptions = {
    horizon: 50, step: 50, warmup: 300, shuffles: 99, seed: 20261130, alpha: 0.05, train: 1000, test: 250, ruleQ: 0.1, ruleGateAlpha: 0.1,
};

export const DANGER_BANDS: readonly DangerBand[] = ['LOW', 'MODERATE', 'ELEVATED', 'HIGH', 'CRITICAL'];
export const DETERIORATION_LEVELS: readonly DeteriorationLevel[] = ['STABLE', 'WATCH', 'WARNING', 'ALERT'];
/** A window counts as "bad" when its mean excess loss across the six contracts is at least this many standard deviations. */
export const BAD_WINDOW_Z = 1;
const MIN_POINTS = 40;
const MIN_ALARM_POINTS = 5;
const MIN_PICKS = 10;
const HEADLINE_TESTS = 3;

/** Fewest shuffles for which a permutation p-value can reach `alphaEach` at all (the smallest p is 1 / (shuffles + 1)). */
export const minShufflesFor = (alphaEach: number): number => Math.max(1, Math.ceil(1 / alphaEach - 1 - 1e-9));
export const alphaEachOf = (options: Pick<LabOptions, 'alpha'>): number => options.alpha / HEADLINE_TESTS;
/** Digits needed for at least 40 evaluation points and 4 test blocks. */
export const labMinimumDigits = (options: Pick<LabOptions, 'warmup' | 'step' | 'horizon' | 'train' | 'test'>): number =>
    Math.max(options.warmup + MIN_POINTS * options.step + options.horizon, options.train + 4 * options.test);

const tickSeconds = (symbol: string) => (symbol.startsWith('1HZ') ? 1 : 2);
const mean = (values: readonly number[]): number | null => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);
const quantileOf = (values: readonly number[], q: number): number | null => {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))];
};
/** One-sided permutation p-value with the +1 correction: how often chance did at least as well as the real data. */
const permutationP = (real: number | null, nulls: readonly number[]): number | null =>
    real === null || !nulls.length ? null : (1 + nulls.filter(value => value >= real).length) / (1 + nulls.length);
/** z such that P(Z >= z) = upperTail, by bisection on the normal tail. */
export function normalQuantile(upperTail: number): number {
    if (!(upperTail > 0 && upperTail < 1)) return upperTail <= 0 ? Infinity : -Infinity;
    let low = -10, high = 10;
    for (let i = 0; i < 80; i += 1) {
        const mid = (low + high) / 2;
        if (normalSurvival(mid) > upperTail) low = mid; else high = mid;
    }
    return (low + high) / 2;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Reference series. Seeded, reproducible, validation only.
// ---------------------------------------------------------------------------------------------------------------------------

/** Fisher-Yates shuffle of a copy: same digits, same frequencies, no time order. */
export function shuffled(series: readonly number[], rng: () => number): number[] {
    const out = series.slice();
    for (let i = out.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rng() * (i + 1));
        const held = out[i]; out[i] = out[j]; out[j] = held;
    }
    return out;
}
/** Independent fair-die digits from a seeded generator: the "no edge anywhere" reference. Never market data. */
export function fairDigitNull(length: number, rng: () => number): number[] {
    const out: number[] = [];
    for (let i = 0; i < length; i += 1) out.push(Math.min(9, Math.floor(rng() * 10)));
    return out;
}
const seedFor = (base: number, kind: number, replicate: number, market: number) => (base + kind * 1_000_003 + replicate * 7_919 + market * 104_729) >>> 0;

// ---------------------------------------------------------------------------------------------------------------------------
// What happened next
// ---------------------------------------------------------------------------------------------------------------------------

/**
 * Realised loss of the six contracts over a window of digits that FOLLOWED a signal. `z` is the mean over the six contracts of
 * (losses - expected) / sd against each contract's fair loss rate; `excessPp` is the same in percentage points.
 */
export function nextWindowStats(window: readonly number[]): { z: number; excessPp: number } | null {
    const n = window.length;
    if (n < 10) return null;
    let zSum = 0, excess = 0;
    for (const spec of CONTRACTS) {
        const q = 1 - spec.baseline;
        let losses = 0;
        for (const digit of window) if (!contractWins(spec.id, digit)) losses += 1;
        zSum += (losses - n * q) / Math.sqrt(n * q * (1 - q));
        excess += losses / n - q;
    }
    return { z: zSum / CONTRACTS.length, excessPp: (excess / CONTRACTS.length) * 100 };
}

export type ReplaySample = {
    /** Digits the engine had seen when the signal was read. The signal uses these and nothing after them. */
    seen: number;
    danger: number;
    dangerBand: DangerBand;
    level: DeteriorationLevel;
    cusumAlarm: boolean;
    nextZ: number;
    nextExcessPp: number;
};

/**
 * Feeds a digit series through the live engine one tick at a time. At each evaluation point it reads the engine's danger score
 * and deterioration state, then looks at the following `horizon` digits for what actually happened. Ticks are indexed in order
 * (no timestamps are used), the way a contiguous ticks_history stretch is.
 */
export function walkForward(series: readonly number[], symbol: string, options: Pick<LabOptions, 'horizon' | 'step' | 'warmup'>): ReplaySample[] {
    const { horizon, step, warmup } = options;
    const state = createMarketState(symbol);
    const seconds = tickSeconds(symbol);
    const samples: ReplaySample[] = [];
    for (let i = 0; i < series.length; i += 1) {
        processDigit(state, series[i], (i + 1) * seconds);
        const seen = i + 1;
        if (seen < warmup || (seen - warmup) % step !== 0 || seen + horizon > series.length) continue;
        const next = nextWindowStats(series.slice(seen, seen + horizon));
        if (!next) continue;
        const intelligence = analyzeMarket(state, symbol);
        const deterioration = readMarketDeterioration(state, seriesOf(state));
        samples.push({
            seen, danger: intelligence.danger, dangerBand: intelligence.dangerBand, level: deterioration.level,
            cusumAlarm: deterioration.contracts.some(c => c.cusum >= c.cusumThreshold), nextZ: next.z, nextExcessPp: next.excessPp,
        });
    }
    return samples;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Tests 1 and 2: danger score and deterioration alarms
// ---------------------------------------------------------------------------------------------------------------------------

export type BandRow = {
    label: string;
    n: number;
    meanZ: number | null;
    meanExcessPp: number | null;
    badShare: number | null;
    badLow: number | null;
    badHigh: number | null;
    /** The same band on shuffled copies of the same digits: what chance alone gives. */
    nullN: number;
    nullMeanZ: number | null;
    nullBadShare: number | null;
};

function bandRows<K extends string>(keys: readonly K[], real: readonly ReplaySample[], nulls: readonly ReplaySample[], keyOf: (sample: ReplaySample) => K): BandRow[] {
    return keys.map(label => {
        const inBand = real.filter(sample => keyOf(sample) === label);
        const nullBand = nulls.filter(sample => keyOf(sample) === label);
        const bad = inBand.filter(sample => sample.nextZ >= BAD_WINDOW_Z).length;
        const interval = inBand.length ? wilsonBounds(bad, inBand.length) : null;
        return {
            label, n: inBand.length, meanZ: mean(inBand.map(s => s.nextZ)), meanExcessPp: mean(inBand.map(s => s.nextExcessPp)),
            badShare: inBand.length ? bad / inBand.length : null, badLow: interval?.low ?? null, badHigh: interval?.high ?? null,
            nullN: nullBand.length, nullMeanZ: mean(nullBand.map(s => s.nextZ)),
            nullBadShare: nullBand.length ? nullBand.filter(s => s.nextZ >= BAD_WINDOW_Z).length / nullBand.length : null,
        };
    });
}

export type DangerCalibration = {
    points: number;
    rho: number | null;
    /** Chance of a rank correlation at least this high on shuffled copies of the same digits. */
    p: number | null;
    nullRhoMean: number | null;
    /** The smallest rank correlation this run could have flagged at the headline level. */
    nullRhoCritical: number | null;
    bands: BandRow[];
    elevatedMinusLow: { difference: number; elevatedN: number; lowN: number } | null;
    verdict: LabVerdict;
};

const rankCorrelation = (samples: readonly ReplaySample[]): number | null =>
    spearman(samples.map(s => s.danger), samples.map(s => s.nextZ))?.rho ?? null;

function decide(p: number | null, effect: number | null, enough: boolean, alphaEach: number): LabVerdict {
    if (!enough || p === null) return 'INCONCLUSIVE';
    return p <= alphaEach && (effect ?? 0) > 0 ? 'EVIDENCE' : 'NO EVIDENCE';
}

export function calibrateDanger(real: readonly ReplaySample[], nullRuns: readonly (readonly ReplaySample[])[], alphaEach: number): DangerCalibration {
    const rho = rankCorrelation(real);
    const nullRhos = nullRuns.map(rankCorrelation).filter((v): v is number => v !== null);
    const p = permutationP(rho, nullRhos);
    const elevated = real.filter(s => s.dangerBand === 'ELEVATED' || s.dangerBand === 'HIGH' || s.dangerBand === 'CRITICAL');
    const low = real.filter(s => s.dangerBand === 'LOW');
    const elevatedMean = mean(elevated.map(s => s.nextZ)), lowMean = mean(low.map(s => s.nextZ));
    const enough = real.length >= MIN_POINTS && nullRuns.length >= minShufflesFor(alphaEach);
    return {
        points: real.length, rho, p, nullRhoMean: mean(nullRhos), nullRhoCritical: quantileOf(nullRhos, 1 - alphaEach),
        bands: bandRows(DANGER_BANDS, real, nullRuns.flat(), s => s.dangerBand),
        elevatedMinusLow: elevatedMean !== null && lowMean !== null ? { difference: elevatedMean - lowMean, elevatedN: elevated.length, lowN: low.length } : null,
        verdict: decide(p, rho, enough, alphaEach),
    };
}

export type DeteriorationCheck = {
    points: number;
    alarmPoints: number;
    calmPoints: number;
    alarmMeanZ: number | null;
    calmMeanZ: number | null;
    /** Mean next-window excess loss after a WATCH-or-worse reading minus after a STABLE one. Null below 5 points in either group. */
    separation: number | null;
    p: number | null;
    levels: BandRow[];
    /** Share of evaluation points at WATCH or worse: real digits against shuffled copies. */
    prevalence: { real: number | null; nullMean: number | null; nullLow: number | null; nullHigh: number | null; p: number | null };
    verdict: LabVerdict;
};

const alarmed = (sample: ReplaySample) => levelRank(sample.level) >= 1;
function separationOf(samples: readonly ReplaySample[]): number | null {
    const alarm = samples.filter(alarmed), calm = samples.filter(s => !alarmed(s));
    if (alarm.length < MIN_ALARM_POINTS || calm.length < MIN_ALARM_POINTS) return null;
    return (mean(alarm.map(s => s.nextZ)) ?? 0) - (mean(calm.map(s => s.nextZ)) ?? 0);
}

export function checkDeterioration(real: readonly ReplaySample[], nullRuns: readonly (readonly ReplaySample[])[], alphaEach: number): DeteriorationCheck {
    const separation = separationOf(real);
    const nullSeparations = nullRuns.map(separationOf).filter((v): v is number => v !== null);
    const p = permutationP(separation, nullSeparations);
    const alarm = real.filter(alarmed), calm = real.filter(s => !alarmed(s));
    const share = (samples: readonly ReplaySample[]) => (samples.length ? samples.filter(alarmed).length / samples.length : null);
    const realPrevalence = share(real);
    const nullPrevalences = nullRuns.map(share).filter((v): v is number => v !== null);
    const enough = real.length >= MIN_POINTS && nullRuns.length >= minShufflesFor(alphaEach) && separation !== null;
    return {
        points: real.length, alarmPoints: alarm.length, calmPoints: calm.length,
        alarmMeanZ: mean(alarm.map(s => s.nextZ)), calmMeanZ: mean(calm.map(s => s.nextZ)), separation, p,
        levels: bandRows(DETERIORATION_LEVELS, real, nullRuns.flat(), s => s.level),
        prevalence: {
            real: realPrevalence, nullMean: mean(nullPrevalences), nullLow: quantileOf(nullPrevalences, 0.025), nullHigh: quantileOf(nullPrevalences, 0.975),
            p: permutationP(realPrevalence, nullPrevalences),
        },
        verdict: decide(p, separation, enough, alphaEach),
    };
}

// ---------------------------------------------------------------------------------------------------------------------------
// Test 3: the watchlist rule, out of sample
// ---------------------------------------------------------------------------------------------------------------------------

export type Promotion = {
    block: number; symbol: string; contract: ContractId;
    trainRate: number; q: number; breakEven: number;
    /** Result on the NEXT block, which the decision never saw. */
    testWins: number; testN: number;
};
export type WatchlistRun = {
    blocks: number;
    /** Market-blocks the rule was asked about: blocks x markets. */
    opportunities: number;
    gateOpen: number;
    /** Every contract that cleared the rule, and the single best one per market-block (the "top pick"). */
    promoted: Promotion[];
    top: Promotion[];
    /** Buying every contract in every market-block, for scale: profit per 1 staked is baselineProfit / baselineTrades. */
    baselineProfit: number;
    baselineTrades: number;
};

const usableBreakEven = (value: number) => Number.isFinite(value) && value > 0 && value < 1;

/**
 * The page's statistical watchlist rule, replayed in rolling blocks. At each block boundary it sees ONLY the previous `train`
 * ticks: payout break-even test with the effective sample size, Benjamini-Hochberg across every market and contract, the market
 * non-uniformity gate, and a positive expected value. It then records what each promoted contract did on the next `test` ticks.
 * The page's danger < 60 filter is judged separately (test 1); leaving it out here can only make the rule promote more.
 */
export function watchlistWalkForward(markets: readonly LabMarket[], breakEven: BreakEvenFn, options: Pick<LabOptions, 'train' | 'test' | 'ruleQ' | 'ruleGateAlpha'>): WatchlistRun {
    const { train, test, ruleQ, ruleGateAlpha } = options;
    const usable = markets.filter(m => m.digits.length >= train + test);
    const blocks = usable.length ? Math.min(...usable.map(m => Math.floor((m.digits.length - train) / test))) : 0;
    const run: WatchlistRun = { blocks, opportunities: blocks * usable.length, gateOpen: 0, promoted: [], top: [], baselineProfit: 0, baselineTrades: 0 };
    for (let block = 0; block < blocks; block += 1) {
        const start = train + block * test;
        const gate = marketGate(usable.map(m => ({ symbol: m.symbol, uniformityP: digitUniformityTest(m.digits.slice(start - train, start)).p })), ruleGateAlpha);
        run.gateOpen += usable.filter(m => gate[m.symbol]?.open).length;
        type Row = { symbol: string; contract: ContractId; rate: number; breakEven: number; p: number; testWins: number; testN: number };
        const rows: Row[] = [];
        for (const market of usable) {
            const trainDigits = market.digits.slice(start - train, start);
            const testDigits = market.digits.slice(start, start + test);
            for (const spec of CONTRACTS) {
                const b = breakEven(market.symbol, spec.id);
                if (!usableBreakEven(b)) continue;
                const outcomes = trainDigits.slice(1).map(digit => contractWins(spec.id, digit));
                const wins = outcomes.filter(Boolean).length;
                const testWins = testDigits.filter(digit => contractWins(spec.id, digit)).length;
                rows.push({
                    symbol: market.symbol, contract: spec.id, rate: wins / outcomes.length, breakEven: b,
                    p: winRateAbove(wins, outcomes.length, b, effectiveSampleSize(outcomes)).p, testWins, testN: testDigits.length,
                });
                run.baselineProfit += testWins / b - testDigits.length;
                run.baselineTrades += testDigits.length;
            }
        }
        const q = benjaminiHochberg(rows.map(r => r.p));
        const promoted = rows.map((row, i) => ({ row, q: q[i] })).filter(({ row, q: qv }) => qv <= ruleQ && gate[row.symbol]?.open && row.rate > row.breakEven);
        const best = new Map<string, Promotion>();
        for (const { row, q: qv } of promoted) {
            const promotion: Promotion = { block, symbol: row.symbol, contract: row.contract, trainRate: row.rate, q: qv, breakEven: row.breakEven, testWins: row.testWins, testN: row.testN };
            run.promoted.push(promotion);
            const held = best.get(row.symbol);
            if (!held || promotion.trainRate / promotion.breakEven > held.trainRate / held.breakEven) best.set(row.symbol, promotion);
        }
        run.top.push(...best.values());
    }
    return run;
}

export type ContractOutOfSample = { contract: ContractId; picks: number; trades: number; winRate: number | null; breakEven: number | null; evPerStake: number | null };
export type WatchlistSummary = {
    blocks: number;
    opportunities: number;
    gateOpenShare: number | null;
    contractsPromoted: number;
    topPicks: number;
    /** Share of market-blocks in which the rule promoted anything. */
    promotionRate: number | null;
    trades: number;
    wins: number;
    winRate: number | null;
    /** Trade-weighted payout break-even of the picks. */
    breakEven: number | null;
    /** Realised profit per 1 staked on the picks' untouched blocks. */
    evPerStake: number | null;
    z: number | null;
    /** One-sided: did the picks win MORE often than break-even on untouched ticks? */
    p: number | null;
    /** Buying everything, for scale. */
    baselineEvPerStake: number | null;
    /** The smallest edge over break-even (percentage points) these trades could have flagged at the headline level. */
    detectableEdgePp: number | null;
    byContract: ContractOutOfSample[];
};

export function summariseWatchlist(run: WatchlistRun, alphaEach: number): WatchlistSummary {
    const pooled = (picks: readonly Promotion[]) => {
        let trades = 0, wins = 0, breakEvenWeight = 0, variance = 0, profit = 0;
        for (const pick of picks) {
            trades += pick.testN; wins += pick.testWins; breakEvenWeight += pick.testN * pick.breakEven;
            variance += pick.testN * pick.breakEven * (1 - pick.breakEven);
            profit += pick.testWins / pick.breakEven - pick.testN;
        }
        return { trades, wins, breakEven: trades ? breakEvenWeight / trades : null, variance, profit };
    };
    const all = pooled(run.top);
    const z = all.trades && all.variance > 0 ? (all.wins - all.breakEven! * all.trades) / Math.sqrt(all.variance) : null;
    const marketBlocks = new Set(run.top.map(pick => `${pick.block}|${pick.symbol}`)).size;
    return {
        blocks: run.blocks, opportunities: run.opportunities,
        gateOpenShare: run.opportunities ? run.gateOpen / run.opportunities : null,
        contractsPromoted: run.promoted.length, topPicks: run.top.length,
        promotionRate: run.opportunities ? marketBlocks / run.opportunities : null,
        trades: all.trades, wins: all.wins, winRate: all.trades ? all.wins / all.trades : null, breakEven: all.breakEven,
        evPerStake: all.trades ? all.profit / all.trades : null, z, p: z === null ? null : normalSurvival(z),
        baselineEvPerStake: run.baselineTrades ? run.baselineProfit / run.baselineTrades : null,
        detectableEdgePp: all.trades && all.variance > 0 ? normalQuantile(alphaEach) * (Math.sqrt(all.variance) / all.trades) * 100 : null,
        byContract: CONTRACTS.map(spec => {
            const picks = run.top.filter(pick => pick.contract === spec.id);
            const part = pooled(picks);
            return { contract: spec.id, picks: picks.length, trades: part.trades, winRate: part.trades ? part.wins / part.trades : null, breakEven: part.breakEven, evPerStake: part.trades ? part.profit / part.trades : null };
        }),
    };
}

export type NullPromotion = { runs: number; promotionRateMean: number | null; promotionRateMax: number | null };
export type WatchlistOutOfSample = {
    summary: WatchlistSummary;
    shuffled: NullPromotion;
    fair: NullPromotion;
    /** How often fair-die digits promote at least as often as the real ticks did (one-sided). */
    promotionRateP: number | null;
    verdict: LabVerdict;
};

const promotionRateOf = (run: WatchlistRun): number => summariseWatchlist(run, 0.05).promotionRate ?? 0;
const nullPromotion = (rates: readonly number[]): NullPromotion => ({ runs: rates.length, promotionRateMean: mean(rates), promotionRateMax: rates.length ? Math.max(...rates) : null });

// ---------------------------------------------------------------------------------------------------------------------------
// The full lab
// ---------------------------------------------------------------------------------------------------------------------------

export type LabFinding = { id: 'danger' | 'deterioration' | 'watchlist'; title: string; verdict: LabVerdict; p: number | null; plain: string };
export type LabReport = {
    options: LabOptions;
    symbol: string;
    digits: number;
    marketsUsed: number;
    alphaEach: number;
    minShuffles: number;
    danger: DangerCalibration;
    deterioration: DeteriorationCheck;
    watchlist: WatchlistOutOfSample;
    findings: LabFinding[];
    headline: { tone: 'edge' | 'none' | 'unclear'; text: string };
    limits: string[];
};
export type LabInput = {
    /** The market whose danger score and alarms are replayed. */
    symbol: string;
    /** Every market's real digits; the watchlist rule is replayed across all of them. Must include `symbol`. */
    markets: readonly LabMarket[];
    breakEven: BreakEvenFn;
    /** How many of the 72 break-even rates came from a real Deriv quote (the rest assume a stand-in margin). */
    realQuotes?: number;
};
export type LabHooks = {
    onProgress?: (stage: string, done: number, total: number) => void;
    /** Awaited between units of work so a browser can paint. */
    yieldToUi?: () => Promise<void>;
    cancelled?: () => boolean;
};

const pc = (value: number | null, digits = 1) => (value === null ? 'n/a' : `${(value * 100).toFixed(digits)}%`);
const pv = (value: number | null) => (value === null ? 'n/a' : value < 0.001 ? '<0.001' : value.toFixed(3));
const num = (value: number | null, digits = 2) => (value === null ? 'n/a' : value.toFixed(digits));

function describeFindings(o: LabOptions, alphaEach: number, minShuffles: number, danger: DangerCalibration, det: DeteriorationCheck, wl: WatchlistOutOfSample): LabFinding[] {
    const shuffleNote = o.shuffles < minShuffles ? ` Only ${o.shuffles} shuffles were run; ${minShuffles} are needed before a verdict can be reached at this level.` : '';
    const dangerText = danger.verdict === 'INCONCLUSIVE'
        ? `Too little to judge: ${danger.points} evaluation points (need ${MIN_POINTS}).${shuffleNote}`
        : danger.verdict === 'EVIDENCE'
            ? `Higher danger scores came before worse next-${o.horizon}-tick windows: rank correlation ${num(danger.rho)}, permutation p ${pv(danger.p)} over ${danger.points} points. Confirm on fresh ticks before relying on it.`
            : `No relationship found between the danger score and the next ${o.horizon} ticks: rank correlation ${num(danger.rho)}, permutation p ${pv(danger.p)} over ${danger.points} points. This run could only have flagged a correlation above about ${num(danger.nullRhoCritical)}, so a weaker real link would not show here.`;
    const detText = det.verdict === 'INCONCLUSIVE'
        ? det.separation === null
            ? `The detectors raised WATCH or worse at ${det.alarmPoints} of ${det.points} points; at least ${MIN_ALARM_POINTS} are needed in each group to compare.${shuffleNote}`
            : `Too little to judge.${shuffleNote}`
        : det.verdict === 'EVIDENCE'
            ? `Windows after an alarm lost more than windows after calm periods: ${num(det.alarmMeanZ)} vs ${num(det.calmMeanZ)} standard deviations of excess loss, permutation p ${pv(det.p)}.`
            : `Windows after an alarm did not lose more than calm ones (${num(det.alarmMeanZ)} vs ${num(det.calmMeanZ)} sd, permutation p ${pv(det.p)}). Alarms fired at ${pc(det.prevalence.real)} of points on the real digits and ${pc(det.prevalence.nullMean)} on shuffled copies (95% range ${pc(det.prevalence.nullLow)} to ${pc(det.prevalence.nullHigh)}).`;
    const s = wl.summary;
    const watchText = wl.verdict === 'INCONCLUSIVE'
        ? `The rule picked ${s.topPicks} contract(s) across ${s.opportunities} market-blocks; ${MIN_PICKS} are needed to judge. It promoted something in ${pc(s.promotionRate)} of market-blocks on the real ticks and ${pc(wl.fair.promotionRateMean)} on fair digits.`
        : wl.verdict === 'EVIDENCE'
            ? `Picks beat the payout break-even on untouched ticks: ${pc(s.winRate)} wins vs ${pc(s.breakEven)} break-even over ${s.trades.toLocaleString()} trades, profit ${num(s.evPerStake, 3)} per 1 staked, p ${pv(s.p)}. Confirm on fresh ticks before relying on it.`
            : `Picks did not beat the payout break-even on untouched ticks: ${pc(s.winRate)} wins vs ${pc(s.breakEven)} break-even over ${s.trades.toLocaleString()} trades, profit ${num(s.evPerStake, 3)} per 1 staked (p ${pv(s.p)}). Buying every contract lost ${num(s.baselineEvPerStake, 3)} per 1 staked. The smallest edge these trades could have flagged is about ${num(s.detectableEdgePp)} points over break-even.`;
    void alphaEach;
    return [
        { id: 'danger', title: 'Danger score vs the next window', verdict: danger.verdict, p: danger.p, plain: dangerText },
        { id: 'deterioration', title: 'Deterioration alarms vs calm periods', verdict: det.verdict, p: det.p, plain: detText },
        { id: 'watchlist', title: 'Watchlist rule, next untouched block', verdict: wl.verdict, p: s.p, plain: watchText },
    ];
}

function headlineOf(wl: WatchlistOutOfSample, danger: DangerCalibration, det: DeteriorationCheck): LabReport['headline'] {
    const monitor = danger.verdict === 'EVIDENCE' || det.verdict === 'EVIDENCE'
        ? ' The risk monitors showed some relationship with what came next.'
        : danger.verdict === 'INCONCLUSIVE' && det.verdict === 'INCONCLUSIVE' ? ' The risk monitors could not be judged on this much data.' : ' The risk monitors showed no relationship with what came next at this sample size.';
    if (wl.verdict === 'EVIDENCE') return { tone: 'edge', text: `The watchlist rule beat its payout break-even on untouched ticks. Treat that as a lead, not a result, until it repeats on fresh ticks.${monitor}` };
    if (wl.verdict === 'INCONCLUSIVE') return { tone: 'unclear', text: `Not enough out-of-sample picks to judge the watchlist rule.${monitor}` };
    return { tone: 'none', text: `No out-of-sample edge demonstrated: the rule's picks did not beat the payout break-even on untouched ticks.${monitor}` };
}

/** Runs all three tests. Returns null if cancelled. Throws if the selected market has too few digits. */
export async function runReplayLab(input: LabInput, overrides: Partial<LabOptions> = {}, hooks: LabHooks = {}): Promise<LabReport | null> {
    const o: LabOptions = { ...LAB_DEFAULTS, ...overrides };
    const alphaEach = alphaEachOf(o);
    const minShuffles = minShufflesFor(alphaEach);
    const clean = (digits: readonly number[]) => digits.filter(validDigit);
    const markets: LabMarket[] = input.markets.map(m => ({ symbol: m.symbol, digits: clean(m.digits) }));
    const selected = markets.find(m => m.symbol === input.symbol);
    const needed = labMinimumDigits(o);
    if (!selected || selected.digits.length < needed) {
        throw new Error(`The replay lab needs at least ${needed.toLocaleString()} real digits for ${input.symbol}; Deriv returned ${(selected?.digits.length ?? 0).toLocaleString()}.`);
    }
    const reps = o.shuffles;
    const total = 1 + reps + 1 + 2 * reps;
    let done = 0;
    const advance = async (stage: string): Promise<boolean> => {
        done += 1;
        hooks.onProgress?.(stage, done, total);
        await hooks.yieldToUi?.();
        return hooks.cancelled?.() ?? false;
    };
    const series = selected.digits;
    const real = walkForward(series, input.symbol, o);
    if (await advance('Replaying the real ticks')) return null;
    const shuffledRuns: ReplaySample[][] = [];
    for (let r = 0; r < reps; r += 1) {
        shuffledRuns.push(walkForward(shuffled(series, mulberry32(seedFor(o.seed, 1, r, 0))), input.symbol, o));
        if (await advance(`Replaying shuffled copies (${r + 1} of ${reps})`)) return null;
    }
    const realRule = watchlistWalkForward(markets, input.breakEven, o);
    if (await advance('Replaying the watchlist rule in rolling blocks')) return null;
    const shuffledRates: number[] = [];
    for (let r = 0; r < reps; r += 1) {
        const copy = markets.map((m, i) => ({ symbol: m.symbol, digits: shuffled(m.digits, mulberry32(seedFor(o.seed, 2, r, i))) }));
        shuffledRates.push(promotionRateOf(watchlistWalkForward(copy, input.breakEven, o)));
        if (await advance(`Watchlist rule on shuffled digits (${r + 1} of ${reps})`)) return null;
    }
    const fairRates: number[] = [];
    for (let r = 0; r < reps; r += 1) {
        const copy = markets.map((m, i) => ({ symbol: m.symbol, digits: fairDigitNull(m.digits.length, mulberry32(seedFor(o.seed, 3, r, i))) }));
        fairRates.push(promotionRateOf(watchlistWalkForward(copy, input.breakEven, o)));
        if (await advance(`Watchlist rule on fair-die digits (${r + 1} of ${reps})`)) return null;
    }

    const danger = calibrateDanger(real, shuffledRuns, alphaEach);
    const deterioration = checkDeterioration(real, shuffledRuns, alphaEach);
    const summary = summariseWatchlist(realRule, alphaEach);
    const watchVerdict: LabVerdict = summary.topPicks < MIN_PICKS || summary.p === null
        ? 'INCONCLUSIVE'
        : summary.p <= alphaEach && (summary.evPerStake ?? 0) > 0 ? 'EVIDENCE' : 'NO EVIDENCE';
    const watchlist: WatchlistOutOfSample = {
        summary, shuffled: nullPromotion(shuffledRates), fair: nullPromotion(fairRates),
        promotionRateP: permutationP(summary.promotionRate, fairRates), verdict: watchVerdict,
    };
    const realQuotes = input.realQuotes ?? 0;
    return {
        options: o, symbol: input.symbol, digits: series.length, marketsUsed: markets.filter(m => m.digits.length >= o.train + o.test).length,
        alphaEach, minShuffles, danger, deterioration, watchlist,
        findings: describeFindings(o, alphaEach, minShuffles, danger, deterioration, watchlist),
        headline: headlineOf(watchlist, danger, deterioration),
        limits: [
            `Replay uses the real digits Deriv's ticks_history returned (${series.length.toLocaleString()} for ${input.symbol}) as one contiguous stretch, indexed in order. Nothing is simulated in the replay itself.`,
            `The danger score and the detectors have no fitted parameters, so a causal replay is already out of sample. The watchlist rule estimates from data, so it is judged only on blocks it did not see.`,
            `The watchlist replay uses the rule's statistical gates (payout break-even, BH q <= ${pc(o.ruleQ, 0)}, market gate). Its danger < 60 filter is judged by the first test instead.`,
            `Break-even rates use ${realQuotes} real Deriv payout quote(s) out of 72; the rest assume a 5% margin. Quotes are today's, applied to past blocks.`,
            `References are seeded simulations: shuffled copies of the same real digits, and fair-die digits for the rule's false-positive rate. They calibrate p-values and are never shown as market data.`,
            `${HEADLINE_TESTS} headline tests share a ${pc(o.alpha, 0)} family-wise level (${pc(alphaEach, 2)} each). Failing to find an effect is not proof there is none: the smallest effect each test could flag is shown.`,
        ],
    };
}
