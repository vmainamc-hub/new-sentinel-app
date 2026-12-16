import { api_base } from '../../../api/api-base';
import Purchase from '../Purchase';

jest.mock('../../../api/api-base', () => ({ api_base: {} }));

const make = ({ stopped = false } = {}) => {
    const Engine = Purchase(class {});
    const engine = new Engine();
    engine.$scope = { stopped };
    engine.purchaseNow = jest.fn().mockResolvedValue(undefined);
    engine.vhIsVirtualNext = jest.fn().mockReturnValue(false);
    return engine;
};

describe('no purchase after Stop', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        window.localStorage.clear();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it('does not buy when Stop was already pressed', async () => {
        const engine = make({ stopped: true });
        await engine.purchase('DIGITOVER');
        expect(engine.purchaseNow).not.toHaveBeenCalled();
    });

    it('does not buy when Stop is pressed during the Slow-mode wait', async () => {
        window.localStorage.setItem('apex_execution_speed', 'slow');
        const Engine = Purchase(class {});
        const engine = new Engine();
        engine.$scope = { stopped: false };
        engine.vhIsVirtualNext = jest.fn().mockReturnValue(false);
        engine.store = { getState: jest.fn().mockReturnValue({ scope: 'BEFORE_PURCHASE' }) };
        const purchase = engine.purchase('DIGITOVER');

        engine.$scope.stopped = true; // Stop pressed while the purchase is still waiting
        jest.advanceTimersByTime(2000);
        await purchase;

        // purchaseNow stopped at the Stop check: it never even looked at the trade state
        expect(engine.store.getState).not.toHaveBeenCalled();
    });

    it('still buys when Stop was not pressed', async () => {
        const engine = make();
        await engine.purchase('DIGITOVER');
        expect(engine.purchaseNow).toHaveBeenCalledWith('DIGITOVER');
    });

    it('only warns when Deriv confirms a buy that was sent before Stop', async () => {
        const Engine = Purchase(class {});
        const engine = new Engine();
        engine.$scope = { stopped: false };
        engine.vhIsVirtualNext = jest.fn().mockReturnValue(false);
        engine.store = { getState: () => ({ scope: 'BEFORE_PURCHASE' }), dispatch: jest.fn() };
        engine.options = { timeMachineEnabled: false };
        engine.tradeOptions = { amount: 1, symbol: 'R_10', duration: 1, duration_unit: 't', currency: 'USD', basis: 'stake' };
        engine.subscribeOpenContract = jest.fn();
        api_base.api = {
            send: jest.fn(() => {
                engine.$scope.stopped = true; // Stop pressed while the request is on its way
                return Promise.resolve({ buy: { transaction_id: 7, contract_id: 8, buy_price: 1 } });
            }),
        };

        await engine.purchase('DIGITEVEN');

        expect(api_base.api.send).toHaveBeenCalledTimes(1);
        expect(engine.subscribeOpenContract).not.toHaveBeenCalled();
        expect(engine.store.dispatch).not.toHaveBeenCalled();
    });
});

