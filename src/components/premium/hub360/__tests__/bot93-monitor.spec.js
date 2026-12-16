import { createBot93Monitor, MONITOR_STORAGE_KEY } from '../bot93-monitor-core';
import { BOT93_MARKETS } from '../bot93-regime-engine';
import {
    OBSERVER_DEFS,
    baselineRate,
    createObserver,
    digitWins,
    dropPending,
    feedObserver,
    observerStats,
    restoreObserver,
    serializeObserver,
} from '../bot93-observers';
import { marketVerdict, overallVerdict, settle } from '../bot93-verdict';

const def = id => OBSERVER_DEFS.find(item => item.id === id);
const run = (id, digits) => {
    const observer = createObserver(def(id));
    const trades = digits.map(digit => feedObserver(observer, def(id), digit)).filter(Boolean);
    return { observer, trades };
};

describe('one-tick observers', () => {
    test('2,4,1,5,7 is two completed trades and a pending entry', () => {
        const { observer, trades } = run('under7', [2, 4, 1, 5, 7]);
        expect(trades.map(t => [t.entryDigit, t.exitDigit])).toEqual([[2, 4], [1, 5]]);
        expect(observer.trades).toBe(2);
        expect(observer.pending).toEqual({ entryDigit: 7 });
    });

    test('a pending entry is never counted as a win or a loss', () => {
        const { observer } = run('under7', [9]);
        expect(observer.trades).toBe(0);
        expect(observer.wins + observer.losses).toBe(0);
    });

    test('barrier rules: Under is strictly below, Over is strictly above', () => {
        expect(digitWins(def('under7'), 6)).toBe(true);
        expect(digitWins(def('under7'), 7)).toBe(false);
        expect(digitWins(def('under6'), 5)).toBe(true);
        expect(digitWins(def('under6'), 6)).toBe(false);
        expect(digitWins(def('under8'), 7)).toBe(true);
        expect(digitWins(def('under8'), 8)).toBe(false);
        expect(digitWins(def('over1'), 2)).toBe(true);
        expect(digitWins(def('over1'), 1)).toBe(false);
        expect(digitWins(def('over3'), 4)).toBe(true);
        expect(digitWins(def('over3'), 3)).toBe(false);
        expect(baselineRate(def('under7'))).toBeCloseTo(0.7);
        expect(baselineRate(def('over2'))).toBeCloseTo(0.7);
    });

    test('settles on the exit digit only: an exit tick is never reused as the next entry', () => {
        // entries 9,9,9 ; exits 9,9,9 with Under 7 -> three losses from six ticks
        const { observer } = run('under7', [9, 9, 9, 9, 9, 9]);
        expect(observer.trades).toBe(3);
        expect(observer.losses).toBe(3);
        expect(observer.longestLoss).toBe(3);
    });

    test('observers are independent and track streaks', () => {
        const digits = [5, 0, 5, 0, 5, 9, 5, 9];
        const a = run('under6', digits).observer; // exits 0,0,9,9 -> W W L L
        const b = run('over3', digits).observer; // exits 0,0,9,9 -> L L W W
        expect([a.wins, a.losses, b.wins, b.losses]).toEqual([2, 2, 2, 2]);
        expect(a.streak).toBe(-2);
        expect(b.streak).toBe(2);
        expect(a.longestWin).toBe(2);
    });

    test('a gap drops the pending entry so no contract spans it', () => {
        const observer = createObserver(def('under7'));
        feedObserver(observer, def('under7'), 3);
        dropPending(observer);
        const trade = feedObserver(observer, def('under7'), 4);
        expect(trade).toBeNull();
        expect(observer.trades).toBe(0);
    });

    test('invalid digits are ignored', () => {
        const observer = createObserver(def('under7'));
        expect(feedObserver(observer, def('under7'), 12)).toBeNull();
        expect(feedObserver(observer, def('under7'), -1)).toBeNull();
        expect(observer.pending).toBeNull();
    });

    test('stats use an assumed payout and report break-even', () => {
        const { observer } = run('under7', [1, 2, 1, 2, 1, 9]);
        const stats = observerStats(observer, def('under7'));
        expect(stats.trades).toBe(3);
        expect(stats.winRate).toBeCloseTo(66.667, 2);
        expect(stats.breakEven).toBeCloseTo(100 / 1.35, 2);
        expect(stats.evPerStake).toBeCloseTo((2 / 3) * 0.35 - 1 / 3, 6);
    });

    test('restore never brings back a pending entry', () => {
        const { observer } = run('under7', [2, 4, 1]);
        const back = restoreObserver(def('under7'), JSON.parse(JSON.stringify(serializeObserver(observer))));
        expect(back.trades).toBe(1);
        expect(back.pending).toBeNull();
    });
});

