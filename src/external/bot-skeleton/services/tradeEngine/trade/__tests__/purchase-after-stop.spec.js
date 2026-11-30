import Purchase from '../Purchase';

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
});
