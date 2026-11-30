import { decimalsFromPip, lastDigitAt } from './integrity';
import { effectiveSampleSize, logGamma, normalSurvival, wilsonBounds } from './statistics';

export type ContractId = 'U6' | 'U7' | 'U8' | 'O1' | 'O2' | 'O3';
export type ContractSpec = { id: ContractId; label: string; side: 'UNDER' | 'OVER'; barrier: number; baseline: number };

export const MARKETS = [
    { symbol: 'R_10', label: 'Volatility 10', decimals: 3 },
    { symbol: 'R_25', label: 'Volatility 25', decimals: 3 },
    { symbol: 'R_50', label: 'Volatility 50', decimals: 4 },
    { symbol: 'R_75', label: 'Volatility 75', decimals: 4 },
    { symbol: 'R_100', label: 'Volatility 100', decimals: 2 },
    { symbol: '1HZ10V', label: 'Volatility 10 (1s)', decimals: 2 },
    { symbol: '1HZ25V', label: 'Volatility 25 (1s)', decimals: 2 },
    { symbol: '1HZ30V', label: 'Volatility 30 (1s)', decimals: 3 },
    { symbol: '1HZ50V', label: 'Volatility 50 (1s)', decimals: 2 },
    { symbol: '1HZ75V', label: 'Volatility 75 (1s)', decimals: 2 },
    { symbol: '1HZ90V', label: 'Volatility 90 (1s)', decimals: 3 },
    { symbol: '1HZ100V', label: 'Volatility 100 (1s)', decimals: 2 },
] as const;

export const CONTRACTS: readonly ContractSpec[] = [
    { id: 'U6', label: 'Under 6', side: 'UNDER', barrier: 6, baseline: 0.6 },
    { id: 'U7', label: 'Under 7', side: 'UNDER', barrier: 7, baseline: 0.7 },
    { id: 'U8', label: 'Under 8', side: 'UNDER', barrier: 8, baseline: 0.8 },
    { id: 'O1', label: 'Over 1', side: 'OVER', barrier: 1, baseline: 0.8 },
    { id: 'O2', label: 'Over 2', side: 'OVER', barrier: 2, baseline: 0.7 },
    { id: 'O3', label: 'Over 3', side: 'OVER', barrier: 3, baseline: 0.6 },
];

export type SettledTrade = {
    id: string; market: string; contract: ContractId; entryDigit: number; exitDigit: number;
    entryEpoch: number; exitEpoch: number; won: boolean;
};
export type ContractLedger = {
    opened: number; settled: number; wins: number; losses: number; unconfirmed: number; currentLossStreak: number;
    maxLossStreak: number; currentWinStreak: number; maxDrawdownUnits: number; equityUnits: number;
    peakUnits: number; outcomes: boolean[]; recent: SettledTrade[];
};
export type PendingTrade = { entryDigit: number; entryEpoch: number };
export type KalmanState = { estimate: number; covariance: number; innovation: number; gain: number };
export type MarketState = {
    symbol: string; digits: number[]; historyDigits: number[];
    ledgers: Record<ContractId, ContractLedger>; pending: Partial<Record<ContractId, PendingTrade>>;
    lastEpoch: number; lastQuote: number | null; acceptedTicks: number; duplicateTicks: number; gaps: number;
    kalman: KalmanState; hmm: [number, number, number]; garchVariance: number; updatedAt: number;
    /** Feed audit counters (see integrity.ts). Every one of them is about ticks Deriv sent. */
    outOfOrderTicks: number; wrongSymbolTicks: number; pipChanges: number; fallbackDigitTicks: number; tableMismatchTicks: number;
    /** Decimal places the live digits were read at: Deriv's pip_size when it sent one. */
    decimalsUsed: number | null;
    /** Ticks restored from an earlier session's ledger, the number of sessions the ledger spans, and the history-to-live seam. */
    restoredTicks: number; segments: number; historyLastEpoch: number; seamGapSeconds: number;
};
export type WindowSize = 20 | 50 | 100 | 200 | 500 | 1000 | 2500 | 5000;
export const ANALYSIS_WINDOWS: readonly WindowSize[] = [20, 50, 100, 200, 500, 1000, 2500, 5000];
export type ContractMetrics = {
    id: ContractId; label: string; baseline: number; settled: number; wins: number; losses: number;
    winRate: number | null; rollingWinRate: number | null; wilsonLow: number | null; wilsonHigh: number | null; edgePp: number | null;
    lossRate10: number | null; lossRate30: number | null; lossRate100: number | null;
    lossVelocity: number | null; lossAcceleration: number | null; lossStreak: number; drawdown: number;
    watchScore: number | null;
    pValue: number | null;
    effectiveN: number;
    windowRates: Record<WindowSize, number | null>;
    currentDrawdown: number;
    drawdownVelocity: number | null;
};
export type MarketIntelligence = {
    symbol: string; label: string; ticks: number; status: 'WARMING' | 'LIVE';
    kalmanMean: number; kalmanUncertainty: number; kalmanInnovation: number;
    regime: 'QUIET' | 'NORMAL' | 'TURBULENT'; regimeProbability: number;
    regimeProbabilities: [number, number, number]; volatility: number; entropy: number;
    changeProbability: number; danger: number; dangerBand: 'LOW' | 'MODERATE' | 'ELEVATED' | 'HIGH' | 'CRITICAL';
    contracts: ContractMetrics[]; topWatch: ContractMetrics | null; multiLossRate: number | null;
    meanCrossContractCorrelation: number | null; fluctuationRatio: number | null; lastDigit: number | null;
};

