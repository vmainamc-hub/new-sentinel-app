import Purchase from '../Purchase';

const make = () => {
    const Engine = Purchase(class {});
    const engine = new Engine();
    engine.purchaseNow = jest.fn().mockResolvedValue(undefined);
    engine.vhIsVirtualNext = jest.fn().mockReturnValue(false);
    return engine;
};

describe('execution speed and Virtual Hook', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        window.localStorage.clear();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it('keeps the slow delay for real purchases', async () => {
        window.localStorage.setItem('apex_execution_speed', 'slow');
        const engine = make();
        const purchase = engine.purchase('DIGITOVER');

        expect(engine.purchaseNow).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1999);
        await Promise.resolve();
        expect(engine.purchaseNow).not.toHaveBeenCalled();

        jest.advanceTimersByTime(1);
        await purchase;
        expect(engine.purchaseNow).toHaveBeenCalledWith('DIGITOVER');
    });

    it('gives virtual purchases the same slow delay as real ones, so both keep one pace', async () => {
        window.localStorage.setItem('apex_execution_speed', 'slow');
        const engine = make();
        engine.vhIsVirtualNext.mockReturnValue(true);
        const purchase = engine.purchase('DIGITOVER');

        expect(engine.purchaseNow).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1999);
        await Promise.resolve();
        expect(engine.purchaseNow).not.toHaveBeenCalled();

        jest.advanceTimersByTime(1);
        await purchase;
        expect(engine.purchaseNow).toHaveBeenCalledWith('DIGITOVER');
    });

    it('in fast mode a virtual purchase waits the measured real placement time, a real one does not', async () => {
        window.localStorage.setItem('apex_execution_speed', 'fast');
        const engine = make();
        engine.vhPaceLatency = jest.fn().mockReturnValue(300);

        const real = engine.purchase('DIGITOVER');
        await real;
        expect(engine.purchaseNow).toHaveBeenCalledTimes(1);

        engine.purchaseNow.mockClear();
        engine.vhIsVirtualNext.mockReturnValue(true);
        const virtual = engine.purchase('DIGITOVER');
        jest.advanceTimersByTime(299);
        await Promise.resolve();
        expect(engine.purchaseNow).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        await virtual;
        expect(engine.purchaseNow).toHaveBeenCalledWith('DIGITOVER');
    });

    it('in slow mode a virtual purchase waits the slow delay plus the real placement time', async () => {
        window.localStorage.setItem('apex_execution_speed', 'slow');
        const engine = make();
        engine.vhIsVirtualNext.mockReturnValue(true);
        engine.vhPaceLatency = jest.fn().mockReturnValue(250);
        const purchase = engine.purchase('DIGITOVER');

        jest.advanceTimersByTime(2249);
        await Promise.resolve();
        expect(engine.purchaseNow).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        await purchase;
        expect(engine.purchaseNow).toHaveBeenCalledWith('DIGITOVER');
    });

    it('does not buy a virtual trade after Stop was pressed during the wait', async () => {
        window.localStorage.setItem('apex_execution_speed', 'slow');
        const Engine = Purchase(class {});
        const engine = new Engine();
        engine.$scope = { stopped: false };
        engine.vhIsVirtualNext = () => true;
        engine.store = { getState: () => ({ scope: 'BEFORE_PURCHASE' }) };
        engine.virtualPurchase = jest.fn();
        const purchase = engine.purchase('DIGITOVER');
        engine.$scope.stopped = true;
        jest.advanceTimersByTime(2000);
        await purchase;
        expect(engine.virtualPurchase).not.toHaveBeenCalled();
    });

    it('does not delay purchases in fast mode', async () => {
        window.localStorage.setItem('apex_execution_speed', 'fast');
        const engine = make();

        await engine.purchase('DIGITOVER');

        expect(engine.purchaseNow).toHaveBeenCalledWith('DIGITOVER');
    });
});
