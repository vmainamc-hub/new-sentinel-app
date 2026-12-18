import { Subject } from 'rxjs';

const mockTicks = new Subject();
jest.mock('../../../api/api-base', () => ({
    api_base: {
        api: { onMessage: () => mockTicks },
        pushSubscription: jest.fn(),
    },
}));
jest.mock('../../utils/broadcast', () => ({ contractStatus: jest.fn(), notify: jest.fn() }));
jest.mock('../state/actions', () => ({ purchaseSuccessful: () => ({ type: 'PURCHASE_SUCCESSFUL' }) }));

import VirtualHook from '../VirtualHook';

const make = (options = {}) => {
    const Engine = VirtualHook(class {});
    const engine = new Engine();
    engine.tradeOptions = { amount: 1, duration: 1, duration_unit: 't', prediction: 2, ...options };
    engine.symbol = 'R_100';
    engine.accountInfo = { currency: 'USD' };
    engine.getPipSize = () => 2;
    engine.store = { dispatch: jest.fn() };
    engine.contracts = [];
    engine.settled = [];
    engine.handleOpenContract = jest.fn(contract => {
        engine.contracts.push(contract);
        if (contract.is_sold) {
            engine.settled.push(contract);
            engine.vhOnSettled(contract);
        }
    });
    return engine;
};
const tick = (quote, epoch, symbol = 'R_100', pipSize = 2) => mockTicks.next({
    data: { msg_type: 'tick', tick: { symbol, quote, epoch, ...(pipSize == null ? {} : { pip_size: pipSize }) } },
});
const real = status => ({ status, profit: status === 'won' ? 0.9 : -1 });
const virtual = status => ({ status, profit: status === 'won' ? 0.9 : -1, is_virtual_hook: 1 });

describe('Virtual Hook state machine', () => {
    it('is off unless enabled', () => {
        const e = make();
        expect(e.vhIsVirtualNext()).toBe(false);
        e.vhOnSettled(real('lost'));
        e.vhOnSettled(real('lost'));
        expect(e.vhIsVirtualNext()).toBe(false);
    });

    it('enters virtual after N real losses and returns after M consecutive virtual wins', () => {
        const e = make();
        e.setVirtualHook({ enabled: true, mode: 'streak', startVirtual: false, enterAfterLosses: 2, returnAfterWins: 2 });
        e.vhOnSettled(real('lost'));
        expect(e.vhIsVirtualNext()).toBe(false);
        e.vhOnSettled(real('won')); // a win resets the real-loss counter
        e.vhOnSettled(real('lost'));
        expect(e.vhIsVirtualNext()).toBe(false);
        e.vhOnSettled(real('lost'));
        expect(e.vhIsVirtualNext()).toBe(true);
        e.vhOnSettled(virtual('won'));
        e.vhOnSettled(virtual('lost')); // streak broken, stays virtual
        expect(e.vhIsVirtualNext()).toBe(true);
        e.vhOnSettled(virtual('won'));
        expect(e.vhIsVirtualNext()).toBe(true);
        e.vhOnSettled(virtual('won'));
        expect(e.vhIsVirtualNext()).toBe(false);
    });

    it('can start in virtual mode', () => {
        const e = make();
        e.setVirtualHook({ enabled: true, startVirtual: true, enterAfterLosses: 2, returnAfterWins: 1 });
        expect(e.vhIsVirtualNext()).toBe(true);
        e.vhOnSettled(virtual('won'));
        expect(e.vhIsVirtualNext()).toBe(false);
    });

    it('fixed count runs exactly N virtual trades regardless of results', () => {
        const e = make();
        e.setVirtualHook({ enabled: true, mode: 'fixed', enterAfterLosses: 1, fixedCount: 3 });
        e.vhOnSettled(real('lost'));
        expect(e.vhIsVirtualNext()).toBe(true);
        e.vhOnSettled(virtual('won'));
        e.vhOnSettled(virtual('lost'));
        expect(e.vhIsVirtualNext()).toBe(true);
        e.vhOnSettled(virtual('won'));
        expect(e.vhIsVirtualNext()).toBe(false);
    });

    it('sanitizes settings', () => {
        const e = make();
        e.setVirtualHook({ enabled: true, enterAfterLosses: -5, returnAfterWins: 'x', fixedCount: 0 });
        expect(e.vh.enterAfterLosses).toBe(1);
        expect(e.vh.returnAfterWins).toBe(1);
        expect(e.vh.fixedCount).toBe(1);
    });
});

