// Buys exactly one contract, on the signal's entry digit. No repeat, no stake increase, no retry. All I/O is injected.
import { describeTradeFailure } from '@/utils/trade-errors';
import type { RunnerStores } from '../sixfold/stores';
import { ENTRY_WAIT_TICKS } from './record';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;

export const MIN_STAKE = 0.35;

export type Order = {
    symbol: string;
    name: string;
    label: string;
    side: 'OVER' | 'UNDER';
    barrier: number;
    entryDigit: number;
    stake: number;
};

export type OneShotIO = {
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
    /** Is the market still showing this exact signal? */
    stillValid: (order: Order) => boolean;
    now: () => number;
};

export type OneShotSnapshot = {
    order: Order | null;
    phase: 'idle' | 'armed' | 'buying';
    message: string;
    tone: 'info' | 'won' | 'lost' | 'error';
};

export class OneShot {
    private stores: RunnerStores | null = null;
    private listeners = new Set<() => void>();
    private waited = 0;
    private snap: OneShotSnapshot = { order: null, phase: 'idle', message: '', tone: 'info' };

    constructor(private io: OneShotIO) {}

    getSnapshot = () => this.snap;
    subscribe = (l: () => void) => {
        this.listeners.add(l);
        return () => void this.listeners.delete(l);
    };
    attach(stores: RunnerStores) {
        this.stores = stores;
    }

    private set(patch: Partial<OneShotSnapshot>) {
        this.snap = { ...this.snap, ...patch };
        this.listeners.forEach(l => l());
    }

    private reset(message: string, tone: OneShotSnapshot['tone'] = 'info') {
        this.set({ order: null, phase: 'idle', message, tone });
    }

    private busyElsewhere() {
        const panel = this.stores?.run_panel as (RunnerStores['run_panel'] & { is_running?: boolean }) | undefined;
        return Boolean(panel?.is_running || this.stores?.dashboard.active_trading_module);
    }

    arm(order: Order) {
        if (this.snap.phase === 'buying')
            return this.set({ message: 'The last contract is still settling.', tone: 'error' });
        if (!this.stores) return this.reset('Trading is still starting. Try again in a moment.', 'error');
        if (!this.io.isAuthorized()) return this.reset('Log in to your Deriv account to trade.', 'error');
        if (this.busyElsewhere()) return this.reset('Another tool is running. Stop it first.', 'error');
        if (!(order.stake >= MIN_STAKE)) return this.reset(`The smallest stake is ${MIN_STAKE}.`, 'error');
        this.waited = 0;
        this.set({
            order,
            phase: 'armed',
            message: `Waiting for digit ${order.entryDigit} on ${order.name}`,
            tone: 'info',
        });
    }

    cancel(reason = 'Cancelled. Nothing was bought.') {
        if (this.snap.phase === 'armed') this.reset(reason);
    }

    /** Called after every analysis pass. */
    check() {
        if (this.snap.phase === 'armed' && !this.io.stillValid(this.snap.order!))
            this.cancel('The signal ended or was held before the entry digit printed. Nothing was bought.');
    }

    onTick(symbol: string, digit: number) {
        const { order, phase } = this.snap;
        if (phase !== 'armed' || !order || order.symbol !== symbol) return;
        if (digit === order.entryDigit) {
            if (!this.io.stillValid(order))
                return this.cancel('The signal ended as the digit printed. Nothing was bought.');
            if (this.busyElsewhere()) return this.cancel('Another tool started. Nothing was bought.');
            void this.buy(order);
        } else if ((this.waited += 1) >= ENTRY_WAIT_TICKS) {
            this.cancel(`Digit ${order.entryDigit} did not print in ${ENTRY_WAIT_TICKS} ticks. Nothing was bought.`);
        }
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

    private async buy(order: Order) {
        const type = order.side === 'OVER' ? 'DIGITOVER' : 'DIGITUNDER';
        const currency = this.stores?.client?.currency || 'USD';
        const what = `${order.label} on ${order.name}`;
        this.set({ phase: 'buying', message: `Buying ${what}`, tone: 'info' });
        let bought = false;
        try {
            const buy = await this.io.buy({
                price: order.stake,
                parameters: {
                    amount: order.stake,
                    basis: 'stake',
                    contract_type: type,
                    currency,
                    duration: 1,
                    duration_unit: 't',
                    symbol: order.symbol,
                    barrier: String(order.barrier),
                },
            });
            bought = true;
            const opened: Loose = {
                display_name: order.name,
                underlying_symbol: order.symbol,
                shortcode: `SIGNALS_${type}_${order.symbol}`,
                contract_type: type,
                currency,
                date_start: Math.floor(this.io.now() / 1000),
                buy_price: buy.buy_price,
                contract_id: buy.contract_id,
                transaction_ids: { buy: buy.transaction_id },
            };
            this.stores?.run_panel.toggleDrawer(true);
            this.push(opened);
            this.set({ message: `Bought ${what}, waiting for the result` });
            const settled = await this.io.settle({
                contractId: buy.contract_id,
                fallback: opened,
                onUpdate: c => this.push(c),
                signal: new AbortController().signal,
            });
            const final = Boolean(settled.is_sold) || ['won', 'lost', 'sold'].includes(String(settled.status ?? ''));
            const profit = Number(settled.profit);
            if (!final || !Number.isFinite(profit))
                return this.reset('Result not confirmed in time. Check your Deriv statement.', 'error');
            this.reset(
                `${profit > 0 ? 'Won' : 'Lost'} ${what}: ${profit > 0 ? '+' : ''}${profit.toFixed(2)} ${currency}`,
                profit > 0 ? 'won' : 'lost'
            );
        } catch (e) {
            const failure = describeTradeFailure(e);
            const unsure = bought || failure.outcomeUnknown;
            this.reset(
                unsure ? `${failure.message} Check your Deriv statement before trading again.` : failure.message,
                'error'
            );
        }
    }
}
