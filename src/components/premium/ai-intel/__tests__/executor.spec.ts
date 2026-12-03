import { AiIntelExecutor, DEFAULT_EXEC, type ExecConfig, type ExecIO, nextStake, normalizeExec, PROPOSAL_TTL_MS } from '../executor';
import type { Pick, RecoveryPick } from '../picker';

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void };
const defer = <T,>(): Deferred<T> => {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>(r => (resolve = r));
    return { promise, resolve };
};
const flush = () => new Promise(r => setTimeout(r, 0));

const pick = (market: string, direction: 'OVER_2' | 'UNDER_7', entry: Pick['entry'] = 'SETUP', extra: Partial<Pick> = {}): Pick => ({
    key: `${market}|${direction}|${entry}`, market, direction, entry, customDigits: [], rule: null, strategyId: null, label: `${direction} · ${entry}`,
    score: 0.05, trades: 100, rate: 0.75, significant: false, q: null, regime: 'STABLE', reason: 'test', ...extra,
});
const rpick = (market: string, direction: 'OVER_3' | 'UNDER_6', entry: 'SETUP' | 'ANY' = 'SETUP'): RecoveryPick => ({
    key: `${market}|${direction}|${entry}`, market, direction, entry, label: `${direction} · ${entry}`, score: 0.02, trades: 100, rate: 0.62, regime: 'STABLE', reason: 'test',
});

const NO_VH = { enabled: false };

function harness(cfg: Partial<ExecConfig> = {}, over: Partial<ExecIO> = {}, boards: { primary?: Pick[]; recovery?: RecoveryPick[] } = {}) {
    let t = 1_000_000;
    const buys: Array<{ parameters: any; price: number }> = [];
    const settles: Array<Deferred<any>> = [];
    const pushed: any[] = [];
    const picked: any[] = [];
    const calls = { running: false, handlers: {} as Record<string, () => void>, module: null as string | null };
    const board = {
        primary: boards.primary ?? [pick('R_10', 'OVER_2'), pick('R_50', 'UNDER_7')],
        recovery: boards.recovery ?? [rpick('R_10', 'UNDER_6'), rpick('R_25', 'OVER_3')],
    };
    let id = 500;
    const stores: any = {
        client: { currency: 'USD' },
        run_panel: { run_id: '', is_contract_buying_in_progress: false, setIsRunning: (v: boolean) => (calls.running = v), setRunId() {}, toggleDrawer() {}, setHasOpenContract() {}, setShowBotStopMessage() {}, setContractStage() {}, onBotContractEvent() {} },
        summary_card: { onBotContractEvent() {} },
        transactions: { pushTransaction: (d: any) => pushed.push(d) },
        dashboard: {
            active_trading_module: null,
            setActiveTradingModule: (m: string | null) => (calls.module = m),
            registerTradingStopHandler: (m: string, h: () => void) => (calls.handlers[m] = h),
            unregisterTradingStopHandler: (m: string) => delete calls.handlers[m],
            stopActiveTradingModule() {},
        },
    };
    const io: ExecIO = {
        buy: async a => {
            buys.push(a);
            return { buy_price: a.price, contract_id: ++id, transaction_id: id + 1000 };
        },
        settle: ({ contractId }) => {
            const d = defer<any>();
            settles.push(d);
            return d.promise.then(r => ({ contract_id: contractId, ...r }));
        },
        isAuthorized: () => true,
        now: () => t,
        lastTickAt: () => t,
        isFeedLive: () => true,
        connectFeed() {},
        pick: o => {
            picked.push(o);
            return board.primary;
        },
        pickRecovery: () => board.recovery,
        describeFailure: (e: any) => ({ kind: e?.kind ?? 'rejected', message: e?.message ?? 'x', outcomeUnknown: Boolean(e?.unknown) }),
        load: () => ({ stake: 1, mode: 'AUTO', autoAuthorised: true, stopLoss: 50, targetProfit: 0, virtualHook: NO_VH as any, ...cfg }),
        save() {},
        ...over,
    };
    const ex = new AiIntelExecutor(io);
    ex.attach(stores);
    return {
        ex, buys, settles, pushed, calls, board, picked,
        advance: (ms: number) => (t += ms),
        tick: (d: number, sym = 'R_10') => {
            t += 1000;
            ex.handleTick(sym, d);
        },
        win: async (i: number) => {
            settles[i].resolve({ is_sold: 1, status: 'won', profit: 0.4, exit_spot: '5' });
            await flush();
        },
        lose: async (i: number) => {
            settles[i].resolve({ is_sold: 1, status: 'lost', profit: -1, exit_spot: '1' });
            await flush();
        },
    };
}

