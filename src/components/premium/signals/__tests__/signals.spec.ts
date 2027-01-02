import { EVEN_DIGITS, ODD_DIGITS, pickEntry, scoreEntry, toRuns } from '../entry-runs';
import {
    buildCards,
    type Cell,
    cellState,
    type MarketCard,
    pickLead,
    type RankEntry,
    readableReasons,
    tickSeconds,
} from '../model';
import { OneShot, type OneShotIO, type Order } from '../one-shot';
import { ENTRY_WAIT_TICKS, SignalRecord } from '../record';
import { mayLoad, readLosers, readWinning, STEADY_TICKS, SteadyGate } from '../steady';

const entry = (over: Record<string, unknown> = {}, qualified = true, blockers: string[] = []) =>
    ({
        qualified,
        blockers,
        candidate: {
            symbol: 'R_10',
            rank: 1,
            score: 80,
            executionReady: true,
            contract: { id: 'OVER2', label: 'Over 2', side: 'OVER', barrier: 2, winners: [3, 4, 5, 6, 7, 8, 9] },
            entryPoint: { status: 'ARMED', preferred: { digit: 4 }, confidence: 70 },
            ...over,
        },
    }) as unknown as RankEntry;

describe('card states', () => {
    it('splits the packed reasons into plain lines', () => {
        expect(readableReasons(['EXECUTION_READY_FAILED (Danger high.; Not armed (status: X).)'])).toEqual([
            'Danger high',
            'Not armed (status: X)',
        ]);
    });

    it('never shows an unqualified cell as tradable', () => {
        expect(cellState(entry({}, false))).toBe('watch');
        expect(cellState(entry({ blocked: true }, false))).toBe('blocked');
        expect(cellState(entry({ nearSignal: { isNearSignal: true } }, false))).toBe('near');
    });

    it('needs a validated entry digit before a qualified cell is a signal', () => {
        expect(cellState(entry())).toBe('ready');
        expect(cellState(entry({ executionReady: false }))).toBe('signal');
        expect(cellState(entry({ entryPoint: { status: 'UNVALIDATED', preferred: null } }))).toBe('forming');
        expect(cellState(entry({ entryPoint: { status: 'INVALIDATED', preferred: { digit: 4 } } }))).toBe('forming');
        expect(cellState(entry({ executionReady: false, entryClearance: { verdict: 'WAIT' } }))).toBe('forming');
    });

    it('keeps the ranking order within a market and waits for enough ticks', () => {
        const second = entry({ rank: 2, contract: { id: 'UNDER7', label: 'Under 7', winners: [0] } });
        const intel = { symbol: 'R_10', name: 'Volatility 10', dataState: 'OK' } as never;
        const [card] = buildCards([intel], [entry(), second], () => Array(500).fill(3));
        expect(card.lead?.label).toBe('Over 2');
        expect(card.cells).toHaveLength(2);
        expect(card.lead?.recent).toBe(100);
        expect(buildCards([intel], [entry()], () => [1, 2])[0].lead).toBeNull();
    });
});

describe('stable cards', () => {
    const cell = (contractId: string, state: Cell['state'], vetoed = false) =>
        ({ contractId, state, vetoed, direction: null }) as Cell;

    it('shows a loadable contract ahead of a blocked one ranked above it', () => {
        expect(pickLead([cell('a', 'blocked'), cell('b', 'watch'), cell('c', 'signal')])?.contractId).toBe('c');
        expect(pickLead([cell('a', 'blocked'), cell('b', 'watch')])?.contractId).toBe('b');
    });

    it('keeps the contract on the card until another is strictly more useful', () => {
        expect(pickLead([cell('a', 'signal'), cell('b', 'ready')], 'b')?.contractId).toBe('b');
        expect(pickLead([cell('a', 'watch'), cell('b', 'watch')], 'b')?.contractId).toBe('b');
        expect(pickLead([cell('a', 'signal'), cell('b', 'watch')], 'b')?.contractId).toBe('a');
        expect(pickLead([cell('a', 'watch'), cell('b', 'signal', true)], 'b')?.contractId).toBe('a');
    });

    it('reads each market speed from its own ticks', () => {
        expect(tickSeconds([0, 1000, 2000, 3000])).toBe(1);
        expect(tickSeconds([0, 2000, 4000, 10000, 12000])).toBe(2);
        expect(tickSeconds([5000])).toBeNull();
    });
});

const card = (state: 'ready' | 'watch' = 'ready') =>
    ({
        symbol: 'R_10',
        name: 'Volatility 10',
        lead: { state, contractId: 'OVER2', label: 'Over 2', winners: [3, 4], fair: 70, entryDigit: 4 },
    }) as unknown as MarketCard;

