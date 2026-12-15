import {
    assessBot93Market,
    computeBayesianRate,
    computeDigitFluctuation,
    computeKalmanUnderRate,
    computeLowerDigitRegime,
    computeLossAcceleration,
    computeLossCusum,
    computeMarkovStats,
    computeMasikaScore,
    computeRollingWindows,
    jensenShannonDivergence,
    normalizedEntropy,
    pairOneTickDigits,
    replayMasikaEntry,
    selectBot93Candidate,
} from '../bot93-regime-engine';

describe('Bot 93 one-tick contract mechanics', () => {
    test('counts entry/exit pairs and leaves the final digit pending', () => {
        const result = pairOneTickDigits([2, 4, 1, 5, 7], 7);
        expect(result.trades).toHaveLength(2);
        expect(result.trades.map(trade => [trade.entryDigit, trade.exitDigit])).toEqual([[2, 4], [1, 5]]);
        expect(result.trades.map(trade => trade.won)).toEqual([true, true]);
        expect(result.pending).toEqual({ entryDigit: 7, entryIndex: 4 });
    });

    test('does not overlap contracts or reuse an exit tick as the same trade entry', () => {
        const result = pairOneTickDigits([1, 2, 3, 4, 5, 6], 7);
        expect(result.trades.map(trade => [trade.entryIndex, trade.exitIndex])).toEqual([[0, 1], [2, 3], [4, 5]]);
        expect(result.pending).toBeNull();
    });
});

describe('Bot 93 Masika entry replay', () => {
    test('requires a winning entry, a losing digit, then two consecutive wins', () => {
        const result = replayMasikaEntry([2, 8, 3, 4], 7);
        expect(result.fired).toBe(true);
        expect(result.firedAt).toBe(3);
        expect(result.state).toBe('CONFIRMED');
    });

    test('a losing digit resets the confirmation streak', () => {
        const result = replayMasikaEntry([2, 8, 3, 9, 4, 5], 7);
        expect(result.fired).toBe(true);
        expect(result.firedAt).toBe(5);
    });

    test('does not qualify if the confirmation did not complete on the newest digit', () => {
        const result = replayMasikaEntry([2, 8, 3, 4, 9], 7);
        expect(result.fired).toBe(false);
    });

    test('does not confirm without the minimum losing digit', () => {
        const result = replayMasikaEntry([2, 3, 4], 7);
        expect(result.fired).toBe(false);
    });

    test('times out after the configured wait window', () => {
        const result = replayMasikaEntry([2, ...Array(21).fill(3)], 7, { maxWait: 20 });
        expect(result.fired).toBe(false);
        expect(result.timeouts).toBe(1);
    });
});

