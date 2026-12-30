// TWIN TRADER runner. Press Run and it takes the next contract in turn (or a random one), finds the market the engines rate
// highest for it, buys one contract, waits for the result and repeats. Every purchase goes to the Transactions, Run Panel
// and Summary stores, and the Run Panel's Stop button ends the session. All I/O is injected.
import { contract_stages } from '@/constants/contract-stage';
import { describeTradeFailure } from '@/utils/trade-errors';
import { smartEntryDigits } from '../sixfold/entry';
import type { RunnerStores, StoreWatcher } from '../sixfold/stores';
import {
    compareReads,
    fairRate,
    digitContract,
    MIN_TICKS,
    readTwin,
    tradable,
    TWIN_CONTRACTS,
    twinContract,
    type TwinId,
    type TwinRead,
} from './engine';
import {
    applyResult,
    defaultRatio,
    effectiveStopLoss,
    freshSession,
    nextStake,
    normalizeSettings,
    type Session,
    stopReason,
    type TwinSettings,
} from './money';

export const MODULE_ID = 'twin_trader';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;

export type TwinFeed = {
    isLive: () => boolean;
    connect: () => void;
    getLiveSeries: () => Record<string, number[]>;
    getLivePrices: () => Readonly<Record<string, readonly number[]>>;
    getLastTickAt: (symbol: string) => number | null;
    isOffered: (symbol: string, type: string) => boolean | null;
};

export type TwinIO = {
    feed: TwinFeed;
    symbols: readonly string[];
    buy: (req: {
        parameters: Loose;
        price: number;
    }) => Promise<{ contract_id: number; transaction_id: number; buy_price: number }>;
    settle: (req: {
        contractId: number;
        fallback: Loose;
        onUpdate: (c: Loose) => void;
        signal: AbortSignal;
    }) => Promise<Loose>;
    isAuthorized: () => boolean;
    afterStop: () => void;
    now: () => number;
    random: () => number;
    load: () => Partial<TwinSettings> | null;
    save: (s: TwinSettings) => void;
};

export type TwinSnapshot = {
    settings: TwinSettings;
    session: Session;
    running: boolean;
    trading: boolean;
    status: string;
    error: string;
    stake: number;
    /** The best market for each contract right now. */
    best: TwinRead[];
    signal: TwinRead | null;
    /** Shown when the stop loss has to be capped to the balance. */
    warning: string;
    /** Settled trades per contract in this run. */
    counts: Partial<Record<TwinId, number>>;
};

const SCAN_MS = 2000;
const FRESH_TICK_MS = 5000;
const ENTRY_WAIT_TICKS = 20;
const BLOCK_MS = 60_000;
const COOLDOWN_MS = 1000;
/** How long the contracts that are due are waited for before another may go. */
export const TURN_WAIT_MS = 30_000;

export class TwinRunner {
    private stores: RunnerStores | null = null;
    private watchStores: StoreWatcher | null = null;
    private disposeWatch: (() => void) | null = null;
    private listeners = new Set<() => void>();
    private settings: TwinSettings;
    private session: Session;
    private running = false;
    private trading = false;
    private status = 'Ready';
    private error = '';
    private best: TwinRead[] = [];
    private scanAt = 0;
    private retainCount = 0;
    private token = 0;
    private turn = 0;
    private signal: TwinRead | null = null;
    private signalRuns = 0;
    private entry: { digits: number[]; waited: number } | null = null;
    private cooldownUntil = 0;
    private searchedAt = 0;
    /** The contract of the last real trade: recovery stays on it when switching is off. */
    private lastId: TwinId | null = null;
    /** The market that just lost: the next search leaves it out. */
    private lostSymbol: string | null = null;
    private startBalance: number | null = null;
    private counts: Partial<Record<TwinId, number>> = {};
    private dueSince: number | null = null;
    private ratio: Partial<Record<TwinId, number>> = {};
    private blocked = new Map<string, number>();
    private failures = 0;
    private abort: AbortController | null = null;
    private snap!: TwinSnapshot;

    constructor(private io: TwinIO) {
        this.settings = normalizeSettings(io.load());
        this.session = freshSession(this.settings);
        this.emit();
    }

