// SIGNALS -> BOT BUILDER. Writes a signal into one of the two free bots and opens it. It never presses Run.
import { submarketFor } from '../ai-scanner/scanner-bots';
import { fetchFreeBotById, loadBotXmlIntoBuilder } from '../pages/FreeBotsPage';
import type { BotSettings } from './settings';

/** The bots offered for each signal side: recover on the same side, or on the opposite one. */
export const SIGNAL_BOTS = {
    OVER: [
        { id: 'signals-over-recover-over-3', recovery: 'Over 3' },
        { id: 'signals-over-recover-under-6', recovery: 'Under 6' },
    ],
    UNDER: [
        { id: 'signals-under-recover-under-6', recovery: 'Under 6' },
        { id: 'signals-under-recover-over-3', recovery: 'Over 3' },
    ],
} as const;

export type SignalBotId = (typeof SIGNAL_BOTS)[keyof typeof SIGNAL_BOTS][number]['id'];

export type BotSignal = {
    symbol: string;
    side: 'OVER' | 'UNDER';
    barrier: number;
    /** null = buy straight away. */
    entryDigit: number | null;
    stake: number;
} & Partial<Omit<BotSettings, 'stake'>>;

/** The number a bot variable starts with. */
const startValue = (doc: Document, name: string): Element => {
    const set = Array.from(doc.getElementsByTagName('block')).find(
        b =>
            b.getAttribute('type') === 'variables_set' &&
            Array.from(b.children).some(c => c.localName === 'field' && c.textContent === name)
    );
    const field = set && Array.from(set.getElementsByTagName('field')).find(f => f.getAttribute('name') === 'NUM');
    if (!field) throw new Error(`The bot has no ${name} setting.`);
    return field;
};

export function configureSignalBot(xml: string, signal: BotSignal): string {
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) throw new Error('The bot XML is not valid.');
    const market = (name: string, value: string) => {
        const field = Array.from(doc.getElementsByTagName('field')).find(f => f.getAttribute('name') === name);
        if (!field) throw new Error(`The bot has no ${name} field.`);
        field.textContent = value;
    };
    market('MARKET_LIST', 'synthetic_index');
    market('SUBMARKET_LIST', submarketFor(signal.symbol));
    market('SYMBOL_LIST', signal.symbol);
    startValue(doc, 'SignalPrediction').textContent = String(signal.barrier);
    startValue(doc, 'EntryDigit').textContent = String(signal.entryDigit ?? -1);
    if (signal.stake >= 0.35) startValue(doc, 'InitialStake').textContent = String(signal.stake);
    const set = (name: string, value: number | undefined) => {
        if (value !== undefined) startValue(doc, name).textContent = String(value);
    };
    set('TakeProfit', signal.takeProfit);
    set('StopLoss', signal.stopLoss);
    if (signal.recovery === 'split') set('SplitParts', signal.splitParts);
    if (signal.recovery) set('Multiplier', { split: 0, multiply: signal.multiplier, off: 1 }[signal.recovery]);
    return new XMLSerializer().serializeToString(doc.documentElement);
}

export async function loadSignalBot(signal: BotSignal, id: SignalBotId, openBotBuilder: () => void): Promise<void> {
    const { xml } = await fetchFreeBotById(id);
    const configured = configureSignalBot(xml, signal);
    openBotBuilder();
    const side = signal.side === 'OVER' ? 'Over' : 'Under';
    await loadBotXmlIntoBuilder(configured, `Signals ${signal.symbol} ${side} ${signal.barrier}.xml`);
}
