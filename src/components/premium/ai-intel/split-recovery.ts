// APEX INTEL split martingale: recovers a loss one slice at a time, with hard ceilings so the stake cannot run away.
//
// A classic martingale multiplies the stake after every loss, so a bad run costs exponentially more. The split version keeps a
// running DEFICIT (money lost and not yet won back) and sizes each recovery stake to win back only ONE SLICE of it:
//
//     stake = (deficit / slicesLeft) / payoutRatio
//
// and then clamps that stake between the base stake and three ceilings that cannot be argued with:
//   1. stakeCap   - no stake above stakeCap x the base stake, however large the deficit.
//   2. lossCap    - the deficit never goes above lossCap x the base stake. The stake is cut to the room left, and when there is
//                   no room for another base-sized stake the run is closed: the deficit is written off and staking restarts at base.
//   3. maxSteps   - this many losses in a row closes the run the same way.
// So the most one recovery run can lose is lossCap x the base stake, and the largest single stake is stakeCap x the base stake.
//
// This is a staking rule. It does not change the odds of any contract: every contract has a payout margin, so over many trades
// the expected result is still a loss. What it controls is how much one bad run can cost.

export type SplitSettings = {
    /** Base stake (the ordinary stake). */
    stake: number;
    /** How many wins the deficit is spread over. */
    slices: number;
    /** Largest stake, as a multiple of the base stake. */
    stakeCap: number;
    /** Largest deficit, as a multiple of the base stake. */
    lossCap: number;
    /** Consecutive losses that close the run. */
    maxSteps: number;
};

export type SplitState = {
    /** Money lost and not yet won back in this run. */
    deficit: number;
    /** Slices still to win; the next stake targets deficit / slicesLeft. */
    slicesLeft: number;
    /** Total deficit abandoned by closed runs this session. */
    writtenOff: number;
    /** How many runs were closed without recovering. */
    closedRuns: number;
};

export type SplitEvent = 'none' | 'recovering' | 'recovered' | 'closed';

export const SPLIT_DEFAULTS = { slices: 3, stakeCap: 4, lossCap: 8 } as const;
export const SPLIT_LIMITS = { slices: [1, 10], stakeCap: [1, 20], lossCap: [2, 50] } as const;

const EPS = 0.004;
export const cents = (n: number): number => Math.round(n * 100) / 100;
const floorCents = (n: number): number => Math.floor(n * 100 + 1e-9) / 100;

export const freshSplit = (slices: number): SplitState => ({ deficit: 0, slicesLeft: Math.max(1, slices), writtenOff: 0, closedRuns: 0 });

export const isRecovering = (s: SplitState): boolean => s.deficit > EPS;

/** The most one recovery run can lose, and the largest stake it can place. */
export const splitLimits = (set: SplitSettings): { worstRun: number; largestStake: number } => ({
    worstRun: cents(set.stake * set.lossCap),
    largestStake: cents(set.stake * set.stakeCap),
});

/** The next stake. `payoutRatio` is profit per unit staked on a win (about 0.58 for Over 3 / Under 6). Unknown ratio: base stake. */
export function splitStake(s: SplitState, set: SplitSettings, payoutRatio: number): { stake: number; limited: 'stakeCap' | 'lossCap' | null } {
    const base = cents(set.stake);
    if (!isRecovering(s) || !(payoutRatio > 0)) return { stake: base, limited: null };
    const wanted = s.deficit / Math.max(1, s.slicesLeft) / payoutRatio;
    const ceiling = floorCents(set.stake * set.stakeCap);
    const room = floorCents(set.stake * set.lossCap - s.deficit);
    let stake = Math.max(base, cents(wanted));
    let limited: 'stakeCap' | 'lossCap' | null = null;
    if (stake > ceiling) {
        stake = ceiling;
        limited = 'stakeCap';
    }
    if (stake > room) {
        stake = room;
        limited = 'lossCap';
    }
    // A closed run leaves room for at least one base stake, so this only guards a misuse of the pure function.
    return { stake: Math.max(0, stake), limited };
}

/** Apply a settled real trade. A loss grows the deficit; a win pays down one slice; a run that hits a ceiling is closed. */
export function splitAfter(
    s: SplitState,
    set: SplitSettings,
    o: { stake: number; profit: number; consecutiveLosses: number }
): { state: SplitState; event: SplitEvent; abandoned: number } {
    if (o.profit > 0) {
        if (!isRecovering(s)) return { state: { ...s, deficit: 0, slicesLeft: set.slices }, event: 'none', abandoned: 0 };
        const deficit = Math.max(0, s.deficit - o.profit);
        if (deficit <= EPS) return { state: { ...s, deficit: 0, slicesLeft: set.slices }, event: 'recovered', abandoned: 0 };
        return { state: { ...s, deficit: cents(deficit), slicesLeft: Math.max(1, s.slicesLeft - 1) }, event: 'recovering', abandoned: 0 };
    }
    const lost = Math.abs(o.profit < 0 ? o.profit : o.stake);
    const deficit = cents(s.deficit + lost);
    const room = set.stake * set.lossCap - deficit;
    if (o.consecutiveLosses >= set.maxSteps || room < set.stake - EPS) {
        return { state: { deficit: 0, slicesLeft: set.slices, writtenOff: cents(s.writtenOff + deficit), closedRuns: s.closedRuns + 1 }, event: 'closed', abandoned: deficit };
    }
    return { state: { ...s, deficit }, event: 'recovering', abandoned: 0 };
}

/** Does this stake respect every ceiling? The executor checks it again just before it buys, whatever else it computed. */
export function splitStakeAllowed(s: SplitState, set: SplitSettings, stake: number): string | null {
    if (stake > floorCents(set.stake * set.stakeCap) + EPS) return `a stake of ${stake.toFixed(2)} is above your stake cap of ${cents(set.stake * set.stakeCap).toFixed(2)}`;
    if (isRecovering(s) && s.deficit + stake > set.stake * set.lossCap + EPS) return `a stake of ${stake.toFixed(2)} would take the unrecovered loss past your loss cap of ${cents(set.stake * set.lossCap).toFixed(2)}`;
    return null;
}
