// The only file that touches the analysis core. The core and its feed run while the Signals page is open.
import { api_base } from '@/external/bot-skeleton';
import { buyContractForUi, streamContractUntilSettled } from '@/utils/trade-purchase';
import { apexCore } from './core/lib/apex/core';
import { DEFAULT_SCAN_OPTIONS, rankOpportunities } from './core/lib/apex/scan';
import type { MarketIntel } from './core/lib/apex/types';
import { APEX_UNIVERSE } from './core/lib/apex/universe';
import { derivBus } from './core/lib/deriv/tick-bus';
import { buildCards, canLoad, type Cell, isSignal, type MarketCard, tickSeconds } from './model';
import { OneShot } from './one-shot';
import { features, Journal, type Row, type Side, type Strategy } from './pattern';
import { type SignalEvent, SignalRecord } from './record';
import { type Steady, SteadyGate } from './steady';

const REFRESH_MS = 2000;
const GUARD_KEY = 'signals.guard';
const readGuard = () => {
    try {
        return window.localStorage.getItem(GUARD_KEY) !== 'off';
    } catch {
        return true;
    }
};

export type EngineSnapshot = {
    status: 'idle' | 'connecting' | 'live' | 'error';
    cards: MarketCard[];
    events: SignalEvent[];
    summary: ReturnType<SignalRecord['summary']>;
    tally: ReturnType<SignalRecord['tally']>;
    /** Counts up each time a market shows a new signal. */
    signalCount: number;
    updatedAt: number;
    /** Whether loading and trading wait for the steady gate. */
    guard: boolean;
    /** The gate's reading for the contract on each market's card. */
    steady: Record<string, Steady | undefined>;
    /** Pattern lab: finished signals and the saved strategies. */
    journal: Row[];
    recording: Row[];
    strategies: Strategy[];
};

const record = new SignalRecord();
const gate = new SteadyGate();
const journal = new Journal();
/** Ticks seen per market while open, to keep the watch view's run pairs fixed. */
const seen = new Map<string, number>();
let guard = readGuard();
const cellKey = (symbol: string, contractId: string) => `${symbol}:${contractId}`;
const leadSteady = (card: MarketCard) =>
    card.lead ? gate.read(cellKey(card.symbol, card.lead.contractId)) : undefined;
let cards: MarketCard[] = [];
let signalCount = 0;
let snapshot: EngineSnapshot = {
    status: 'idle',
    cards,
    events: [],
    summary: record.summary(),
    tally: record.tally(),
    signalCount,
    updatedAt: 0,
    guard,
    steady: {},
    journal: journal.list(),
    recording: journal.current(),
    strategies: journal.strategies(),
};
const listeners = new Set<() => void>();
let stopCore: (() => void) | null = null;

export const oneShot = new OneShot({
    buy: ({ parameters, price }) => buyContractForUi({ parameters, price, source: 'Signals' }),
    settle: ({ contractId, fallback, onUpdate, signal }) =>
        streamContractUntilSettled({ contractId, fallback, onUpdate, signal, source: 'Signals' }),
    isAuthorized: () => Boolean((api_base as { is_authorized?: boolean }).is_authorized),
    stillValid: order => {
        const lead = cards.find(c => c.symbol === order.symbol)?.lead;
        return Boolean(
            lead &&
            isSignal(lead.state) &&
            canLoad(lead) &&
            lead.label === order.label &&
            lead.entryDigit === order.entryDigit &&
            (!guard || gate.read(cellKey(order.symbol, lead.contractId))?.open) &&
            apexCore.getStatus() === 'live'
        );
    },
    now: () => Date.now(),
});

function publish() {
    snapshot = {
        status: apexCore.getStatus() as EngineSnapshot['status'],
        cards,
        events: record.list(),
        summary: record.summary(),
        tally: record.tally(),
        signalCount,
        updatedAt: Date.now(),
        guard,
        steady: Object.fromEntries(cards.map(card => [card.symbol, leadSteady(card)])),
        journal: journal.list(),
        recording: journal.current(),
        strategies: journal.strategies(),
    };
    listeners.forEach(l => l());
}

const tickTimes = (symbol: string): number[] => derivBus.getTicks(symbol).map((t: { t: number }) => t.t);

