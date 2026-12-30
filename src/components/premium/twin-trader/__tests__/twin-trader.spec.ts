import { compareReads, MIN_TICKS, outcomeSeries, readTwin, TWIN_CONTRACTS, type TwinRead } from '../engine';
import { applyResult, DEFAULTS, freshSession, nextStake, normalizeSettings, stopReason } from '../money';
import { type TwinIO, TwinRunner } from '../runner';

const rng = (seed: number) => () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
};
const market = (seed: number, n = 2000) => {
    const r = rng(seed);
    let price = 1000;
    const prices = Array.from({ length: n }, () => Math.round((price += r() - 0.5) * 100) / 100);
    const digits = Array.from({ length: n }, () => Math.floor(r() * 10));
    return { prices, digits };
};

describe('engine', () => {
    it('reads all six contracts on enough ticks, and none on too few', () => {
        const m = market(1);
        TWIN_CONTRACTS.forEach(c => {
            const read = readTwin('R_10', m.digits, m.prices, c.id)!;
            expect(read.label).toBe(c.label);
            expect(read.layers.length).toBeGreaterThan(1);
            expect(read.score).toBeGreaterThanOrEqual(0);
            expect(read.score).toBeLessThanOrEqual(100);
            expect(readTwin('R_10', m.digits.slice(0, MIN_TICKS - 1), m.prices, c.id)).toBeNull();
        });
    });

    it('encodes wins as 0 and losses as 9, with a flat price losing both ways', () => {
        expect(outcomeSeries('RISE', [], [1, 2, 2, 1])).toEqual([0, 9, 9]);
        expect(outcomeSeries('FALL', [], [1, 2, 2, 1])).toEqual([9, 9, 0]);
        expect(outcomeSeries('OVER3', [3, 4], [])).toEqual([9, 0]);
        expect(outcomeSeries('UNDER6', [5, 6], [])).toEqual([0, 9]);
        expect(outcomeSeries('EVEN', [4, 5], [])).toEqual([0, 9]);
    });

    it('never ranks a vetoed read above an accepted one', () => {
        const base = { rate: 0.5, layers: [], vetoReason: '' } as unknown as TwinRead;
        const list = [
            { ...base, tier: null, score: 99 },
            { ...base, tier: 'BEST' as const, score: 10 },
        ].sort(compareReads);
        expect(list[0].tier).toBe('BEST');
    });
});

describe('money', () => {
    const s = normalizeSettings(DEFAULTS);

    it('splits a loss over the recovery runs, or recovers it in one with normal martingale', () => {
        const lost = applyResult(freshSession(s), -3, s);
        expect(nextStake(lost, s, 1)).toBe(1);
        expect(nextStake(lost, { ...s, martingale: 'normal' }, 1)).toBe(3);
        expect(nextStake(lost, { ...s, martingale: 'normal', maxStake: 2 }, 1)).toBe(2);
    });

    it('clears the debt after the split wins', () => {
        let session = applyResult(freshSession(s), -3, s);
        for (let i = 0; i < 3; i++) session = applyResult(session, nextStake(session, s, 1), s);
        expect(session.toRecover).toBe(0);
        expect(nextStake(session, s, 1)).toBe(s.stake);
    });

    it('stops before a stake could pass the stop loss', () => {
        const session = { ...freshSession(s), profit: -8 };
        expect(stopReason(session, 3, s)).toMatch(/Stopped before/);
        expect(stopReason(session, 1, s)).toBeNull();
    });

    it('raises the stake only after a loss', () => {
        let session = freshSession(s);
        for (let i = 0; i < 5; i++) session = applyResult(session, 0.95, s);
        expect(nextStake(session, s)).toBe(s.stake);
        expect(nextStake(applyResult(session, -10, s), s)).toBeGreaterThan(s.stake);
    });
});

const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
};

