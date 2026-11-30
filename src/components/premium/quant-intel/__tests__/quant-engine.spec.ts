import { analyzeMarket, bayesianChangeProbability, payoutEconomics, discardPendingAsUnconfirmed, CONTRACTS, contractWins, createMarketState, digitFromQuote, historicalReplay, processLiveTick } from '../quant-engine';

describe('Sixfold shadow contract definitions', () => {
    it('uses the six exact one-tick contract barriers', () => {
        expect(CONTRACTS.map(c => c.id)).toEqual(['U6', 'U7', 'U8', 'O1', 'O2', 'O3']);
        expect([0, 5, 6, 7, 8, 9].map(d => contractWins('U6', d))).toEqual([true, true, false, false, false, false]);
        expect([0, 6, 7, 8, 9].map(d => contractWins('U7', d))).toEqual([true, true, false, false, false]);
        expect([0, 7, 8, 9].map(d => contractWins('U8', d))).toEqual([true, true, false, false]);
        expect([1, 2, 3, 9].map(d => contractWins('O1', d))).toEqual([false, true, true, true]);
        expect([2, 3, 9].map(d => contractWins('O2', d))).toEqual([false, true, true]);
        expect([3, 4, 9].map(d => contractWins('O3', d))).toEqual([false, true, true]);
    });
    it('extracts the final decimal digit using market precision', () => {
        expect(digitFromQuote(123.456, 3)).toBe(6);
        expect(digitFromQuote(123.45, 2)).toBe(5);
    });
});
describe('one-tick cadence and idempotency', () => {
    it('opens on tick one, settles and reopens on tick two', () => {
        const s = createMarketState('R_10');
        const first = processLiveTick(s, { quote: 100.123, epoch: 100 }, 3);
        expect(first.settled).toHaveLength(0);
        expect(s.ledgers.U6.opened).toBe(1);
        expect(s.ledgers.U6.settled).toBe(0);
        const second = processLiveTick(s, { quote: 100.129, epoch: 101 }, 3);
        expect(second.settled).toHaveLength(6);
        expect(s.ledgers.U6.settled).toBe(1);
        expect(s.pending.U6?.entryEpoch).toBe(101);
        expect(s.ledgers.U6.opened).toBe(2);
    });
    it('does not settle against its own entry tick or double-process duplicates', () => {
        const s = createMarketState('R_10');
        processLiveTick(s, { quote: 100.123, epoch: 100 }, 3);
        const duplicate = processLiveTick(s, { quote: 100.123, epoch: 100 }, 3);
        expect(duplicate.accepted).toBe(false);
        expect(s.ledgers.O3.settled).toBe(0);
        expect(s.ledgers.O3.opened).toBe(1);
    });
    it('marks the open batch unconfirmed instead of settling across a missing tick', () => {
        const s = createMarketState('R_10');
        processLiveTick(s, { quote: 100.123, epoch: 100 }, 3);
        const afterGap = processLiveTick(s, { quote: 100.129, epoch: 105 }, 3);
        expect(afterGap.settled).toHaveLength(0);
        expect(s.gaps).toBe(1);
        expect(s.ledgers.U6.unconfirmed).toBe(1);
        expect(s.ledgers.U6.settled).toBe(0);
        expect(s.pending.U6?.entryEpoch).toBe(105);
    });
    it('records unsettled entries as unconfirmed when a session is restored', () => {
        const s = createMarketState('R_10');
        processLiveTick(s, { quote: 100.123, epoch: 100 }, 3);
        expect(discardPendingAsUnconfirmed(s)).toBe(6);
        expect(s.ledgers.U6.unconfirmed).toBe(1);
        expect(s.ledgers.U6.settled).toBe(0);
        expect(Object.keys(s.pending)).toHaveLength(0);
    });
    it('exposes all requested rolling windows and drawdown state', () => {
        const s = createMarketState('R_10');
        for (let i = 0; i < 160; i += 1) processLiveTick(s, { quote: 100 + (i % 10) / 1000, epoch: 100 + i }, 3);
        const metrics = analyzeMarket(s, 'Volatility 10').contracts[0];
        expect(Object.keys(metrics.windowRates).map(Number)).toEqual([20, 50, 100, 200, 500, 1000, 2500, 5000]);
        expect(metrics.currentDrawdown).toBeGreaterThanOrEqual(0);
        expect(metrics.effectiveN).toBeGreaterThan(0);
        expect(metrics.effectiveN).toBeLessThanOrEqual(metrics.settled);
        expect(metrics.rollingWinRate).not.toBeNull();
        expect(metrics.drawdownVelocity === null || Number.isFinite(metrics.drawdownVelocity)).toBe(true);
    });
    it('keeps historical replay separate from live results', () => {
        const s = createMarketState('R_10', [1, 2, 3, 4]);
        expect(historicalReplay(s.historyDigits)[0].wins + historicalReplay(s.historyDigits)[0].losses).toBe(3);
        expect(s.ledgers.U6.settled).toBe(0);
    });
});
describe('payout-aware economics', () => {
    it('uses actual proposal payout and ask price without assuming a return', () => {
        const result = payoutEconomics(0.6, 1, 1.8);
        expect(result?.expectedValue).toBeCloseTo(0.08, 8);
        expect(result?.breakEvenRate).toBeCloseTo(1 / 1.8, 8);
        expect(payoutEconomics(0.6, 0, 1.8)).toBeNull();
    });
});
describe('quantitative model outputs', () => {
    it('keeps change probability bounded and produces a valid snapshot', () => {
        expect(bayesianChangeProbability(Array.from({ length: 250 }, (_, i) => i % 10))).toBeGreaterThanOrEqual(0);
        const s = createMarketState('R_10');
        for (let i = 0; i < 120; i += 1) processLiveTick(s, { quote: 100 + (i % 10) / 1000, epoch: 100 + i }, 3);
        const result = analyzeMarket(s, 'Volatility 10');
        expect(result.danger).toBeGreaterThanOrEqual(0);
        expect(result.danger).toBeLessThanOrEqual(100);
        expect(result.contracts.every(c => c.pValue === null || (c.pValue >= 0 && c.pValue <= 1))).toBe(true);
        expect(result.regimeProbabilities.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6);
        expect(result.fluctuationRatio === null || Number.isFinite(result.fluctuationRatio)).toBe(true);
        expect(result.meanCrossContractCorrelation === null || (result.meanCrossContractCorrelation >= 0 && result.meanCrossContractCorrelation <= 1)).toBe(true);
    });
});
