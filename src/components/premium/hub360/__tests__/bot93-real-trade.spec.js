import {
    buildBuyParameters,
    createRealLedger,
    isContractSettled,
    limitReached,
    readLimit,
    readMoney,
    settleReal,
} from '../bot93-real-trade';

describe('Bot 93 real-trade mirror: purchase', () => {
    test('buys the same Under barrier, one tick, on the entry market', () => {
        expect(buildBuyParameters({ symbol: '1HZ25V', barrier: 7 }, 1.5, 'USD')).toEqual({
            amount: 1.5,
            basis: 'stake',
            contract_type: 'DIGITUNDER',
            currency: 'USD',
            underlying_symbol: '1HZ25V',
            duration: 1,
            duration_unit: 't',
            barrier: '7',
        });
        expect(buildBuyParameters({ symbol: 'R_50', barrier: 6 }, 1, '').barrier).toBe('6');
    });

    test('stake and limits are validated', () => {
        expect(readMoney('2.456')).toBe(2.46);
        expect(readMoney('0')).toBeNull();
        expect(readMoney('-1')).toBeNull();
        expect(readMoney('abc')).toBeNull();
        expect(readLimit('')).toBeNull();
        expect(readLimit('0')).toBeNull();
        expect(readLimit('20')).toBe(20);
    });
});

describe('Bot 93 real-trade mirror: settlement', () => {
    test('recognises finished contracts only', () => {
        expect(isContractSettled({ status: 'open', profit: 0 })).toBe(false);
        expect(isContractSettled({ status: 'won', profit: 0.09 })).toBe(true);
        expect(isContractSettled({ status: 'lost', profit: -1 })).toBe(true);
        expect(isContractSettled({ is_sold: 1, profit: -1 })).toBe(true);
        expect(isContractSettled({ is_expired: 1, profit: 0.1 })).toBe(true);
        expect(isContractSettled({ is_expired: 1 })).toBe(false);
        expect(isContractSettled(null)).toBe(false);
    });

    test('reads win / loss, profit and exit time', () => {
        expect(settleReal({ status: 'won', profit: 0.09, exit_tick_time: 1765800005 })).toEqual({ won: true, profit: 0.09, exitMs: 1765800005000 });
        expect(settleReal({ status: 'lost', profit: -1, exit_spot_time: 1765800006 })).toEqual({ won: false, profit: -1, exitMs: 1765800006000 });
        expect(settleReal({ is_sold: 1, profit: 0.2 }).won).toBe(true);
        expect(settleReal({ is_sold: 1, profit: -1 }).won).toBe(false);
        expect(settleReal({ status: 'lost', profit: 0 }).won).toBe(false);
    });

    test('take profit and stop loss', () => {
        expect(limitReached(5, 10, 20)).toBeNull();
        expect(limitReached(10, 10, 20)).toBe('take-profit');
        expect(limitReached(-20, 10, 20)).toBe('stop-loss');
        expect(limitReached(-500, null, null)).toBeNull();
    });
});

describe('Bot 93 real-trade mirror: ledger', () => {
    test('counts real runs, wins, losses and profit', () => {
        const ledger = createRealLedger();
        ledger.recordReal('a', { won: true, profit: 0.09, exitMs: 2000 });
        ledger.recordReal('b', { won: false, profit: -1, exitMs: 4000 });
        ledger.recordReal('c', { won: true, profit: 0.09, exitMs: 6000 });
        expect(ledger.summary()).toMatchObject({ runs: 3, wins: 2, losses: 1, profit: -0.82, compared: 0 });
    });

    test('pairs each real run with its shadow twin whichever settles first', () => {
        const ledger = createRealLedger();
        ledger.recordShadow('a', { won: true, exitMs: 2000 });
        ledger.recordReal('a', { won: true, profit: 0.09, exitMs: 2000 });
        ledger.recordReal('b', { won: false, profit: -1, exitMs: 4000 });
        ledger.recordShadow('b', { won: false, exitMs: 4000 });
        expect(ledger.summary()).toMatchObject({ compared: 2, sameResult: 2, differentResult: 0, differentTick: 0 });
    });

    test('flags a different outcome and a different exit tick', () => {
        const ledger = createRealLedger();
        // real contract finished one tick later than its shadow twin and ended differently
        ledger.recordShadow('a', { won: true, exitMs: 2000 });
        ledger.recordReal('a', { won: false, profit: -1, exitMs: 3000 });
        // same exit tick, same outcome
        ledger.recordShadow('b', { won: true, exitMs: 5000 });
        ledger.recordReal('b', { won: true, profit: 0.09, exitMs: 5000 });
        // a shadow with no real twin is ignored
        ledger.recordShadow('c', { won: false, exitMs: 7000 });
        expect(ledger.summary()).toMatchObject({ runs: 2, compared: 2, sameResult: 1, differentResult: 1, differentTick: 1 });
    });
});
