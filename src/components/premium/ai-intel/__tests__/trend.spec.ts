import type { Contract } from '@/components/premium/sixfold/bot';
import { mulberry32 } from '@/components/premium/sixfold/stats';
import { AiIntelExecutor, DEFAULT_EXEC, type ExecConfig, type ExecIO, normalizeExec } from '../executor';
import type { Pick, RecoveryPick } from '../picker';
import { OVER_3, UNDER_6 } from '../picker';
import { OVER_2, UNDER_7 } from '../sim';
import { applyTrend, normalizeTrend, readTrend, summariseTrend, TREND_BLOCK, TREND_MIN_TICKS, trendLine } from '../trend';

const flush = () => new Promise(r => setTimeout(r, 0));

/** Four blocks of 100 ticks where `shares[i]` ticks of block i are the winning digit `win` and the rest the losing digit `lose`. */
const blocksOf = (shares: number[], win: number, lose: number): number[] => shares.flatMap(s => [...Array<number>(s).fill(win), ...Array<number>(TREND_BLOCK - s).fill(lose)]);
const RISING = [55, 65, 75, 85];
const FALLING = [85, 75, 65, 55];

describe('readTrend', () => {
    it('needs 400 ticks, and reads only the newest 400', () => {
        expect(readTrend(blocksOf(RISING, 5, 0).slice(1), OVER_2)).toBeNull();
        expect(TREND_MIN_TICKS).toBe(400);
        const junk = Array<number>(250).fill(0);
        const plain = readTrend(blocksOf(RISING, 5, 0), OVER_2)!;
        const padded = readTrend([...junk, ...blocksOf(RISING, 5, 0)], OVER_2)!;
        expect(padded.blocks).toEqual(plain.blocks);
        expect(padded.slopePp).toBeCloseTo(plain.slopePp, 9);
    });

    it('calls a clear climb rising, and reports the block shares, slope and z', () => {
        const r = readTrend(blocksOf(RISING, 5, 0), OVER_2)!;
        expect(r.blocks).toEqual([0.55, 0.65, 0.75, 0.85]);
        expect(r.slopePp).toBeCloseTo(10, 6);
        expect(r.z).toBeCloseTo(0.1 / Math.sqrt((0.7 * 0.3) / 100 / 5), 6);
        expect(r.rising).toBe(true);
        expect(trendLine(r)).toBe('55→65→75→85%');
    });

    it('does not call a falling, flat or within-the-noise market rising', () => {
        expect(readTrend(blocksOf(FALLING, 5, 0), OVER_2)!.rising).toBe(false);
        expect(readTrend(blocksOf([70, 70, 70, 70], 5, 0), OVER_2)!.rising).toBe(false);
        // +1.3 points per block is only 0.6 standard errors of fair noise.
        const small = readTrend(blocksOf([68, 70, 71, 72], 5, 0), OVER_2)!;
        expect(small.slopePp).toBeGreaterThan(0);
        expect(small.z).toBeLessThan(1);
        expect(small.rising).toBe(false);
    });

    it('does not call a climb rising once the newest block has turned back below the earlier ones', () => {
        const turned = readTrend(blocksOf([60, 72, 84, 66], 5, 0), OVER_2)!;
        expect(turned.slopePp).toBeGreaterThan(0);
        expect(turned.z).toBeGreaterThanOrEqual(1); // the slope alone would pass...
        expect(turned.newestVsEarlierPp).toBeLessThan(0); // ...but it has already reversed
        expect(turned.rising).toBe(false);
    });

    it('reads each of the four contracts on its own winning digits', () => {
        // Under 7 wins on 0-6: digit 0 wins, digit 9 loses.
        expect(readTrend(blocksOf(RISING, 0, 9), UNDER_7)!.rising).toBe(true);
        expect(readTrend(blocksOf(FALLING, 0, 9), UNDER_7)!.rising).toBe(false);
        // Over 3 wins on 4-9 and Under 6 on 0-5: the same digits climb for one and fall for the other.
        const digits = blocksOf(RISING, 9, 0);
        expect(readTrend(digits, OVER_3)!.rising).toBe(true);
        expect(readTrend(digits, UNDER_6)!.rising).toBe(false);
        expect(readTrend(digits, UNDER_6)!.blocks).toEqual([0.45, 0.35, 0.25, 0.15]);
    });

    it('on fair random digits about one market in six looks like it is rising (a luck rate, not an edge)', () => {
        for (const [i, c] of ([OVER_2, UNDER_7, OVER_3, UNDER_6] as Contract[]).entries()) {
            const rnd = mulberry32(1000 + i);
            let rising = 0;
            const runs = 3000;
            for (let k = 0; k < runs; k += 1) if (readTrend(Array.from({ length: 400 }, () => Math.floor(rnd() * 10)), c)!.rising) rising += 1;
            expect(rising / runs).toBeGreaterThan(0.1);
            expect(rising / runs).toBeLessThan(0.22);
        }
    });
});

