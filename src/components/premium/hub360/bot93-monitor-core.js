// Bot 93 market monitor: watches all 13 Bot 93 markets, keeps the six one-tick observers per market, and produces ONE
// plain answer (RUN / WAIT / DO NOT RUN) plus the reasons behind it.
//
// It runs in the browser for as long as the app is open (on every tab, not only this one) and saves its state so a
// later visit does not start from zero. It cannot watch while the app is closed: that time is recorded as a gap.
// It never buys anything.
import { BOT93_DEFAULTS, BOT93_MARKETS, assessBot93Market } from './bot93-regime-engine';
import {
    OBSERVER_DEFS,
    createObserver,
    dropPending,
    feedObserver,
    observerStats,
    restoreObserver,
    serializeObserver,
} from './bot93-observers';
import { START_UP_STATES, VERDICT_DEFAULTS, marketVerdict, overallVerdict, settle } from './bot93-verdict';

export const MONITOR_STORAGE_KEY = 'apex-sentinel:bot93-intel:v2';
const EVENT_LIMIT = 150;
const GAP_LIMIT = 20;
const HISTORY_LIMIT = 240;
const HISTORY_EVERY_MS = 30000;
const AWAY_GAP_MS = 60000;
const MARKET_VERDICT_CONFIRM = { FAVOURABLE: 3, NEUTRAL: 3, HOSTILE: 2, COLLECTING: 1 };

export const marketName = symbol => {
    const hz = /^1HZ(\d+)V$/.exec(symbol);
    if (hz) return `Volatility ${hz[1]} (1s)`;
    const r = /^R_(\d+)$/.exec(symbol);
    return r ? `Volatility ${r[1]}` : symbol;
};

const safeParse = raw => {
    try {
        const value = JSON.parse(raw || 'null');
        return value && typeof value === 'object' ? value : null;
    } catch {
        return null;
    }
};

