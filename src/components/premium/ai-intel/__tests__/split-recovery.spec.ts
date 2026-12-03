import { DEFAULT_EXEC, normalizeExec, splitSettings } from '../executor';
import { cents, freshSplit, isRecovering, SPLIT_DEFAULTS, splitAfter, splitLimits, splitStake, splitStakeAllowed, type SplitSettings, type SplitState } from '../split-recovery';

const R = 0.58; // Over 3 / Under 6 pays about 0.58 per unit staked
const set = (o: Partial<SplitSettings> = {}): SplitSettings => ({ stake: 1, slices: 3, stakeCap: 4, lossCap: 8, maxSteps: 4, ...o });

function play(s0: SplitState, c: SplitSettings, outcomes: Array<'W' | 'L'>) {
    let s = s0, losses = 0, spent = 0, biggest = 0, peakDeficit = 0, closed = 0;
    for (const o of outcomes) {
        const { stake } = splitStake(s, c, R);
        if (splitStakeAllowed(s, c, stake)) throw new Error('allowed check failed');
        biggest = Math.max(biggest, stake);
        const profit = o === 'W' ? cents(stake * R) : -stake;
        losses = o === 'W' ? 0 : losses + 1;
        spent += profit;
        const r = splitAfter(s, c, { stake, profit, consecutiveLosses: losses });
        s = r.state;
        if (r.event === 'closed') { closed += 1; losses = 0; }
        peakDeficit = Math.max(peakDeficit, s.deficit);
    }
    return { s, spent, biggest, peakDeficit, closed };
}

