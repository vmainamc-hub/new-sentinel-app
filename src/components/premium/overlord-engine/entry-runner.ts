// OVERLORD: Run's wait for the entry digit, in one piece that can be tested with a fake socket.
//
// The page (hub360/Overlord.jsx) owns the trading socket and the trade itself. This file owns everything about the entry digit
// while Run is on:
//   scan      a scan just found a signal: work out its entry digit from the history the scan already holds (the signal comes with one).
//   arm       a trade is due. Instead of sending it, wait: ask the market for its recent history once, then watch every live tick.
//   onTick    every live tick of that market moves the lab on; the first tick that prints the entry digit fires the trade.
//   record    the trade that was entered on a digit settled (real or paper): the lab counts it against that digit.
// A trade is never delayed for a contract with no digit entry (Rise / Fall, Matches / Differs) or when the switch is off. If the lab
// cannot read the market at all (no history came back), that one trade goes out without it and the log says so: the scan's pick stands.
//
// The market's live ticks come over the page's trading socket. When nothing else already streams that market, the history request
// also subscribes to it, and the subscription is recorded in the page's tick-stream book (`subs`) so a paper trade does not subscribe twice.
import { digitOfQuote } from '../hub360/oracle/trade-plan';
import {
    entryGate,
    entryHeadline,
    type EntryPhase,
    isEntrySide,
    type LabView,
    type OverlordEntry,
    OverlordEntryLab,
    overlordSpec,
    parityEntryDigits,
    PATTERN_TAIL,
    patternGate,
    patternHeadline,
    patternRule,
    patternRun,
} from './entry-digit';

/** Ticks of history the lab reads when a wait starts. */
export const ENTRY_HISTORY_TICKS = 2200;
/** The live panel is redrawn at most this often. */
export const ENTRY_PANEL_EVERY_MS = 400;
/** While no digit may be used, the log says so at most this often. */
export const ENTRY_ASIDE_LOG_MS = 30_000;
const WS_OPEN = 1;

export type SocketLike = { readyState: number; send: (data: string) => void };
export type TickSubs = { ws: SocketLike | null; symbols: Set<string> };
export type LiveTick = { symbol?: string; epoch?: number; quote?: number | string; pip_size?: number } | null | undefined;
export type HistoryReply = {
    echo_req?: { ticks_history?: string };
    history?: { prices?: unknown[]; times?: unknown[] };
    pip_size?: number;
};

export const contractLabel = (side: string, barrier: number): string =>
    side === 'EVEN' ? 'Even' : side === 'ODD' ? 'Odd' : `${side === 'OVER' ? 'Over' : 'Under'} ${barrier}`;

/** What the Entry Digit Lab panel shows: the digit, all ten candidates, and one plain line. */
export type EntryPanel = {
    market: string;
    marketName: string;
    side: string;
    barrier: number;
    duration: number;
    label: string;
    phase: EntryPhase;
    entry: OverlordEntry | null;
    minTicks: number;
    view: LabView | null;
    headline: string;
    /** Oracle's rule when it applies to this contract: Over enters on even digits only, Under on odd digits only. */
    parity: 'even' | 'odd' | null;
    /** Oracle's pattern entry when it applies to this contract: how far the run of digits is. Null when the entry digit decides. */
    pattern: { need: number; run: number; against: string; confirm: string } | null;
};

type PanelSetter = (next: EntryPanel | null | ((prev: EntryPanel | null) => EntryPanel | null)) => void;

export type EntryRunnerIo = {
    /** The page's trading socket (null when there is none). */
    ws: () => SocketLike | null;
    /** The page's book of tick streams on that socket, shared with its paper trades. */
    subs: () => TickSubs;
    setSubs: (subs: TickSubs) => void;
    /** The market being traded. */
    symbol: () => string;
    /** The contract length in ticks. */
    duration: () => number;
    /** The Entry digit switch. */
    enabled: () => boolean;
    /** Strict: stand aside while no digit holds up. */
    strict: () => boolean;
    log: (message: string) => void;
    name: (symbol: string) => string;
    /** Send the trade that was waiting (the page's proposal request, told the entry digit printed). */
    trade: () => void;
    setPanel: PanelSetter;
    now: () => number;
    /** Oracle only: Over signals enter on EVEN digits, Under signals on ODD digits. Off (Overlord, others) when absent. */
    parityEntry?: boolean;
    /**
     * Oracle only: Over / Under trades enter on a pattern instead of one entry digit. Under: 3+ digits in a row between 5-9, then one
     * between 0-4. Over: the inverse. Even / Odd keep their entry digit. Off (Overlord, others) when absent.
     */
    patternEntry?: boolean;
};

