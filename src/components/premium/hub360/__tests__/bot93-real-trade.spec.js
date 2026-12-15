import {
    buildBuyParameters,
    createRealLedger,
    createSplitMartingale,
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

describe('Bot 93 split martingale (same rules as the bot)', () => {
    const loss = stake => ({ won: false, profit: -stake, stake });
    const win = (stake, ratio = 0.58) => ({ won: true, profit: Math.round(stake * ratio * 100) / 100, stake });

    test('starts at the base stake in normal state', () => {
        const m = createSplitMartingale(1);
        expect(m.stake).toBe(1);
        expect(m.inRecovery).toBe(false);
    });

    test('a loss enters recovery and splits the loss over 3 wins using the payout ratio', () => {
        const m = createSplitMartingale(1);
        m.onResult(loss(1));
        expect(m.inRecovery).toBe(true);
        // 1 + (1 / 3) / 0.58 = 1.5747
        expect(m.stake).toBe(1.57);
        expect(m.snapshot()).toMatchObject({ accLoss: 1, lossLevel: 1, winsInRec: 0 });
    });

    test('recovery wins shrink the remaining loss and return to base when recovered', () => {
        const m = createSplitMartingale(1);
        m.onResult(loss(1));
        // one win at the first recovery stake wins back only part of the loss (0.91 of 1): still in recovery
        const part = m.onResult(win(1.57));
        expect(part.reset).toBeNull();
        expect(m.inRecovery).toBe(true);
        expect(m.snapshot()).toMatchObject({ accLoss: 0.09, winsInRec: 1 });
        // a win that covers the rest clears the loss: back to base stake and Under 7
        const done = m.onResult({ won: true, profit: 0.2, stake: 1.1 });
        expect(done.reset).toBe('recovered');
        expect(m.stake).toBe(1);
        expect(m.inRecovery).toBe(false);

        const n = createSplitMartingale(1);
        n.onResult(loss(1));
        n.onResult(loss(1.57));
        expect(n.snapshot().accLoss).toBe(2.57);
        const partial = n.onResult({ won: true, profit: 0.5, stake: 2.5 });
        expect(partial.reset).toBeNull();
        expect(n.inRecovery).toBe(true);
        expect(n.snapshot()).toMatchObject({ winsInRec: 1, lossLevel: 0 });
        // loss 2.07 over 2 parts left, learned ratio 0.5/2.5 = 0.2 -> 1 + 2.07 / 2 / 0.2
        expect(n.stake).toBe(6.18);
    });

    test('never above the cap and never below the base stake', () => {
        const m = createSplitMartingale(1, { maxLossLevel: 99, recStopMult: 9999 });
        for (let i = 0; i < 12; i += 1) m.onResult(loss(m.stake));
        expect(m.stake).toBe(15);
        const small = createSplitMartingale(2);
        small.onResult(win(2));
        expect(small.stake).toBe(2);
    });

    test('resets the loss after more than the max loss level', () => {
        const m = createSplitMartingale(1, { maxLossLevel: 2, recStopMult: 9999 });
        m.onResult(loss(1));
        m.onResult(loss(m.stake));
        const third = m.onResult(loss(m.stake));
        expect(third.reset).toBe('max-level');
        expect(m.stake).toBe(1);
        expect(m.snapshot().accLoss).toBe(0);
        expect(m.inRecovery).toBe(true); // Bot 93 keeps recovery until the next win
    });

    test('recovery stop when the loss reaches the stop multiple', () => {
        const m = createSplitMartingale(1, { recStopMult: 3, maxLossLevel: 99 });
        expect(m.onResult(loss(1)).stop).toBeNull();
        expect(m.onResult(loss(m.stake)).stop).toBeNull(); // 1 + 1.57 = 2.57
        expect(m.onResult(loss(m.stake)).stop).toBe('recovery-stop');
    });

    test('three losses in a row ask for the cooldown, then the count restarts', () => {
        const m = createSplitMartingale(1, { maxLossLevel: 99, recStopMult: 9999 });
        expect(m.onResult(loss(1)).cooldown).toBe(false);
        expect(m.onResult(loss(m.stake)).cooldown).toBe(false);
        expect(m.onResult(loss(m.stake)).cooldown).toBe(true);
        expect(m.onResult(loss(m.stake)).cooldown).toBe(false);
    });
});
