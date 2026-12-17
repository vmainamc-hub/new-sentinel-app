import { addTrade, cycleEnd, freshCycle, qualifies } from '../auto-mode';

const limits = { target: 10, stopLoss: 20, recoveryProfit: 0.5 };
const run = (...profits: number[]) => profits.reduce(addTrade, freshCycle());

describe('Oracle auto mode', () => {
    it('takes signals of 44% and above only', () => {
        expect(qualifies(43.9)).toBe(false);
        expect(qualifies(44)).toBe(true);
        expect(qualifies(undefined)).toBe(false);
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