describe('virtualPurchase', () => {
    it('publishes an open virtual contract immediately without announcing a result', async () => {
        const e = make({ duration: 2 });
        e.setVirtualHook({ enabled: true, startVirtual: true });
        await e.virtualPurchase('DIGITOVER');

        expect(e.contracts).toHaveLength(1);
        expect(e.contracts[0]).toMatchObject({
            is_virtual_hook: 1,
            is_sold: 0,
            status: 'open',
            profit: 0,
        });
        expect(e.settled).toHaveLength(0);
    });

    it('settles a one-tick digit contract on the first tick without touching real totals', async () => {
        const e = make({ prediction: 2 });
        e.setVirtualHook({ enabled: true, startVirtual: true });
        await e.virtualPurchase('DIGITOVER');
        expect(e.store.dispatch).toHaveBeenCalledWith({ type: 'PURCHASE_SUCCESSFUL' });
        tick(100.17, 2); // tick 1 is both entry and exit; digit 7 > 2 -> win
        expect(e.settled).toHaveLength(1);
        const c = e.settled[0];
        expect(c.is_virtual_hook).toBe(1);
        expect(c.status).toBe('won');
        expect(c.profit).toBeGreaterThan(0);
        expect(c.contract_id).toBeGreaterThan(9e12);
        expect(e.contractId).toBe(c.contract_id);
    });

    it('loses digit over when the exit digit is not above the barrier', async () => {
        const e = make({ prediction: 5 });
        e.setVirtualHook({ enabled: true, startVirtual: true });
        await e.virtualPurchase('DIGITOVER');
        tick(10.03, 2);
        expect(e.settled[0].status).toBe('lost');
        expect(e.settled[0].profit).toBe(-1);
    });

    it('preserves a trailing zero when settling a digit contract', async () => {
        const e = make({ prediction: 7 });
        e.setVirtualHook({ enabled: true, startVirtual: true });
        await e.virtualPurchase('DIGITUNDER');
        tick('6022.690', 2, 'R_100', 3);
        expect(e.settled[0].status).toBe('won'); // final printed digit is 0, which is below 7
        expect(e.settled[0].exit_digit).toBe(0);
        expect(e.settled[0].exit_spot).toBe('6022.690');
        expect(e.settled[0].exit_display_value).toBe('6022.690');
    });

    it('accepts pip steps and falls back to quote precision when pip size is missing', async () => {
        const stepSize = make({ prediction: 7 });
        stepSize.setVirtualHook({ enabled: true, startVirtual: true });
        await stepSize.virtualPurchase('DIGITUNDER');
        tick('6022.690', 2, 'R_100', 0.001);
        expect(stepSize.settled[0].exit_digit).toBe(0);

        const noPip = make({ prediction: 7 });
        noPip.getPipSize = undefined;
        noPip.setVirtualHook({ enabled: true, startVirtual: true });
        await noPip.virtualPurchase('DIGITUNDER');
        tick('6022.690', 3, 'R_100', null);
        expect(noPip.settled[0].exit_digit).toBe(0);
    });

    it('does not settle on any market while the target symbol is unknown, and recovers once known', async () => {
        const e = make({ prediction: 2 });
        e.symbol = undefined;
        e.tradeOptions.symbol = undefined;
        e.setVirtualHook({ enabled: true, startVirtual: true });
        await e.virtualPurchase('DIGITOVER');
        tick(100.17, 2, 'R_50');
        expect(e.settled).toHaveLength(0);
        e.symbol = 'R_100';
        tick(100.17, 3, 'R_50');
        expect(e.settled).toHaveLength(0);
        tick(100.17, 4, 'R_100');
        expect(e.settled).toHaveLength(1);
        expect(e.settled[0].status).toBe('won');
    });

    it('waits the configured number of ticks and ignores duplicate epochs and other symbols', async () => {
        const e = make({ duration: 3, prediction: 1 });
        e.setVirtualHook({ enabled: true, startVirtual: true });
        await e.virtualPurchase('DIGITUNDER');
        tick(1.5, 1); // tick 1
        tick(1.0, 1); // duplicate epoch ignored
        tick(9.99, 5, 'R_50'); // other symbol ignored
        tick(1.5, 2); // tick 2
        expect(e.settled).toHaveLength(0);
        tick(1.50, 3); // tick 3, digit 0 < 1 -> win
        expect(e.settled).toHaveLength(1);
        expect(e.settled[0].status).toBe('won');
    });

    it('settles rise/fall by comparing exit with entry', async () => {
        const e = make({ duration: 2 });
        e.setVirtualHook({ enabled: true, startVirtual: true });
        await e.virtualPurchase('CALL');
        tick(100, 1); // entry (tick 1)
        tick(101, 2); // exit (tick 2)
        expect(e.settled[0].status).toBe('won');
        await e.virtualPurchase('PUT');
        tick(101, 3); // entry (tick 1)
        tick(102, 4); // exit (tick 2)
        expect(e.settled[1].status).toBe('lost');
    });

    it('refuses unsupported contracts and non-tick durations instead of trading real money', () => {
        expect(() => make().virtualPurchase('ACCU')).toThrow(/tick-duration/);
        expect(() => make({ duration_unit: 'm' }).virtualPurchase('DIGITOVER')).toThrow(/tick-duration/);
    });
});

describe('Virtual Hook pace: follows how long real purchases take to place', () => {
    it('is zero until a real purchase has been timed', () => {
        expect(make().vhPaceLatency()).toBe(0);
    });

    it('follows the recent real trades (moving average, newest counts most)', () => {
        const engine = make();
        engine.vhNoteRealLatency(400);
        expect(engine.vhPaceLatency()).toBe(400);
        engine.vhNoteRealLatency(200);
        expect(engine.vhPaceLatency()).toBe(300);
        engine.vhNoteRealLatency(200);
        expect(engine.vhPaceLatency()).toBe(250);
    });

    it('ignores impossible readings and never waits longer than 1.5 s', () => {
        const engine = make();
        engine.vhNoteRealLatency(-5);
        engine.vhNoteRealLatency(NaN);
        engine.vhNoteRealLatency(undefined);
        expect(engine.vhPaceLatency()).toBe(0);
        engine.vhNoteRealLatency(60000);
        expect(engine.vhPaceLatency()).toBe(1500);
    });
});