export const emptyLedger = (): ContractLedger => ({
    opened: 0, settled: 0, wins: 0, losses: 0, unconfirmed: 0, currentLossStreak: 0, maxLossStreak: 0,
    currentWinStreak: 0, maxDrawdownUnits: 0, equityUnits: 0, peakUnits: 0, outcomes: [], recent: [],
});
export const createMarketState = (symbol: string, historyDigits: number[] = []): MarketState => ({
    symbol, digits: [], historyDigits: historyDigits.filter(validDigit).slice(-2500),
    ledgers: Object.fromEntries(CONTRACTS.map(c => [c.id, emptyLedger()])) as Record<ContractId, ContractLedger>,
    pending: {}, lastEpoch: 0, lastQuote: null, acceptedTicks: 0, duplicateTicks: 0, gaps: 0,
    kalman: { estimate: 4.5, covariance: 8.25, innovation: 0, gain: 0 },
    hmm: [0.34, 0.46, 0.20], garchVariance: 5.5, updatedAt: 0,
    outOfOrderTicks: 0, wrongSymbolTicks: 0, pipChanges: 0, fallbackDigitTicks: 0, tableMismatchTicks: 0, decimalsUsed: null,
    restoredTicks: 0, segments: 1, historyLastEpoch: 0, seamGapSeconds: 0,
});
export function validDigit(value: unknown): value is number {
    return Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 9;
}
export function digitFromQuote(quote: number, decimals: number): number {
    return lastDigitAt(quote, decimals);
}
export function contractWins(id: ContractId, digit: number): boolean {
    switch (id) {
        case 'U6': return digit <= 5;
        case 'U7': return digit <= 6;
        case 'U8': return digit <= 7;
        case 'O1': return digit >= 2;
        case 'O2': return digit >= 3;
        case 'O3': return digit >= 4;
    }
}
export function discardPendingAsUnconfirmed(state: MarketState): number {
    let discarded = 0;
    for (const spec of CONTRACTS) {
        if (state.pending[spec.id]) {
            state.ledgers[spec.id].unconfirmed += 1;
            discarded += 1;
        }
    }
    state.pending = {};
    return discarded;
}

const pushBounded = <T,>(items: T[], item: T, limit: number) => {
    items.push(item);
    if (items.length > limit) items.splice(0, items.length - limit);
};

export type LiveTick = { quote: number; epoch: number; id?: string | number; pip_size?: number | string; symbol?: string };