describe('applyTrend', () => {
    type Item = { market: string; id: string };
    const items: Item[] = [
        { market: 'FALL', id: 'a' },
        { market: 'RISE', id: 'b' },
        { market: 'NONE', id: 'c' },
        { market: 'RISE', id: 'd' },
    ];
    const series: Record<string, number[]> = { FALL: blocksOf(FALLING, 5, 0), RISE: blocksOf(RISING, 5, 0), NONE: [1, 2, 3] };
    const base = { contractOf: () => OVER_2, readOf: (m: string, c: Contract) => (series[m] ? readTrend(series[m], c) : null) };

    it('OFF returns the very same array and holds nothing back', () => {
        const out = applyTrend(items, { ...base, mode: 'OFF' });
        expect(out.items).toBe(items);
        expect(out.held).toEqual([]);
    });

    it('PREFER puts rising markets first, keeps each group in its order, and removes nothing', () => {
        const out = applyTrend(items, { ...base, mode: 'PREFER' });
        expect(out.items.map(i => i.id)).toEqual(['b', 'd', 'a', 'c']);
        expect(out.items).toHaveLength(items.length);
        expect(out.held).toEqual([]);
        out.items.forEach(i => expect(items.includes(i)).toBe(true)); // the same objects, none new
    });

    it('REQUIRE keeps only rising markets and says once, per market and contract, why each other one was held back', () => {
        const out = applyTrend(items, { ...base, mode: 'REQUIRE' });
        expect(out.items.map(i => i.id)).toEqual(['b', 'd']);
        expect(out.held.map(h => `${h.market}:${h.reason}`)).toEqual(['FALL:not-rising', 'NONE:no-read']);
        expect(out.held[0].text).toMatch(/Over 2 on FALL: win share 85→75→65→55% is not rising/);
        expect(out.held[1].text).toMatch(/needs 400 ticks/);
        expect(summariseTrend(out.held)).toBe('1 not rising, 1 without 400 ticks');
    });

    it('judges each item by its own contract', () => {
        const mixed = [
            { market: 'M', id: 'over' },
            { market: 'M', id: 'under' },
        ];
        const m: Record<string, number[]> = { M: blocksOf(RISING, 9, 0) };
        const out = applyTrend(mixed, { mode: 'REQUIRE', contractOf: i => (i.id === 'over' ? OVER_3 : UNDER_6), readOf: (mk, c) => readTrend(m[mk], c) });
        expect(out.items.map(i => i.id)).toEqual(['over']);
    });

    it('normalizeTrend turns anything unknown into OFF', () => {
        expect(normalizeTrend('PREFER')).toBe('PREFER');
        expect(normalizeTrend('REQUIRE')).toBe('REQUIRE');
        expect(normalizeTrend('x')).toBe('OFF');
        expect(normalizeTrend(undefined)).toBe('OFF');
    });
});

// ---- the executor ----

const pick = (market: string, direction: 'OVER_2' | 'UNDER_7'): Pick => ({
    key: `${market}|${direction}|SETUP`,
    market,
    direction,
    entry: 'SETUP',
    customDigits: [],
    rule: null,
    strategyId: null,
    label: `${direction} · SETUP`,
    score: 0.05,
    trades: 100,
    rate: 0.75,
    significant: false,
    q: null,
    regime: 'STABLE',
    reason: 'test',
});
const rpick = (market: string, direction: 'OVER_3' | 'UNDER_6'): RecoveryPick => ({
    key: `${market}|${direction}|SETUP`,
    market,
    direction,
    entry: 'SETUP',
    label: direction,
    score: 0.02,
    trades: 100,
    rate: 0.62,
    regime: 'STABLE',
    reason: 'test',
});

