export const BOT93_MARKETS = [
    'R_10', 'R_25', 'R_50', 'R_75', 'R_100',
    '1HZ10V', '1HZ15V', '1HZ25V', '1HZ30V', '1HZ50V', '1HZ75V', '1HZ90V', '1HZ100V',
];

export const BOT93_DEFAULTS = Object.freeze({
    minScorePct: 70,
    scoreTicks: 1000,
    riseWindow: 300,
    redWindow: 1000,
    replayTicks: 60,
    minHistoryTicks: 70,
    confirmCount: 2,
    minLosingDigits: 1,
    maxWait: 20,
    recoveryBarrier: 6,
    recoveryWindow: 10,
    recoveryMinWins: 5,
    dangerLimit: 65,
    shiftLimit: 0.12,
    staleAfterMs: 15000,
});

const clamp = (value, min = 0, max = 100) => Math.min(max, Math.max(min, Number(value) || 0));
const countWhere = (values, predicate) => values.reduce((total, value) => total + (predicate(value) ? 1 : 0), 0);
const validDigits = values => (Array.isArray(values) ? values : []).map(Number).filter(value => Number.isInteger(value) && value >= 0 && value <= 9);

export const digitCounts = values => {
    const counts = Array(10).fill(0);
    validDigits(values).forEach(digit => { counts[digit] += 1; });
    return counts;
};

export const normalizedEntropy = values => {
    const digits = validDigits(values);
    if (!digits.length) return null;
    const counts = digitCounts(digits);
    const entropy = counts.reduce((sum, count) => {
        if (!count) return sum;
        const p = count / digits.length;
        return sum - p * Math.log(p);
    }, 0);
    return entropy / Math.log(10);
};

const distribution = values => {
    const digits = validDigits(values);
    if (!digits.length) return Array(10).fill(0);
    return digitCounts(digits).map(count => count / digits.length);
};

export const jensenShannonDivergence = (left, right) => {
    const p = distribution(left);
    const q = distribution(right);
    if (!validDigits(left).length || !validDigits(right).length) return null;
    const midpoint = p.map((value, index) => (value + q[index]) / 2);
    const kl = (a, b) => a.reduce((sum, value, index) => value > 0 ? sum + value * Math.log(value / Math.max(b[index], 1e-12)) : sum, 0);
    return (kl(p, midpoint) + kl(q, midpoint)) / 2;
};