type Target = { symbol: string; side: string; barrier: number; duration: number };
type Armed = Target & { lastAsideLog: number };
type Used = Target & { digit: number };
type Feed = {
    ws: SocketLike;
    symbol: string;
    loaded: boolean;
    unusable: boolean;
    lastEpoch: number;
    subscribedByMe: boolean;
    /** The newest digits of the market (history, then live), for the pattern entry. */
    recent: number[];
};

export const createEntryRunner = (io: EntryRunnerIo) => {
    const parityEntry = io.parityEntry === true;
    const patternEntry = io.patternEntry === true;
    const usesPattern = (side: string): boolean => patternEntry && patternRule(side) !== undefined;
    const runLab = new OverlordEntryLab({}, { parityEntry }); // read by Run: fresh history on every wait, then every live tick
    const scanLab = new OverlordEntryLab({}, { parityEntry }); // read by a scan for its signal, never disturbs a running one
    let feed: Feed | null = null;
    let armed: Armed | null = null;
    let used: Used | null = null;
    let entered: string | null = null; // the market whose entry digit already printed in this Run: from then on it trades continuously
    let shown: Target | null = null;
    let panelAt = Number.NEGATIVE_INFINITY;

    const panelOf = (lab: OverlordEntryLab, t: Target, phase: EntryPhase, digits: readonly number[] = []): EntryPanel => {
        const entry = lab.entry(t.symbol, t.side, t.barrier, t.duration, io.strict());
        const label = entry?.label ?? contractLabel(t.side, t.barrier);
        const rule = usesPattern(t.side) ? patternRule(t.side) : undefined;
        const run = rule ? patternRun(t.side, digits) : 0;
        return {
            market: t.symbol,
            marketName: io.name(t.symbol),
            side: t.side,
            barrier: t.barrier,
            duration: t.duration,
            label,
            phase,
            entry,
            minTicks: lab.minTicks,
            view: lab.view(t.symbol, t.side, t.barrier, t.duration),
            headline: rule ? patternHeadline(phase, t.side, run, label) : entryHeadline(phase, entry, label, lab.minTicks),
            parity: !rule && parityEntry && parityEntryDigits(t.side) ? (t.side === 'OVER' ? 'even' : 'odd') : null,
            pattern: rule ? { need: rule.need, run, against: rule.againstText, confirm: rule.confirmText } : null,
        };
    };

    /** Redraw the Entry Digit Lab panel for the contract being waited on (or the last one shown). */
    const show = (phase: EntryPhase, target?: Target | null) => {
        const t = target ?? armed ?? shown;
        if (!t) return;
        shown = { symbol: t.symbol, side: t.side, barrier: t.barrier, duration: t.duration };
        panelAt = io.now();
        io.setPanel(panelOf(runLab, shown, phase, feed && feed.symbol === shown.symbol ? feed.recent : []));
    };

    /** The trade that was waiting goes out without an entry digit because the lab could not read the market. */
    const fireWithoutEntry = (why: string) => {
        used = null;
        if (!armed) return;
        io.log(`⚠️ Entry digit unavailable (${why}). Trading this one without it.`);
        armed = null;
        io.trade();
    };

    /** One request: the market's recent history, plus its live ticks when nothing else already streams that market. */
    const ensureFeed = (market: string): boolean => {
        const ws = io.ws();
        if (!ws || ws.readyState !== WS_OPEN) return false;
        if (feed && feed.ws === ws && feed.symbol === market) return true; // loaded, or its request is on its way
        let subs = io.subs();
        if (subs.ws !== ws) {
            subs = { ws, symbols: new Set() };
            io.setSubs(subs);
        }
        const subscribedByMe = !subs.symbols.has(market);
        feed = { ws, symbol: market, loaded: false, unusable: false, lastEpoch: 0, subscribedByMe, recent: [] };
        ws.send(
            JSON.stringify({
                ticks_history: market,
                adjust_start_time: 1,
                count: ENTRY_HISTORY_TICKS,
                end: 'latest',
                style: 'ticks',
                ...(subscribedByMe ? { subscribe: 1 } : {}),
            })
        );
        subs.symbols.add(market);
        return true;
    };

    /** The history arrived but cannot be used: this market is traded without the entry digit until the next Run. */
    const unusable = (why: string) => {
        if (feed) feed.unusable = true;
        fireWithoutEntry(why);
    };

    return {
        /** A scan found a signal: its entry digit, from the history the scan holds. Null when it has none (also sets the panel). */
        scan(symbol: string, side: string, barrier: number, digits: readonly number[] | null | undefined): OverlordEntry | null {
            if (!io.enabled() || !isEntrySide(side) || !overlordSpec(side, barrier) || !digits) return null;
            if (!scanLab.load(symbol, digits)) {
                io.setPanel(null);
                return null;
            }
            const t = { symbol, side, barrier, duration: io.duration() };
            const panel = panelOf(scanLab, t, 'signal', digits);
            io.setPanel(panel);
            if (panel.pattern) {
                io.log(`🎯 ${panel.headline}`);
            } else if (panel.entry) {
                io.log(`🎯 Entry digit ${panel.entry.digit} (${panel.entry.strength}) for ${panel.entry.label} on ${io.name(symbol)}: ${panel.entry.note}`);
            }
            return panel.entry;
        },

        /** A trade is due. True: it waits for its entry digit (the caller sends nothing). False: it goes out as it is. */
        arm(side: string, barrier: number, duration: number): boolean {
            if (!io.enabled() || !isEntrySide(side) || !overlordSpec(side, barrier)) return false;
            const market = io.symbol();
            // The entry digit is only the way IN: once it has printed on this market, the Run keeps trading back to back without
            // waiting for it again. A new Run, a Stop or another market starts the wait over.
            if (market && entered === market) return false;
            if (!market || !ensureFeed(market)) return false;
            if (feed?.unusable) return false;
            if (!armed || armed.symbol !== market || armed.side !== side || armed.barrier !== barrier || armed.duration !== duration) {
                armed = { symbol: market, side, barrier, duration, lastAsideLog: Number.NEGATIVE_INFINITY };
                io.log(
                    usesPattern(side)
                        ? `⏳ Waiting for the entry pattern on ${io.name(market)} before trading ${contractLabel(side, barrier)}...`
                        : `⏳ Waiting for the entry digit on ${io.name(market)} before trading ${contractLabel(side, barrier)}...`
                );
            }
            if (feed?.loaded) show('waiting');
            return true;
        },

        /** The answer to the history request. True when it was this runner's request (the page then ignores the message). */
        onHistory(data: HistoryReply): boolean {
            const symbol = data.echo_req?.ticks_history;
            if (!symbol || !feed || feed.symbol !== symbol) return false;
            const prices = data.history?.prices;
            const times = data.history?.times;
            if (!Array.isArray(prices) || prices.length === 0) {
                unusable('no ticks came back');
                return true;
            }
            const digits = prices.map(p => digitOfQuote(p, data.pip_size));
            if (digits.some(d => d === null)) {
                unusable('the ticks could not be read');
                return true;
            }
            if (!runLab.load(symbol, digits as number[])) {
                unusable(`only ${digits.length} ticks, ${runLab.minTicks} needed`);
                return true;
            }
            feed.loaded = true;
            feed.recent = (digits as number[]).slice(-PATTERN_TAIL);
            feed.lastEpoch = Number(Array.isArray(times) ? times[times.length - 1] : 0) || 0;
            if (armed) show('waiting');
            return true;
        },

        /** The history request was refused: this trade goes out without it and the next trade asks again. True when it was this runner's request. */
        onHistoryError(echo: { ticks_history?: string } | undefined, message?: string): boolean {
            const symbol = echo?.ticks_history;
            if (!symbol || !feed || feed.symbol !== symbol) return false;
            if (feed.subscribedByMe) io.subs().symbols.delete(symbol);
            feed = null;
            fireWithoutEntry(message || 'the market history did not arrive');
            return true;
        },

        /** Every live tick of every stream on the socket: the lab moves on, and a trade that is due fires on its entry digit. */
        onTick(tick: LiveTick): void {
            if (!feed || !feed.loaded || !tick || tick.symbol !== feed.symbol) return;
            const epoch = Number(tick.epoch) || 0;
            if (epoch && epoch <= feed.lastEpoch) return; // already in the history, or already counted
            if (epoch) feed.lastEpoch = epoch;
            const digit = digitOfQuote(tick.quote, tick.pip_size);
            if (digit === null) return;
            runLab.observe(feed.symbol, digit);
            const before = feed.recent; // the digits that came before this one: the run the pattern counts
            feed.recent = [...before, digit].slice(-PATTERN_TAIL);

            const stale = io.now() - panelAt >= ENTRY_PANEL_EVERY_MS;
            if (!armed || armed.symbol !== feed.symbol) {
                if (shown && stale) show(used ? 'entered' : 'idle');
                return;
            }
            const due = armed;
            if (usesPattern(due.side)) {
                const run = patternRun(due.side, before);
                if (patternGate(due.side, run, digit).fire) {
                    armed = null;
                    entered = due.symbol;
                    used = null; // there is no single entry digit to weigh this trade against
                    io.log(
                        `🎯 ${run} digits in a row, then a ${digit} confirmed on ${io.name(due.symbol)}: sending ${contractLabel(due.side, due.barrier)} now.`
                    );
                    show('entered', due);
                    io.trade();
                    return;
                }
                if (stale) show('waiting', due);
                return;
            }
            const entry = runLab.entry(due.symbol, due.side, due.barrier, due.duration, io.strict());
            const decision = entryGate(entry, digit);
            if (decision.fire) {
                armed = null;
                entered = due.symbol;
                used = { symbol: due.symbol, side: due.side, barrier: due.barrier, duration: due.duration, digit };
                io.log(`🎯 Entry digit ${digit} printed on ${io.name(due.symbol)}: sending ${contractLabel(due.side, due.barrier)} now.`);
                show('entered', due);
                io.trade();
                return;
            }
            if (stale) show('waiting', due);
            if ((decision.reason === 'not-usable' || decision.reason === 'no-entry') && io.now() - due.lastAsideLog >= ENTRY_ASIDE_LOG_MS) {
                due.lastAsideLog = io.now();
                io.log(`⏸ ${entryHeadline('waiting', entry, contractLabel(due.side, due.barrier), runLab.minTicks)}`);
            }
        },

        /** The trade that was entered on an entry digit settled (real or paper): the lab counts it against that digit. */
        record(won: boolean): void {
            if (!used) return;
            const u = used;
            used = null;
            const line = runLab.record(u.symbol, u.side, u.barrier, u.duration, u.digit, won);
            if (line) io.log(`🎯 ${line}`);
            if (shown) show('idle');
        },

        /** A trade went out that has no entry digit: its result must not count against one. */
        clearUsed(): void {
            used = null;
        },

        /** Drop the trade that was waiting (Stop, or a new Run). */
        disarm(): void {
            armed = null;
            used = null;
            entered = null; // a new Run (or Stop) waits for its own first entry digit
        },

        /** Stop: the wait is dropped, the panel stays as a record. */
        stopped(): void {
            io.setPanel(p =>
                p ? { ...p, phase: 'idle', headline: p.pattern ? patternHeadline('idle', p.side, p.pattern.run, p.label) : entryHeadline('idle', p.entry, p.label, p.minTicks) } : p
            );
        },

        /** The page released its tick streams: the next wait reads fresh history. */
        release(): void {
            feed = null;
        },

        /** The entry digit that sent the trade now open, for the page's records. Null when it went out without one. */
        get usedDigit(): number | null {
            return used ? used.digit : null;
        },

        /** Test and page helpers. */
        get waiting(): boolean {
            return armed !== null;
        },
    };
};

export type EntryRunner = ReturnType<typeof createEntryRunner>;