    getSnapshot = () => this.snap;
    subscribe = (l: () => void) => {
        this.listeners.add(l);
        return () => void this.listeners.delete(l);
    };
    isRunning = () => this.running;
    attach(stores: RunnerStores, watch?: StoreWatcher) {
        this.stores = stores;
        this.watchStores = watch ?? null;
    }
    /** Keeps scans coming while the page is open, without trading. */
    retainScan = () => {
        this.retainCount += 1;
        if (!this.io.feed.isLive()) this.io.feed.connect();
        return () => void (this.retainCount -= 1);
    };

    updateSettings(patch: Partial<TwinSettings>) {
        if (this.running) return;
        this.settings = normalizeSettings({ ...this.settings, ...patch });
        this.session = freshSession(this.settings);
        this.signal = null;
        this.scanAt = 0;
        this.io.save(this.settings);
        this.emit();
    }

    private fail(message: string) {
        this.error = message;
        this.emit();
    }

    start() {
        if (this.running) return;
        // A purchase from the last run may still be settling: never overlap two.
        if (this.trading) return this.fail('The last contract is still finishing. Try again in a few seconds.');
        if (!this.stores) return this.fail('Twin Trader is still starting. Try again in a moment.');
        if (!this.io.isAuthorized()) return this.fail('Please log in to your Deriv account before trading.');
        if (!this.settings.contracts.length) return this.fail('Pick at least one contract.');
        const { run_panel, dashboard } = this.stores;
        try {
            const other = dashboard.active_trading_module;
            if (other && other !== MODULE_ID) dashboard.stopActiveTradingModule();
        } catch {
            /* another tool's stop handler must not block Run */
        }
        this.session = freshSession(this.settings);
        this.startBalance = this.readBalance();
        this.lostSymbol = null;
        this.counts = {};
        this.dueSince = null;
        this.running = true;
        this.token += 1;
        this.turn = 0;
        this.signal = null;
        this.entry = null;
        this.failures = 0;
        this.cooldownUntil = 0;
        this.searchedAt = 0;
        this.lastId = null;
        this.blocked.clear();
        this.error = '';
        this.status = 'Scanning the markets';
        try {
            run_panel.setIsRunning(true);
            run_panel.setRunId(`run-${this.io.now()}`);
            run_panel.setContractStage?.(contract_stages.RUNNING);
            run_panel.toggleDrawer(true);
        } catch {
            /* optional run-panel features */
        }
        dashboard.setActiveTradingModule(MODULE_ID);
        dashboard.registerTradingStopHandler(MODULE_ID, () => this.stop('Stopped from the Run Panel'));
        this.disposeWatch?.();
        this.disposeWatch =
            this.watchStores?.((isRunning, module) => {
                if (!this.running) return;
                if (!isRunning) this.stop('Stopped from the Run Panel');
                else if (module && module !== MODULE_ID) this.stop('Another tool took over the Run Panel');
            }) ?? null;
        if (!this.io.feed.isLive()) this.io.feed.connect();
        this.emit();
    }

    stop(reason = 'Stopped') {
        if (!this.running) return;
        this.running = false;
        this.token += 1;
        this.status = reason;
        this.abort?.abort();
        this.disposeWatch?.();
        this.disposeWatch = null;
        if (this.stores) {
            const { run_panel, dashboard } = this.stores;
            dashboard.unregisterTradingStopHandler(MODULE_ID);
            if (dashboard.active_trading_module === MODULE_ID) dashboard.setActiveTradingModule(null);
            try {
                run_panel.is_contract_buying_in_progress = false;
                run_panel.setIsRunning(false);
                run_panel.setHasOpenContract?.(false);
                run_panel.setContractStage?.(contract_stages.NOT_RUNNING);
                run_panel.setShowBotStopMessage?.(false);
            } catch {
                /* optional run-panel features */
            }
        }
        try {
            this.io.afterStop();
        } catch {
            /* optional cleanup */
        }
        this.emit();
    }

    private readBalance(): number | null {
        const balance = Number(this.stores?.client?.balance);
        // The store holds '0' until the balance arrives, so 0 counts as unknown; the broker rejects an empty account.
        return Number.isFinite(balance) && balance > 0 ? balance : null;
    }