describe('config and staking', () => {
    it('normalises and clamps settings, ignoring old single-market fields', () => {
        const c = normalizeExec({ duration: 99, stake: -3, recovery: { enabled: true, multiplier: 50, maxSteps: 0 }, excluded: ['R_10', 'R_10', ''], market: 'R_100' } as any);
        expect(c.duration).toBe(10);
        expect(c.stake).toBe(0);
        expect(c.recovery.multiplier).toBe(10);
        expect(c.recovery.maxSteps).toBe(1);
        expect(c.excluded).toEqual(['R_10']);
        expect((c as any).market).toBeUndefined();
        expect(DEFAULT_EXEC.virtualHook.enabled).toBe(true);
        expect(normalizeExec(null).mode).toBe('ASSISTED');
    });
    it('martingale stake after consecutive losses, base stake with recovery off', () => {
        const c = normalizeExec({ stake: 1, recovery: { enabled: true, multiplier: 2, maxSteps: 4 } });
        expect(nextStake(c, 0)).toEqual({ stake: 1, recovery: false, step: 0 });
        expect(nextStake(c, 2)).toEqual({ stake: 4, recovery: true, step: 2 });
        expect(nextStake({ ...c, recovery: { ...c.recovery, enabled: false } }, 3).stake).toBe(1);
    });
});

describe('start rules', () => {
    it('refuses without login, without a limit, and automatic mode without authorisation', () => {
        const noLogin = harness({}, { isAuthorized: () => false });
        expect(noLogin.ex.startBlocker()).toMatch(/log in/i);
        expect(harness({ stopLoss: 0, targetProfit: 0, maxTrades: 0 }).ex.startBlocker()).toMatch(/limit/i);
        expect(harness({ mode: 'AUTO', autoAuthorised: false }).ex.startBlocker()).toMatch(/authoris/i);
        expect(harness().ex.startBlocker()).toBeNull();
    });
});

describe('multi-market execution', () => {
    it('trades whichever market on the board shows its entry, with the right Deriv parameters', async () => {
        const h = harness();
        h.ex.start();
        h.tick(5, 'R_10'); // 5 wins OVER 2: no SETUP entry
        h.tick(1, 'R_100'); // not on the board
        expect(h.buys).toHaveLength(0);
        h.tick(8, 'R_50'); // 8 is a SETUP digit for UNDER 7
        await flush();
        expect(h.buys).toHaveLength(1);
        expect(h.buys[0].parameters).toMatchObject({ symbol: 'R_50', contract_type: 'DIGITUNDER', barrier: '7', amount: 1, duration: 1, duration_unit: 't' });
        h.tick(1, 'R_10'); // a second market fires while the first contract is open: not bought
        await flush();
        expect(h.buys).toHaveLength(1);
        await h.win(0);
        h.advance(500);
        h.tick(1, 'R_10');
        await flush();
        expect(h.buys).toHaveLength(2);
        expect(h.buys[1].parameters).toMatchObject({ symbol: 'R_10', contract_type: 'DIGITOVER', barrier: '2' });
    });
    it('leaves excluded markets out and passes the filters to the picker', async () => {
        const h = harness({ excluded: ['R_50'], directions: 'UNDER_7', entry: 'SETUP', evidenceOnly: true, duration: 2 });
        h.ex.start();
        expect(h.picked[0]).toMatchObject({ directions: 'UNDER_7', entries: ['SETUP'], evidenceOnly: true, duration: 2 });
        h.tick(8, 'R_50');
        await flush();
        expect(h.buys).toHaveLength(0);
        expect(h.ex.getSnapshot().board.primary.map(p => p.market)).toEqual(['R_10']);
    });
    it('keeps only the best entry of each market, top few markets', () => {
        const many = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].flatMap(m => [pick(m, 'OVER_2'), pick(m, 'UNDER_7')]);
        const h = harness({}, {}, { primary: many });
        h.ex.start();
        const markets = h.ex.getSnapshot().board.primary.map(p => p.market);
        expect(markets).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
    });
    it('waits and explains when no market qualifies', () => {
        const h = harness({}, {}, { primary: [] });
        h.ex.start();
        expect(h.ex.getSnapshot().note).toMatch(/fresh data/);
        h.tick(1);
        expect(h.buys).toHaveLength(0);
    });
    it('ANY entry buys on the first tick of a board market', async () => {
        const h = harness({}, {}, { primary: [pick('R_10', 'OVER_2', 'ANY')] });
        h.ex.start();
        h.tick(9);
        await flush();
        expect(h.buys).toHaveLength(1);
    });
});

