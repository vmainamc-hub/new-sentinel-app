// Turns the Bot 93 market analysis into one plain answer: can Bot 93 be run now, or not?
//
// This is an analytical reading of recent ticks, not a prediction of the next digit and not a promise of profit.

export const VERDICT_DEFAULTS = Object.freeze({
    minScorePct: 70,
    dangerLimit: 65,
    shiftLimit: 0.12,
    fluctuationLimit: 80,
    cusumLimit: 6,
    accelerationLimit: 0.2,
    healthMinTrades: 30, // Under 7 observer results needed before they can veto a market
    healthMinRate: 55, // recent Under 7 win rate (%) below this is a warning (fair value is 70%)
    hostileShare: 0.5, // this share of ready markets hostile = do not run
    warmupMarkets: 3, // fewer ready markets than this = still warming up
    confirmEvals: { RUN: 3, WAIT: 3, 'DO NOT RUN': 2, 'WARMING UP': 1, 'NO DATA': 1 }, // evaluations a new answer must hold before it is shown
});

export const START_UP_STATES = ['NO DATA', 'WARMING UP', 'COLLECTING', 'INSUFFICIENT DATA'];

const fmt = (value, digits = 1) => (value === null || value === undefined || Number.isNaN(value) ? '–' : Number(value).toFixed(digits));

/**
 * One market's state: COLLECTING (not enough ticks), FAVOURABLE, NEUTRAL or HOSTILE.
 * `under7Recent` = { trades, rate } from the Under 7 observer (recent window).
 */
export const marketVerdict = (assessment, under7Recent, options = {}) => {
    const cfg = { ...VERDICT_DEFAULTS, ...options };
    const a = assessment;
    if (!a || !a.score?.ready || !a.lowerRegime?.ready) {
        const have = a?.sampleSize ?? 0;
        return {
            state: 'COLLECTING',
            checks: [],
            hostile: [],
            summary: `Collecting trades (${have}/${a?.score?.required ?? 1000})`,
        };
    }

    const healthKnown = under7Recent && under7Recent.trades >= cfg.healthMinTrades;
    const healthOk = !healthKnown || under7Recent.rate >= cfg.healthMinRate;
    const noShift = a.divergence === null || a.divergence < cfg.shiftLimit;
    const noCusum = a.lossCusum < cfg.cusumLimit;
    const noAccel = a.lossAcceleration === null || a.lossAcceleration < cfg.accelerationLimit;
    const calm = a.fluctuation === null || a.fluctuation.score < cfg.fluctuationLimit;
    const safe = a.danger < cfg.dangerLimit;

    const checks = [
        { id: 'score', label: `Bot 93 score at least ${cfg.minScorePct}%`, passed: a.score.scorePct >= cfg.minScorePct, detail: `${a.score.scorePct}%`, blocking: false },
        { id: 'regime', label: 'Lower digits (Under 7) are leading', passed: Boolean(a.lowerRegime.dominant), detail: a.lowerRegime.label, blocking: false },
        { id: 'shift', label: 'No sudden shift in the digit mix', passed: noShift, detail: `shift ${fmt(a.divergence, 3)} (limit ${cfg.shiftLimit})`, blocking: true },
        { id: 'cusum', label: 'No run of heavy Under 7 losses', passed: noCusum, detail: `CUSUM ${fmt(a.lossCusum)} (limit ${cfg.cusumLimit})`, blocking: true },
        { id: 'accel', label: 'Losses are not speeding up', passed: noAccel, detail: a.lossAcceleration === null ? 'not enough trades' : `${a.lossAcceleration >= 0 ? '+' : ''}${fmt(a.lossAcceleration * 100)} pts vs previous 100`, blocking: true },
        { id: 'calm', label: 'Digits are not swinging wildly', passed: calm, detail: `fluctuation ${fmt(a.fluctuation?.score, 0)}/100 (limit ${cfg.fluctuationLimit})`, blocking: true },
        { id: 'danger', label: `Danger score below ${cfg.dangerLimit}`, passed: safe, detail: `${a.danger}/100`, blocking: true },
        { id: 'health', label: 'Recent Under 7 results are healthy', passed: healthOk, detail: healthKnown ? `${fmt(under7Recent.rate)}% over last ${under7Recent.trades}` : `only ${under7Recent?.trades ?? 0} recent results so far`, blocking: true },
    ];
    const hostile = checks.filter(check => check.blocking && !check.passed).map(check => check.label);
    const state = hostile.length ? 'HOSTILE' : checks.every(check => check.passed) ? 'FAVOURABLE' : 'NEUTRAL';

    let summary;
    if (state === 'FAVOURABLE') summary = `Score ${a.score.scorePct}%, lower digits leading, no warning signs`;
    else if (state === 'HOSTILE') summary = hostile[0];
    else summary = !checks[0].passed ? `Score ${a.score.scorePct}% is below ${cfg.minScorePct}%` : 'Lower digits are not clearly leading';
    return { state, checks, hostile, summary };
};

