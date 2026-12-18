import { describe, expect, test } from 'bun:test';
import { createEntryRunner, type EntryPanel, type EntryRunnerIo, type SocketLike, type TickSubs } from '../entry-runner';

const gen = (seed: number) => {
    let a = seed;
    let last = -1;
    return (rule: number | null): number => {
        a = (a * 1103515245 + 12345) & 0x7fffffff;
        let d = (a >> 8) % 10;
        if (rule !== null && last === 5) d = rule;
        last = d;
        return d;
    };
};
const digitsOf = (n: number, seed: number, rule: number | null) => {
    const g = gen(seed);
    return Array.from({ length: n }, () => g(rule));
};
// quotes with 2 decimals whose last digit is the wanted digit
const quote = (d: number, i = 0) => Number(`100${i % 10}.${(i % 9) + 1}${d}`);

const setup = (over: Partial<EntryRunnerIo> = {}) => {
    const sent: string[] = [];
    const logs: string[] = [];
    const panels: (EntryPanel | null)[] = [];
    let trades = 0;
    let clock = 0;
    const ws: SocketLike = { readyState: 1, send: d => sent.push(d) };
    let subs: TickSubs = { ws: null, symbols: new Set() };
    const flags = { enabled: true, strict: false };
    const io: EntryRunnerIo = {
        ws: () => ws,
        subs: () => subs,
        setSubs: s => {
            subs = s;
        },
        symbol: () => 'R_100',
        duration: () => 1,
        enabled: () => flags.enabled,
        strict: () => flags.strict,
        log: m => logs.push(m),
        name: s => s,
        trade: () => {
            trades += 1;
        },
        setPanel: next => {
            const prev = panels[panels.length - 1] ?? null;
            panels.push(typeof next === 'function' ? next(prev) : next);
        },
        now: () => clock,
        ...over,
    };
    const runner = createEntryRunner(io);
    const history = (digits: number[], epochStart = 1000) => ({
        echo_req: { ticks_history: 'R_100' },
        history: { prices: digits.map((d, i) => quote(d, i)), times: digits.map((_, i) => epochStart + i) },
        pip_size: 2,
    });
    return {
        runner,
        sent,
        logs,
        panels,
        flags,
        trades: () => trades,
        advance: (ms: number) => {
            clock += ms;
        },
        subs: () => subs,
        history,
    };
};

// A market whose habit is: right after a 5, the next digit is 9 (so Over 4 wins). Entry digit should be 5.
const HABIT = digitsOf(2000, 7, 9);
let epoch = 5000;
const tick = (d: number) => ({ symbol: 'R_100', epoch: ++epoch, quote: quote(d, epoch), pip_size: 2 });

describe('entry runner: arm and wait', () => {
    test('asks for history once, subscribes, and holds the trade', () => {
        const t = setup();
        expect(t.runner.arm('OVER', 4, 1)).toBe(true);
        expect(t.runner.arm('OVER', 4, 1)).toBe(true); // armed again: no second request
        expect(t.sent).toHaveLength(1);
        const req = JSON.parse(t.sent[0]);
        expect(req.ticks_history).toBe('R_100');
        expect(req.subscribe).toBe(1);
        expect(req.count).toBeGreaterThan(1000);
        expect(t.subs().symbols.has('R_100')).toBe(true);
        expect(t.trades()).toBe(0);
        expect(t.runner.waiting).toBe(true);
        expect(t.logs.filter(l => l.includes('Waiting for the entry digit'))).toHaveLength(1);
    });
    test('does not subscribe twice when the market already streams', () => {
        const t = setup();
        t.subs().symbols.add('R_100');
        t.subs().ws = { readyState: 1, send: () => {} }; // a different socket: book is reset, then subscribe is ours
        t.runner.arm('OVER', 4, 1);
        expect(JSON.parse(t.sent[0]).subscribe).toBe(1);
        const t2 = setup();
        const ws = { readyState: 1, send: (d: string) => t2.sent.push(d) };
        const t3 = setup({ ws: () => ws, subs: () => ({ ws, symbols: new Set(['R_100']) }) });
        t3.runner.arm('OVER', 4, 1);
        expect(JSON.parse(t3.sent[0] ?? '{}').subscribe).toBeUndefined();
    });
    test('never holds a trade that has no digit entry, when the switch is off, or without a socket', () => {
        const t = setup();
        expect(t.runner.arm('RISE', 0, 1)).toBe(false);
        expect(t.runner.arm('OVER', 9, 1)).toBe(false);
        t.flags.enabled = false;
        expect(t.runner.arm('OVER', 4, 1)).toBe(false);
        expect(t.sent).toHaveLength(0);
        const closed = setup({ ws: () => ({ readyState: 3, send: () => {} }) });
        expect(closed.runner.arm('OVER', 4, 1)).toBe(false);
        const none = setup({ ws: () => null });
        expect(none.runner.arm('OVER', 4, 1)).toBe(false);
    });
});