/** Every accepted live tick settles the preceding batch and immediately becomes the next entry tick. */
export function processLiveTick(
    state: MarketState, tick: LiveTick, fallbackDecimals: number
): { state: MarketState; accepted: boolean; settled: SettledTrade[] } {
    const epoch = Math.trunc(Number(tick.epoch));
    const quote = Number(tick.quote);
    if (!Number.isFinite(epoch) || !Number.isFinite(quote)) return { state, accepted: false, settled: [] };
    if (tick.symbol && tick.symbol !== state.symbol) {
        state.wrongSymbolTicks += 1;
        return { state, accepted: false, settled: [] };
    }
    if (epoch < state.lastEpoch) {
        state.outOfOrderTicks += 1;
        return { state, accepted: false, settled: [] };
    }
    if (epoch === state.lastEpoch) {
        state.duplicateTicks += 1;
        return { state, accepted: false, settled: [] };
    }
    // Deriv's own pip_size decides the precision. The table is a fallback for a tick that did not carry one.
    const fromPip = decimalsFromPip(tick.pip_size);
    const decimals = fromPip ?? fallbackDecimals;
    if (fromPip === null) state.fallbackDigitTicks += 1;
    else if (fromPip !== fallbackDecimals) state.tableMismatchTicks += 1;
    if (state.decimalsUsed !== null && state.decimalsUsed !== decimals) state.pipChanges += 1;
    state.decimalsUsed = decimals;
    const digit = lastDigitAt(quote, decimals);
    return processDigit(state, digit, epoch, quote);
}

/**
 * The one place a digit becomes a settled shadow trade and moves the models. Live ticks and historical replay both come
 * through here, so a replayed result is produced by exactly the code that produces a live one.
 */
export function processDigit(
    state: MarketState, digit: number, epoch: number, quote: number | null = null
): { state: MarketState; accepted: boolean; settled: SettledTrade[] } {
    const expectedTickSeconds = state.symbol.startsWith('1HZ') ? 1 : 2;
    const missedTickGap = state.lastEpoch > 0 && epoch - state.lastEpoch > expectedTickSeconds * 1.5;
    if (missedTickGap) {
        state.gaps += 1;
        if (state.acceptedTicks === 0 && state.historyLastEpoch > 0) state.seamGapSeconds = epoch - state.historyLastEpoch;
        discardPendingAsUnconfirmed(state);
    }
    const settled: SettledTrade[] = [];
    for (const spec of CONTRACTS) {
        const pending = state.pending[spec.id];
        const ledger = state.ledgers[spec.id];
        if (pending) {
            const won = contractWins(spec.id, digit);
            const trade: SettledTrade = {
                id: `${state.symbol}:${spec.id}:${pending.entryEpoch}:${epoch}`,
                market: state.symbol, contract: spec.id, entryDigit: pending.entryDigit, exitDigit: digit,
                entryEpoch: pending.entryEpoch, exitEpoch: epoch, won,
            };
            settled.push(trade);
            ledger.settled += 1;
            if (won) {
                ledger.wins += 1; ledger.currentWinStreak += 1; ledger.currentLossStreak = 0; ledger.equityUnits += 1;
            } else {
                ledger.losses += 1; ledger.currentLossStreak += 1;
                ledger.maxLossStreak = Math.max(ledger.maxLossStreak, ledger.currentLossStreak);
                ledger.currentWinStreak = 0; ledger.equityUnits -= 1;
            }
            ledger.peakUnits = Math.max(ledger.peakUnits, ledger.equityUnits);
            ledger.maxDrawdownUnits = Math.max(ledger.maxDrawdownUnits, ledger.peakUnits - ledger.equityUnits);
            pushBounded(ledger.outcomes, won, 5000);
            pushBounded(ledger.recent, trade, 500);
        }
        ledger.opened += 1;
        state.pending[spec.id] = { entryDigit: digit, entryEpoch: epoch };
    }
    state.lastEpoch = epoch; state.lastQuote = quote; state.acceptedTicks += 1;
    pushBounded(state.digits, digit, 2500);
    updateKalman(state, digit); updateGarch(state, digit); updateHmm(state, digit);
    state.updatedAt = Date.now();
    return { state, accepted: true, settled };
}

/** The contiguous series of real digits: Deriv's recent history, then this session's live ticks. */
export const seriesOf = (state: MarketState): number[] => [...state.historyDigits, ...state.digits];