describe('verdict', () => {
    const good = {
        sampleSize: 1000,
        score: { ready: true, scorePct: 85, required: 1000 },
        lowerRegime: { ready: true, dominant: true, label: 'LOWER-DIGIT DOMINANCE' },
        divergence: 0.02,
        lossCusum: 1,
        lossAcceleration: 0,
        fluctuation: { score: 50 },
        danger: 20,
    };
    test('market is favourable when every check passes', () => {
        expect(marketVerdict(good, { trades: 100, rate: 72 }).state).toBe('FAVOURABLE');
    });
    test('market is hostile on a shift, heavy losses or poor recent results', () => {
        expect(marketVerdict({ ...good, divergence: 0.2 }, null).state).toBe('HOSTILE');
        expect(marketVerdict({ ...good, danger: 70 }, null).state).toBe('HOSTILE');
        expect(marketVerdict(good, { trades: 100, rate: 50 }).state).toBe('HOSTILE');
        expect(marketVerdict(good, { trades: 10, rate: 10 }).state).toBe('FAVOURABLE'); // too few results to veto
    });
    test('market is neutral with a low score and collecting without data', () => {
        expect(marketVerdict({ ...good, score: { ready: true, scorePct: 40 } }, null).state).toBe('NEUTRAL');
        expect(marketVerdict({ sampleSize: 200, score: { ready: false, required: 1000 } }, null).state).toBe('COLLECTING');
    });
    const row = (symbol, state, scorePct = 80, danger = 20, stale = false) => ({ symbol, state, scorePct, danger, stale });
    test('overall answer: run, wait, do not run, warming up, no data', () => {
        const mix = (f, n, h) => [
            ...Array.from({ length: f }, (_, i) => row(`F${i}`, 'FAVOURABLE', 70 + i)),
            ...Array.from({ length: n }, (_, i) => row(`N${i}`, 'NEUTRAL')),
            ...Array.from({ length: h }, (_, i) => row(`H${i}`, 'HOSTILE')),
        ];
        expect(overallVerdict(mix(2, 6, 3)).state).toBe('RUN');
        expect(overallVerdict(mix(2, 6, 3)).best.symbol).toBe('F1');
        expect(overallVerdict(mix(0, 8, 3)).state).toBe('WAIT');
        expect(overallVerdict(mix(1, 2, 8)).state).toBe('DO NOT RUN');
        expect(overallVerdict([row('A', 'COLLECTING'), row('B', 'COLLECTING')]).state).toBe('WARMING UP');
        expect(overallVerdict([row('A', 'FAVOURABLE', 80, 20, true)]).state).toBe('NO DATA');
    });
    test('stale markets are left out of the count', () => {
        const rows = [row('A', 'HOSTILE', 0, 90, true), row('B', 'HOSTILE', 0, 90, true), ...[1, 2, 3].map(i => row(`F${i}`, 'FAVOURABLE'))];
        expect(overallVerdict(rows).state).toBe('RUN');
        expect(overallVerdict(rows).counts.stale).toBe(2);
    });
    test('leaving a start-up state shows the first real answer at once', () => {
        expect(settle({ shown: 'COLLECTING', candidate: 'COLLECTING', count: 0 }, 'FAVOURABLE').memory.shown).toBe('FAVOURABLE');
        expect(settle({ shown: 'INSUFFICIENT DATA', candidate: 'INSUFFICIENT DATA', count: 0 }, 'BALANCED').memory.shown).toBe('BALANCED');
        expect(settle({ shown: 'WARMING UP', candidate: 'WARMING UP', count: 0 }, 'WAIT').changed).toBe(true);
    });
    test('settle holds a new answer until it repeats', () => {
        let m = settle(null, 'WAIT').memory;
        let r = settle(m, 'RUN');
        expect(r.changed).toBe(false);
        r = settle(r.memory, 'RUN');
        expect(r.changed).toBe(false);
        r = settle(r.memory, 'RUN');
        expect(r.changed).toBe(true);
        expect(r.memory.shown).toBe('RUN');
        // a one-off blip back does not flip it
        r = settle(r.memory, 'WAIT');
        r = settle(r.memory, 'RUN');
        expect(r.memory.shown).toBe('RUN');
        // DO NOT RUN is confirmed faster than RUN
        let d = settle(r.memory, 'DO NOT RUN');
        d = settle(d.memory, 'DO NOT RUN');
        expect(d.memory.shown).toBe('DO NOT RUN');
    });
});