function setup(overrides: Partial<TwinIO> = {}) {
    let now = 1_000_000;
    const markets = Object.fromEntries(Array.from({ length: 18 }, (_, i) => [`M${i}`, market(i + 7)]));
    const series = Object.fromEntries(Object.entries(markets).map(([k, m]) => [k, m.digits]));
    const prices = Object.fromEntries(Object.entries(markets).map(([k, m]) => [k, m.prices]));
    const bought: Array<Record<string, unknown>> = [];
    const pushed: unknown[] = [];
    const io: TwinIO = {
        feed: {
            isLive: () => true,
            connect: () => {},
            getLiveSeries: () => series,
            getLivePrices: () => prices,
            getLastTickAt: () => now,
            isOffered: () => null,
        },
        symbols: Object.keys(markets),
        buy: async ({ parameters, price }) => {
            bought.push(parameters);
            return { contract_id: bought.length, transaction_id: bought.length, buy_price: price };
        },
        settle: async ({ fallback }) => ({ ...fallback, is_sold: 1, status: 'won', profit: 0.47, payout: 0.97 }),
        isAuthorized: () => true,
        afterStop: () => {},
        now: () => now,
        random: () => 0,
        load: () => ({ takeProfit: 1, maxRuns: 10 }),
        save: () => {},
        ...overrides,
    };
    const runner = new TwinRunner(io);
    const dashboard = {
        active_trading_module: null as string | null,
        setActiveTradingModule: (v: string | null) => (dashboard.active_trading_module = v),
        registerTradingStopHandler: () => {},
        unregisterTradingStopHandler: () => {},
        stopActiveTradingModule: () => {},
    };
    runner.attach({
        dashboard,
        transactions: { pushTransaction: d => pushed.push(d) },
        summary_card: { onBotContractEvent: () => {} },
        run_panel: {
            is_contract_buying_in_progress: false,
            setIsRunning: () => {},
            setRunId: () => {},
            toggleDrawer: () => {},
            onBotContractEvent: () => {},
        },
    });
    const run = async (steps: number) => {
        for (let i = 0; i < steps && runner.isRunning(); i++) {
            now += 2500;
            runner.tick();
            await flush();
        }
    };
    /** Every market prints 100 new ticks. */
    const move = (next: () => number) =>
        Object.keys(series).forEach(k => {
            for (let i = 0; i < 100; i++) {
                series[k].push(Math.floor(next() * 10));
                prices[k].push(Math.round((prices[k][prices[k].length - 1] + next() - 0.5) * 100) / 100);
            }
            series[k].splice(0, 100);
            prices[k].splice(0, 100);
        });
    return { runner, run, bought, pushed, move };
}

describe('loss protection', () => {
    const s = normalizeSettings({ ...DEFAULTS, stopLoss: 0, stopBeforeStopLoss: false });

    it('defaults to a recovery score of 70 and 4 losses in a row, also for settings saved earlier', () => {
        const old = normalizeSettings({ stake: 1 });
        expect([old.recoveryMinScore, old.recoveryMinRate, old.maxLossStreak]).toEqual([70, 0, 4]);
    });

    it('counts losses in a row, resets on a win and stops at the limit', () => {
        let session = freshSession(s);
        for (let i = 0; i < 3; i++) session = applyResult(session, -1, s);
        expect(stopReason(session, 1, s)).toBeNull();
        expect(applyResult(session, 0.95, s).lossStreak).toBe(0);
        expect(stopReason(applyResult(session, -1, s), 1, s)).toMatch(/4 losses in a row/);
    });

    it('never stakes past the balance, even with the stop loss off', () => {
        const session = { ...freshSession(s), profit: -8 };
        expect(stopReason(session, 2, s, 10)).toBeNull();
        expect(stopReason(session, 2.01, s, 10)).toMatch(/balance limit/);
        expect(stopReason(session, 3, { ...s, stopLoss: 500 }, 10)).toMatch(/balance limit/);
        expect(stopReason(session, 3, s, null)).toBeNull();
    });
});

const loss = async ({ fallback }: { fallback: Record<string, unknown> }) => ({
    ...fallback,
    is_sold: 1,
    status: 'lost',
    profit: -Number(fallback.buy_price),
});
const lenient = {
    switching: 'order' as const,
    takeProfit: 0,
    stopLoss: 0,
    maxRuns: 20,
    quality: 'balanced' as const,
    recoveryMinScore: 0,
};