function harness(cfg: Partial<ExecConfig>, history: Record<string, number[]> | null, primary: Pick[], recovery: RecoveryPick[] = []) {
    let t = 1_000_000;
    const buys: Array<{ parameters: any; price: number }> = [];
    let id = 500;
    const calls = { history: 0, onBoard: [] as Array<{ primary: string[]; recovery: string[] }> };
    const stores: any = {
        client: { currency: 'USD' },
        run_panel: { run_id: '', is_contract_buying_in_progress: false, setIsRunning() {}, setRunId() {}, toggleDrawer() {}, setHasOpenContract() {}, setShowBotStopMessage() {}, setContractStage() {}, onBotContractEvent() {} },
        summary_card: { onBotContractEvent() {} },
        transactions: { pushTransaction() {} },
        dashboard: { active_trading_module: null, setActiveTradingModule() {}, registerTradingStopHandler() {}, unregisterTradingStopHandler() {}, stopActiveTradingModule() {} },
    };
    const io: ExecIO = {
        buy: async a => {
            buys.push(a);
            return { buy_price: a.price, contract_id: ++id, transaction_id: id + 1000 };
        },
        settle: ({ contractId }) => new Promise(res => setTimeout(() => res({ contract_id: contractId, is_sold: 1, status: 'won', profit: 0.4, exit_spot: '5' }), 0)),
        isAuthorized: () => true,
        now: () => t,
        lastTickAt: () => t,
        isFeedLive: () => true,
        connectFeed() {},
        pick: () => primary,
        pickRecovery: () => recovery,
        onBoard: (p, r) => calls.onBoard.push({ primary: p.map(x => `${x.market}|${x.direction}`), recovery: r.map(x => `${x.market}|${x.direction}`) }),
        ...(history
            ? {
                  history: (s: string) => {
                      calls.history += 1;
                      return history[s] ?? [];
                  },
              }
            : {}),
        describeFailure: (e: any) => ({ kind: 'rejected', message: e?.message ?? 'x', outcomeUnknown: false }),
        load: () => ({ stake: 1, mode: 'AUTO', autoAuthorised: true, stopLoss: 50, targetProfit: 0, virtualHook: { enabled: false } as any, ...cfg }),
        save() {},
    };
    const ex = new AiIntelExecutor(io);
    ex.attach(stores);
    return {
        ex,
        buys,
        calls,
        tick: (d: number, sym: string) => {
            t += 1000;
            ex.handleTick(sym, d);
        },
    };
}

const HISTORY = { RISE: blocksOf(RISING, 5, 0), FALL: blocksOf(FALLING, 5, 0) };

describe('trend config', () => {
    it('defaults to OFF, an old saved config stays OFF, junk is OFF', () => {
        expect(DEFAULT_EXEC.trend).toBe('OFF');
        expect(normalizeExec(null).trend).toBe('OFF');
        expect(normalizeExec({ stake: 2 } as Partial<ExecConfig>).trend).toBe('OFF');
        expect(normalizeExec({ trend: 'x' } as unknown as Partial<ExecConfig>).trend).toBe('OFF');
        expect(normalizeExec({ trend: 'PREFER' }).trend).toBe('PREFER');
        expect(normalizeExec({ trend: 'REQUIRE' }).trend).toBe('REQUIRE');
    });
});

describe('OFF is Apex Intel exactly as it was', () => {
    it('reads no history and leaves the board as the picker made it', () => {
        const book = [pick('FALL', 'OVER_2'), pick('RISE', 'OVER_2')];
        const h = harness({ trend: 'OFF' }, HISTORY, book);
        h.ex.start();
        const snap = h.ex.getSnapshot();
        expect(snap.board.primary.map(p => p.market)).toEqual(['FALL', 'RISE']);
        expect(snap.board.primary[0]).toBe(book[0]);
        expect(snap.trend).toEqual({ mode: 'OFF', rows: {}, held: [] });
        expect(h.calls.history).toBe(0);
    });
});