describe('paper record', () => {
    it('records a signal once and settles it on the tick after the entry digit', () => {
        const record = new SignalRecord();
        expect(record.observe([card()], 1)).toHaveLength(1);
        expect(record.observe([card()], 2)).toHaveLength(0);
        record.onTick('R_10', 4);
        expect(record.list()[0].status).toBe('entered');
        record.onTick('R_10', 3);
        expect(record.summary()).toMatchObject({ settled: 1, won: 1 });
        record.observe([card('watch')], 3);
        expect(record.observe([card()], 4)).toHaveLength(1);
    });

    it('expires when the entry digit never prints', () => {
        const record = new SignalRecord();
        record.observe([card()], 1);
        for (let i = 0; i < ENTRY_WAIT_TICKS; i++) record.onTick('R_10', 1);
        expect(record.list()[0].status).toBe('expired');
    });
});

const order: Order = {
    symbol: 'R_10',
    name: 'Volatility 10',
    label: 'Over 2',
    side: 'OVER',
    barrier: 2,
    entryDigit: 4,
    stake: 1,
};

function setup(patch: Partial<OneShotIO> = {}) {
    const io: OneShotIO = {
        buy: jest.fn().mockResolvedValue({ contract_id: 1, transaction_id: 2, buy_price: 1 }),
        settle: jest.fn().mockResolvedValue({ is_sold: 1, profit: 0.4 }),
        isAuthorized: () => true,
        stillValid: () => true,
        now: () => 0,
        ...patch,
    };
    const stores = {
        run_panel: { is_running: false, onBotContractEvent: jest.fn(), toggleDrawer: jest.fn() },
        summary_card: { onBotContractEvent: jest.fn() },
        transactions: { pushTransaction: jest.fn() },
        dashboard: { active_trading_module: null },
    };
    const trade = new OneShot(io);
    trade.attach(stores as never);
    return { io, stores, trade };
}
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('one-shot trade', () => {
    it('buys one contract only when the entry digit prints, and never again', async () => {
        const { io, stores, trade } = setup();
        trade.arm(order);
        trade.onTick('R_10', 7);
        expect(io.buy).not.toHaveBeenCalled();
        trade.onTick('R_10', 4);
        trade.onTick('R_10', 4);
        await flush();
        expect(io.buy).toHaveBeenCalledTimes(1);
        expect(io.buy).toHaveBeenCalledWith({
            price: 1,
            parameters: expect.objectContaining({
                contract_type: 'DIGITOVER',
                barrier: '2',
                duration: 1,
                symbol: 'R_10',
            }),
        });
        expect(stores.transactions.pushTransaction).toHaveBeenCalled();
        expect(trade.getSnapshot()).toMatchObject({ phase: 'idle', tone: 'won' });
        trade.onTick('R_10', 4);
        expect(io.buy).toHaveBeenCalledTimes(1);
    });

    it('buys nothing when the signal ends, the digit never prints or another tool is running', () => {
        let valid = true;
        const { io, stores, trade } = setup({ stillValid: () => valid });
        trade.arm(order);
        valid = false;
        trade.check();
        trade.onTick('R_10', 4);
        valid = true;
        trade.arm(order);
        for (let i = 0; i < ENTRY_WAIT_TICKS; i++) trade.onTick('R_10', 1);
        trade.onTick('R_10', 4);
        stores.run_panel.is_running = true;
        trade.arm(order);
        trade.onTick('R_10', 4);
        expect(io.buy).not.toHaveBeenCalled();
    });

    it('does not retry a purchase whose outcome is unknown', async () => {
        const { io, trade } = setup({ settle: jest.fn().mockRejectedValue(new Error('socket closed')) });
        trade.arm(order);
        trade.onTick('R_10', 4);
        await flush();
        expect(io.buy).toHaveBeenCalledTimes(1);
        expect(trade.getSnapshot().message).toContain('Check your Deriv statement');
    });
});