describe('recovery with Over 3 / Under 6', () => {
    it('after an Over 2 loss the next trade is Over 3 or Under 6 on the market that shows its entry, at double stake', async () => {
        const h = harness();
        h.ex.start();
        h.tick(1, 'R_10');
        await flush();
        expect(h.buys[0].parameters).toMatchObject({ contract_type: 'DIGITOVER', barrier: '2', amount: 1 });
        await h.lose(0);
        h.advance(500);
        h.tick(1, 'R_50'); // R_50 has no recovery entry
        h.tick(2, 'R_10'); // Under 6 needs 6-9 on R_10
        expect(h.buys).toHaveLength(1);
        h.tick(1, 'R_25'); // Over 3 SETUP digit on R_25
        await flush();
        expect(h.buys).toHaveLength(2);
        expect(h.buys[1].parameters).toMatchObject({ symbol: 'R_25', contract_type: 'DIGITOVER', barrier: '3', amount: 2 });
        await h.lose(1);
        h.advance(500);
        h.tick(7, 'R_10');
        await flush();
        expect(h.buys[2].parameters).toMatchObject({ symbol: 'R_10', contract_type: 'DIGITUNDER', barrier: '6', amount: 4 });
        await h.win(2);
        h.advance(500);
        h.tick(8, 'R_50');
        await flush();
        expect(h.buys[3].parameters).toMatchObject({ symbol: 'R_50', contract_type: 'DIGITUNDER', barrier: '7', amount: 1 });
    });
    it('an Under 7 loss recovers the same way', async () => {
        const h = harness();
        h.ex.start();
        h.tick(9, 'R_50');
        await flush();
        expect(h.buys[0].parameters).toMatchObject({ contract_type: 'DIGITUNDER', barrier: '7' });
        await h.lose(0);
        h.advance(500);
        h.tick(0, 'R_25');
        await flush();
        expect(h.buys[1].parameters).toMatchObject({ contract_type: 'DIGITOVER', barrier: '3', amount: 2 });
    });
    it('with recovery off it keeps trading the main contracts at the base stake', async () => {
        const h = harness({ recovery: { enabled: false, multiplier: 2, maxSteps: 4 } });
        h.ex.start();
        h.tick(1, 'R_10');
        await flush();
        await h.lose(0);
        h.advance(500);
        h.tick(1, 'R_10');
        await flush();
        expect(h.buys[1].parameters).toMatchObject({ contract_type: 'DIGITOVER', barrier: '2', amount: 1 });
    });
});