describe('Bot 93 five-check score and regime measurements', () => {
    test('requires the full 1,000-tick score window', () => {
        const result = computeMasikaScore(Array(999).fill(4));
        expect(result.ready).toBe(false);
        expect(result.required).toBe(1000);
    });

    test('matches all five weighted score checks and the XML rising-digit tie-break', () => {
        const prefix = Array(400).fill(9);
        const previous = [...Array(10).fill(0), ...Array(20).fill(1), ...Array(30).fill(2), ...Array(240).fill(9)];
        const recent = [...Array(20).fill(0), ...Array(30).fill(1), ...Array(40).fill(2), ...Array(210).fill(9)];
        const result = computeMasikaScore([...prefix, ...previous, ...recent]);
        expect(result.ready).toBe(true);
        expect(result.components).toHaveLength(5);
        expect(result.components.every(component => component.passed)).toBe(true);
        expect(result.riseDigit).toBe(2);
        expect(result.riseGain).toBe(10);
        expect(result.score).toBe(100);
        expect(result.scorePct).toBe(100);
    });

    test('does not award the rising-digit points when no digit gained at least one count', () => {
        const result = computeMasikaScore(Array(1000).fill(4));
        expect(result.riseDigit).toBe(-1);
        expect(result.components[4].passed).toBe(false);
    });

    test('entropy is normalized and Jensen-Shannon divergence is bounded', () => {
        expect(normalizedEntropy(Array(100).fill(4))).toBeCloseTo(0, 8);
        const uniform = Array.from({ length: 100 }, (_, index) => index % 10);
        expect(normalizedEntropy(uniform)).toBeCloseTo(1, 8);
        expect(jensenShannonDivergence(uniform, uniform)).toBeCloseTo(0, 8);
    });

    test('recovery mode applies the Under 6 recent-window condition', () => {
        const digits = Array(990).fill(1).concat([3, 7, 8, 9, 3, 7, 8, 9, 3, 7]);
        const result = assessBot93Market(digits, { mode: 'recovery' });
        expect(result.barrier).toBe(6);
        expect(result.recoveryWins).toBe(3);
        expect(result.recoveryReady).toBe(false);
    });

    test('Bayesian posterior uses a Jeffreys prior and returns an uncertainty interval', () => {
        const result = computeBayesianRate(70, 100);
        expect(result.mean).toBeGreaterThan(68);
        expect(result.mean).toBeLessThan(71);
        expect(result.lower).toBeLessThan(result.mean);
        expect(result.upper).toBeGreaterThan(result.mean);
    });

    test('Markov analysis measures conditional Under transitions', () => {
        const result = computeMarkovStats([1, 2, 8, 3, 9, 4], 7);
        expect(result.underAfterUnder).toBeCloseTo(1 / 3, 8);
        expect(result.underAfterNonUnder).toBe(1);
        expect(result.transitions).toBe(5);
    });

    test('digit fluctuation distinguishes flat and alternating sequences', () => {
        expect(computeDigitFluctuation([4, 4, 4, 4]).score).toBe(0);
        expect(computeDigitFluctuation([0, 9, 0, 9]).score).toBe(100);
    });

    test('loss acceleration compares the latest 100 ticks with the preceding 100', () => {
        const digits = [...Array(100).fill(1), ...Array(100).fill(9)];
        expect(computeLossAcceleration(digits, 7, 100)).toBe(1);
        expect(computeLossAcceleration(Array(100).fill(9), 7, 100)).toBeNull();
    });

    test('CUSUM rises during a sustained loss sequence', () => {
        expect(computeLossCusum(Array(100).fill(9), 7)).toBeGreaterThan(6);
    });

    test('Kalman filter smooths rolling Under-rate observations', () => {
        const digits = Array.from({ length: 1000 }, (_, index) => index % 10);
        const result = computeKalmanUnderRate(digits, 7);
        expect(result.estimate).toBeCloseTo(70, 0);
        expect(result.observations).toBe(20);
    });

    test('rolling windows report sample sufficiency rather than treating missing data as zero', () => {
        const result = computeRollingWindows(Array(300).fill(2), 7);
        expect(result.find(item => item.window === 250).ready).toBe(true);
        expect(result.find(item => item.window === 500).ready).toBe(false);
        expect(result.find(item => item.window === 500).underRate).toBe(100);
    });


    test('lower-digit dominance requires multi-window support and a rising filtered rate', () => {
        const digits = [];
        for (let index = 0; index < 500; index += 1) {
            digits.push(index % 10 < 7 ? index % 7 : 7 + (index % 3));
        }
        for (let index = 0; index < 500; index += 1) {
            digits.push(index % 50 < 37 ? index % 7 : 7 + (index % 3));
        }
        const result = computeLowerDigitRegime(digits, 7);
        expect(result.ready).toBe(true);
        expect(result.dominant).toBe(true);
        expect(result.label).toBe('LOWER-DIGIT DOMINANCE');
        expect(result.rates.find(item => item.window === 300).rate).toBeGreaterThanOrEqual(0.7);
        expect(result.rates.find(item => item.window === 500).rate).toBeGreaterThanOrEqual(0.7);
    });

    test('lower-digit regime does not label an ordinary or weak sample as dominance', () => {
        const balanced = Array.from({ length: 1000 }, (_, index) => index % 10);
        const result = computeLowerDigitRegime(balanced, 7);
        expect(result.ready).toBe(true);
        expect(result.dominant).toBe(false);
        expect(result.label).not.toBe('LOWER-DIGIT DOMINANCE');
    });

    test('positive Under deviation does not add danger bias risk', () => {
        const strongUnder = Array(1000).fill(2);
        const lowUnder = Array(1000).fill(9);
        const strong = assessBot93Market(strongUnder);
        const weak = assessBot93Market(lowUnder);
        expect(strong.dangerParts.biasRisk).toBe(0);
        expect(weak.dangerParts.biasRisk).toBeGreaterThan(0);
    });

    test('Markov analysis exposes transition sample counts for confidence checks', () => {
        const result = computeMarkovStats([1, 2, 8, 3, 9, 4], 7);
        expect(result.underTransitions).toBe(3);
        expect(result.nonUnderTransitions).toBe(2);
    });

    test('candidate selection prefers the highest qualified score', () => {
        const make = (symbol, scorePct) => ({ symbol, strategyQualified: true, score: { scorePct } });
        const selected = selectBot93Candidate([make('R_10', 70), make('R_25', 85)], -1);
        expect(selected.symbol).toBe('R_25');
    });
});