// A fake tick source: ticks are pushed in by the test.
const fakeBus = () => {
    const state = { digits: {}, ticks: {}, age: {}, tickLs: new Set(), histLs: new Set(), subscribed: [], released: 0 };
    return {
        state,
        subscribe: symbols => {
            state.subscribed.push(...symbols);
            return () => {
                state.released += 1;
            };
        },
        onTick: cb => (state.tickLs.add(cb), () => state.tickLs.delete(cb)),
        onHistory: cb => (state.histLs.add(cb), () => state.histLs.delete(cb)),
        onStatus: cb => (cb('live'), () => undefined),
        getDigits: s => (state.digits[s] || []).slice(-1000),
        getTicks: s => (state.ticks[s] || []).slice(-1000),
        getLongDigits: s => (state.digits[s] || []).slice(),
        getLongTicks: s => (state.ticks[s] || []).slice(),
        getAgeMs: s => (state.age[s] === undefined ? Infinity : state.age[s]),
        seed: (symbol, digits, t0 = 1000) => {
            state.digits[symbol] = digits.slice();
            state.ticks[symbol] = digits.map((_, i) => ({ t: t0 + i * 1000, price: 0 }));
            state.age[symbol] = 0;
            state.histLs.forEach(cb => cb(symbol, state.ticks[symbol].slice()));
        },
        push: (symbol, digit, t) => {
            (state.digits[symbol] ||= []).push(digit);
            const tick = { t, price: 0 };
            (state.ticks[symbol] ||= []).push(tick);
            state.age[symbol] = 0;
            state.tickLs.forEach(cb => cb(symbol, tick));
        },
    };
};
const memoryStorage = () => {
    const map = new Map();
    return { getItem: k => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), map };
};
// A deterministic pseudo-random digit stream.
const stream = (n, seed = 7) => {
    let x = seed;
    return Array.from({ length: n }, () => {
        x = (x * 1103515245 + 12345) & 0x7fffffff;
        return Math.floor((x / 0x7fffffff) * 10) % 10;
    });
};