describe('REQUIRE', () => {
    it('puts only markets whose win % is rising on the board, and trades only those', async () => {
        const h = harness({ trend: 'REQUIRE' }, HISTORY, [pick('FALL', 'OVER_2'), pick('RISE', 'OVER_2')]);
        h.ex.start();
        const snap = h.ex.getSnapshot();
        expect(snap.board.primary.map(p => p.market)).toEqual(['RISE']);
        expect(snap.trend.mode).toBe('REQUIRE');
        expect(snap.trend.rows.RISE?.rising).toBe(true);
        expect(snap.trend.held.map(x => x.market)).toEqual(['FALL']);
        h.tick(1, 'FALL'); // digit 1 arms an Over 2 SETUP entry, but FALL is not on the board
        await flush();
        expect(h.buys).toHaveLength(0);
        h.tick(1, 'RISE');
        await flush();
        expect(h.buys).toHaveLength(1);
        expect(h.buys[0].parameters.symbol).toBe('RISE');
        expect(h.buys[0].parameters.barrier).toBe('2');
    });

    it('still hands the edge gates the picker\'s whole book (they are not narrowed)', () => {
        const h = harness({ trend: 'REQUIRE' }, HISTORY, [pick('FALL', 'OVER_2'), pick('RISE', 'OVER_2')]);
        h.ex.start();
        expect(h.calls.onBoard[0].primary).toEqual(['FALL|OVER_2', 'RISE|OVER_2']);
    });

    it('reads Under 7 on its own winning digits', () => {
        const under = { RISE: blocksOf(RISING, 0, 9), FALL: blocksOf(FALLING, 0, 9) };
        const h = harness({ trend: 'REQUIRE' }, under, [pick('FALL', 'UNDER_7'), pick('RISE', 'UNDER_7')]);
        h.ex.start();
        expect(h.ex.getSnapshot().board.primary.map(p => p.market)).toEqual(['RISE']);
    });

    it('applies to the recovery contracts Over 3 and Under 6 as well', () => {
        // Digits 9 and 0: the win share of Over 3 climbs while the win share of Under 6 falls on the very same ticks.
        const rec = { R_A: blocksOf(RISING, 9, 0), R_B: blocksOf(RISING, 9, 0) };
        const h = harness({ trend: 'REQUIRE' }, rec, [pick('R_A', 'OVER_2')], [rpick('R_A', 'UNDER_6'), rpick('R_B', 'OVER_3')]);
        h.ex.start();
        expect(h.ex.getSnapshot().board.recovery.map(r => `${r.market}|${r.direction}`)).toEqual(['R_B|OVER_3']);
    });

    it('waits, and says why, when no market is rising or the history is too short', async () => {
        const h = harness({ trend: 'REQUIRE' }, { FALL: blocksOf(FALLING, 5, 0), SHORT: [1, 2, 3] }, [pick('FALL', 'OVER_2'), pick('SHORT', 'OVER_2')]);
        h.ex.start();
        const snap = h.ex.getSnapshot();
        expect(snap.board.primary).toHaveLength(0);
        expect(snap.note).toMatch(/Rising win % preference/);
        expect(snap.note).toMatch(/1 not rising, 1 without 400 ticks/);
        h.tick(1, 'FALL');
        await flush();
        expect(h.buys).toHaveLength(0);
    });

    it('with no history source at all it fails closed: nothing is traded', async () => {
        const h = harness({ trend: 'REQUIRE' }, null, [pick('RISE', 'OVER_2')]);
        h.ex.start();
        expect(h.ex.getSnapshot().board.primary).toHaveLength(0);
        h.tick(1, 'RISE');
        await flush();
        expect(h.buys).toHaveLength(0);
    });
});

describe('PREFER', () => {
    it('ranks the rising market first but still lists the others', () => {
        const h = harness({ trend: 'PREFER' }, HISTORY, [pick('FALL', 'OVER_2'), pick('RISE', 'OVER_2')]);
        h.ex.start();
        const snap = h.ex.getSnapshot();
        expect(snap.board.primary.map(p => p.market)).toEqual(['RISE', 'FALL']);
        expect(snap.trend.rows.FALL?.rising).toBe(false);
        expect(snap.trend.held).toEqual([]);
    });

    it('with no history source it changes nothing: the picker order stands', () => {
        const h = harness({ trend: 'PREFER' }, null, [pick('FALL', 'OVER_2'), pick('RISE', 'OVER_2')]);
        h.ex.start();
        expect(h.ex.getSnapshot().board.primary.map(p => p.market)).toEqual(['FALL', 'RISE']);
    });
});
