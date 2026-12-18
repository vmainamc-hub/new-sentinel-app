import { BEFORE_PURCHASE } from '../state/constants';

const mockSend = jest.fn();
const mockDoUntilDone = jest.fn();
jest.mock('../../../api/api-base', () => ({
    api_base: { api: { send: (...args) => mockSend(...args), onMessage: () => ({ subscribe: jest.fn() }) }, pushSubscription: jest.fn() },
}));
jest.mock('../../utils/broadcast', () => ({ contractStatus: jest.fn(), notify: jest.fn(), info: jest.fn(), log: jest.fn() }));
jest.mock('../../utils/helpers', () => ({
    doUntilDone: fn => mockDoUntilDone(fn),
    getUUID: () => 'uuid',
    recoverFromError: fn => fn(),
    tradeOptionToBuy: (type, options) => ({ buy: 1, parameters: { contract_type: type, ...options } }),
}));
jest.mock('../state/actions', () => ({ purchaseSuccessful: () => ({ type: 'PURCHASE_SUCCESSFUL' }) }));

import Purchase from '../Purchase';
import VirtualHook from '../VirtualHook';

const make = () => {
    const Engine = Purchase(VirtualHook(class {}));
    const engine = new Engine();
    engine.store = { getState: () => ({ scope: BEFORE_PURCHASE }), dispatch: jest.fn() };
    engine.options = {};
    engine.tradeOptions = { amount: 1, duration: 1, duration_unit: 't', prediction: 2, symbol: 'R_100' };
    engine.accountInfo = { loginid: 'VRTC1' };
    engine.subscribeOpenContract = jest.fn();
    engine.updateAndReturnTotalRuns = () => 1;
    return engine;
};

describe('Virtual Hook pace: real purchases are timed', () => {
    let clock;
    beforeEach(() => {
        clock = 1000;
        jest.spyOn(performance, 'now').mockImplementation(() => clock);
        mockSend.mockReset();
        mockDoUntilDone.mockReset();
        mockDoUntilDone.mockImplementation(fn => fn());
    });
    afterEach(() => jest.restoreAllMocks());

    it('records how long the real buy took, and the next virtual purchase waits that long', async () => {
        mockSend.mockImplementation(() => {
            clock += 240; // the buy took 240 ms
            return Promise.resolve({ buy: { transaction_id: 7, contract_id: 8, buy_price: 1 } });
        });
        const engine = make();
        expect(engine.vhPaceLatency()).toBe(0);

        await engine.purchaseNow('DIGITOVER');

        expect(engine.vhPaceLatency()).toBe(240);
    });

    it('a buy that failed and was retried only counts the attempt that worked', async () => {
        let calls = 0;
        mockSend.mockImplementation(() => {
            calls += 1;
            if (calls === 1) {
                clock += 5000; // a slow failed attempt
                return Promise.reject(new Error('temporary'));
            }
            clock += 180;
            return Promise.resolve({ buy: { transaction_id: 7, contract_id: 8, buy_price: 1 } });
        });
        mockDoUntilDone.mockImplementation(fn => fn().catch(() => fn()));
        const engine = make();

        await engine.purchaseNow('DIGITOVER');

        expect(calls).toBe(2);
        expect(engine.vhPaceLatency()).toBe(180);
    });
});