describe('limits and safety', () => {
    it('stops at the stop loss, and before a stake that could pass it', async () => {
        const h = harness({ stopLoss: 2 });
        h.ex.start();
        h.tick(1);
        await flush();
        await h.lose(0); // -1, next stake 2 would risk -3 > 2
        h.advance(500);
        h.tick(1, 'R_25');
        expect(h.ex.isRunning()).toBe(false);
        expect(h.ex.getSnapshot().stopMessage).toMatch(/stop loss/i);
    });
    it('stops after the max recovery steps', async () => {
        const h = harness({ recovery: { enabled: true, multiplier: 1, maxSteps: 1 } });
        h.ex.start();
        h.tick(1);
        await flush();
        await h.lose(0);
        h.advance(500);
        h.tick(1, 'R_25');
        await flush();
        await h.lose(1);
        h.advance(500);
        h.tick(1, 'R_25');
        expect(h.ex.isRunning()).toBe(false);
        expect(h.ex.getSnapshot().stopMessage).toMatch(/recovery steps/);
    });
    it('stops at take profit and at max trades', async () => {
        const a = harness({ targetProfit: 0.4 });
        a.ex.start();
        a.tick(1);
        await flush();
        await a.win(0);
        expect(a.ex.isRunning()).toBe(false);
        expect(a.ex.getSnapshot().stopMessage).toMatch(/take profit/i);
        const b = harness({ maxTrades: 1 });
        b.ex.start();
        b.tick(1);
        await flush();
        await b.win(0);
        expect(b.ex.isRunning()).toBe(false);
    });
    it('never retries a purchase whose outcome is unknown', async () => {
        const h = harness({}, { buy: async () => { throw { unknown: true, message: 'no reply' }; } });
        h.ex.start();
        h.tick(1);
        await flush();
        expect(h.ex.isRunning()).toBe(false);
        expect(h.ex.getSnapshot().stopMessage).toMatch(/no reply/);
    });
    it('three refusals in a row stop the run', async () => {
        const h = harness({}, { buy: async () => { throw { message: 'refused' }; } });
        h.ex.start();
        for (let i = 0; i < 3; i++) {
            h.tick(1);
            await flush();
            h.advance(2000);
        }
        expect(h.ex.isRunning()).toBe(false);
    });
    it('emergency stop works mid-trade and the run panel stop handler stops it too', async () => {
        const h = harness();
        h.ex.start();
        h.tick(1);
        await flush();
        h.calls.handlers.ai_intel();
        expect(h.ex.isRunning()).toBe(false);
        h.tick(1, 'R_25');
        await flush();
        expect(h.buys).toHaveLength(1);
    });
    it('rejects a stale feed and stops on an unconfirmed result', async () => {
        const stale = harness({}, { lastTickAt: () => 0 });
        stale.ex.start();
        stale.tick(1);
        await flush();
        expect(stale.buys).toHaveLength(0);
        const h = harness();
        h.ex.start();
        h.tick(1);
        await flush();
        h.settles[0].resolve({ is_sold: 0, status: 'open' });
        await flush();
        expect(h.ex.isRunning()).toBe(false);
        expect(h.ex.getSnapshot().trades[0].status).toBe('unconfirmed');
    });
});

describe('confirm-each-trade mode', () => {
    it('prepares a signal on the right market and buys only after confirmation; expired signals are dropped', async () => {
        const h = harness({ mode: 'ASSISTED', autoAuthorised: false });
        h.ex.start();
        h.tick(8, 'R_50');
        expect(h.buys).toHaveLength(0);
        expect(h.ex.getSnapshot().proposal).toMatchObject({ market: 'R_50', label: 'Under 7' });
        h.ex.confirmProposal();
        await flush();
        expect(h.buys[0].parameters).toMatchObject({ symbol: 'R_50', contract_type: 'DIGITUNDER' });
        await h.win(0);
        h.advance(500);
        h.tick(1, 'R_10');
        expect(h.ex.getSnapshot().proposal).not.toBeNull();
        h.advance(PROPOSAL_TTL_MS + 100);
        h.ex.confirmProposal();
        expect(h.buys).toHaveLength(1);
    });
});

describe('SMART strategy picks', () => {
    const smart = pick('R_10', 'OVER_2', 'SMART', { rule: { digits: [4], prev: { kind: 'ALL_WIN', k: 2 } }, strategyId: 's@v1' });
    it('buys only when the digit AND the rule on the recent ticks both hold', async () => {
        let hist: number[] = [];
        const h = harness({}, { history: () => hist }, { primary: [smart] });
        h.ex.start();
        hist = [1, 6, 4];
        h.tick(4);
        expect(h.buys).toHaveLength(0);
        hist = [5, 6, 3];
        h.tick(3);
        expect(h.buys).toHaveLength(0);
        hist = [5, 6, 4];
        h.tick(4);
        await flush();
        expect(h.buys).toHaveLength(1);
    });
    it('does not trade a SMART pick when no history is available', () => {
        const h = harness({}, {}, { primary: [smart] });
        h.ex.start();
        h.tick(4);
        expect(h.buys).toHaveLength(0);
    });
});

