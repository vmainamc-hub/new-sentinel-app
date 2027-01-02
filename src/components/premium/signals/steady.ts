// A gate on LOADING and TRADING a signal. It never changes which signals exist or what state they are in.
//
// A contract opens after it has stayed loadable, with its losing digits not rising, for STEADY_TICKS ticks in a
// row. Any failure shuts it at once and the count starts again: slow to open, quick to shut.

/** Counted in the market's own ticks, so a 1s market earns it in half the time of a 2s one. */
export const STEADY_TICKS = 20;
export const NOW_TICKS = 50;
export const USUAL_TICKS = 300;

/** Points (of 100) above usual that count as rising: all losing digits together, or any one of them. */
const RISE = { group: 5, digit: 8 };
/** Once rising, it must fall back this far before it is believed, so the flag does not flicker. */
const CALM = { group: 1, digit: 4 };

export type Losers = { now: number; usual: number; rising: boolean };
export type Steady = Losers & { ticks: number; open: boolean };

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
        const ticks = loadable && !losers.rising ? (before?.ticks ?? 0) + 1 : 0;
        const next = { ...losers, ticks, open: ticks >= STEADY_TICKS };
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