export const createBot93Monitor = ({ bus, storage = null, now = Date.now, evalMs = 2000, saveMs = 5000, options = {} }) => {
    const cfg = { ...BOT93_DEFAULTS, ...VERDICT_DEFAULTS, gapMs: 20000, ...options };
    const listeners = new Set();
    const markets = new Map();
    const events = []; // newest first
    const gaps = [];
    let running = false;
    let startedAt = null;
    let busStatus = 'idle';
    let unsubs = [];
    let evalTimer = null;
    let saveTimer = null;
    let persistDirty = false;
    let overallMemory = null;
    let overallSince = null;
    let shownVerdict = null;
    let sinceVisit = null;
    let seq = 0;
    const lastEventAt = new Map();
    let snapshot = null;

    const addEvent = (event, dedupeKey = null, dedupeMs = 0) => {
        const t = now();
        if (dedupeKey && t - (lastEventAt.get(dedupeKey) || 0) < dedupeMs) return;
        if (dedupeKey) lastEventAt.set(dedupeKey, t);
        seq += 1;
        events.unshift({ id: `${t}-${seq}`, t, severity: 'info', symbol: null, ...event });
        if (events.length > EVENT_LIMIT) events.length = EVENT_LIMIT;
        persistDirty = true;
    };

    const newRecord = symbol => ({
        symbol,
        lastT: 0,
        counts: { live: 0, backfilled: 0 },
        observers: Object.fromEntries(OBSERVER_DEFS.map(def => [def.id, createObserver(def)])),
        dirty: true,
        // Trades of this market on its own ticks: entry tick, then the exit tick that settles it. Only exits count.
        chain: { t: 0, pending: false, exits: [], exitT: 0, usedT: 0 },
        assessment: null,
        verdict: null,
        vMemory: null,
        rMemory: null,
        regimeSince: now(),
        regimePrev: null,
        stale: false,
        history: [],
        lastHistoryAt: 0,
    });

    const markGap = (rec, from, to, quiet) => {
        OBSERVER_DEFS.forEach(def => dropPending(rec.observers[def.id]));
        if (!quiet) {
            addEvent(
                { severity: 'warn', symbol: rec.symbol, type: 'gap', title: `${rec.symbol}: ticks were missed`, detail: `No ticks between ${new Date(from).toLocaleTimeString()} and ${new Date(to).toLocaleTimeString()}. The open entry was dropped so no trade spans the gap.` },
                `gap:${rec.symbol}`,
                60000
            );
        }
    };

    const feedChain = (rec, t, digit) => {
        const { chain } = rec;
        if (!Number.isFinite(t) || t <= chain.t || !Number.isInteger(digit)) return;
        if (chain.t && t - chain.t > cfg.gapMs) chain.pending = false; // never pair an entry across a gap
        chain.t = t;
        if (!chain.pending) {
            chain.pending = true;
            return;
        }
        chain.pending = false;
        chain.exitT = t;
        chain.exits.push(digit);
        if (chain.exits.length > cfg.scoreTicks) chain.exits.shift();
        rec.dirty = true; // a market is re-read when ITS next trade settles, so each one runs on its own clock
    };

    const feedTick = (rec, t, digit, source) => {
        if (!Number.isFinite(t) || t <= rec.lastT || !Number.isInteger(digit)) return false;
        if (rec.lastT && t - rec.lastT > cfg.gapMs) markGap(rec, rec.lastT, t, source === 'backfilled');
        rec.lastT = t;
        OBSERVER_DEFS.forEach(def => feedObserver(rec.observers[def.id], def, digit));
        rec.counts[source] += 1;
        persistDirty = true;
        return true;
    };

    const onHistory = (symbol, ticks) => {
        const rec = markets.get(symbol);
        if (!rec || !Array.isArray(ticks)) return;
        // The long history holds enough ticks for 1000 trades; the plain history holds only 500.
        const list = bus.getLongTicks?.(symbol) ?? ticks;
        const digits = bus.getLongDigits?.(symbol) ?? bus.getDigits(symbol);
        if (digits.length !== list.length) return; // never pair ticks with misaligned digits
        for (let i = 0; i < list.length; i += 1) {
            feedChain(rec, list[i].t, digits[i]);
            feedTick(rec, list[i].t, digits[i], 'backfilled');
        }
    };

    const onTick = (symbol, tick) => {
        const rec = markets.get(symbol);
        if (!rec || !tick) return;
        const digits = bus.getDigits(symbol);
        if (!digits.length) return;
        feedChain(rec, tick.t, digits[digits.length - 1]);
        feedTick(rec, tick.t, digits[digits.length - 1], 'live');
    };

    const healthOf = rec => {
        const recent = rec.observers.under7.recent;
        const wins = recent.reduce((sum, value) => sum + value, 0);
        return { trades: recent.length, rate: recent.length ? (wins / recent.length) * 100 : null };
    };

    const evaluateMarket = (rec, t) => {
        const assessment = assess(rec.symbol);
        rec.assessment = assessment;
        rec.verdict = marketVerdict(assessment, healthOf(rec), cfg);

        // Regime label: shown only after it holds for 3 evaluations, so it does not flip on every tick.
        const regime = settle(rec.rMemory, assessment.regime, 3);
        const previousRegime = rec.rMemory?.shown;
        rec.rMemory = regime.memory;
        if (regime.changed) {
            // Leaving a start-up state is not news; only real regime changes are recorded.
            if (previousRegime && !START_UP_STATES.includes(previousRegime)) {
                rec.regimePrev = previousRegime;
                rec.regimeSince = t;
                addEvent({ severity: 'info', symbol: rec.symbol, type: 'regime', title: `${rec.symbol}: regime ${previousRegime} → ${regime.memory.shown}`, detail: `Digit shift ${assessment.divergence === null ? '–' : assessment.divergence.toFixed(3)}, fluctuation ${assessment.fluctuation ? assessment.fluctuation.score.toFixed(0) : '–'}/100, danger ${assessment.danger}/100.` });
            }
        }

        const previous = rec.vMemory?.shown;
        const settled = settle(rec.vMemory, rec.verdict.state, MARKET_VERDICT_CONFIRM);
        rec.vMemory = settled.memory;
        if (settled.changed && previous && !START_UP_STATES.includes(previous) && (settled.memory.shown === 'FAVOURABLE' || settled.memory.shown === 'HOSTILE' || previous === 'FAVOURABLE' || previous === 'HOSTILE')) {
            const bad = settled.memory.shown === 'HOSTILE';
            addEvent({
                severity: bad ? 'bad' : settled.memory.shown === 'FAVOURABLE' ? 'good' : 'info',
                symbol: rec.symbol,
                type: 'market',
                title: `${rec.symbol}: ${previous} → ${settled.memory.shown}`,
                detail: rec.verdict.summary,
            });
        }
        if (rec.vMemory.shown === 'FAVOURABLE' && assessment.strategyQualified) {
            addEvent({ severity: 'good', symbol: rec.symbol, type: 'entry', title: `${rec.symbol}: Bot 93 entry confirmed`, detail: `Score ${assessment.score.scorePct}%. Bot 93 would qualify this market on the latest tick.` }, `entry:${rec.symbol}`, 45000);
        }

        if (t - rec.lastHistoryAt >= HISTORY_EVERY_MS && assessment.score.ready) {
            rec.lastHistoryAt = t;
            rec.history.push({ t, danger: assessment.danger, fluct: assessment.fluctuation ? Math.round(assessment.fluctuation.score) : null, score: assessment.score.scorePct, state: rec.vMemory.shown });
            if (rec.history.length > HISTORY_LIMIT) rec.history.shift();
        }
        rec.dirty = false;
        persistDirty = true;
    };

    const assess = symbol =>
        assessBot93Market(markets.get(symbol)?.chain.exits ?? [], {
            symbol,
            mode: 'normal',
            minScorePct: cfg.minScorePct,
            dangerLimit: cfg.dangerLimit,
            shiftLimit: cfg.shiftLimit,
        });

    /**
     * May a bot buy on this market now? Only if the card shows FAVOURS, every check still passes on the latest
     * trades, and the market's last tick was an exit, so that the next tick is a fresh entry. One buy per exit.
     */
    const isCleared = symbol => {
        const rec = markets.get(symbol);
        if (!running || !rec || rec.vMemory?.shown !== 'FAVOURABLE') return false;
        if (rec.chain.pending || rec.chain.exitT === rec.chain.usedT) return false;
        if (!(bus.getAgeMs(symbol) <= cfg.staleAfterMs)) return false;
        try {
            return marketVerdict(assess(symbol), healthOf(rec), cfg).state === 'FAVOURABLE';
        } catch {
            return false;
        }
    };

    const markTraded = symbol => {
        const rec = markets.get(symbol);
        if (rec) rec.chain.usedT = rec.chain.exitT;
    };

    /** Seconds between this market's own ticks, measured from the latest 30. */
    const tickSeconds = symbol => {
        const recent = bus.getTicks?.(symbol)?.slice(-31) ?? [];
        if (recent.length < 2) return null;
        return (recent[recent.length - 1].t - recent[0].t) / (recent.length - 1) / 1000;
    };

    const rowOf = (rec, t) => {
        const a = rec.assessment;
        const ageMs = bus.getAgeMs(rec.symbol);
        const ready = Boolean(a?.score?.ready);
        return {
            symbol: rec.symbol,
            name: marketName(rec.symbol),
            tickSeconds: tickSeconds(rec.symbol),
            state: rec.vMemory?.shown ?? 'COLLECTING',
            raw: rec.verdict?.state ?? 'COLLECTING',
            summary: rec.verdict?.summary ?? 'Collecting ticks',
            checks: rec.verdict?.checks ?? [],
            stale: rec.stale,
            ageMs,
            sample: a?.sampleSize ?? 0,
            scorePct: ready ? a.score.scorePct : 0,
            scoreParts: ready ? a.score.components : [],
            digit0Pct: ready ? a.score.digit0Pct : null,
            digit9Pct: ready ? a.score.digit9Pct : null,
            redDigit: ready ? a.score.redDigit : null,
            riseDigit: ready ? a.score.riseDigit : null,
            replay: a?.replay ?? null,
            entryNow: Boolean(a?.strategyQualified),
            regime: rec.rMemory?.shown ?? 'INSUFFICIENT DATA',
            regimeSince: rec.regimeSince,
            regimePrev: rec.regimePrev,
            lowerRegime: a?.lowerRegime ?? null,
            danger: a ? a.danger : null,
            dangerParts: a?.dangerParts ?? null,
            fluctuation: a?.fluctuation ? a.fluctuation.score : null,
            entropy: a?.entropy ?? null,
            underRate: a?.underRate ?? null,
            bayesian: a?.bayesian ?? null,
            kalman: a?.kalman ?? null,
            lossAcceleration: a?.lossAcceleration ?? null,
            lossCusum: a?.lossCusum ?? null,
            recoveryWins: a?.recoveryWins ?? null,
            observers: OBSERVER_DEFS.map(def => observerStats(rec.observers[def.id], def)),
            counts: { ...rec.counts },
            history: rec.history.slice(),
            counted: t,
        };
    };

    const evaluate = () => {
        const t = now();
        const rows = [];
        markets.forEach(rec => {
            const age = bus.getAgeMs(rec.symbol);
            const stale = !(age <= cfg.staleAfterMs);
            if (stale !== rec.stale) {
                rec.stale = stale;
                if (stale && t - (startedAt || t) > 20000) addEvent({ severity: 'warn', symbol: rec.symbol, type: 'stale', title: `${rec.symbol}: price stream stopped`, detail: 'No tick for over 15 seconds. This market is left out of the answer until it returns.' }, `stale:${rec.symbol}`, 60000);
                if (!stale && rec.counts.live > 0) addEvent({ severity: 'info', symbol: rec.symbol, type: 'resumed', title: `${rec.symbol}: price stream is back`, detail: 'Ticks are arriving again.' }, `resume:${rec.symbol}`, 60000);
            }
            if (rec.dirty || !rec.assessment) {
                try {
                    evaluateMarket(rec, t);
                } catch (error) {
                    // One market failing must not stop the others.
                    rec.assessment = null;
                    rec.verdict = { state: 'COLLECTING', checks: [], hostile: [], summary: 'Analysis error on this market' };
                    rec.dirty = false;
                }
            }
            rows.push(rowOf(rec, t));
        });

        const raw = overallVerdict(
            rows.map(row => ({ symbol: row.symbol, state: row.state, scorePct: row.scorePct, danger: row.danger ?? 100, stale: row.stale })),
            cfg
        );
        const first = !overallMemory;
        const previousShown = overallMemory?.shown;
        const settled = settle(overallMemory, raw.state, cfg.confirmEvals);
        overallMemory = settled.memory;
        if (settled.changed) {
            if (first) {
                if (!(sinceVisit && sinceVisit.previousState === raw.state && overallSince)) overallSince = t;
            } else {
                overallSince = t;
                if (!START_UP_STATES.includes(previousShown)) addEvent({
                    severity: raw.state === 'RUN' ? 'good' : raw.state === 'DO NOT RUN' ? 'bad' : 'warn',
                    type: 'verdict',
                    title: `Answer changed: ${previousShown} → ${raw.state}`,
                    detail: raw.sentence,
                });
            }
        }
        // Counts and wording stay fresh while the shown answer holds; a pending change keeps the old wording.
        if (settled.changed || !shownVerdict || raw.state === overallMemory.shown) shownVerdict = raw;
        else shownVerdict = { ...shownVerdict, counts: raw.counts };
        const live = rows.filter(row => !row.stale).length;
        let feed = 'live';
        if (!live) feed = startedAt && t - startedAt < 20000 ? 'connecting' : 'down';
        else if (live < rows.length) feed = 'partial';

        snapshot = {
            running,
            feed,
            busStatus,
            updatedAt: t,
            startedAt,
            minScorePct: cfg.minScorePct,
            verdict: { ...shownVerdict, state: overallMemory.shown, since: overallSince, pending: raw.state !== overallMemory.shown ? raw.state : null },
            markets: rows,
            events: events.slice(),
            gaps: gaps.slice(),
            sinceVisit,
        };
        listeners.forEach(listener => listener());
    };

    const save = () => {
        if (!storage || !persistDirty) return;
        persistDirty = false;
        const out = {};
        markets.forEach(rec => {
            out[rec.symbol] = {
                lastT: rec.lastT,
                counts: rec.counts,
                observers: Object.fromEntries(OBSERVER_DEFS.map(def => [def.id, serializeObserver(rec.observers[def.id])])),
                regime: rec.rMemory?.shown ?? null,
                regimeSince: rec.regimeSince,
                regimePrev: rec.regimePrev,
                history: rec.history,
            };
        });
        try {
            storage.setItem(
                MONITOR_STORAGE_KEY,
                JSON.stringify({ v: 2, savedAt: now(), events: events.slice(0, EVENT_LIMIT), gaps, overall: { state: overallMemory?.shown ?? null, since: overallSince, sentence: shownVerdict?.sentence ?? null }, markets: out })
            );
        } catch {
            // Storage can be full or blocked: monitoring carries on without saving.
        }
    };

    const restore = () => {
        const t = now();
        const saved = storage ? safeParse(storage.getItem(MONITOR_STORAGE_KEY)) : null;
        if (!saved || saved.v !== 2) return;
        if (Array.isArray(saved.events)) events.push(...saved.events.filter(e => e && typeof e.t === 'number').slice(0, EVENT_LIMIT));
        if (Array.isArray(saved.gaps)) gaps.push(...saved.gaps.filter(g => g && Number.isFinite(g.from) && Number.isFinite(g.to)).slice(-GAP_LIMIT));
        const savedMarkets = saved.markets && typeof saved.markets === 'object' ? saved.markets : {};
        markets.forEach(rec => {
            const s = savedMarkets[rec.symbol];
            if (!s) return;
            rec.lastT = Number.isFinite(s.lastT) ? s.lastT : 0;
            rec.counts = { live: Number(s.counts?.live) || 0, backfilled: Number(s.counts?.backfilled) || 0 };
            OBSERVER_DEFS.forEach(def => {
                rec.observers[def.id] = restoreObserver(def, s.observers?.[def.id]);
            });
            if (typeof s.regime === 'string') rec.rMemory = { shown: s.regime, candidate: s.regime, count: 0 };
            if (Number.isFinite(s.regimeSince)) rec.regimeSince = s.regimeSince;
            rec.regimePrev = typeof s.regimePrev === 'string' ? s.regimePrev : null;
            rec.history = Array.isArray(s.history) ? s.history.filter(p => p && Number.isFinite(p.t)).slice(-HISTORY_LIMIT) : [];
            rec.lastHistoryAt = rec.history.length ? rec.history[rec.history.length - 1].t : 0;
        });
        const savedAt = Number(saved.savedAt);
        if (Number.isFinite(savedAt) && t - savedAt > AWAY_GAP_MS) {
            gaps.push({ from: savedAt, to: t });
            if (gaps.length > GAP_LIMIT) gaps.splice(0, gaps.length - GAP_LIMIT);
            addEvent({ severity: 'warn', type: 'gap', title: 'Monitoring was not running while the app was closed', detail: `From ${new Date(savedAt).toLocaleString()} to ${new Date(t).toLocaleString()}. Nothing was watched in that time; open entries were dropped.` });
        }
        sinceVisit = {
            savedAt: Number.isFinite(savedAt) ? savedAt : null,
            awayMs: Number.isFinite(savedAt) ? t - savedAt : null,
            previousState: saved.overall?.state ?? null,
            previousSentence: saved.overall?.sentence ?? null,
            previousSince: saved.overall?.since ?? null,
        };
        if (saved.overall?.since) overallSince = saved.overall.since;
    };

    const start = () => {
        if (running) return;
        running = true;
        startedAt = now();
        BOT93_MARKETS.forEach(symbol => {
            if (!markets.has(symbol)) markets.set(symbol, newRecord(symbol));
        });
        restore();
        unsubs = [
            bus.subscribe(BOT93_MARKETS),
            bus.onHistory(onHistory),
            bus.onTick(onTick),
            bus.onStatus(status => {
                busStatus = status;
            }),
        ];
        evalTimer = setInterval(evaluate, evalMs);
        saveTimer = setInterval(save, saveMs);
        evaluate();
    };

    const stop = () => {
        if (!running) return;
        running = false;
        clearInterval(evalTimer);
        clearInterval(saveTimer);
        evalTimer = null;
        saveTimer = null;
        persistDirty = true;
        save();
        unsubs.forEach(off => {
            try {
                off?.();
            } catch {
                // already released
            }
        });
        unsubs = [];
        evaluate();
    };

    return {
        start,
        stop,
        flush: () => {
            persistDirty = true;
            save();
        },
        evaluateNow: evaluate,
        subscribe: listener => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        getSnapshot: () => snapshot,
        setMinScore: value => {
            const n = Math.min(100, Math.max(0, Math.round(Number(value))));
            if (!Number.isFinite(n) || n === cfg.minScorePct) return;
            cfg.minScorePct = n;
            markets.forEach(rec => {
                rec.dirty = true;
            });
            evaluate();
        },
        dismissSinceVisit: () => {
            sinceVisit = null;
            evaluate();
        },
        isRunning: () => running,
        isCleared,
        markTraded,
        getExitDigits: symbol => markets.get(symbol)?.chain.exits.slice() ?? [],
    };
};