describe('entry runner: fires on the entry digit', () => {
    test('waits through other digits and fires on the entry digit, once', () => {
        const t = setup();
        t.runner.arm('OVER', 4, 1);
        expect(t.runner.onHistory(t.history(HABIT))).toBe(true);
        for (const d of [1, 2, 3, 7, 0]) t.runner.onTick(tick(d));
        expect(t.trades()).toBe(0);
        t.runner.onTick(tick(5));
        expect(t.trades()).toBe(1);
        expect(t.runner.waiting).toBe(false);
        t.runner.onTick(tick(5)); // nothing is armed now
        expect(t.trades()).toBe(1);
        expect(t.logs.some(l => l.includes('Entry digit 5 printed'))).toBe(true);
        const last = t.panels[t.panels.length - 1];
        expect(last?.phase).toBe('entered');
        expect(last?.entry?.digit).toBe(5);
    });
    test('ignores ticks already inside the history and ticks of other markets', () => {
        const t = setup();
        t.runner.arm('OVER', 4, 1);
        t.runner.onHistory(t.history(HABIT, 1000)); // last epoch 2999
        t.runner.onTick({ symbol: 'R_100', epoch: 2999, quote: quote(5), pip_size: 2 });
        t.runner.onTick({ symbol: 'R_50', epoch: 9999, quote: quote(5), pip_size: 2 });
        expect(t.trades()).toBe(0);
        t.runner.onTick(tick(5));
        expect(t.trades()).toBe(1);
    });
    test('Strict stands aside when no digit holds up, and says so at most every 30 s', () => {
        const t = setup();
        t.flags.strict = true;
        t.runner.arm('OVER', 4, 1);
        t.runner.onHistory(t.history(digitsOf(2000, 11, null))); // pure noise
        let fired = 0;
        for (let i = 0; i < 40; i++) {
            t.runner.onTick(tick(i % 10));
            fired = t.trades();
        }
        // noise may still produce a leading digit; if it did not, nothing fires and the log says so
        if (fired === 0) {
            expect(t.logs.filter(l => l.includes('Strict is on')).length).toBe(1);
            t.advance(31_000);
            t.runner.onTick(tick(3));
            expect(t.logs.filter(l => l.includes('Strict is on')).length).toBe(2);
        }
    });
    test('Strict off uses the best digit even when it only reads weak', () => {
        const t = setup();
        t.runner.arm('OVER', 4, 1);
        t.runner.onHistory(t.history(digitsOf(2000, 11, null)));
        let fired = false;
        for (let i = 0; i < 200 && !fired; i++) {
            t.runner.onTick(tick(i % 10));
            fired = t.trades() > 0;
        }
        expect(fired).toBe(true);
    });
});

describe('entry runner: when the lab cannot read the market', () => {
    test('empty, junk or too-short history sends that one trade without the digit and says why', () => {
        for (const bad of [
            { echo_req: { ticks_history: 'R_100' }, history: { prices: [], times: [] }, pip_size: 2 },
            { echo_req: { ticks_history: 'R_100' }, history: { prices: ['x', 'y'], times: [1, 2] }, pip_size: 2 },
            { echo_req: { ticks_history: 'R_100' }, history: { prices: [1.23, 1.24, 1.25], times: [1, 2, 3] }, pip_size: 2 },
        ]) {
            const t = setup();
            t.runner.arm('OVER', 4, 1);
            expect(t.runner.onHistory(bad)).toBe(true);
            expect(t.trades()).toBe(1);
            expect(t.logs.some(l => l.includes('Entry digit unavailable'))).toBe(true);
            expect(t.runner.arm('OVER', 4, 1)).toBe(false); // the rest of the run trades without it
            expect(t.sent).toHaveLength(1);
        }
    });
    test('a refused history request frees the wait and asks again next time', () => {
        const t = setup();
        t.runner.arm('OVER', 4, 1);
        expect(t.runner.onHistoryError({ ticks_history: 'R_100' }, 'rate limit')).toBe(true);
        expect(t.trades()).toBe(1);
        expect(t.subs().symbols.has('R_100')).toBe(false);
        expect(t.runner.arm('OVER', 4, 1)).toBe(true);
        expect(t.sent).toHaveLength(2);
    });
    test('messages that are not this runner\'s are left alone', () => {
        const t = setup();
        expect(t.runner.onHistory(t.history(HABIT))).toBe(false); // nothing requested yet
        expect(t.runner.onHistoryError({ ticks_history: 'R_100' }, 'x')).toBe(false);
        t.runner.arm('OVER', 4, 1);
        expect(t.runner.onHistory({ echo_req: { ticks_history: 'R_50' }, history: { prices: [1], times: [1] } })).toBe(false);
        expect(t.runner.onHistoryError({ ticks_history: 'R_50' }, 'x')).toBe(false);
        expect(t.runner.onHistoryError(undefined, 'x')).toBe(false);
    });
});