    private stopCheck(stake: number) {
        return stopReason(this.session, stake, this.settings, this.startBalance);
    }

    private readOne(symbol: string, id: TwinId): TwinRead | null {
        const digits = this.io.feed.getLiveSeries()[symbol];
        const prices = this.io.feed.getLivePrices()[symbol] ?? [];
        if (!digits || digits.length < MIN_TICKS) return null;
        if (this.io.feed.isOffered(symbol, twinContract(id).type) === false) return null;
        const { rule, recentTicks, recentMargin, riseFallStyle } = this.settings;
        const recent = rule === 'recent' ? { window: recentTicks, margin: recentMargin } : undefined;
        return readTwin(symbol, digits, prices, id, riseFallStyle, recent);
    }

    private readsFor(id: TwinId): TwinRead[] {
        const out: TwinRead[] = [];
        for (const symbol of this.io.symbols) {
            const read = this.readOne(symbol, id);
            if (read) out.push(read);
        }
        return out.sort(compareReads);
    }

    private usable(r: TwinRead) {
        const last = this.io.feed.getLastTickAt(r.symbol);
        const { recoveryMinScore, recoveryMinRate } = this.settings;
        const recovering = this.session.toRecover > 0;
        return (
            r.symbol !== this.lostSymbol &&
            (!recovering ||
                // The engine score bar belongs to the engines; the percentage rule has its own threshold.
                ((this.settings.rule === 'recent' || r.score >= recoveryMinScore) &&
                    r.rate * 100 >= recoveryMinRate)) &&
            tradable(r, this.settings.quality) &&
            last !== null &&
            this.io.now() - last <= FRESH_TICK_MS &&
            (this.blocked.get(`${r.symbol}:${r.id}`) ?? 0) <= this.io.now()
        );
    }

    /** The contracts to try this turn, in preference order. */
    private queue(): TwinId[] {
        const list = this.settings.contracts;
        // While recovering with switching off, stay on the contract that lost. Taking turns always switches: otherwise one
        // losing contract holds the run and the others (above all Over 3 / Under 6) never trade.
        const { switchWhileRecovering, fairTurns } = this.settings;
        if (this.session.toRecover > 0 && !switchWhileRecovering && !fairTurns && this.lastId) return [this.lastId];
        const start =
            this.settings.switching === 'random' ? Math.floor(this.io.random() * list.length) : this.turn % list.length;
        const rotated = list.map((_, i) => list[(start + i) % list.length]);
        // The sort is stable, so equal counts keep the rotation order.
        return this.settings.fairTurns ? rotated.sort((a, b) => this.count(a) - this.count(b)) : rotated;
    }

    private count(id: TwinId) {
        return this.counts[id] ?? 0;
    }

    /** Every chosen contract on every market, strongest first. Equal strength goes to the contract traded least. */
    private findBest(): TwinRead | null {
        const { contracts, switchWhileRecovering, rule } = this.settings;
        const stay = this.session.toRecover > 0 && !switchWhileRecovering && this.lastId;
        const edge = (r: TwinRead) => Math.round((r.rate - fairRate(r.id)) * 1000);
        const found = (stay ? [this.lastId!] : contracts)
            .flatMap(id => this.readsFor(id))
            .filter(r => this.usable(r))
            .sort(
                (a, b) =>
                    (rule === 'recent' ? edge(b) - edge(a) : compareReads(a, b)) || this.count(a.id) - this.count(b.id)
            )[0];
        if (!found) return null;
        this.signalRuns = 0;
        this.entry = null;
        return found;
    }

    private findSignal(): TwinRead | null {
        if (this.settings.switching === 'best') return this.findBest();
        const keep = this.signal && this.settings.analyse === 'everyN' && this.signalRuns < this.settings.runsPerSignal;
        if (keep) {
            // The same signal, but only while the engines still accept it.
            const again = this.readOne(this.signal!.symbol, this.signal!.id);
            if (again && this.usable(again)) return again;
        }
        const queue = this.queue();
        // Recovery never waits for a turn: it takes the first contract that meets the recovery bar.
        const waiting = this.settings.fairTurns && !(this.session.toRecover > 0);
        if (waiting) this.dueSince ??= this.io.now();
        const holding = waiting && this.io.now() - this.dueSince! < TURN_WAIT_MS;
        for (const id of queue) {
            if (holding && this.count(id) > this.count(queue[0])) break;
            const found = this.readsFor(id).find(r => this.usable(r));
            if (found) {
                this.turn = this.settings.contracts.indexOf(id) + 1;
                this.signalRuns = 0;
                this.entry = null;
                return found;
            }
        }
        return null;
    }