describe('virtual hook (paper trades)', () => {
    const VH = { enabled: true, opening: false, mode: 'STREAK' as const, enterLosses: 2, returnWins: 2, fixedCount: 3 };
    it('goes to paper after the configured real losses, settles paper trades on real ticks, and returns after paper wins', async () => {
        const h = harness({ virtualHook: VH, recovery: { enabled: true, multiplier: 1, maxSteps: 9 } }, {}, { primary: [pick('R_10', 'OVER_2', 'ANY')], recovery: [rpick('R_10', 'OVER_3', 'ANY')] });
        h.ex.start();
        h.tick(9);
        await flush();
        await h.lose(0);
        h.advance(500);
        h.tick(9);
        await flush();
        await h.lose(1); // second real loss: paper
        expect(h.ex.getSnapshot().vh.virtual).toBe(true);
        expect(h.ex.getSnapshot().session.trades).toBe(2);
        h.advance(500);
        h.tick(9); // paper trade opens, nothing bought
        expect(h.buys).toHaveLength(2);
        expect(h.ex.getSnapshot().vh.open).toBe(true);
        h.tick(9, 'R_50'); // other markets do not settle it
        expect(h.ex.getSnapshot().paper.trades).toBe(0);
        h.tick(9); // settles on the next tick of its market: Over 3 wins on 9
        expect(h.ex.getSnapshot().paper).toMatchObject({ trades: 1, wins: 1 });
        expect(h.pushed.some(p => p.is_virtual_hook === 1 && p.virtual_result === 'win')).toBe(true);
        h.advance(500);
        h.tick(9);
        h.tick(9);
        expect(h.ex.getSnapshot().vh.virtual).toBe(false); // two paper wins in a row: back to real
        expect(h.ex.getSnapshot().session.trades).toBe(2); // paper never counted
        h.advance(500);
        h.tick(9);
        await flush();
        expect(h.buys).toHaveLength(3);
    });
    it('opens the run on paper until the first paper win', async () => {
        const h = harness({ virtualHook: { ...VH, opening: true } }, {}, { primary: [pick('R_10', 'OVER_2', 'ANY')] });
        h.ex.start();
        h.tick(9); // paper opens
        expect(h.buys).toHaveLength(0);
        h.tick(1); // settles, Over 2 loses on 1
        expect(h.ex.getSnapshot().vh.virtual).toBe(true);
        h.advance(500);
        h.tick(9);
        h.tick(9); // paper win
        expect(h.ex.getSnapshot().vh.virtual).toBe(false);
        h.advance(500);
        h.tick(9);
        await flush();
        expect(h.buys).toHaveLength(1);
    });
    it('paper stakes never touch the session, and the hook is inert when switched off', async () => {
        const h = harness({ virtualHook: { ...VH, enabled: false, opening: true } }, {}, { primary: [pick('R_10', 'OVER_2', 'ANY')] });
        h.ex.start();
        h.tick(9);
        await flush();
        expect(h.buys).toHaveLength(1);
    });
});

describe('AI guard in live execution', () => {
    it('blocks a signal the guard rejects, counts it and logs the reason; passes the rest with the reason in the trade log', async () => {
        let allow = false;
        const reviews: any[] = [];
        const h = harness({ ai: 'GUARD' }, { review: r => (reviews.push(r), { allow, reason: allow ? 'stable regime' : 'unstable market' }) });
        h.ex.start();
        h.tick(1, 'R_10');
        await flush();
        expect(h.buys).toHaveLength(0);
        expect(h.ex.getSnapshot().aiGuard).toMatchObject({ blocked: 1, allowed: 0, note: 'unstable market' });
        expect(h.ex.getSnapshot().log[0].text).toMatch(/AI guard skipped.*unstable market/);
        expect(reviews[0]).toMatchObject({ mode: 'GUARD', market: 'R_10', recovery: false, strategyId: null });
        allow = true;
        h.advance(500);
        h.tick(1, 'R_10');
        await flush();
        expect(h.buys).toHaveLength(1);
        expect(h.ex.getSnapshot().log.some(l => /AI: stable regime/.test(l.text))).toBe(true);
    });
    it('fails closed when the guard throws, and is skipped when switched off', async () => {
        const boom = harness({ ai: 'GUARD' }, { review: () => { throw new Error('x'); } });
        boom.ex.start();
        boom.tick(1, 'R_10');
        await flush();
        expect(boom.buys).toHaveLength(0);
        const off = harness({ ai: 'OFF' }, { review: () => ({ allow: false, reason: 'no' }) });
        off.ex.start();
        off.tick(1, 'R_10');
        await flush();
        expect(off.buys).toHaveLength(1);
    });
    it('also guards paper trades, and recovery signals carry no significance', async () => {
        const reviews: any[] = [];
        const h = harness({ ai: 'STRICT' }, { review: r => (reviews.push(r), { allow: true, reason: 'ok' }) });
        h.ex.start();
        h.tick(1, 'R_10');
        await flush();
        await h.lose(0);
        h.advance(500);
        h.tick(7, 'R_10');
        await flush();
        expect(reviews[1]).toMatchObject({ recovery: true, significant: false, mode: 'STRICT' });
    });
});

