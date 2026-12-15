import {
    assessBot93Market,
    computeMasikaScore,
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

    test('returns the weighted score components and a maximum of 100', () => {
        const digits = [];
        // Previous 300: more high digits and more 9s.
        for (let i = 0; i < 300; i += 1) digits.push(i < 70 ? 9 : i % 6);
        // Recent 300: more low digits, fewer 9s, and a rising low digit.
        for (let i = 0; i < 300; i += 1) digits.push(i < 20 ? 9 : i % 6);
        // Remaining 400 complete the 1,000-tick score window.
        for (let i = 0; i < 400; i += 1) digits.push(i % 7);
        const result = computeMasikaScore(digits);
        expect(result.ready).toBe(true);
        expect(result.components).toHaveLength(5);
        expect(result.score).toBeGreaterThanOrEqual(0);
        expect(result.score).toBeLessThanOrEqual(100);
        expect(result.scorePct).toBe(result.score);
    });

    test('entropy is normalized and Jensen-Shannon divergence is bounded', () => {
        expect(normalizedEntropy(Array(100).fill(4))).toBeCloseTo(0, 8);
        const uniform = Array.from({ length: 100 }, (_, index) => index % 10);
        expect(normalizedEntropy(uniform)).toBeCloseTo(1, 8);
        expect(jensenShannonDivergence(uniform, uniform)).toBeCloseTo(0, 8);
    });

    test('recovery mode applies the Under 6 recent-window condition', () => {
        const digits = Array(990).fill(1).concat([6, 7, 8, 9, 6, 7, 8, 9, 6, 7]);
        const result = assessBot93Market(digits, { mode: 'recovery' });
        expect(result.barrier).toBe(6);
        expect(result.recoveryWins).toBe(3);
        expect(result.recoveryReady).toBe(false);
    });

    test('candidate selection prefers the highest qualified score', () => {
        const make = (symbol, scorePct) => ({ symbol, strategyQualified: true, score: { scorePct } });
        const selected = selectBot93Candidate([make('R_10', 70), make('R_25', 85)], -1);
        expect(selected.symbol).toBe('R_25');
    });
});