    /** True when there is no entry digit to wait for, or it has just printed. */
    private entryReady(r: TwinRead): boolean {
        const contract = digitContract(r.id);
        if (!this.settings.waitForEntry || !contract) return true;
        const digits = this.io.feed.getLiveSeries()[r.symbol];
        if (!this.entry) {
            // Operator rule: an Over enters on even digits, an Under on odd digits.
            const avoid = contract.side === 'OVER' ? [1, 3, 5, 7, 9] : contract.side === 'UNDER' ? [0, 2, 4, 6, 8] : [];
            this.entry = { digits: smartEntryDigits(digits, contract, 1, new Set(avoid)).digits, waited: 0 };
        }
        return this.entry.digits.includes(digits[digits.length - 1]);
    }

    /** A market printed a tick. */
    onTick(symbol: string) {
        if (!this.running || this.trading || !this.signal || symbol !== this.signal.symbol || !this.entry) return;
        if (this.entry.digits.includes(this.io.feed.getLiveSeries()[symbol]?.at(-1) ?? -1)) {
            // The engines are asked again: the market may have turned while waiting.
            const again = this.readOne(symbol, this.signal.id);
            if (again && this.usable(again)) void this.trade(again);
            else {
                this.signal = null;
                this.entry = null;
            }
        } else if ((this.entry.waited += 1) >= ENTRY_WAIT_TICKS) {
            this.blocked.set(`${symbol}:${this.signal.id}`, this.io.now() + BLOCK_MS);
            this.signal = null;
            this.entry = null;
        }
    }

    /** Called about twice a second. */
    tick() {
        const now = this.io.now();
        if ((this.running || this.retainCount > 0) && now - this.scanAt >= SCAN_MS) {
            this.scanAt = now;
            this.best = this.settings.contracts.map(id => this.readsFor(id)[0]).filter(Boolean) as TwinRead[];
            this.emit();
        }
        if (!this.running || this.trading || now < this.cooldownUntil || this.entry) return;
        const reason = this.stopCheck(nextStake(this.session, this.settings, this.ratioFor(this.signal?.id)));
        if (reason) return this.stop(reason);
        // A full search reads every market, so it runs at most once a second.
        if (now - this.searchedAt < 1000) return;
        this.searchedAt = now;
        const signal = this.findSignal();
        if (!signal) {
            this.status =
                this.session.toRecover > 0
                    ? 'Waiting for a market that meets the recovery threshold'
                    : 'Waiting for a market the engines accept';
            return this.emit();
        }
        this.signal = signal;
        if (!this.entryReady(signal)) {
            this.status = `Waiting for entry digit ${this.entry!.digits.join(', ')}`;
            return this.emit();
        }
        void this.trade(signal);
    }

    private ratioFor(id: TwinId | undefined) {
        return (id && this.ratio[id]) || defaultRatio(id);
    }

    private push(data: Loose) {
        if (!this.stores) return;
        try {
            const { transactions, run_panel, summary_card } = this.stores;
            transactions.pushTransaction({ ...data, run_id: run_panel.run_id });
            run_panel.onBotContractEvent(data);
            summary_card.onBotContractEvent(data);
        } catch {
            /* a display failure must never affect trading */
        }
    }

