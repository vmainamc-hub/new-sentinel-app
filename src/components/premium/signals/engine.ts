// The only file that touches the analysis core. The core and its feed run while the Signals page is open.
import { api_base } from '@/external/bot-skeleton';
import { buyContractForUi, streamContractUntilSettled } from '@/utils/trade-purchase';
import { apexCore } from './core/lib/apex/core';
import { DEFAULT_SCAN_OPTIONS, rankOpportunities } from './core/lib/apex/scan';
import type { MarketIntel } from './core/lib/apex/types';
import { APEX_UNIVERSE } from './core/lib/apex/universe';
import { derivBus } from './core/lib/deriv/tick-bus';
import { buildCards, canLoad, isSignal, type MarketCard, tickSeconds } from './model';
import { OneShot } from './one-shot';
import { type SignalEvent, SignalRecord } from './record';

const REFRESH_MS = 2000;

export type EngineSnapshot = {
    status: 'idle' | 'connecting' | 'live' | 'error';
    cards: MarketCard[];
    events: SignalEvent[];
    summary: ReturnType<SignalRecord['summary']>;
    /** Counts up each time a market shows a new signal. */
    signalCount: number;
    updatedAt: number;
};

const record = new SignalRecord();
let cards: MarketCard[] = [];
let signalCount = 0;
let snapshot: EngineSnapshot = {
    status: 'idle',
    cards,
    events: [],
    summary: record.summary(),
    signalCount,
    updatedAt: 0,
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
        signalCount,
        updatedAt: Date.now(),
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
    signalCount += record.observe(cards, Date.now()).length;
    oneShot.check();
    publish();
}

function start() {
    const unsubscribeCore = apexCore.subscribe(() => {});
    const unsubscribeTick = derivBus.onTick((symbol, tick) => {
        const digits = derivBus.getDigits(symbol);
        if (!digits.length) return;
        const digit = digits[digits.length - 1];
        oneShot.onTick(symbol, digit);
        record.onTick(symbol, digit);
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
    };
}

export const engine = {
    getSnapshot: () => snapshot,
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