/**
 * The single answer for the whole screen.
 * rows: [{ symbol, state, scorePct, danger, stale }]
 */
export const overallVerdict = (rows, options = {}) => {
    const cfg = { ...VERDICT_DEFAULTS, ...options };
    const live = rows.filter(row => !row.stale);
    const counts = { favourable: 0, neutral: 0, hostile: 0, collecting: 0, stale: rows.length - live.length };
    live.forEach(row => {
        if (row.state === 'FAVOURABLE') counts.favourable += 1;
        else if (row.state === 'NEUTRAL') counts.neutral += 1;
        else if (row.state === 'HOSTILE') counts.hostile += 1;
        else counts.collecting += 1;
    });
    const ready = counts.favourable + counts.neutral + counts.hostile;
    const best = live
        .filter(row => row.state === 'FAVOURABLE')
        .sort((a, b) => b.scorePct - a.scorePct || a.danger - b.danger)[0] || null;

    if (!live.length) {
        return { state: 'NO DATA', counts, best: null, sentence: 'No live price data is arriving, so Bot 93 cannot be assessed.' };
    }
    if (ready < cfg.warmupMarkets) {
        return { state: 'WARMING UP', counts, best: null, sentence: `Still collecting ticks (${ready} of ${rows.length} markets ready).` };
    }
    if (counts.hostile / ready >= cfg.hostileShare) {
        return { state: 'DO NOT RUN', counts, best: null, sentence: `${counts.hostile} of ${ready} markets show warning signs. Do not run Bot 93 now.` };
    }
    if (best) {
        const others = counts.favourable - 1;
        return {
            state: 'RUN',
            counts,
            best,
            sentence: `You can run Bot 93. ${counts.favourable} of ${ready} markets favour it (best: ${best.symbol}${others > 0 ? `, plus ${others} more` : ''}).`,
        };
    }
    return { state: 'WAIT', counts, best: null, sentence: `Wait. No market clearly favours Bot 93 right now (${counts.neutral} neutral, ${counts.hostile} with warning signs).` };
};

/**
 * Stops the answer flipping on every tick: a new answer is only shown after it has held for N evaluations in a row.
 * memory = { shown, candidate, count }. Returns the updated memory and whether the shown answer changed.
 */
export const settle = (memory, next, confirmEvals = VERDICT_DEFAULTS.confirmEvals) => {
    if (!memory || memory.shown === undefined || memory.shown === null) return { memory: { shown: next, candidate: next, count: 0 }, changed: true };
    if (next === memory.shown) return { memory: { shown: memory.shown, candidate: next, count: 0 }, changed: false };
    // Leaving a start-up state (no data / warming up) is not a flip-flop: show the first real answer at once.
    if (START_UP_STATES.includes(memory.shown)) return { memory: { shown: next, candidate: next, count: 0 }, changed: true };
    const count = next === memory.candidate ? memory.count + 1 : 1;
    const need = typeof confirmEvals === 'number' ? confirmEvals : confirmEvals[next] ?? 3;
    if (count >= need) return { memory: { shown: next, candidate: next, count: 0 }, changed: true };
    return { memory: { shown: memory.shown, candidate: next, count }, changed: false };
};