    private async trade(signal: TwinRead) {
        if (this.trading) return;
        const contract = twinContract(signal.id);
        const stake = nextStake(this.session, this.settings, this.ratioFor(signal.id));
        const reason = this.stopCheck(stake);
        if (reason) return this.stop(reason);
        this.trading = true;
        this.entry = null;
        this.status = `Buying ${contract.label} on ${signal.symbol}`;
        this.emit();

        const token = this.token;
        const currency = this.stores?.client?.currency || 'USD';
        const started = Math.floor(this.io.now() / 1000);
        const abort = new AbortController();
        this.abort = abort;
        let bought = false;
        try {
            const buy = await this.io.buy({
                price: stake,
                parameters: {
                    amount: stake,
                    basis: 'stake',
                    contract_type: contract.type,
                    currency,
                    duration: 1,
                    duration_unit: 't',
                    symbol: signal.symbol,
                    ...(contract.barrier != null ? { barrier: String(contract.barrier) } : {}),
                },
            });
            bought = true;
            const opened: Loose = {
                display_name: signal.symbol,
                underlying_symbol: signal.symbol,
                shortcode: `TWIN_TRADER_${contract.type}_${signal.symbol}`,
                contract_type: contract.type,
                currency,
                date_start: started,
                buy_price: buy.buy_price,
                contract_id: buy.contract_id,
                transaction_ids: { buy: buy.transaction_id },
            };
            this.push(opened);
            if (token !== this.token) return;
            this.status = `Waiting for ${contract.label} to settle`;
            this.emit();
            const settled = await this.io.settle({
                contractId: buy.contract_id,
                fallback: opened,
                onUpdate: c => token === this.token && this.push(c),
                signal: abort.signal,
            });
            if (token !== this.token) return;
            const final = Boolean(settled.is_sold) || ['won', 'lost', 'sold'].includes(String(settled.status ?? ''));
            const profit = Number(settled.profit);
            // Without a confirmed result the recovery figures would be wrong, so the run ends here.
            if (!final || !Number.isFinite(profit))
                return this.stop('Result not confirmed in time. Check your Deriv statement.');
            const payout = Number(settled.payout);
            if (payout > stake) this.ratio[signal.id] = payout / stake - 1;
            this.session = applyResult(this.session, profit, this.settings);
            this.signalRuns += 1;
            this.lastId = signal.id;
            this.counts = { ...this.counts, [signal.id]: this.count(signal.id) + 1 };
            this.dueSince = null;
            // After a loss, forget the signal and search again without the market that lost.
            this.lostSymbol = profit > 0 ? null : signal.symbol;
            if (this.lostSymbol) this.signal = null;
            this.failures = 0;
            this.status = `${profit > 0 ? 'Won' : 'Lost'} ${contract.label} on ${signal.symbol}`;
            this.cooldownUntil = this.io.now() + COOLDOWN_MS;
            const after = this.stopCheck(nextStake(this.session, this.settings, this.ratioFor(signal.id)));
            if (after) this.stop(after);
        } catch (e) {
            if (token !== this.token) return;
            const failure = describeTradeFailure(e);
            this.error = failure.message;
            // A purchase sent and never answered may exist: never retry.
            if (bought || failure.outcomeUnknown || failure.kind === 'fatal')
                return this.stop(`Stopped: ${failure.message}`);
            this.blocked.set(`${signal.symbol}:${signal.id}`, this.io.now() + BLOCK_MS);
            this.signal = null;
            this.failures += 1;
            this.cooldownUntil = this.io.now() + 3000;
            if (this.failures >= 3) this.stop(`Stopped after 3 failed attempts: ${failure.message}`);
        } finally {
            this.trading = false;
            this.emit();
        }
    }

    private emit() {
        const balance = this.running ? this.startBalance : this.readBalance();
        const { limit, capped } = effectiveStopLoss(this.settings, balance);
        this.snap = {
            settings: this.settings,
            session: this.session,
            running: this.running,
            trading: this.trading,
            status: this.status,
            error: this.error,
            stake: nextStake(this.session, this.settings, this.ratioFor(this.signal?.id)),
            best: this.best,
            signal: this.signal,
            counts: this.counts,
            warning: capped
                ? `${this.settings.stopLoss ? 'Your stop loss is more than your balance' : 'Your stop loss is off'}, so it is capped at ${limit.toFixed(2)}. A losing run can still take your whole balance.`
                : '',
        };
        this.listeners.forEach(l => l());
    }
}

export const ALL_TWIN_IDS = TWIN_CONTRACTS.map(c => c.id);