describe('split recovery', () => {
    it('stays on the base stake with nothing to recover', () => {
        expect(splitStake(freshSplit(3), set(), R).stake).toBe(1);
    });

    it('chases one slice at a time: the stake grows far slower than doubling', () => {
        const c = set({ stakeCap: 20, lossCap: 50, maxSteps: 12 });
        let s = freshSplit(3);
        const stakes: number[] = [];
        for (let i = 0; i < 6; i += 1) {
            const { stake } = splitStake(s, c, R);
            stakes.push(stake);
            s = splitAfter(s, c, { stake, profit: -stake, consecutiveLosses: i + 1 }).state;
        }
        expect(stakes[0]).toBe(1);
        expect(stakes[1]).toBe(1); // deficit 1, one third of it is below the base stake
        expect(stakes[5]).toBeLessThan(2 ** 5); // a doubling martingale would be at 32
    });

    it('wins pay the deficit down and return to the base stake', () => {
        const c = set();
        let s = splitAfter(freshSplit(3), c, { stake: 1, profit: -1, consecutiveLosses: 1 }).state;
        expect(isRecovering(s)).toBe(true);
        let guard = 0;
        while (isRecovering(s) && guard < 20) {
            const { stake } = splitStake(s, c, R);
            s = splitAfter(s, c, { stake, profit: cents(stake * R), consecutiveLosses: 0 }).state;
            guard += 1;
        }
        expect(isRecovering(s)).toBe(false);
        expect(s.slicesLeft).toBe(3);
        expect(splitStake(s, c, R).stake).toBe(1);
    });

    it('an unknown payout ratio falls back to the base stake', () => {
        const s = splitAfter(freshSplit(3), set(), { stake: 1, profit: -1, consecutiveLosses: 1 }).state;
        expect(splitStake(s, set(), 0).stake).toBe(1);
    });

    it('never stakes above the stake cap', () => {
        const c = set({ stakeCap: 2, lossCap: 50, maxSteps: 12 });
        const s: SplitState = { deficit: 30, slicesLeft: 1, writtenOff: 0, closedRuns: 0 };
        const r = splitStake(s, c, R);
        expect(r.stake).toBe(2);
        expect(r.limited).toBe('stakeCap');
    });

    it('cuts the stake to the room left under the loss cap', () => {
        const c = set({ stakeCap: 10, lossCap: 8 });
        const s: SplitState = { deficit: 6.5, slicesLeft: 1, writtenOff: 0, closedRuns: 0 };
        const r = splitStake(s, c, R);
        expect(r.stake).toBe(1.5);
        expect(r.limited).toBe('lossCap');
    });

    it('closes the run after too many losses in a row and writes the loss off', () => {
        const c = set({ lossCap: 50, stakeCap: 50, maxSteps: 3 });
        let s = freshSplit(3), last;
        for (let i = 1; i <= 3; i += 1) {
            const { stake } = splitStake(s, c, R);
            last = splitAfter(s, c, { stake, profit: -stake, consecutiveLosses: i });
            s = last.state;
        }
        expect(last?.event).toBe('closed');
        expect(s.deficit).toBe(0);
        expect(s.writtenOff).toBeGreaterThan(0);
        expect(s.closedRuns).toBe(1);
        expect(splitStake(s, c, R).stake).toBe(1);
    });

    it('closes the run when there is no room for another base stake', () => {
        const c = set({ lossCap: 3, stakeCap: 10, maxSteps: 12 });
        let s = freshSplit(3);
        s = splitAfter(s, c, { stake: 1, profit: -1, consecutiveLosses: 1 }).state; // deficit 1, room 2
        const r = splitAfter(s, c, { stake: 1, profit: -1, consecutiveLosses: 2 }); // deficit 2, room 1: still one base stake
        expect(r.event).toBe('recovering');
        const r2 = splitAfter(r.state, c, { stake: 1, profit: -1, consecutiveLosses: 3 }); // deficit 3, room 0
        expect(r2.event).toBe('closed');
    });

    it('whatever the luck, no stake passes the cap and no run loses more than the loss cap', () => {
        // every win/loss sequence of length 14, for several settings
        const configs = [set(), set({ stakeCap: 2, lossCap: 5, maxSteps: 6 }), set({ stake: 0.35, stakeCap: 10, lossCap: 20, maxSteps: 12, slices: 1 }), set({ slices: 10, lossCap: 2, maxSteps: 3 })];
        for (const c of configs) {
            const lim = splitLimits(c);
            for (let mask = 0; mask < 1 << 14; mask += 1) {
                const seq = Array.from({ length: 14 }, (_, i) => ((mask >> i) & 1 ? 'W' : 'L')) as Array<'W' | 'L'>;
                const r = play(freshSplit(c.slices), c, seq);
                expect(r.biggest).toBeLessThanOrEqual(lim.largestStake + 1e-9);
                expect(r.peakDeficit).toBeLessThanOrEqual(lim.worstRun + 1e-9);
            }
        }
    });

    it('a losing streak never loses more than loss cap x runs closed (plus the open run)', () => {
        const c = set();
        const r = play(freshSplit(3), c, Array.from({ length: 200 }, () => 'L' as const));
        const lim = splitLimits(c);
        expect(Math.abs(r.spent)).toBeLessThanOrEqual(lim.worstRun * (r.closed + 1) + 1e-9);
        expect(r.biggest).toBeLessThanOrEqual(lim.largestStake);
    });

    it('the pre-buy check refuses a stake above a ceiling', () => {
        const c = set();
        expect(splitStakeAllowed(freshSplit(3), c, 4)).toBeNull();
        expect(splitStakeAllowed(freshSplit(3), c, 4.5)).toMatch(/stake cap/);
        expect(splitStakeAllowed({ deficit: 6, slicesLeft: 1, writtenOff: 0, closedRuns: 0 }, c, 3)).toMatch(/loss cap/);
    });
});

describe('split recovery config', () => {
    it('keeps the multiplier style for a saved config that has no style', () => {
        const old = { recovery: { enabled: true, multiplier: 3, maxSteps: 5 } } as never;
        const c = normalizeExec(old);
        expect(c.recovery.style).toBe('MULTIPLIER');
        expect(c.recovery.multiplier).toBe(3);
        expect(DEFAULT_EXEC.recovery.style).toBe('MULTIPLIER');
    });

    it('clamps unsafe values', () => {
        const c = normalizeExec({ recovery: { style: 'SPLIT', slices: 99, stakeCap: -5, lossCap: 0, onLimit: 'x' } } as never);
        expect(c.recovery.style).toBe('SPLIT');
        expect(c.recovery.slices).toBe(10);
        expect(c.recovery.stakeCap).toBe(1);
        expect(c.recovery.lossCap).toBe(2);
        expect(c.recovery.onLimit).toBe('RESTART');
        expect(splitSettings(c).lossCap).toBe(2);
        expect(SPLIT_DEFAULTS.lossCap).toBe(8);
    });
});
