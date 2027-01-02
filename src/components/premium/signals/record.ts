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
    /** Whether the steady gate was open when the entry digit printed. */
    steady?: boolean;
};

type Tally = { settled: number; won: number; expected: number };
export type GateTally = { steady: Tally; held: Tally };

const TALLY_KEY = 'signals.tally';
const emptyTally = (): GateTally => ({
    steady: { settled: 0, won: 0, expected: 0 },
    held: { settled: 0, won: 0, expected: 0 },
});
function readTally(): GateTally {
    try {
        return JSON.parse(window.localStorage.getItem(TALLY_KEY) ?? 'null') ?? emptyTally();
    } catch {
        return emptyTally();
    }
}

export class SignalRecord {
    private events: SignalEvent[] = [];
    /** The signal each market is currently showing, so one signal is recorded once. */
    private showing = new Map<string, string>();
    private nextId = 1;
    private tallied = readTally();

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

    /** Returns the signals whose entry digit printed on this tick. */
    onTick(symbol: string, digit: number, steady = false): SignalEvent[] {
        const entered: SignalEvent[] = [];
        this.events = this.events.map(e => {
            if (e.symbol !== symbol) return e;
            if (e.status === 'entered') {
                const won = e.winners.includes(digit);
                this.count(e, won);
                return { ...e, status: won ? 'won' : 'lost', result: digit };
            }
            if (e.status !== 'waiting') return e;
            if (digit === e.entryDigit) {
                const next: SignalEvent = { ...e, status: 'entered', steady };
                entered.push(next);
                return next;
            }
            const waited = e.waited + 1;
            return { ...e, waited, status: waited >= ENTRY_WAIT_TICKS ? 'expired' : 'waiting' };
        });
        return entered;
    }

    /** Running totals that survive a reload, so the gate can be judged on its results. */
    private count(event: SignalEvent, won: boolean) {
        const side = event.steady ? 'steady' : 'held';
        const t = this.tallied[side];
        this.tallied = {
            ...this.tallied,
            [side]: { settled: t.settled + 1, won: t.won + (won ? 1 : 0), expected: t.expected + event.fair / 100 },
        };
        try {
            window.localStorage.setItem(TALLY_KEY, JSON.stringify(this.tallied));
        } catch {
            /* the totals then last until the page reloads */
        }
    }

    tally = () => this.tallied;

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