/** Scalar Kalman filter: latent digit-level estimate with observation uncertainty. */
function updateKalman(state: MarketState, digit: number) {
    const k = state.kalman, predicted = k.covariance + 0.035, innovation = digit - k.estimate;
    const gain = predicted / (predicted + 8.25);
    k.estimate += gain * innovation; k.covariance = Math.max(0.0001, (1 - gain) * predicted);
    k.innovation = innovation; k.gain = gain;
}
/** GARCH(1,1) volatility recursion on absolute digit-step returns. */
function updateGarch(state: MarketState, digit: number) {
    const previous = state.digits.length > 1 ? state.digits[state.digits.length - 2] : digit;
    state.garchVariance = Math.max(0.05, 0.45 + 0.12 * (digit - previous) ** 2 + 0.84 * state.garchVariance);
}
/** Three-state HMM forward filter: quiet, normal and turbulent absolute digit moves. */
function updateHmm(state: MarketState, digit: number) {
    const previous = state.digits.length > 1 ? state.digits[state.digits.length - 2] : digit;
    const move = Math.abs(digit - previous), means = [1.2, 3.0, 5.2], sigmas = [1.25, 1.75, 2.15];
    const transition = [[0.91, 0.08, 0.01], [0.07, 0.86, 0.07], [0.03, 0.12, 0.85]];
    const prior = transition.map((row, next) => row.reduce((sum, _probability, from) => sum + state.hmm[from] * transition[from][next], 0));
    const likelihood = means.map((mean, i) => Math.exp(-0.5 * ((move - mean) / sigmas[i]) ** 2) / sigmas[i]);
    const weighted = prior.map((p, i) => p * likelihood[i]), total = weighted.reduce((sum, p) => sum + p, 0) || 1;
    state.hmm = weighted.map(p => p / total) as [number, number, number];
}
const logBeta = (a: number, b: number) => logGamma(a) + logGamma(b) - logGamma(a + b);
/** Beta-Binomial Bayes factor comparing a shared shock rate with a recent-vs-baseline split. */
export function bayesianChangeProbability(digits: readonly number[]): number {
    if (digits.length < 60) return 0;
    const moves = digits.slice(1).map((d, i) => Math.abs(d - digits[i]) >= 5);
    const recent = moves.slice(-30), baseline = moves.slice(-230, -30);
    if (baseline.length < 30) return 0;
    const sr = recent.filter(Boolean).length, fr = recent.length - sr;
    const sb = baseline.filter(Boolean).length, fb = baseline.length - sb;
    const shared = logBeta(1 + sr + sb, 1 + fr + fb) - logBeta(1, 1);
    const split = logBeta(1 + sr, 1 + fr) + logBeta(1 + sb, 1 + fb) - 2 * logBeta(1, 1);
    const logBayesFactor = Math.max(-20, Math.min(20, split - shared));
    const odds = (0.02 / 0.98) * Math.exp(logBayesFactor);
    return odds / (1 + odds);
}
const lossRate = (values: readonly boolean[]) => values.length ? values.filter(v => !v).length / values.length : null;
export const wilsonInterval = wilsonBounds;
function metricsFor(spec: ContractSpec, ledger: ContractLedger): ContractMetrics {
    const outcomes = ledger.outcomes, wRate = ledger.settled ? ledger.wins / ledger.settled : null;
    const rollingWinRate = outcomes.length ? outcomes.filter(Boolean).length / outcomes.length : null;
    const windowRates = Object.fromEntries(ANALYSIS_WINDOWS.map(size => [size, lossRate(outcomes.slice(-size))])) as Record<WindowSize, number | null>;
    const lossRate10 = lossRate(outcomes.slice(-10)), lossRate30 = lossRate(outcomes.slice(-30)), lossRate100 = lossRate(outcomes.slice(-100));
    const previous20 = lossRate(outcomes.slice(-30, -10));
    const older70 = lossRate(outcomes.slice(-100, -30));
    const velocity = lossRate10 === null || previous20 === null ? null : lossRate10 - previous20;
    const acceleration = velocity === null || previous20 === null || older70 === null ? null : velocity - (previous20 - older70);
    const currentDrawdown = Math.max(0, ledger.peakUnits - ledger.equityUnits);
    const recentOutcomes = outcomes.slice(-30);
    const recentNet = recentOutcomes.reduce((sum, won) => sum + (won ? 1 : -1), 0);
    let pathEquity = ledger.equityUnits - recentNet;
    let pathPeak = ledger.peakUnits;
    const drawdownPath: number[] = [];
    recentOutcomes.forEach(won => {
        pathEquity += won ? 1 : -1;
        pathPeak = Math.max(pathPeak, pathEquity);
        drawdownPath.push(pathPeak - pathEquity);
    });
    const recentDd = drawdownPath.slice(-10), priorDd = drawdownPath.slice(0, -10);
    const average = (values: number[]) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
    const recentAverageDd = average(recentDd), priorAverageDd = average(priorDd);
    const drawdownVelocity = recentAverageDd === null || priorAverageDd === null ? null : recentAverageDd - priorAverageDd;
    const effectiveN = effectiveSampleSize(outcomes);
    const interval = rollingWinRate === null ? null : wilsonInterval(rollingWinRate * effectiveN, effectiveN);
    const z = effectiveN >= 30 && rollingWinRate !== null
        ? (rollingWinRate - spec.baseline) / Math.sqrt(spec.baseline * (1 - spec.baseline) / effectiveN)
        : null;
    const pValue = z === null ? null : Math.max(0, Math.min(1, normalSurvival(z)));
    const watchScore = interval && effectiveN >= 100 && interval.low > spec.baseline
        ? Math.min(100, Math.max(0, (interval.low - spec.baseline) * 500)) : null;
    return {
        id: spec.id, label: spec.label, baseline: spec.baseline, settled: ledger.settled, wins: ledger.wins, losses: ledger.losses,
        winRate: wRate, rollingWinRate, wilsonLow: interval?.low ?? null, wilsonHigh: interval?.high ?? null,
        edgePp: wRate === null ? null : (wRate - spec.baseline) * 100,
        lossRate10, lossRate30, lossRate100, lossVelocity: velocity, lossAcceleration: acceleration,
        lossStreak: ledger.currentLossStreak, drawdown: ledger.maxDrawdownUnits, watchScore, pValue, effectiveN,
        windowRates, currentDrawdown, drawdownVelocity,
    };
}
function pairCorrelation(a: readonly boolean[], b: readonly boolean[]): number | null {
    const n = Math.min(a.length, b.length);
    if (n < 20) return null;
    const av = a.slice(-n).map(x => x ? 1 : 0), bv = b.slice(-n).map(x => x ? 1 : 0);
    const ma = av.reduce((s, x) => s + x, 0) / n, mb = bv.reduce((s, x) => s + x, 0) / n;
    const covariance = av.reduce((s, x, i) => s + (x - ma) * (bv[i] - mb), 0);
    const da = av.reduce((s, x) => s + (x - ma) ** 2, 0), db = bv.reduce((s, x) => s + (x - mb) ** 2, 0);
    return da && db ? covariance / Math.sqrt(da * db) : null;
}
function stepVolatility(digits: readonly number[]): number | null {
    if (digits.length < 3) return null;
    const steps = digits.slice(1).map((digit, i) => digit - digits[i]);
    const mean = steps.reduce((sum, value) => sum + value, 0) / steps.length;
    return Math.sqrt(steps.reduce((sum, value) => sum + (value - mean) ** 2, 0) / steps.length);
}
function entropy(digits: readonly number[]): number {
    if (!digits.length) return 0;
    const counts = Array(10).fill(0) as number[];
    digits.forEach(d => { counts[d] += 1; });
    return -counts.reduce((sum, count) => {
        if (!count) return sum;
        const p = count / digits.length; return sum + p * Math.log2(p);
    }, 0);
}
export function analyzeMarket(state: MarketState, label: string): MarketIntelligence {
    const contracts = CONTRACTS.map(spec => metricsFor(spec, state.ledgers[spec.id]));
    const hmm = state.hmm, regimeIndex = hmm.indexOf(Math.max(...hmm));
    const regime = (['QUIET', 'NORMAL', 'TURBULENT'] as const)[regimeIndex];
    const changeProbability = bayesianChangeProbability(seriesOf(state).slice(-2500));
    const matureContracts = contracts.filter(c => c.settled >= 30 && c.lossRate30 !== null);
    const excessLoss = matureContracts.length
        ? matureContracts.reduce((sum, c) => sum + Math.max(0, (c.lossRate30 ?? (1 - c.baseline)) - (1 - c.baseline)), 0) / matureContracts.length
        : 0;
    const matureAcceleration = contracts.filter(c => c.settled >= 100);
    const acceleration = matureAcceleration.length
        ? matureAcceleration.reduce((sum, c) => sum + Math.max(0, c.lossAcceleration ?? 0), 0) / matureAcceleration.length
        : 0;
    const worstDrawdown = Math.max(0, ...contracts.map(c => c.currentDrawdown));
    const vol = Math.sqrt(Math.max(0, state.garchVariance)), volRisk = Math.min(1, Math.max(0, (vol - 1.5) / 4.5));
    const danger = Math.round(Math.min(100, Math.max(0,
        24 * Math.min(1, excessLoss / 0.45) +
        18 * Math.min(1, acceleration * 3) + 18 * volRisk + 20 * changeProbability +
        12 * hmm[2] + 8 * Math.min(1, worstDrawdown / 12)
    )));
    const dangerBand = danger >= 80 ? 'CRITICAL' : danger >= 60 ? 'HIGH' : danger >= 40 ? 'ELEVATED' : danger >= 20 ? 'MODERATE' : 'LOW';
    const eligible = contracts.filter(c => c.watchScore !== null).sort((a, b) => (b.watchScore ?? 0) - (a.watchScore ?? 0));
    const batches = new Map<number, boolean[]>();
    for (const spec of CONTRACTS) {
        for (const trade of state.ledgers[spec.id].recent) {
            const batch = batches.get(trade.exitEpoch) ?? [];
            batch.push(trade.won);
            batches.set(trade.exitEpoch, batch);
        }
    }
    const completeBatches = [...batches.values()].filter(batch => batch.length === CONTRACTS.length);
    const correlations: number[] = [];
    for (let i = 0; i < CONTRACTS.length; i += 1) {
        for (let j = i + 1; j < CONTRACTS.length; j += 1) {
            const correlation = pairCorrelation(state.ledgers[CONTRACTS[i].id].outcomes, state.ledgers[CONTRACTS[j].id].outcomes);
            if (correlation !== null) correlations.push(Math.abs(correlation));
        }
    }
    const shortFluctuation = stepVolatility(state.digits.slice(-21));
    const longFluctuation = stepVolatility(state.digits.slice(-101));
    const fluctuationRatio = shortFluctuation === null || longFluctuation === null || longFluctuation === 0
        ? null : shortFluctuation / longFluctuation;
    const multiLossRate = completeBatches.length
        ? completeBatches.filter(batch => batch.filter(won => !won).length >= 3).length / completeBatches.length
        : null;
    return {
        symbol: state.symbol, label, ticks: state.digits.length, status: state.acceptedTicks >= 2 ? 'LIVE' : 'WARMING',
        kalmanMean: state.kalman.estimate, kalmanUncertainty: Math.sqrt(state.kalman.covariance), kalmanInnovation: state.kalman.innovation,
        regime, regimeProbability: hmm[regimeIndex], regimeProbabilities: [...hmm] as [number, number, number],
        volatility: vol, entropy: entropy(state.digits.slice(-500)), changeProbability, danger, dangerBand,
        contracts, topWatch: danger < 60 ? eligible[0] ?? null : null,
        multiLossRate,
        meanCrossContractCorrelation: correlations.length ? correlations.reduce((a, b) => a + b, 0) / correlations.length : null,
        fluctuationRatio,
        lastDigit: state.digits.length ? state.digits[state.digits.length - 1] : state.historyDigits.length ? state.historyDigits[state.historyDigits.length - 1] : null,
    };
}
/** Warm-starts latent-state filters from historical ticks without creating live shadow trades. */
export function seedHistoricalModels(state: MarketState): void {
    const historical = state.historyDigits.slice(-2500);
    state.digits = [];
    for (const digit of historical) {
        state.digits.push(digit);
        updateKalman(state, digit);
        updateGarch(state, digit);
        updateHmm(state, digit);
    }
    state.digits = [];
}

export type PayoutEconomics = { expectedValue: number; breakEvenRate: number; winProfit: number; lossCost: number };
export function payoutEconomics(winProbability: number, askPrice: number, payout: number): PayoutEconomics | null {
    if (![winProbability, askPrice, payout].every(Number.isFinite) || askPrice <= 0 || payout <= 0) return null;
    const probability = Math.max(0, Math.min(1, winProbability));
    const winProfit = payout - askPrice;
    return {
        expectedValue: probability * winProfit - (1 - probability) * askPrice,
        breakEvenRate: askPrice / payout,
        winProfit,
        lossCost: askPrice,
    };
}
export function historicalReplay(digits: readonly number[]) {
    return CONTRACTS.map(spec => {
        let wins = 0, losses = 0;
        for (let i = 0; i < digits.length - 1; i += 1) {
            if (contractWins(spec.id, digits[i + 1])) wins += 1; else losses += 1;
        }
        return { id: spec.id, wins, losses, rate: wins + losses ? wins / (wins + losses) : null };
    });
}