function analyse() {
    const { rankEntries } = rankOpportunities(apexCore.getAll(), DEFAULT_SCAN_OPTIONS);
    // Every market has its place from the first paint, whether or not it has been analysed yet.
    const markets = APEX_UNIVERSE.map(
        (m: { symbol: string; name: string }) =>
            apexCore.get(m.symbol) ?? ({ symbol: m.symbol, name: m.name, dataState: 'UNAVAILABLE' } as MarketIntel)
    );
    const leads = new Map(cards.map(c => [c.symbol, c.lead?.contractId]));
    const entries = new Map(
        cards.flatMap(c => c.cells.map(cell => [`${c.symbol}:${cell.contractId}`, cell.entryDigit] as const))
    );
    cards = buildCards(
        markets,
        rankEntries,
        symbol => derivBus.getDigits(symbol),
        tickTimes,
        symbol => leads.get(symbol),
        (symbol, contractId) => entries.get(`${symbol}:${contractId}`)
    );
    cards.forEach(card => card.cells.forEach(cell => gate.check(cellKey(card.symbol, cell.contractId), canLoad(cell))));
    signalCount += record.observe(cards, Date.now()).length;
    oneShot.check();
    publish();
}

/** Pattern lab: a Load button appearing is recorded with the digits that follow. */
function recordCard(card: MarketCard, lead: Cell, digits: number[]) {
    const steady = leadSteady(card);
    const loadable = canLoad(lead) && (!guard || steady?.open) ? lead.label : null;
    journal.onTick(card.symbol, digits[digits.length - 1], loadable, () => ({
        at: Date.now(),
        side: lead.side,
        winners: lead.winners,
        symbol: card.symbol,
        entryDigit: lead.entryDigit!,
        before: digits.slice(-30),
        readings: {
            score: lead.score,
            rank: lead.rank,
            direction: lead.direction,
            recent: lead.recent,
            entryRate: lead.entryRate,
            losingNow: steady?.now,
            losingUsual: steady?.usual,
        },
        features: features({
            contract: lead.label,
            symbol: card.symbol,
            entryDigit: lead.entryDigit!,
            winners: lead.winners,
            before: digits,
            guardOpen: Boolean(steady?.open),
            status: lead.state,
        }),
    }));
}

function start() {
    const unsubscribeCore = apexCore.subscribe(() => {});
    const unsubscribeTick = derivBus.onTick((symbol, tick) => {
        const digits = derivBus.getDigits(symbol);
        if (!digits.length) return;
        const digit = digits[digits.length - 1];
        // The gate reads this tick first, so nothing is bought on a contract it has just shut.
        const card = cards.find(c => c.symbol === symbol);
        card?.cells.forEach(cell => gate.tick(cellKey(symbol, cell.contractId), canLoad(cell), digits, cell.winners));
        oneShot.check();
        oneShot.onTick(symbol, digit);
        seen.set(symbol, (seen.get(symbol) ?? 0) + 1);
        const open = Boolean(card && leadSteady(card)?.open);
        record.onTick(symbol, digit, open);
        if (card?.lead) recordCard(card, card.lead, digits);
        cards = cards.map(card =>
            card.symbol === symbol
                ? {
                      ...card,
                      ticks: digits.length,
                      digits: digits.slice(-40),
                      lastTickAt: tick.t,
                      tickSeconds: card.tickSeconds ?? tickSeconds(tickTimes(symbol)),
                  }
                : card
        );
        publish();
    });
    const timer = window.setInterval(analyse, REFRESH_MS);
    analyse();
    return () => {
        window.clearInterval(timer);
        unsubscribeTick();
        unsubscribeCore();
        oneShot.cancel('You left the page. Nothing was bought.');
        journal.stop();
    };
}

export const engine = {
    getSnapshot: () => snapshot,
    digits: (symbol: string): number[] => derivBus.getDigits(symbol),
    /** 0 or 1: where to start pairing so that a run keeps its two digits as new ticks arrive. */
    pairOffset(symbol: string): number {
        return (derivBus.getDigits(symbol).length - (seen.get(symbol) ?? 0)) & 1;
    },
    saveStrategy(strategy: Strategy) {
        journal.save(strategy);
        publish();
    },
    removeStrategy(side: Side) {
        journal.remove(side);
        publish();
    },
    clearJournal() {
        journal.clear();
        publish();
    },
    setGuard(on: boolean) {
        guard = on;
        try {
            window.localStorage.setItem(GUARD_KEY, on ? 'on' : 'off');
        } catch {
            /* remembering the choice is optional */
        }
        oneShot.check();
        publish();
    },
    subscribe(listener: () => void) {
        listeners.add(listener);
        stopCore ??= start();
        return () => {
            listeners.delete(listener);
            if (!listeners.size) {
                stopCore?.();
                stopCore = null;
            }
        };
    },
};
