import { addTrade, cycleEnd, freshCycle, parseMinStrength, qualifies } from '../auto-mode';

const limits = { target: 10, stopLoss: 20, recoveryProfit: 0.5 };
const run = (...profits: number[]) => profits.reduce(addTrade, freshCycle());

describe('Oracle auto mode', () => {
    it('takes signals of 44% and above only', () => {
        expect(qualifies(43.9)).toBe(false);
        expect(qualifies(44)).toBe(true);
        expect(qualifies(undefined)).toBe(false);
    });
    it('takes the barrier the user typed: that percentage or more', () => {
        expect(qualifies(39, 40)).toBe(false);
        expect(qualifies(40, 40)).toBe(true);
        expect(qualifies(41.5, 40)).toBe(true);
        expect(qualifies(39, 39)).toBe(true);
        expect(qualifies(39.6, 40)).toBe(false);
    });
    it('a signal with no strength never qualifies, even with a barrier of 0', () => {
        expect(qualifies(null, 0)).toBe(false);
        expect(qualifies(undefined, 0)).toBe(false);
        expect(qualifies('', 0)).toBe(false);
        expect(qualifies(Number.NaN, 0)).toBe(false);
        expect(qualifies(0, 0)).toBe(true);
    });
    it('reads the typed barrier, clamps it to 0-100, and falls back to 44 on blank or junk', () => {
        expect(parseMinStrength('40')).toBe(40);
        expect(parseMinStrength(' 39.5 ')).toBe(39.5);
        expect(parseMinStrength('0')).toBe(0);
        expect(parseMinStrength('-5')).toBe(0);
        expect(parseMinStrength('250')).toBe(100);
        expect(parseMinStrength('')).toBe(44);
        expect(parseMinStrength('   ')).toBe(44);
        expect(parseMinStrength('abc')).toBe(44);
        expect(parseMinStrength(null)).toBe(44);
        expect(parseMinStrength(undefined)).toBe(44);
    });
    it('without a loss, trades on until the target', () => {
        expect(cycleEnd(run(2, 2), limits)).toBeNull();
        expect(cycleEnd(run(5, 5), limits)).toBe('target');
    });
    it('after a loss, stops once the loss is back with the extra on top', () => {
        expect(cycleEnd(run(-1, 1), limits)).toBeNull();
        expect(cycleEnd(run(-1, 1.4), limits)).toBeNull();
        expect(cycleEnd(run(-1, 1.5), limits)).toBe('recovered');
    });
    it('never calls a loss recovered while not in profit', () => {
        expect(cycleEnd(run(-1, 1), { ...limits, recoveryProfit: 0 })).toBeNull();
    });
    it('ends on the stop loss', () => {
        expect(cycleEnd(run(-8, -12), limits)).toBe('stop-loss');
    });
});