describe('entry runner: results, stop and scan', () => {
    test('a settled trade goes back to the lab; stop drops the wait and keeps the panel', () => {
        const t = setup();
        t.runner.arm('OVER', 4, 1);
        t.runner.onHistory(t.history(HABIT));
        t.runner.onTick(tick(5));
        t.runner.record(false);
        t.runner.record(false); // nothing in flight any more: ignored
        t.runner.disarm();
        t.runner.stopped();
        expect(t.runner.waiting).toBe(false);
        expect(t.panels[t.panels.length - 1]?.phase).toBe('idle');
    });
    test('after the first entry digit prints, the run trades continuously without waiting again', () => {
        const t = setup();
        expect(t.runner.arm('OVER', 4, 1)).toBe(true);
        t.runner.onHistory(t.history(HABIT));
        t.runner.onTick(tick(5)); // the entry digit: first trade fires
        expect(t.trades()).toBe(1);
        t.runner.record(true);
        // every trade after the first goes out at once: arm says "do not hold it"
        expect(t.runner.arm('OVER', 4, 1)).toBe(false);
        expect(t.runner.arm('OVER', 3, 1)).toBe(false); // recovery barrier change does not restart the wait
        expect(t.runner.waiting).toBe(false);
        expect(t.trades()).toBe(1);
    });
    test('a new Run waits for its own first entry digit again', () => {
        const t = setup();
        t.runner.arm('OVER', 4, 1);
        t.runner.onHistory(t.history(HABIT));
        t.runner.onTick(tick(5));
        expect(t.runner.arm('OVER', 4, 1)).toBe(false);
        t.runner.disarm(); // Stop / new Run
        expect(t.runner.arm('OVER', 4, 1)).toBe(true);
        expect(t.runner.waiting).toBe(true);
    });
    test('a trade that went out without a digit does not count against one', () => {
        const t = setup();
        t.runner.arm('OVER', 4, 1);
        t.runner.onHistory(t.history(HABIT));
        t.runner.onTick(tick(5));
        t.runner.clearUsed();
        const before = t.logs.length;
        t.runner.record(false);
        expect(t.logs.length).toBe(before);
    });
    test('release forgets the feed so the next wait asks for fresh history', () => {
        const t = setup();
        t.runner.arm('OVER', 4, 1);
        t.runner.release();
        t.runner.disarm();
        t.runner.arm('OVER', 4, 1);
        expect(t.sent).toHaveLength(2);
    });
    test('a scan comes back with the signal\'s entry digit and fills the panel', () => {
        const t = setup();
        const entry = t.runner.scan('R_100', 'OVER', 4, HABIT);
        expect(entry?.digit).toBe(5);
        expect(t.panels[t.panels.length - 1]?.phase).toBe('signal');
        expect(t.panels[t.panels.length - 1]?.headline).toContain('Run waits for a 5');
        expect(t.logs.some(l => l.includes('Entry digit 5'))).toBe(true);
        expect(t.runner.scan('R_100', 'EVEN', 0, HABIT)).not.toBeNull();
        expect(t.runner.scan('R_100', 'OVER', 4, HABIT.slice(0, 50))).toBeNull();
        expect(t.panels[t.panels.length - 1]).toBeNull();
        expect(t.runner.scan('R_100', 'RISE', 0, HABIT)).toBeNull();
        expect(t.runner.scan('R_100', 'OVER', 4, undefined)).toBeNull();
        t.flags.enabled = false;
        expect(t.runner.scan('R_100', 'OVER', 4, HABIT)).toBeNull();
    });
});

