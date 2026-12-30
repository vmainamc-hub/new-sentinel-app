import { createStore, applyMiddleware } from 'redux';
import { thunk } from 'redux-thunk';
import { api_base } from '../../../api/api-base';
import PairPurchase from '../PairPurchase';
import { start } from '../state/actions';
import { NEW_TICK } from '../state/constants';
import rootReducer from '../state/reducers';

jest.mock('../../../api/api-base', () => ({ api_base: { api: { send: jest.fn() }, account_info: { loginid: 'VR1' } } }));
jest.mock('../../utils/broadcast', () => ({
    contract: jest.fn(),
    contractStatus: jest.fn(),
    info: jest.fn(),
    log: jest.fn(),
    notify: jest.fn(),
}));
jest.mock('../../utils/helpers', () => ({
    tradeOptionToBuy: (contract_type, options) => ({ buy: '1', price: options.amount, parameters: { contract_type } }),
}));
jest.mock('../../../../constants/messages', () => ({ LogTypes: {} }));

const make = () => {
    const engine = new (PairPurchase(class {}))();
    engine.store = createStore(rootReducer, applyMiddleware(thunk));
    engine.store.dispatch(start());
    engine.data = { contract: {} };
    engine.tradeOptions = { amount: 0.5 };
    engine.accountInfo = { loginid: 'VR1' };
    engine.updateAndReturnTotalRuns = () => 1;
    engine.updateTotals = jest.fn();
    return engine;
};
const settle = (id, profit) => ({
    contract_id: id,
    is_sold: 1,
    status: profit > 0 ? 'won' : 'lost',
    profit,
    buy_price: 0.5,
    sell_price: 0.5 + profit,
});
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const buyOnTick = async engine => {
    const bought = engine.purchasePair();
    await flush();
    expect(api_base.api.send).not.toHaveBeenCalled();
    engine.store.dispatch({ type: NEW_TICK, payload: 1 });
    await bought;
};
const respond = profits => request => {
    if (request.buy) {
        const id = request.parameters.contract_type === 'RUNHIGH' ? 1 : 2;
        return Promise.resolve({ buy: { contract_id: id, transaction_id: id, buy_price: 0.5 } });
    }
    return Promise.resolve({ proposal_open_contract: settle(request.contract_id, profits[request.contract_id - 1]) });
};

describe('pair purchase', () => {
    beforeEach(() => api_base.api.send.mockReset());

    it.each([
        [[1.4, -0.5], 1, 0.9, 'won'],
        [[-0.5, -0.5], 0, -1, 'lost'],
    ])('buys both sides once and settles %p', async (profits, wins, total, status) => {
        api_base.api.send.mockImplementation(respond(profits));
        const engine = make();
        await buyOnTick(engine);
        await flush();
        const buys = api_base.api.send.mock.calls.filter(([r]) => r.buy).map(([r]) => r.parameters.contract_type);
        expect(buys).toEqual(['RUNHIGH', 'RUNLOW']);
        expect(engine.getPairWins()).toBe(wins);
        expect(engine.data.contract).toMatchObject({ profit: total, buy_price: 1, status });
        expect(engine.updateTotals).toHaveBeenCalledTimes(2);
        expect(engine.store.getState().scope).toBe('STOP');
        expect(engine.handlePairContract(settle(1, profits[0]))).toBe(true);
        expect(engine.updateTotals).toHaveBeenCalledTimes(2);
    });

    it('does not retry, and reports an incomplete round, when one side is refused', async () => {
        const reply = respond([1.4, -0.5]);
        api_base.api.send.mockImplementation(request =>
            request.parameters?.contract_type === 'RUNLOW' ? Promise.reject(new Error('refused')) : reply(request)
        );
        const engine = make();
        await buyOnTick(engine);
        await flush();
        expect(api_base.api.send.mock.calls.filter(([r]) => r.buy)).toHaveLength(2);
        expect(engine.getPairWins()).toBe(-1);
    });
});