describe('entry digit from runs', () => {
    it('counts two ticks as one run and leaves the unpaired tick open', () => {
        expect(toRuns([3, 7, 2, 7, 8])).toEqual([
            [3, 7],
            [2, 7],
        ]);
    });

    it('judges a digit by the closing ticks of the runs that follow it', () => {
        // Opens on 3, then closes on 7, 9 and 1: two of three runs win Over 2.
        expect(scoreEntry([3, 7, 0, 9, 0, 1], 3, [3, 4, 5, 6, 7, 8, 9])).toMatchObject({ runs: 3, wins: 2 });
        expect(scoreEntry([3, 7, 0, 9, 0], 3, [7]).runs).toBe(0);
    });

    it('enters Over on even digits and Under on odd ones', () => {
        const digits = Array.from({ length: 1000 }, (_, i) => (i * 7 + Math.floor(i / 10)) % 10);
        const over = pickEntry(digits, 'OVER', [3, 4, 5, 6, 7, 8, 9]);
        const under = pickEntry(digits, 'UNDER', [0, 1, 2, 3, 4, 5, 6]);
        expect(EVEN_DIGITS).toContain(over.best.digit);
        expect(EVEN_DIGITS).toContain(over.alternative.digit);
        expect(ODD_DIGITS).toContain(under.best.digit);
        expect(ODD_DIGITS).toContain(under.alternative.digit);
    });

    it('keeps the shown digit until another is clearly better', () => {
        const winners = [9];
        const block = (d: number, close: number) => [d, close, 1, close, 1, close];
        const digits = Array.from({ length: 20 }, () => [...block(2, 9), ...block(4, 9)]).flat();
        expect(pickEntry(digits, 'OVER', winners, 4).best.digit).toBe(4);
        expect(pickEntry(digits, 'OVER', winners, 6).best.digit).not.toBe(6);
    });

    it('changes only the digit, never which state a contract is in', () => {
        const intel = { symbol: 'R_10', name: 'Volatility 10', dataState: 'OK' } as never;
        const unvalidated = entry({ entryPoint: { status: 'UNVALIDATED', preferred: null } });
        const [card] = buildCards([intel], [unvalidated], () => Array(500).fill(3));
        expect(card.lead?.state).toBe('forming');
        expect(EVEN_DIGITS).toContain(card.lead?.entryDigit);
    });
});

describe('steady guard', () => {
    const winners = [3, 4, 5, 6, 7, 8, 9];
    // Losing digits 0, 1, 2 at their usual 30%.
    const even = Array.from({ length: 400 }, (_, i) => i % 10);
    const surge = [...even, ...Array(12).fill(1)];

    it('flags losing digits that are rising, and needs them to settle before clearing', () => {
        expect(readLosers(even, winners)).toEqual({ now: 30, usual: 30, rising: false });
        expect(readLosers(surge, winners).rising).toBe(true);
        const easing = [...even, ...Array(5).fill(1)];
        expect(readLosers(easing, winners).rising).toBe(false);
        expect(readLosers(easing, winners, true).rising).toBe(true);
        expect(readLosers([1, 2, 3], winners).rising).toBe(true);
    });

    it('opens slowly and shuts at once', () => {
        const gate = new SteadyGate();
        // Losing digits stay at 30% while digits 4–9 rise from 60% to 70%.
        const climbing = [...even, ...Array.from({ length: 50 }, (_, i) => [0, 1, 2, 4, 5, 6, 7, 8, 9, 4][i % 10])];
        for (let i = 1; i < STEADY_TICKS; i++) expect(gate.tick('a', true, climbing, winners).open).toBe(false);
        expect(gate.tick('a', true, climbing, winners).open).toBe(true);
        gate.check('a', false);
        expect(gate.read('a')?.open).toBe(false);
        expect(gate.tick('a', true, climbing, winners).ticks).toBe(1);
        expect(gate.tick('a', true, surge, winners)).toMatchObject({ ticks: 0, rising: true });
    });

    it('keeps separate totals for signals it passed and would have held', () => {
        window.localStorage.clear();
        const record = new SignalRecord();
        record.observe([card()], 1);
        record.onTick('R_10', 4, true);
        record.onTick('R_10', 3);
        expect(record.tally().steady).toMatchObject({ settled: 1, won: 1 });
        expect(record.tally().held.settled).toBe(0);
    });

    it('requires digits 4–9 for Over, and 0–5 for Under, to be rising', () => {
        const over = [3, 4, 5, 6, 7, 8, 9];
        const under = [0, 1, 2, 3, 4, 5, 6];
        const feed = (older: number, newer: number) => [...Array(250).fill(older), ...Array(50).fill(newer)];
        expect(readWinning(feed(1, 7), over)).toMatchObject({ winningNow: 100, climbing: true });
        // Digit 3 wins Over 2 but is not one of 4–9.
        expect(readWinning(feed(1, 3), over).climbing).toBe(false);
        expect(readWinning(feed(7, 1), under).climbing).toBe(true);
        expect(readWinning(feed(1, 7), under).climbing).toBe(false);
        expect(readWinning(feed(7, 7), over).climbing).toBe(false);

        const gate = new SteadyGate();
        const flat = gate.tick('flat', true, feed(1, 1), over);
        expect(mayLoad(flat, false)).toBe(false);
        expect(mayLoad(gate.tick('up', true, feed(1, 7), over), false)).toBe(true);
    });
});