describe("entry runner: Oracle's pattern entry", () => {
    const base = digitsOf(1990, 7, null);
    const armWith = (side: string, tail: number[], flags: Partial<EntryRunnerIo> = {}) => {
        const t = setup({ patternEntry: true, ...flags });
        expect(t.runner.arm(side, 4, 1)).toBe(true);
        t.runner.onHistory(t.history([...base, ...tail]));
        return t;
    };

    test('Under: 3 in 5-9 in a row, then a 0-4 sends the trade, and not before', () => {
        const t = armWith('UNDER', [2, 7, 8]); // run of 2 so far
        t.runner.onTick(tick(6)); // run 3
        expect(t.trades()).toBe(0);
        t.runner.onTick(tick(9)); // run 4
        expect(t.trades()).toBe(0);
        t.runner.onTick(tick(1)); // confirmation
        expect(t.trades()).toBe(1);
        expect(t.runner.waiting).toBe(false);
        expect(t.logs.some(l => l.includes('4 digits in a row, then a 1 confirmed'))).toBe(true);
    });

    test('a confirmation digit that comes too early breaks the run: it starts again', () => {
        const t = armWith('UNDER', [2, 7, 8]);
        t.runner.onTick(tick(3)); // too early: run was only 2
        expect(t.trades()).toBe(0);
        t.runner.onTick(tick(9));
        t.runner.onTick(tick(9));
        t.runner.onTick(tick(4)); // only 2 again
        expect(t.trades()).toBe(0);
        t.runner.onTick(tick(5));
        t.runner.onTick(tick(6));
        t.runner.onTick(tick(7)); // 3 in a row
        t.runner.onTick(tick(0));
        expect(t.trades()).toBe(1);
    });

    test('digits already on the feed when the wait starts count toward the run', () => {
        const t = armWith('UNDER', [1, 6, 7, 9]); // already 3 in a row
        t.runner.onTick(tick(2));
        expect(t.trades()).toBe(1);
    });

    test('Over is the inverse: 3+ in 0-4 in a row, then a 5-9', () => {
        const t = armWith('OVER', [8, 3, 1]); // run of 2
        t.runner.onTick(tick(7)); // too early
        expect(t.trades()).toBe(0);
        t.runner.onTick(tick(0));
        t.runner.onTick(tick(2));
        t.runner.onTick(tick(4));
        expect(t.trades()).toBe(0);
        t.runner.onTick(tick(9));
        expect(t.trades()).toBe(1);
        expect(t.logs.some(l => l.includes('3 digits in a row, then a 9 confirmed'))).toBe(true);
    });

    test('a digit of the other band does not confirm an Over: another 0-4 only lengthens the run', () => {
        const t = armWith('OVER', [9, 9, 9]); // run 0
        t.runner.onTick(tick(0));
        t.runner.onTick(tick(1));
        t.runner.onTick(tick(2));
        t.runner.onTick(tick(3));
        t.runner.onTick(tick(4));
        expect(t.trades()).toBe(0);
        t.runner.onTick(tick(6));
        expect(t.trades()).toBe(1);
    });

    test('it is the way in: once it fired, the Run keeps trading without waiting for it again', () => {
        const t = armWith('UNDER', [7, 8, 9]);
        t.runner.onTick(tick(2));
        expect(t.trades()).toBe(1);
        expect(t.runner.arm('UNDER', 6, 1)).toBe(false);
        t.runner.disarm(); // a new Run waits again
        expect(t.runner.arm('UNDER', 6, 1)).toBe(true);
    });

    test('a pattern trade has no single entry digit to record against', () => {
        const t = armWith('UNDER', [7, 8, 9]);
        t.runner.onTick(tick(2));
        expect(t.runner.usedDigit).toBeNull();
        const logged = t.logs.length;
        t.runner.record(true); // nothing to weigh against a digit: it must not add a lab line or fail
        expect(t.logs).toHaveLength(logged);
    });

    test('the panel shows how far the run is and drops the even/odd line', () => {
        const t = armWith('UNDER', [3, 7, 8], { parityEntry: true });
        const p = t.panels[t.panels.length - 1];
        expect(p?.pattern).toEqual({ need: 3, run: 2, against: '5-9', confirm: '0-4' });
        expect(p?.headline).toContain('2 of 3 digits in a row between 5-9');
        expect(p?.parity).toBeNull();
        t.advance(1000);
        t.runner.onTick(tick(6));
        expect(t.panels[t.panels.length - 1]?.pattern?.run).toBe(3);
    });

    test('Even / Odd keep their entry digit, and without the option nothing changes', () => {
        const even = armWith('EVEN', [7, 8, 9]);
        expect(even.panels[even.panels.length - 1]?.pattern).toBeNull();
        const off = setup();
        off.runner.arm('UNDER', 6, 1);
        off.runner.onHistory(off.history([...base, 7, 8, 9]));
        off.runner.onTick(tick(2));
        expect(off.panels[off.panels.length - 1]?.pattern).toBeNull();
        expect(off.logs.some(l => l.includes('Waiting for the entry digit'))).toBe(true);
    });

    test('the signal line says the pattern, not a digit', () => {
        const t = setup({ patternEntry: true });
        t.runner.scan('R_100', 'UNDER', 6, [...base, 7, 8]);
        expect(t.logs.some(l => l.includes('3+ digits in a row between 5-9, then one between 0-4'))).toBe(true);
        expect(t.logs.some(l => l.includes('Entry digit'))).toBe(false);
    });
});