describe('runner', () => {
    it('still trades every contract when some only qualify now and then', async () => {
        const t = setup({
            load: () => ({ switching: 'order' as const, takeProfit: 0, stopLoss: 0, maxRuns: 24, runsPerSignal: 1 }),
        });
        const next = rng(99);
        t.runner.start();
        for (let step = 0; step < 300 && t.runner.isRunning(); step++) {
            t.move(next);
            await t.run(1);
        }
        const { counts } = t.runner.getSnapshot();
        expect(Object.keys(counts).sort()).toEqual([...TWIN_CONTRACTS.map(c => c.id)].sort());
        process.stdout.write(`COUNTS ${JSON.stringify(counts)}\n`);
    }, 120000);

    it('moves recovery to another contract when taking turns, and stays put when not', async () => {
        for (const fairTurns of [true, false]) {
            const t = setup({ settle: loss, load: () => ({ ...lenient, fairTurns, switchWhileRecovering: false }) });
            t.runner.start();
            await t.run(30);
            expect(new Set(t.bought.map(b => b.contract_type)).size > 1).toBe(fairTurns);
        }
    });

    it('stops after 4 losses and never buys the market that just lost', async () => {
        const t = setup({ settle: loss, load: () => lenient });
        t.runner.start();
        await t.run(30);
        expect(t.bought.length).toBe(4);
        t.bought.slice(1).forEach((b, i) => expect(b.symbol).not.toBe(t.bought[i].symbol));
        expect(t.runner.getSnapshot().status).toMatch(/losses in a row/);
    });

    it('buys no recovery trade when nothing meets the recovery threshold', async () => {
        for (const bar of [{ recoveryMinScore: 100 }, { recoveryMinRate: 100 }]) {
            const t = setup({ settle: loss, load: () => ({ ...lenient, rule: 'engines' as const, ...bar }) });
            t.runner.start();
            await t.run(30);
            expect(t.bought.length).toBe(1);
            expect(t.runner.getSnapshot().status).toMatch(/recovery threshold/);
        }
    });

    it('trades, shows the contracts in the transactions panel and stops at take profit', async () => {
        const t = setup();
        t.runner.start();
        await t.run(10);
        expect(t.bought.length).toBe(3);
        expect(t.pushed.length).toBeGreaterThanOrEqual(3);
        expect(t.runner.isRunning()).toBe(false);
        expect(t.runner.getSnapshot().status).toMatch(/Take profit/);
    });

    it('stops, and does not buy again, when a result is never confirmed', async () => {
        const t = setup({ settle: async ({ fallback }) => ({ ...fallback, status: 'open' }) });
        t.runner.start();
        await t.run(10);
        expect(t.bought.length).toBe(1);
        expect(t.runner.isRunning()).toBe(false);
    });

    it('will not start when logged out', () => {
        const t = setup({ isAuthorized: () => false });
        t.runner.start();
        expect(t.runner.isRunning()).toBe(false);
    });
});

describe('recent percentage rule', () => {
    const digits = (d: number[]) => Array.from({ length: 600 }, (_, i) => d[i % d.length]);
    const recent = { window: 100, margin: 3 };

    it('buys Over 3 and Even when their latest share clears fair plus the margin', () => {
        const series = digits([4, 6, 8, 2]);
        expect(readTwin('R_10', series, [], 'EVEN', 'trend', recent)!.tier).toBe('STRONG');
        expect(readTwin('R_10', digits([4, 5, 6, 7, 8, 9, 4, 0, 1, 2]), [], 'OVER3', 'trend', recent)!.tier).toBe(
            'STRONG'
        );
    });

    it('holds Under 6 to its 60% fair rate', () => {
        // Six digits in ten win: exactly fair, so it does not qualify.
        const read = readTwin('R_10', digits([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]), [], 'UNDER6', 'trend', recent)!;
        expect(read.tier).toBeNull();
        expect(read.vetoReason).toContain('needs 63%');
    });
});

describe('best market mode', () => {
    it('is the default and buys the strongest contract on any market', async () => {
        const t = setup();
        expect(t.runner.getSnapshot().settings.switching).toBe('best');
        t.runner.start();
        await t.run(1);
        const { signal, best } = t.runner.getSnapshot();
        const edge = (r: { id: string; rate: number }) => r.rate - (r.id === 'OVER3' || r.id === 'UNDER6' ? 0.6 : 0.5);
        expect(edge(signal!)).toBeCloseTo(Math.max(...best.map(edge)), 3);
    });
});