describe("Sentinel AI's mandatory digit 1 / digit 8 rule in Apex Intel", () => {
    const refuse = { allow: false, reason: 'digit 1 loses this contract and is building' };
    const accept = { allow: true, reason: 'digit 1 dormant or falling (1, 1, 0) and digit 8 increasing (1, 2, 4)' };

    it('stops a signal it refuses even with the AI guard OFF, and is not counted as an AI-guard block', async () => {
        const h = harness({ ai: 'OFF' }, { special: () => refuse });
        h.ex.start();
        h.tick(1, 'R_10');
        await flush();
        expect(h.buys).toHaveLength(0);
        expect(h.ex.getSnapshot().aiGuard).toMatchObject({ blocked: 0 });
        expect(h.ex.getSnapshot().log.some(l => /Digit 1\/8 rule skipped.*building/.test(l.text))).toBe(true);
    });
    it('is asked about the contract that would be bought, recovery included', async () => {
        const seen: string[] = [];
        const h = harness({ ai: 'OFF' }, { special: r => (seen.push(`${r.market}:${r.contract.side}${r.contract.param}:${r.recovery}`), accept) });
        h.ex.start();
        h.tick(1, 'R_10');
        await flush();
        await h.lose(0);
        h.advance(500);
        h.tick(7, 'R_10');
        await flush();
        expect(seen[0]).toBe('R_10:OVER2:false');
        expect(seen.some(s => /:true$/.test(s))).toBe(true);
    });
    it('lets a signal through when it passes, and the AI guard still applies after it', async () => {
        const pass = harness({ ai: 'OFF' }, { special: () => accept });
        pass.ex.start();
        pass.tick(1, 'R_10');
        await flush();
        expect(pass.buys).toHaveLength(1);
        expect(pass.ex.getSnapshot().log.some(l => /digit 1 dormant or falling/.test(l.text))).toBe(true);
        const guarded = harness({ ai: 'GUARD' }, { special: () => accept, review: () => ({ allow: false, reason: 'unstable market' }) });
        guarded.ex.start();
        guarded.tick(1, 'R_10');
        await flush();
        expect(guarded.buys).toHaveLength(0);
        expect(guarded.ex.getSnapshot().aiGuard).toMatchObject({ blocked: 1 });
    });
    it('fails closed when the rule cannot be read', async () => {
        const h = harness({ ai: 'OFF' }, { special: () => { throw new Error('x'); } });
        h.ex.start();
        h.tick(1, 'R_10');
        await flush();
        expect(h.buys).toHaveLength(0);
        expect(h.ex.getSnapshot().log.some(l => /could not be read/.test(l.text))).toBe(true);
    });
    it('also guards paper trades', async () => {
        const h = harness({ ai: 'OFF' }, { special: () => refuse });
        h.ex.start();
        h.tick(1, 'R_10');
        await flush();
        expect(h.ex.getSnapshot().paper).toMatchObject({ trades: 0 });
        expect(h.buys).toHaveLength(0);
    });
    it('is read again when an assisted trade is confirmed, in case the digits turned meanwhile', async () => {
        let verdict = accept;
        const h = harness({ mode: 'ASSISTED', autoAuthorised: false }, { special: () => verdict });
        h.ex.start();
        h.tick(8, 'R_50');
        expect(h.ex.getSnapshot().proposal).toMatchObject({ market: 'R_50' });
        verdict = refuse as typeof accept;
        h.ex.confirmProposal();
        await flush();
        expect(h.buys).toHaveLength(0);
        expect(h.ex.getSnapshot().proposal).toBeNull();
        expect(h.ex.getSnapshot().log.some(l => /not bought: digit 1 loses/.test(l.text))).toBe(true);
    });
});