describe('monitor', () => {
    test('subscribes to all 13 markets, never double counts ticks, and reports a plain answer', () => {
        const bus = fakeBus();
        let clock = 5_000_000;
        const monitor = createBot93Monitor({ bus, now: () => clock, evalMs: 1e9, saveMs: 1e9 });
        monitor.start();
        expect([...new Set(bus.state.subscribed)].sort()).toEqual([...BOT93_MARKETS].sort());
        BOT93_MARKETS.forEach((symbol, i) => bus.seed(symbol, stream(2000, i + 3)));
        monitor.evaluateNow();
        const snap = monitor.getSnapshot();
        expect(snap.markets).toHaveLength(13);
        expect(['RUN', 'WAIT', 'DO NOT RUN', 'WARMING UP']).toContain(snap.verdict.state);
        // 2000 seeded digits -> 1000 completed trades per observer
        expect(snap.markets[0].observers.every(o => o.trades === 1000)).toBe(true);
        // a duplicate tick (same timestamp) is ignored
        const before = monitor.getSnapshot().markets[0].observers[0].trades;
        const last = bus.state.ticks.R_10.at(-1).t;
        bus.state.tickLs.forEach(cb => cb('R_10', { t: last, price: 0 }));
        bus.push('R_10', 4, last + 1000);
        bus.push('R_10', 4, last + 2000);
        monitor.evaluateNow();
        expect(monitor.getSnapshot().markets[0].observers[0].trades).toBe(before + 1);
        // leaving the start-up states is not recorded as news
        expect(snap.events.filter(e => e.type === 'regime' || e.type === 'market' || e.type === 'verdict')).toHaveLength(0);
        monitor.stop();
        expect(bus.state.released).toBe(1);
    });

    test('a gap in the ticks drops the open entry and is recorded', () => {
        const bus = fakeBus();
        const monitor = createBot93Monitor({ bus, now: () => 9_000_000, evalMs: 1e9, saveMs: 1e9 });
        monitor.start();
        bus.seed('R_10', [1, 2, 3, 4], 1000); // ends with entry 4 -> pairs (1,2),(3,4)? 4 ticks = 2 trades, none pending
        bus.push('R_10', 5, 5000); // entry pending
        bus.push('R_10', 6, 5000 + 60000); // 60 s later: gap, so 5 must not pair with 6
        monitor.evaluateNow();
        const snap = monitor.getSnapshot();
        const r10 = snap.markets.find(m => m.symbol === 'R_10');
        expect(r10.observers[1].trades).toBe(2);
        expect(r10.observers[1].pending).toBe(6);
        expect(snap.events.some(e => e.type === 'gap' && e.symbol === 'R_10')).toBe(true);
    });

    test('saves state and, on the next visit, records the time nobody was watching', () => {
        const storage = memoryStorage();
        const bus1 = fakeBus();
        let clock = 10_000_000;
        const m1 = createBot93Monitor({ bus: bus1, storage, now: () => clock, evalMs: 1e9, saveMs: 1e9 });
        m1.start();
        BOT93_MARKETS.forEach((symbol, i) => bus1.seed(symbol, stream(2000, i + 11), 1000));
        m1.evaluateNow();
        m1.stop();
        expect(storage.map.has(MONITOR_STORAGE_KEY)).toBe(true);

        clock += 3 * 60 * 60 * 1000; // three hours later
        const bus2 = fakeBus();
        const m2 = createBot93Monitor({ bus: bus2, storage, now: () => clock, evalMs: 1e9, saveMs: 1e9 });
        m2.start();
        const snap = m2.getSnapshot();
        expect(snap.gaps).toHaveLength(1);
        expect(snap.sinceVisit.awayMs).toBe(3 * 60 * 60 * 1000);
        expect(snap.events.some(e => e.type === 'gap')).toBe(true);
        // the saved trade counts survive, a pending entry does not
        expect(snap.markets[0].observers[0].trades).toBe(1000);
        expect(snap.markets[0].observers[0].pending).toBeNull();
        m2.stop();
    });

    test('a market with no recent ticks is marked stale and left out of the count', () => {
        const bus = fakeBus();
        let clock = 20_000_000;
        const monitor = createBot93Monitor({ bus, now: () => clock, evalMs: 1e9, saveMs: 1e9 });
        monitor.start();
        BOT93_MARKETS.forEach((symbol, i) => bus.seed(symbol, stream(2000, i + 1)));
        bus.state.age.R_10 = 60000;
        monitor.evaluateNow();
        const snap = monitor.getSnapshot();
        expect(snap.markets.find(m => m.symbol === 'R_10').stale).toBe(true);
        expect(snap.verdict.counts.stale).toBe(1);
    });

    test('a market that throws does not stop the others', () => {
        const bus = fakeBus();
        const monitor = createBot93Monitor({ bus, now: () => 30_000_000, evalMs: 1e9, saveMs: 1e9 });
        monitor.start();
        BOT93_MARKETS.forEach((symbol, i) => bus.seed(symbol, stream(2000, i + 5)));
        const original = bus.getDigits;
        bus.getDigits = s => {
            if (s === 'R_25') throw new Error('boom');
            return original(s);
        };
        expect(() => monitor.evaluateNow()).not.toThrow();
        expect(monitor.getSnapshot().markets).toHaveLength(13);
    });

    test('clears a market for buying only while every check passes on the latest ticks', () => {
        const bus = fakeBus();
        let clock = 40_000_000;
        const monitor = createBot93Monitor({ bus, now: () => clock, evalMs: 1e9, saveMs: 1e9, options: { minScorePct: 0 } });
        expect(monitor.isCleared('R_10')).toBe(false); // not running
        monitor.start();
        bus.seed('R_10', stream(2000, 3).map(d => d % 7)); // only digits 0-6: every Under 7 wins
        for (let i = 0; i < 4; i += 1) monitor.evaluateNow();
        expect(monitor.getSnapshot().markets.find(m => m.symbol === 'R_10').state).toBe('FAVOURABLE');
        expect(monitor.isCleared('R_10')).toBe(true);
        expect(monitor.isCleared('R_25')).toBe(false); // no ticks
        bus.state.age.R_10 = 60000;
        expect(monitor.isCleared('R_10')).toBe(false); // silent feed
        // a burst of high digits blocks it at once, before the card is re-evaluated
        for (let i = 0; i < 300; i += 1) bus.push('R_10', 9, 2_000_000 + i * 1000);
        expect(monitor.getSnapshot().markets.find(m => m.symbol === 'R_10').state).toBe('FAVOURABLE');
        expect(monitor.isCleared('R_10')).toBe(false);
    });

    test('counts trades, not ticks: only exit digits are read, and a buy waits for an exit', () => {
        const bus = fakeBus();
        const monitor = createBot93Monitor({ bus, now: () => 50_000_000, evalMs: 1e9, saveMs: 1e9, options: { minScorePct: 0 } });
        monitor.start();
        bus.seed('R_25', [1, 2, 7, 0, 8, 2], 1000); // entries 1,7,8 · exits 2,0,2
        expect(monitor.getExitDigits('R_25')).toEqual([2, 0, 2]);
        const wins = stream(2000, 3).map((d, i) => (i % 2 ? d % 7 : 9)); // every entry is a 9, every exit wins
        bus.seed('R_10', wins, 1000);
        for (let i = 0; i < 4; i += 1) monitor.evaluateNow();
        expect(monitor.isCleared('R_10')).toBe(true);
        bus.push('R_10', 9, 3_000_000); // an entry: the trade is not settled yet
        expect(monitor.isCleared('R_10')).toBe(false);
        bus.push('R_10', 1, 3_001_000); // its exit
        expect(monitor.isCleared('R_10')).toBe(true);
        monitor.markTraded('R_10');
        expect(monitor.isCleared('R_10')).toBe(false); // one buy per exit
    });
});
