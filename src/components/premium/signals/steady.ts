// A gate on LOADING and TRADING a signal. It never changes which signals exist or what state they are in.
//
// A contract opens after it has stayed loadable, with its losing digits not rising and its side's digits rising,
// for STEADY_TICKS ticks in a row. Any failure shuts it at once and the count starts again: slow to open, quick to shut.

/** Counted in the market's own ticks, so a 1s market earns it in half the time of a 2s one. */
export const STEADY_TICKS = 20;
export const NOW_TICKS = 50;
export const USUAL_TICKS = 300;

/** Points (of 100) above usual that count as rising: all losing digits together, or any one of them. */
const RISE = { group: 5, digit: 8 };
/** Once rising, it must fall back this far before it is believed, so the flag does not flicker. */
const CALM = { group: 1, digit: 4 };

/** The digits whose combined share must be rising before a contract of that side can load. */
const RISING_DIGITS = { OVER: [4, 5, 6, 7, 8, 9], UNDER: [0, 1, 2, 3, 4, 5] };

/** Their share of the last NOW_TICKS ticks against their share of the last USUAL_TICKS (0–100). */
export function readWinning(digits: number[], winners: number[]) {
    const group = winners.includes(9) ? RISING_DIGITS.OVER : RISING_DIGITS.UNDER;
    const recent = digits.slice(-NOW_TICKS);
    const long = digits.slice(-USUAL_TICKS);
    if (long.length < USUAL_TICKS) return { winningNow: 0, winningUsual: 0, climbing: false };
    const now = (recent.filter(d => group.includes(d)).length / recent.length) * 100;
    const usual = (long.filter(d => group.includes(d)).length / long.length) * 100;
    return { winningNow: Math.round(now), winningUsual: Math.round(usual), climbing: now > usual };
}

/** Rising digits are always required. The steady guard, when on, asks for the full run of ticks as well. */
export const mayLoad = (steady: Steady | undefined, guard: boolean) =>
    Boolean(steady?.climbing && (!guard || steady.open));

export type Losers = { now: number; usual: number; rising: boolean };
export type Steady = Losers & ReturnType<typeof readWinning> & { ticks: number; open: boolean };

export function readLosers(digits: number[], winners: number[], wasRising = false): Losers {
    const recent = digits.slice(-NOW_TICKS);
    const long = digits.slice(-USUAL_TICKS);
    const losing = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].filter(d => !winners.includes(d));
    const share = (list: number[], d: number) => (list.filter(x => x === d).length / list.length) * 100;
    if (long.length < USUAL_TICKS) return { now: 0, usual: 0, rising: true };

    let now = 0;
    let usual = 0;
    let oneDigit = -100;
    losing.forEach(d => {
        const a = share(recent, d);
        const b = share(long, d);
        now += a;
        usual += b;
        oneDigit = Math.max(oneDigit, a - b);
    });
    const limit = wasRising ? CALM : RISE;
    const rising = now - usual > limit.group || oneDigit > limit.digit;
    return { now: Math.round(now), usual: Math.round(usual), rising };
}

export class SteadyGate {
    private cells = new Map<string, Steady>();

    /** One new tick on the cell's market. */
    tick(key: string, loadable: boolean, digits: number[], winners: number[]): Steady {
        const before = this.cells.get(key);
        const losers = readLosers(digits, winners, before?.rising);
        const winning = readWinning(digits, winners);
        const ticks = loadable && !losers.rising && winning.climbing ? (before?.ticks ?? 0) + 1 : 0;
        const next = { ...losers, ...winning, ticks, open: ticks >= STEADY_TICKS };
        this.cells.set(key, next);
        return next;
    }

    /** An analysis pass between ticks: a contract that stopped being loadable shuts straight away. */
    check(key: string, loadable: boolean) {
        const cell = this.cells.get(key);
        if (cell && !loadable) this.cells.set(key, { ...cell, ticks: 0, open: false });
    }

    read = (key: string) => this.cells.get(key);
}
