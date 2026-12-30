// A no-money track record: what each signal would have done if one contract had been bought on its entry digit.
import { isSignal, type MarketCard } from './model';

export const ENTRY_WAIT_TICKS = 20;
const KEEP = 30;

export type SignalEvent = {
    id: number;
    at: number;
    symbol: string;
    name: string;
    label: string;
    winners: number[];
    fair: number;
    entryDigit: number;
    status: 'waiting' | 'entered' | 'won' | 'lost' | 'expired';
    waited: number;
    result: number | null;
};

export class SignalRecord {
    private events: SignalEvent[] = [];
    /** The signal each market is currently showing, so one signal is recorded once. */
    private showing = new Map<string, string>();
    private nextId = 1;

    /** Returns the signals that are new in this analysis pass. */
    observe(cards: MarketCard[], now: number): SignalEvent[] {
        const fresh: SignalEvent[] = [];
        for (const card of cards) {
            const lead = card.lead;
            if (!lead || !isSignal(lead.state) || lead.entryDigit === null) {
                this.showing.delete(card.symbol);
                continue;
            }
            const key = `${lead.contractId}:${lead.entryDigit}`;
            if (this.showing.get(card.symbol) === key) continue;
            this.showing.set(card.symbol, key);
            fresh.push({
                id: this.nextId++,
                at: now,
                symbol: card.symbol,
                name: card.name,
                label: lead.label,
                winners: lead.winners,
                fair: lead.fair,
                entryDigit: lead.entryDigit,
                status: 'waiting',
                waited: 0,
                result: null,
            });
        }
        if (fresh.length) this.events = [...fresh, ...this.events].slice(0, KEEP);
        return fresh;
    }

    onTick(symbol: string, digit: number) {
        this.events = this.events.map(e => {
            if (e.symbol !== symbol) return e;
            if (e.status === 'entered')
                return { ...e, status: e.winners.includes(digit) ? 'won' : 'lost', result: digit };
            if (e.status !== 'waiting') return e;
            if (digit === e.entryDigit) return { ...e, status: 'entered' };
            const waited = e.waited + 1;
            return { ...e, waited, status: waited >= ENTRY_WAIT_TICKS ? 'expired' : 'waiting' };
        });
    }

    list = () => this.events;

    summary() {
        const done = this.events.filter(e => e.status === 'won' || e.status === 'lost');
        return {
            settled: done.length,
            won: done.filter(e => e.status === 'won').length,
            /** Wins a fair feed would be expected to give these same contracts. */
            expected: done.reduce((sum, e) => sum + e.fair / 100, 0),
        };
    }
}