export const wilsonInterval = (wins, total, z = 1.96) => {
    if (!total) return null;
    const p = wins / total;
    const z2 = z * z;
    const denominator = 1 + z2 / total;
    const center = (p + z2 / (2 * total)) / denominator;
    const margin = (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denominator;
    return { lower: clamp((center - margin) * 100), upper: clamp((center + margin) * 100) };
};

export const longestLosingRun = (digits, barrier) => {
    let current = 0;
    let longest = 0;
    validDigits(digits).forEach(digit => {
        if (digit >= barrier) {
            current += 1;
            longest = Math.max(longest, current);
        } else current = 0;
    });
    return longest;
};

/**
 * Faithful Bot 93 five-check Under score. It is a weighted heuristic, not a win probability.
 * RedDigit is the least-frequent digit in the scoring window. RiseDigit is the largest raw
 * count increase between adjacent 300-tick windows, with the XML's 0.5 minimum and tie-break.
 */
export const computeMasikaScore = (input, options = {}) => {
    const cfg = { ...BOT93_DEFAULTS, ...options };
    const digits = validDigits(input);
    const required = Math.max(cfg.scoreTicks, cfg.riseWindow * 2, cfg.redWindow);
    if (digits.length < required) {
        return { ready: false, sampleSize: digits.length, required, score: 0, scorePct: 0, components: [] };
    }

    const scoreWindow = digits.slice(-cfg.scoreTicks);
    const recent = digits.slice(-cfg.riseWindow);
    const previous = digits.slice(-(cfg.riseWindow * 2), -cfg.riseWindow);
    const recentLow = countWhere(recent, digit => digit <= 5);
    const previousLow = countWhere(previous, digit => digit <= 5);
    const counts = digitCounts(scoreWindow);
    const redDigit = counts.reduce((best, count, digit) => count < counts[best] ? digit : best, 0);
    const recentCounts = digitCounts(recent);
    const previousCounts = digitCounts(previous);
    // Match the Blockly procedure: RiseDelta starts at 0.5; only a positive integer count gain qualifies.
    // Equal gains are broken by the larger current-window count; a remaining tie keeps the lower digit.
    let riseDigit = -1;
    let riseGain = 0.5;
    let riseNow = 0;
    for (let digit = 0; digit < 10; digit += 1) {
        const gain = recentCounts[digit] - previousCounts[digit];
        if (gain > riseGain || (gain === riseGain && recentCounts[digit] > riseNow)) {
            riseDigit = digit;
            riseGain = gain;
            riseNow = recentCounts[digit];
        }
    }
    const digit0Pct = (counts[0] / scoreWindow.length) * 100;
    const digit9Pct = (counts[9] / scoreWindow.length) * 100;
    const recent9 = recentCounts[9];
    const previous9 = previousCounts[9];

    const components = [
        { id: 'low-share-rising', label: 'Digits 0–5 share rising', points: 30, passed: recentLow > previousLow, detail: `${recentLow}/${recent.length} vs ${previousLow}/${previous.length}` },
        { id: 'red-digit-low', label: 'Least-frequent digit is 0–5', points: 20, passed: redDigit <= 5, detail: `Digit ${redDigit} · ${counts[redDigit]} / ${scoreWindow.length}` },
        { id: 'digit-zero-below', label: 'Digit 0 below 10%', points: 15, passed: digit0Pct < 10, detail: `${digit0Pct.toFixed(2)}%` },
        { id: 'digit-nine-high-falling', label: 'Digit 9 above 10.3% and falling', points: 15, passed: digit9Pct > 10.3 && recent9 < previous9, detail: `${digit9Pct.toFixed(2)}% · recent ${recent9} vs previous ${previous9}` },
        { id: 'rising-digit-low', label: 'Most-increasing digit is 0–5', points: 20, passed: riseDigit >= 0 && riseDigit <= 5, detail: riseDigit < 0 ? 'No digit gained more than 0.5 counts' : `Digit ${riseDigit} · +${riseGain} vs previous 300` },
    ];
    const score = components.reduce((total, component) => total + (component.passed ? component.points : 0), 0);

    return {
        ready: true,
        sampleSize: scoreWindow.length,
        score,
        scorePct: score,
        maxScore: 100,
        components,
        redDigit,
        riseDigit,
        riseGain,
        digit0Pct,
        digit9Pct,
        recentLow,
        previousLow,
        recent9,
        previous9,
        counts,
        recentCounts,
        previousCounts,
    };
};

/** Replays Bot 93's winning-entry → losing digit(s) → consecutive winning confirmation pattern. */
export const replayMasikaEntry = (input, barrier = 7, options = {}) => {
    const cfg = { ...BOT93_DEFAULTS, ...options };
    const digits = validDigits(input);
    if (digits.length < 1) return { ready: false, fired: false, state: 'NO DATA', wait: 0, streak: 0, losses: 0 };

    let armed = false;
    let wait = 0;
    let streak = 0;
    let losses = 0;
    let entryIndex = -1;
    let firedAt = -1;
    let timeouts = 0;

    digits.forEach((digit, index) => {
        const isWin = digit < barrier;
        if (!armed) {
            if (isWin) {
                armed = true;
                wait = 0;
                streak = 0;
                losses = 0;
                entryIndex = index;
            }
            return;
        }

        wait += 1;
        if (wait > cfg.maxWait) {
            armed = false;
            wait = 0;
            streak = 0;
            losses = 0;
            entryIndex = -1;
            timeouts += 1;
            return;
        }

        if (!isWin) {
            losses += 1;
            streak = 0;
            return;
        }

        if (losses >= cfg.minLosingDigits) {
            streak += 1;
            if (streak >= cfg.confirmCount) {
                firedAt = index;
                armed = false;
                wait = 0;
                streak = 0;
                losses = 0;
                entryIndex = -1;
            }
        }
    });

    const fired = firedAt === digits.length - 1;
    return {
        ready: true,
        fired,
        firedAt,
        entryIndex,
        state: fired ? 'CONFIRMED' : armed ? (losses < cfg.minLosingDigits ? 'WAITING FOR LOSS' : 'WAITING FOR CONFIRMATION') : 'SEARCHING',
        wait,
        streak,
        losses,
        timeouts,
        latestDigit: digits[digits.length - 1],
    };
};

/** Non-overlapping one-tick contracts: entry digit, next digit settles, then a new entry may begin. */
export const pairOneTickDigits = (input, barrier = 7) => {
    const digits = validDigits(input);
    const trades = [];
    let pending = null;
    digits.forEach((digit, index) => {
        if (pending === null) {
            pending = { entryDigit: digit, entryIndex: index };
            return;
        }
        trades.push({
            entryDigit: pending.entryDigit,
            exitDigit: digit,
            entryIndex: pending.entryIndex,
            exitIndex: index,
            won: digit < barrier,
        });
        pending = null;
    });
    return { trades, pending };
};

export const computeBayesianRate = (wins, total) => {
    if (!total) return null;
    // Jeffreys prior Beta(0.5, 0.5); interval is a transparent normal approximation to the posterior.
    const alpha = wins + 0.5;
    const beta = total - wins + 0.5;
    const sum = alpha + beta;
    const mean = alpha / sum;
    const variance = (alpha * beta) / (sum * sum * (sum + 1));
    const margin = 1.96 * Math.sqrt(variance);
    return {
        mean: mean * 100,
        lower: clamp((mean - margin) * 100),
        upper: clamp((mean + margin) * 100),
        alpha,
        beta,
        sampleSize: total,
    };
};

export const computeMarkovStats = (input, barrier = 7) => {
    const digits = validDigits(input);
    let underToUnder = 0;
    let underFromUnder = 0;
    let underToUnderFromLoss = 0;
    let underFromLoss = 0;
    let repeats = 0;
    for (let index = 1; index < digits.length; index += 1) {
        const previousUnder = digits[index - 1] < barrier;
        const currentUnder = digits[index] < barrier;
        if (previousUnder) {
            underFromUnder += 1;
            if (currentUnder) underToUnder += 1;
        } else {
            underFromLoss += 1;
            if (currentUnder) underToUnderFromLoss += 1;
        }
        if (digits[index] === digits[index - 1]) repeats += 1;
    }
    return {
        transitions: Math.max(0, digits.length - 1),
        underTransitions: underFromUnder,
        nonUnderTransitions: underFromLoss,
        underAfterUnder: underFromUnder ? underToUnder / underFromUnder : null,
        underAfterNonUnder: underFromLoss ? underToUnderFromLoss / underFromLoss : null,
        repeatRate: digits.length > 1 ? repeats / (digits.length - 1) : null,
    };
};

export const computeDigitFluctuation = input => {
    const digits = validDigits(input);
    if (digits.length < 2) return null;
    let totalMove = 0;
    let changes = 0;
    const mean = digits.reduce((sum, digit) => sum + digit, 0) / digits.length;
    const variance = digits.reduce((sum, digit) => sum + ((digit - mean) ** 2), 0) / digits.length;
    for (let index = 1; index < digits.length; index += 1) {
        const move = Math.abs(digits[index] - digits[index - 1]);
        totalMove += move;
        if (move > 0) changes += 1;
    }
    const transitions = digits.length - 1;
    const meanAbsMove = totalMove / transitions;
    const changeRate = changes / transitions;
    return {
        score: clamp(((meanAbsMove / 9) * 0.6 + changeRate * 0.4) * 100),
        meanAbsMove,
        changeRate,
        standardDeviation: Math.sqrt(variance),
        transitions,
    };
};

export const computeLossAcceleration = (input, barrier = 7, window = 100) => {
    const digits = validDigits(input);
    if (digits.length < window * 2) return null;
    const recent = digits.slice(-window);
    const previous = digits.slice(-window * 2, -window);
    const recentLossRate = countWhere(recent, digit => digit >= barrier) / window;
    const previousLossRate = countWhere(previous, digit => digit >= barrier) / window;
    return recentLossRate - previousLossRate;
};

export const computeLossCusum = (input, barrier = 7) => {
    const digits = validDigits(input);
    const expectedLossRate = 1 - barrier / 10;
    const allowance = 0.05;
    let cumulative = 0;
    let maximum = 0;
    digits.forEach(digit => {
        const loss = digit >= barrier ? 1 : 0;
        cumulative = Math.max(0, cumulative + loss - expectedLossRate - allowance);
        maximum = Math.max(maximum, cumulative);
    });
    return maximum;
};

/** A scalar Kalman filter on 50-tick Under win-rate observations, not on categorical digit values. */
export const computeKalmanUnderRate = (input, barrier = 7, options = {}) => {
    const digits = validDigits(input).slice(-1000);
    const blockSize = options.blockSize || 50;
    if (digits.length < blockSize * 4) return null;
    const observations = [];
    for (let end = blockSize; end <= digits.length; end += blockSize) {
        const block = digits.slice(end - blockSize, end);
        observations.push(countWhere(block, digit => digit < barrier) / block.length);
    }
    let state = observations[0];
    let covariance = 0.05;
    let innovation = 0;
    const processNoise = 0.001;
    observations.slice(1).forEach(observation => {
        covariance += processNoise;
        const measurementNoise = Math.max(0.0005, (observation * (1 - observation)) / blockSize);
        const gain = covariance / (covariance + measurementNoise);
        innovation = observation - state;
        state += gain * innovation;
        covariance *= 1 - gain;
    });
    return {
        estimate: state * 100,
        standardError: Math.sqrt(covariance) * 100,
        innovation: innovation * 100,
        trend: (state - observations[0]) * 100,
        observations: observations.length,
        blockSize,
    };
};

export const computeRollingWindows = (input, barrier = 7) => {
    const digits = validDigits(input);
    return [10, 25, 50, 100, 250, 300, 500, 1000, 2500, 5000].map(window => {
        const sample = digits.slice(-window);
        return {
            window,
            ready: sample.length === window,
            sampleSize: sample.length,
            underRate: sample.length ? (countWhere(sample, digit => digit < barrier) / sample.length) * 100 : null,
            entropy: sample.length ? normalizedEntropy(sample) : null,
        };
    });
};

/**
 * Independent lower-digit regime layer. It measures persistence of Under outcomes
 * against the contract's theoretical baseline; it is not a forecast of the next tick.
 */
export const computeLowerDigitRegime = (input, barrier = 7, options = {}) => {
    const digits = validDigits(input);
    const baseline = barrier / 10;
    const windows = [100, 300, 500, 1000].map(window => {
        const sample = digits.slice(-window);
        return { window, sampleSize: sample.length, ready: sample.length === window, rate: sample.length ? countWhere(sample, digit => digit < barrier) / sample.length : null };
    });
    const byWindow = Object.fromEntries(windows.map(item => [item.window, item]));
    const kalman = options.kalman ?? computeKalmanUnderRate(digits, barrier);
    const bayesian = options.bayesian ?? (() => {
        const sample = digits.slice(-500);
        return sample.length ? computeBayesianRate(countWhere(sample, digit => digit < barrier), sample.length) : null;
    })();
    const markov = options.markov ?? computeMarkovStats(digits.slice(-500), barrier);
    const divergence = options.divergence ?? (digits.length >= 600 ? jensenShannonDivergence(digits.slice(-300), digits.slice(-600, -300)) : null);
    if (!byWindow[1000].ready) return { ready: false, label: 'COLLECTING HISTORY', score: null, baseline: baseline * 100, rates: windows, checks: [], reasons: ['At least 1,000 valid ticks are required for the independent lower-digit regime assessment.'], dominant: false };
    const checks = [
        { id: 'recent-300', label: 'Latest 300 above baseline by 2pp', passed: byWindow[300].rate >= baseline + 0.02, points: 20, detail: (byWindow[300].rate * 100).toFixed(1) + '% vs ' + (baseline * 100).toFixed(0) + '% baseline' },
        { id: 'sustain-500', label: 'Latest 500 at or above baseline', passed: byWindow[500].rate >= baseline, points: 15, detail: (byWindow[500].rate * 100).toFixed(1) + '%' },
        { id: 'long-1000', label: 'Latest 1,000 at or above baseline', passed: byWindow[1000].rate >= baseline, points: 10, detail: (byWindow[1000].rate * 100).toFixed(1) + '%' },
        { id: 'short-100', label: 'Latest 100 above baseline by 4pp', passed: byWindow[100].ready && byWindow[100].rate >= baseline + 0.04, points: 10, detail: byWindow[100].ready ? (byWindow[100].rate * 100).toFixed(1) + '%' : 'Not enough ticks' },
        { id: 'kalman', label: 'Filtered Under rate elevated and rising', passed: Boolean(kalman && kalman.estimate >= baseline * 100 + 1 && kalman.trend > 0), points: 20, detail: kalman ? kalman.estimate.toFixed(1) + '% · trend ' + (kalman.trend >= 0 ? '+' : '') + kalman.trend.toFixed(1) + 'pp' : 'Not enough rate blocks' },
        { id: 'bayesian', label: 'Bayesian estimate supports baseline', passed: Boolean(bayesian && bayesian.mean >= baseline * 100 + 1 && bayesian.lower >= baseline * 100 - 2.5), points: 15, detail: bayesian ? bayesian.mean.toFixed(1) + '% · lower ' + bayesian.lower.toFixed(1) + '%' : 'Not enough observations' },
        { id: 'markov', label: 'Under-after-Under transition support', passed: Boolean(markov && markov.underTransitions >= 50 && markov.underAfterUnder >= baseline + 0.01), points: 10, detail: markov?.underAfterUnder === null || markov?.underAfterUnder === undefined ? 'Not enough Under transitions' : (markov.underAfterUnder * 100).toFixed(1) + '% across ' + markov.underTransitions + ' Under transitions' },
        { id: 'stable', label: 'Recent digit distribution reasonably stable', passed: divergence !== null && divergence < 0.08, points: 10, detail: divergence === null ? 'Not enough paired windows' : 'J-S ' + divergence.toFixed(4) },
    ];
    const score = Math.round(checks.reduce((total, check) => total + (check.passed ? check.points : 0), 0) / 110 * 100);
    const recentRate = byWindow[300].rate;
    const sustainedRate = byWindow[500].rate;
    const filteredRate = kalman?.estimate === undefined ? null : kalman.estimate / 100;
    const weak = recentRate < baseline - 0.03 || sustainedRate < baseline - 0.02 || (filteredRate !== null && filteredRate < baseline - 0.02);
    const dominant = score >= 65 && recentRate >= baseline + 0.02 && sustainedRate >= baseline && filteredRate !== null && filteredRate >= baseline + 0.01 && divergence !== null && divergence < 0.12;
    const label = dominant ? 'LOWER-DIGIT DOMINANCE' : weak ? 'LOWER-DIGIT WEAKNESS' : score >= 40 ? 'LOWER-DIGIT TRANSITION' : 'MIXED / UNCONFIRMED';
    const reasons = [];
    if (!dominant) reasons.push(weak ? 'Recent or sustained Under share is below its theoretical baseline.' : 'Lower-digit evidence is not yet consistent across the required windows.');
    else reasons.push('Recent and sustained Under shares, filtered trend and stability checks support lower-digit dominance.');
    if (divergence !== null && divergence >= 0.08) reasons.push('Distribution movement is elevated; treat the apparent bias cautiously.');
    if (bayesian && bayesian.lower < baseline * 100 - 2.5) reasons.push('Bayesian uncertainty still overlaps materially below the theoretical baseline.');
    return { ready: true, label, score, baseline: baseline * 100, rates: windows, kalman, bayesian, markov, divergence, checks, reasons, dominant, weak };
};
export const assessBot93Market = (input, options = {}) => {
    const cfg = { ...BOT93_DEFAULTS, ...options };
    const digits = validDigits(input);
    const mode = options.mode === 'recovery' ? 'recovery' : 'normal';
    const barrier = mode === 'recovery' ? cfg.recoveryBarrier : 7;
    const score = computeMasikaScore(digits, cfg);
    const replay = digits.length >= cfg.minHistoryTicks
        ? replayMasikaEntry(digits.slice(-cfg.replayTicks), barrier, cfg)
        : { ready: false, fired: false, state: 'COLLECTING HISTORY', wait: 0, streak: 0, losses: 0 };
    const recent = digits.slice(-cfg.riseWindow);
    const previous = digits.slice(-(cfg.riseWindow * 2), -cfg.riseWindow);
    const divergence = recent.length === cfg.riseWindow && previous.length === cfg.riseWindow
        ? jensenShannonDivergence(recent, previous)
        : null;
    const entropy = normalizedEntropy(digits.slice(-cfg.scoreTicks));
    const fluctuation = computeDigitFluctuation(recent);
    const underWins = countWhere(recent, digit => digit < barrier);
    const underRate = recent.length ? underWins / recent.length : null;
    const baseline = barrier / 10;
    const interval = wilsonInterval(underWins, recent.length);
    const bayesian = computeBayesianRate(underWins, recent.length);
    const markov = computeMarkovStats(digits.slice(-500), barrier);
    const kalman = computeKalmanUnderRate(digits, barrier);
    const rollingWindows = computeRollingWindows(digits, barrier);
    const lossRun = longestLosingRun(recent, barrier);
    const lossCusum = computeLossCusum(recent, barrier);
    const lossAcceleration = computeLossAcceleration(digits, barrier, 100);
    const recoveryWins = countWhere(digits.slice(-cfg.recoveryWindow), digit => digit < cfg.recoveryBarrier);
    const recoveryReady = mode !== 'recovery' || (digits.length >= cfg.recoveryWindow && recoveryWins >= cfg.recoveryMinWins);

    const lowerRegime = computeLowerDigitRegime(digits, barrier, { kalman, bayesian, markov, divergence });
    const shiftRisk = divergence === null ? 0 : clamp((divergence / cfg.shiftLimit) * 25, 0, 25);
    // Positive Under deviation is favourable evidence, not danger. Only downside deviation adds bias risk.
    const underDeficit = underRate === null ? 0 : Math.max(0, baseline - underRate);
    const markovDeficit = markov.underAfterUnder === null || markov.underTransitions < 50 ? 0 : Math.max(0, baseline - markov.underAfterUnder);
    const biasRisk = clamp((underDeficit / 0.18) * 8 + (markovDeficit / 0.25) * 4, 0, 12);
    const runRisk = clamp((lossRun / 10) * 12, 0, 12);
    const entropyRisk = entropy === null ? 0 : clamp(((0.98 - entropy) / 0.25) * 8, 0, 8);
    const cusumRisk = clamp((lossCusum / 6) * 18, 0, 18);
    const accelerationRisk = lossAcceleration === null ? 0 : clamp((Math.max(0, lossAcceleration) / 0.20) * 15, 0, 15);
    const sampleRisk = clamp(((cfg.scoreTicks - Math.min(digits.length, cfg.scoreTicks)) / cfg.scoreTicks) * 10, 0, 10);
    const danger = Math.round(shiftRisk + biasRisk + runRisk + entropyRisk + cusumRisk + accelerationRisk + sampleRisk);

    let regime = 'INSUFFICIENT DATA';
    if (score.ready && divergence !== null && entropy !== null) {
        if (divergence >= cfg.shiftLimit) regime = 'DISTRIBUTION SHIFT';
        else if (fluctuation?.score >= 80) regime = 'HIGH FLUCTUATION';
        else if (fluctuation?.score <= 30) regime = 'LOW FLUCTUATION';
        else if (entropy < 0.86) regime = 'CONCENTRATED';
        else if (underRate > baseline + 0.05) regime = 'UNDER-LEANING';
        else if (underRate < baseline - 0.05) regime = 'UNDER-WEAK';
        else regime = 'BALANCED';
    }

    const reasons = [];
    if (digits.length < cfg.scoreTicks) reasons.push(`Need ${cfg.scoreTicks - digits.length} more ticks for the Bot 93 score`);
    if (!replay.fired) reasons.push('Bot 93 entry pattern is not confirmed on the latest tick');
    if (score.ready && score.scorePct < cfg.minScorePct) reasons.push(`Masika score ${score.scorePct}% is below ${cfg.minScorePct}%`);
    if (!recoveryReady) reasons.push(`Recovery filter: ${recoveryWins}/${cfg.recoveryWindow} Under 6 wins; needs ${cfg.recoveryMinWins}`);
    if (divergence !== null && divergence >= cfg.shiftLimit) reasons.push('Recent digit distribution has shifted sharply');
    if (lossCusum >= 6) reasons.push('CUSUM detects sustained Under-contract losses');
    if (lossAcceleration !== null && lossAcceleration >= 0.20) reasons.push('Loss rate accelerated by at least 20 percentage points versus the preceding 100 ticks');
    if (fluctuation?.score >= 80) reasons.push('Digit fluctuation is in the extreme range');
    if (danger >= cfg.dangerLimit) reasons.push(`Danger score ${danger}/100 exceeds the ${cfg.dangerLimit} limit`);
    if (!lowerRegime.dominant) reasons.push(...lowerRegime.reasons);

    return {
        symbol: options.symbol || '',
        mode,
        barrier,
        sampleSize: digits.length,
        score,
        replay,
        recoveryWins,
        recoveryReady,
        divergence,
        entropy,
        fluctuation,
        underRate,
        baseline,
        interval,
        bayesian,
        markov,
        kalman,
        lowerRegime,
        rollingWindows,
        lossRun,
        lossCusum,
        lossAcceleration,
        danger,
        dangerParts: { shiftRisk, biasRisk, runRisk, entropyRisk, cusumRisk, accelerationRisk, sampleRisk },
        regime,
        reasons,
        strategyQualified: score.ready && replay.fired && score.scorePct >= cfg.minScorePct && recoveryReady,
        gateEligible: score.ready && replay.fired && score.scorePct >= cfg.minScorePct && recoveryReady && lowerRegime.dominant && divergence !== null && divergence < cfg.shiftLimit && lossCusum < 6 && (lossAcceleration === null || lossAcceleration < 0.20) && fluctuation !== null && fluctuation.score < 80 && danger < cfg.dangerLimit,
    };
};

/** Highest-scoring current signal wins; equal scores rotate after the previously selected market. */
export const selectBot93Candidate = (assessments, lastMarketIndex = -1) => {
    const candidates = assessments.filter(item => item?.strategyQualified);
    if (!candidates.length) return null;
    const indexOf = symbol => BOT93_MARKETS.indexOf(symbol);
    return candidates.sort((a, b) => {
        if (b.score.scorePct !== a.score.scorePct) return b.score.scorePct - a.score.scorePct;
        const da = (indexOf(a.symbol) - lastMarketIndex + BOT93_MARKETS.length) % BOT93_MARKETS.length;
        const db = (indexOf(b.symbol) - lastMarketIndex + BOT93_MARKETS.length) % BOT93_MARKETS.length;
        return da - db;
    })[0];
};