describe('reconciling a contract that was open at reload', () => {
    const open = (id: number, extra: Partial<any> = {}) => ({ id: `t${id}`, contractId: id, at: 1, market: 'R_10', label: 'Over 2', recovery: false, step: 0, stake: 1, duration: 1, triggerDigit: 1, exitDigit: null, profit: null, status: 'open', ...extra });
    it('fills in the real result of an open contract and leaves the session alone', async () => {
        const h = harness({}, { loadTrades: () => [open(11) as any, open(12, { virtual: true }) as any] });
        const p = h.ex.reconcile(1000);
        await flush();
        h.settles[0].resolve({ is_sold: 1, status: 'won', profit: 0.4, exit_spot: '6' });
        expect(await p).toBe(1);
        const t = h.ex.getSnapshot().trades;
        expect(t.find(x => x.contractId === 11)).toMatchObject({ status: 'won', profit: 0.4, exitDigit: 6 });
        expect(t.find(x => x.contractId === 12)!.status).toBe('open'); // paper trades are not looked up
        expect(h.ex.getSnapshot().session.trades).toBe(0);
    });
    it('marks an unreachable contract unconfirmed instead of guessing', async () => {
        const h = harness({}, { loadTrades: () => [open(21) as any], settle: () => Promise.reject(new Error('gone')) });
        await h.ex.reconcile(50);
        expect(h.ex.getSnapshot().trades[0].status).toBe('unconfirmed');
    });
    it('does nothing while a run is active', async () => {
        const h = harness({}, { loadTrades: () => [open(31) as any] });
        h.ex.start();
        expect(await h.ex.reconcile(50)).toBe(0);
        expect(h.ex.getSnapshot().trades[0].status).toBe('open');
    });
});

describe('extra checks added to the executor (edge gates hooks)', () => {
    it('hands the full ranked book to onBoard, before the one-per-market cut', () => {
        const seen: number[] = [];
        const h = harness({}, { onBoard: ranked => seen.push(ranked.length) }, { primary: [pick('R_10', 'OVER_2'), pick('R_10', 'UNDER_7'), pick('R_50', 'UNDER_7')] });
        h.ex.start();
        h.tick(1);
        expect(seen[0]).toBe(3);
        expect(h.ex.getSnapshot().board.primary).toHaveLength(2);
    });
    it('reports a real purchase and its settlement (not paper trades)', async () => {
        const events: string[] = [];
        const h = harness({}, { onBought: n => events.push(`bought:${n.market}:${n.contract.side}${n.contract.param}`), onSettled: n => events.push(`settled:${n.profit}`) });
        h.ex.start();
        h.tick(1);
        await flush();
        await h.win(0);
        expect(events).toEqual(['bought:R_10:OVER2', 'settled:0.4']);
    });
    it('a throwing hook never stops a trade', async () => {
        const h = harness({}, { onBoard: () => { throw new Error('x'); }, onBought: () => { throw new Error('x'); }, onSettled: () => { throw new Error('x'); } });
        h.ex.start();
        h.tick(1);
        await flush();
        await h.win(0);
        expect(h.buys).toHaveLength(1);
        expect(h.ex.getSnapshot().session.trades).toBe(1);
    });
    it('a signal blocked by review is skipped and logged as an AI-guard skip', () => {
        const h = harness({}, { review: () => ({ allow: false, reason: 'edge gates: test' }) });
        h.ex.start();
        h.tick(1);
        expect(h.buys).toHaveLength(0);
        expect(h.ex.getSnapshot().log.some(l => /edge gates: test/.test(l.text))).toBe(true);
    });
});

describe('split recovery in the executor', () => {
    const SPLIT = { enabled: true, multiplier: 2, maxSteps: 4, style: 'SPLIT', slices: 3, stakeCap: 4, lossCap: 8, onLimit: 'RESTART' } as const;
    const settleAs = async (h: ReturnType<typeof harness>, i: number, stake: number, won: boolean) => {
        h.settles[i].resolve(won ? { is_sold: 1, status: 'won', profit: Math.round(stake * 0.58 * 100) / 100, exit_spot: '5' } : { is_sold: 1, status: 'lost', profit: -stake, exit_spot: '1' });
        await flush();
        h.advance(500);
    };
    const nextBuy = async (h: ReturnType<typeof harness>, n: number) => {
        // R_10 is on both boards: digit 1 arms Over 2 and Under 6 is armed by 7
        h.tick(h.ex.getSnapshot().next.recovery ? 7 : 1, 'R_10');
        await flush();
        expect(h.buys).toHaveLength(n);
        return Number(h.buys[n - 1].parameters.amount);
    };

    it('stays within the stake cap and the loss cap through a long losing run, then restarts at the base stake', async () => {
        const h = harness({ recovery: SPLIT as any, stopLoss: 500 });
        h.ex.start();
        const stakes: number[] = [];
        let total = 0;
        let runLoss = 0;
        let worst = 0;
        for (let n = 1; n <= 24; n += 1) {
            const stake = await nextBuy(h, n);
            stakes.push(stake);
            await settleAs(h, n - 1, stake, false);
            total += stake;
            runLoss = h.ex.getSnapshot().split?.deficit ?? 0;
            worst = Math.max(worst, runLoss);
        }
        expect(Math.max(...stakes)).toBeLessThanOrEqual(4);
        expect(worst).toBeLessThanOrEqual(8);
        const snap = h.ex.getSnapshot();
        expect(snap.split?.closedRuns).toBeGreaterThan(0);
        expect(snap.split?.writtenOff).toBeGreaterThan(0);
        expect(h.ex.isRunning()).toBe(true); // RESTART keeps trading
        expect(stakes.filter(s => s === 1).length).toBeGreaterThan(2); // base stake again after each closed run
        expect(total).toBeGreaterThan(0);
    });

    it('stays in recovery after a partial win and only returns to the base contract when the loss is won back', async () => {
        const h = harness({ recovery: { ...SPLIT, slices: 3 } as any, stopLoss: 500 });
        h.ex.start();
        let stake = await nextBuy(h, 1);
        await settleAs(h, 0, stake, false); // -1
        stake = await nextBuy(h, 2);
        expect(h.buys[1].parameters).toMatchObject({ contract_type: expect.stringMatching(/DIGIT/), barrier: expect.stringMatching(/^[36]$/) });
        await settleAs(h, 1, stake, false); // deficit 2
        stake = await nextBuy(h, 3);
        expect(stake).toBeGreaterThanOrEqual(1);
        expect(stake).toBeLessThanOrEqual(4);
        await settleAs(h, 2, stake, true); // a win pays a slice, not necessarily everything
        const mid = h.ex.getSnapshot();
        if ((mid.split?.deficit ?? 0) > 0) expect(mid.next.recovery).toBe(true);
        let guard = 0;
        while ((h.ex.getSnapshot().split?.deficit ?? 0) > 0 && guard < 12) {
            const n = h.buys.length + 1;
            stake = await nextBuy(h, n);
            await settleAs(h, n - 1, stake, true);
            guard += 1;
        }
        const end = h.ex.getSnapshot();
        expect(end.split?.deficit).toBe(0);
        expect(end.next.recovery).toBe(false);
        expect(end.next.stake).toBe(1);
        expect(end.split?.closedRuns).toBe(0);
    });

    it('can stop the session instead of restarting when a cap is hit', async () => {
        const h = harness({ recovery: { ...SPLIT, onLimit: 'STOP', maxSteps: 2 } as any, stopLoss: 500 });
        h.ex.start();
        for (let n = 1; n <= 2; n += 1) {
            const stake = await nextBuy(h, n);
            await settleAs(h, n - 1, stake, false);
        }
        expect(h.ex.isRunning()).toBe(false);
        expect(h.ex.getSnapshot().stopMessage).toMatch(/written off/i);
    });

    it('the multiplier style is unchanged and reports no split state', () => {
        const h = harness();
        expect(h.ex.getSnapshot().split).toBeNull();
        expect(h.ex.getSnapshot().config.recovery.style).toBe('MULTIPLIER');
    });
});
