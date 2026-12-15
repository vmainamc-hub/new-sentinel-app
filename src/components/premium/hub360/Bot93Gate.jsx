import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { contract_stages } from '@/constants/contract-stage';
import { run_panel as run_panel_tabs } from '@/constants/run-panel';
import { observer } from '@/external/bot-skeleton';
import { derivBus } from '@/external/tick-bus/tick-bus';
import { useStore } from '@/hooks/useStore';
import { PremiumDerivApiService, tradingErrorMessage } from '@/services/premium-deriv-api.service';
import {
    BOT93_DEFAULTS,
    BOT93_MARKETS,
    assessBot93Market,
    selectBot93Candidate,
} from './bot93-regime-engine';
import {
    buildBuyParameters,
    MARTINGALE_DEFAULTS,
    createRealLedger,
    createSplitMartingale,
    isContractSettled,
    limitReached,
    readLimit,
    readMoney,
    settleReal,
} from './bot93-real-trade';
import { useHub360Module } from './use-hub360-module';
import './Bot93Gate.css';

const HISTORY_KEY = 'apex-sentinel:bot93-regime-gate:history:v1';
const SHADOW_KEY = 'apex-sentinel:bot93-regime-gate:shadow:v1';
const REAL_CONFIG_KEY = 'apex-bot93-gate-real-config';
const REAL_MODULE_ID = 'hub360-bot93-gate';
const MAX_BUY_FAILURES = 3;
const emptyReal = { runs: 0, wins: 0, losses: 0, profit: 0, compared: 0, sameResult: 0, differentResult: 0, differentTick: 0, open: 0 };

const defaultRealConfig = {
    stake: '1',
    takeProfit: '20',
    stopLoss: '50',
    martingale: true,
    parts: String(MARTINGALE_DEFAULTS.parts),
    capMult: String(MARTINGALE_DEFAULTS.capMult),
    maxLossLevel: String(MARTINGALE_DEFAULTS.maxLossLevel),
    recStopMult: String(MARTINGALE_DEFAULTS.recStopMult),
    cooldownAfter: String(MARTINGALE_DEFAULTS.cooldownAfter),
    cooldownTicks: String(MARTINGALE_DEFAULTS.cooldownTicks),
};

const positiveInt = (value, fallback) => {
    const number = Math.floor(Number(value));
    return Number.isFinite(number) && number >= 1 ? number : fallback;
};

const loadRealConfig = () => {
    try {
        const saved = JSON.parse(window.localStorage.getItem(REAL_CONFIG_KEY) || '{}');
        return { ...defaultRealConfig, ...Object.fromEntries(Object.keys(defaultRealConfig).map(key => [key, saved[key] === undefined ? defaultRealConfig[key] : typeof defaultRealConfig[key] === 'boolean' ? Boolean(saved[key]) : String(saved[key])])) };
    } catch {
        return { ...defaultRealConfig };
    }
};

const marketName = symbol => {
    if (symbol.startsWith('1HZ')) return `Volatility ${symbol.replace('1HZ', '').replace('V', '')} (1s) Index`;
    if (symbol.startsWith('R_')) return `Volatility ${symbol.replace('R_', '')} Index`;
    return symbol;
};
const HISTORY_LIMIT = 5000;
const PERSIST_DELAY_MS = 2500;

const emptyStats = { trades: 0, wins: 0, losses: 0, winRate: null, pending: null, lastResult: null };

const loadHistory = () => {
    try {
        const saved = JSON.parse(window.localStorage.getItem(HISTORY_KEY) || '{}');
        return Object.fromEntries(BOT93_MARKETS.map(symbol => {
            const rows = Array.isArray(saved[symbol]) ? saved[symbol] : [];
            const clean = rows
                .filter(row => Number.isFinite(Number(row.t)) && Number.isInteger(Number(row.d)) && Number(row.d) >= 0 && Number(row.d) <= 9)
                .map(row => ({ t: Number(row.t), d: Number(row.d) }))
                .sort((a, b) => a.t - b.t);
            const unique = [...new Map(clean.map(row => [row.t, row])).values()];
            return [symbol, unique.slice(-HISTORY_LIMIT)];
        }));
    } catch {
        return Object.fromEntries(BOT93_MARKETS.map(symbol => [symbol, []]));
    }
};

const loadShadowState = () => {
    try {
        const saved = JSON.parse(window.localStorage.getItem(SHADOW_KEY) || '{}');
        const results = Array.isArray(saved.results) ? saved.results.slice(-250) : [];
        // A page reload breaks the tick stream, so an unsettled one-tick shadow contract must not be settled against a later tick.
        const pending = null;
        const consumed = saved.consumed && typeof saved.consumed === 'object' ? saved.consumed : {};
        return { results, pending, consumed, lastMarketIndex: Number.isInteger(saved.lastMarketIndex) ? saved.lastMarketIndex : -1 };
    } catch {
        return { results: [], pending: null, consumed: {}, lastMarketIndex: -1 };
    }
};

const initialShadow = loadShadowState();

const mergeRows = (current, incoming) => {
    const byTime = new Map();
    [...current, ...incoming].forEach(row => {
        if (Number.isFinite(row.t) && Number.isInteger(row.d) && row.d >= 0 && row.d <= 9) byTime.set(row.t, row);
    });
    return [...byTime.values()].sort((a, b) => a.t - b.t).slice(-HISTORY_LIMIT);
};

const getMarketAgeMs = (symbol, latest) => {
    if (!latest) return Number.POSITIVE_INFINITY;
    return Math.max(derivBus.getAgeMs(symbol), Date.now() - latest.t);
};

const formatAge = ms => {
    if (!Number.isFinite(ms)) return 'NO FEED';
    if (ms < 1000) return 'LIVE';
    return `${Math.floor(ms / 1000)}s ago`;
};

const scoreTone = value => value >= 70 ? 'good' : value >= 50 ? 'mid' : 'low';

const Bot93Gate = () => {
    const [monitoring, setMonitoring] = useState(true);
    const [mode, setMode] = useState(() => {
        try { return window.localStorage.getItem('apex-bot93-gate-mode') === 'recovery' ? 'recovery' : 'normal'; }
        catch { return 'normal'; }
    });
    const [recoveryStopActive, setRecoveryStopActive] = useState(() => {
        try { return window.localStorage.getItem('apex-bot93-gate-recovery-stop') === 'true'; }
        catch { return false; }
    });
    const [cooldownActive, setCooldownActive] = useState(() => {
        try { return window.localStorage.getItem('apex-bot93-gate-cooldown') === 'true'; }
        catch { return false; }
    });
    const [minScorePct, setMinScorePct] = useState(() => {
        try {
            const raw = window.localStorage.getItem('apex-bot93-gate-min-score');
            if (raw === null) return BOT93_DEFAULTS.minScorePct;
            const stored = Number(raw);
            return Number.isFinite(stored) && stored >= 0 && stored <= 100 ? stored : BOT93_DEFAULTS.minScorePct;
        } catch { return BOT93_DEFAULTS.minScorePct; }
    });
    const [feedStatus, setFeedStatus] = useState('idle');
    const [snapshot, setSnapshot] = useState({ rows: [], decision: 'WAIT', candidate: null, reasons: [], updatedAt: null, shadowRisk: false, shadowLossStreak: 0 });
    const [selectedSymbol, setSelectedSymbol] = useState('1HZ10V');
    const [shadowStats, setShadowStats] = useState(() => {
        const wins = initialShadow.results.filter(item => item.won).length;
        const losses = initialShadow.results.length - wins;
        return {
            ...emptyStats,
            trades: initialShadow.results.length,
            wins,
            losses,
            winRate: initialShadow.results.length ? (wins / initialShadow.results.length) * 100 : null,
            pending: initialShadow.pending,
            lastResult: initialShadow.results[initialShadow.results.length - 1] || null,
        };
    });
    const [lastEvent, setLastEvent] = useState(null);
    const historiesRef = useRef(null);
    if (!historiesRef.current) historiesRef.current = loadHistory();
    const modeRef = useRef(mode);
    const cooldownRef = useRef(cooldownActive);
    const recoveryStopRef = useRef(recoveryStopActive);
    const minScoreRef = useRef(minScorePct);
    const pendingRef = useRef(initialShadow.pending);
    const resultsRef = useRef(initialShadow.results);
    const consumedRef = useRef(initialShadow.consumed);
    const lastMarketIndexRef = useRef(initialShadow.lastMarketIndex);
    const persistTimerRef = useRef(null);

    modeRef.current = mode;
    cooldownRef.current = cooldownActive;
    recoveryStopRef.current = recoveryStopActive;
    minScoreRef.current = minScorePct;

    // ---- Real trading: every shadow contract is also bought for real on the account the app is logged into ----
    const store = useStore();
    const { transactions, journal, summary_card, run_panel, client } = store || {};
    const [realConfig, setRealConfig] = useState(loadRealConfig);
    const [realRunning, setRealRunning] = useState(false);
    const [realStats, setRealStats] = useState(emptyReal);
    const [realMessage, setRealMessage] = useState('');
    const realConfigRef = useRef(realConfig);
    const realRunningRef = useRef(false);
    const ledgerRef = useRef(createRealLedger());
    const realTradesRef = useRef(new Map());
    const boughtKeysRef = useRef(new Set());
    const buyFailuresRef = useRef(0);
    const placeRealTradeRef = useRef(null);
    const shadowSettledRef = useRef(null);
    const martingaleRef = useRef(null);
    const cooldownUntilRef = useRef(0);
    const buyInFlightRef = useRef(false);

    realConfigRef.current = realConfig;
    useHub360Module(REAL_MODULE_ID, realRunning);

    useEffect(() => {
        try { window.localStorage.setItem(REAL_CONFIG_KEY, JSON.stringify(realConfig)); } catch { /* storage unavailable */ }
    }, [realConfig]);

    const refreshRealStats = useCallback(() => {
        const open = [...realTradesRef.current.values()].filter(trade => !trade.settled).length;
        setRealStats({ ...ledgerRef.current.summary(), open, martingale: martingaleRef.current?.snapshot() ?? null });
    }, []);

    const publishToRunPanel = useCallback(contract => {
        try {
            transactions?.onBotContractEvent?.(contract);
            summary_card?.onBotContractEvent?.(contract);
        } catch (error) {
            console.warn('Bot 93 Gate could not update the Run panel:', error);
        }
    }, [summary_card, transactions]);

    const stopReal = useCallback((reason = 'Real trading stopped.') => {
        const hasOpen = [...realTradesRef.current.values()].some(trade => !trade.settled);
        realRunningRef.current = false;
        setRealRunning(false);
        run_panel?.setIsRunning?.(false);
        if (hasOpen) run_panel?.setContractStage?.(contract_stages.IS_STOPPING);
        else {
            run_panel?.setHasOpenContract?.(false);
            run_panel?.setContractStage?.(contract_stages.NOT_RUNNING);
        }
        setRealMessage(reason);
    }, [run_panel]);

    const startReal = useCallback(() => {
        if (realRunningRef.current) return;
        if (!client?.loginid) {
            setRealMessage('Log in to your Deriv account (demo or real) before starting real trading.');
            return;
        }
        const stake = readMoney(realConfigRef.current.stake);
        if (stake === null) {
            setRealMessage('Enter a stake above 0.');
            return;
        }
        if (!client.is_virtual && !window.confirm(`Bot 93 Gate will place REAL-MONEY trades on ${client.loginid}: one ${stake} ${client.currency} Under contract for every shadow run, until you stop it or a limit is hit. Continue?`)) {
            return;
        }
        const config = realConfigRef.current;
        ledgerRef.current = createRealLedger();
        realTradesRef.current = new Map();
        boughtKeysRef.current = new Set();
        buyFailuresRef.current = 0;
        buyInFlightRef.current = false;
        cooldownUntilRef.current = 0;
        martingaleRef.current = config.martingale
            ? createSplitMartingale(stake, {
                parts: positiveInt(config.parts, MARTINGALE_DEFAULTS.parts),
                capMult: positiveInt(config.capMult, MARTINGALE_DEFAULTS.capMult),
                maxLossLevel: positiveInt(config.maxLossLevel, MARTINGALE_DEFAULTS.maxLossLevel),
                recStopMult: positiveInt(config.recStopMult, MARTINGALE_DEFAULTS.recStopMult),
                cooldownAfter: positiveInt(config.cooldownAfter, MARTINGALE_DEFAULTS.cooldownAfter),
                cooldownTicks: positiveInt(config.cooldownTicks, MARTINGALE_DEFAULTS.cooldownTicks),
            })
            : null;
        if (martingaleRef.current) {
            // The split martingale starts in the normal state (Under 7) and then drives NORMAL / RECOVERY itself.
            modeRef.current = 'normal';
            setMode('normal');
        }
        setRealStats({ ...emptyReal, martingale: martingaleRef.current?.snapshot() ?? null });
        setRealMessage('Waiting: a real contract is bought only when the Gate says RUN BOT 93.');
        // Shadow entries only come from live monitoring, so it has to be on.
        setMonitoring(true);
        if (run_panel) run_panel.run_id = `bot93-gate-${Date.now()}`;
        run_panel?.setIsRunning?.(true);
        run_panel?.setHasOpenContract?.(false);
        run_panel?.setContractStage?.(contract_stages.STARTING);
        run_panel?.toggleDrawer?.(true);
        run_panel?.setActiveTabIndex?.(run_panel_tabs.TRANSACTIONS);
        realRunningRef.current = true;
        setRealRunning(true);
    }, [client, run_panel]);

    // Called once per shadow entry, on the same tick the shadow contract opens. The real twin is bought only when the Gate
    // itself says RUN, only when no real contract is still open and no cooldown is running. Never retried (a retry would
    // land on a later tick than the shadow run it is meant to mirror).
    placeRealTradeRef.current = async (entry, gate) => {
        if (!realRunningRef.current || !entry) return;
        const key = `${entry.symbol}:${entry.entryEpoch}`;
        if (boughtKeysRef.current.has(key)) return;
        if (gate && !gate.run) {
            setRealMessage(`Waiting: the Gate says DO NOT RUN on ${entry.symbol} (${gate.reason}). Shadow run only, nothing bought.`);
            return;
        }
        if (buyInFlightRef.current || [...realTradesRef.current.values()].some(trade => !trade.settled)) {
            setRealMessage(`Waiting: the previous real contract is still open, so ${entry.symbol} stays a shadow run.`);
            return;
        }
        const cooldownLeftMs = cooldownUntilRef.current - Date.now();
        if (cooldownLeftMs > 0) {
            setRealMessage(`Cooldown after ${realConfigRef.current.cooldownAfter} losses in a row: ${Math.ceil(cooldownLeftMs / 1000)} s left, ${entry.symbol} stays a shadow run.`);
            return;
        }
        boughtKeysRef.current.add(key);
        const stake = readMoney(martingaleRef.current ? martingaleRef.current.stake : realConfigRef.current.stake);
        if (stake === null) {
            stopReal('Stopped: the stake is not a valid amount.');
            return;
        }
        buyInFlightRef.current = true;
        const currency = client?.currency || 'USD';
        try {
            const bought = await PremiumDerivApiService.buyNow(buildBuyParameters(entry, stake, currency), stake);
            const contractId = Math.trunc(Number(bought.contract_id));
            const payload = {
                id: contractId,
                contract_id: contractId,
                transaction_ids: { buy: bought.transaction_id },
                buy_price: bought.buy_price ?? stake,
                currency,
                display_name: marketName(entry.symbol),
                underlying: entry.symbol,
                underlying_symbol: entry.symbol,
                contract_type: 'DIGITUNDER',
                barrier: String(entry.barrier),
                longcode: bought.longcode,
                date_start: Math.floor(Date.now() / 1000),
            };
            buyFailuresRef.current = 0;
            realTradesRef.current.set(contractId, { key, payload, stake, settled: false });
            publishToRunPanel(payload);
            run_panel?.setHasOpenContract?.(true);
            run_panel?.setContractStage?.(contract_stages.PURCHASE_RECEIVED);
            refreshRealStats();
            setRealMessage(`Bought Under ${entry.barrier} on ${entry.symbol}, stake ${stake}, ${Date.now() - entry.createdAt} ms after its entry tick arrived.`);
        } catch (error) {
            const message = tradingErrorMessage(error);
            buyFailuresRef.current += 1;
            journal?.onError?.(message);
            if (buyFailuresRef.current >= MAX_BUY_FAILURES) {
                stopReal(`Stopped: Deriv refused ${MAX_BUY_FAILURES} purchases in a row. Last: ${message}`);
            } else {
                setRealMessage(`Skipped ${entry.symbol}: ${message}`);
            }
        } finally {
            buyInFlightRef.current = false;
        }
    };

    // A shadow contract settled: remember its result so it can be compared with its real twin.
    shadowSettledRef.current = result => {
        const key = `${result.symbol}:${result.entryEpoch}`;
        if (!boughtKeysRef.current.has(key)) return;
        ledgerRef.current.recordShadow(key, { won: result.won, exitMs: result.exitEpoch });
        refreshRealStats();
    };

    // Settlement of the real contracts: feed the Run panel and the real counters.
    useEffect(() => PremiumDerivApiService.onContractUpdate(contract => {
        const id = Math.trunc(Number(contract?.contract_id));
        const trade = realTradesRef.current.get(id);
        if (!trade) return;
        const settled = isContractSettled(contract);
        publishToRunPanel({
            ...trade.payload,
            ...contract,
            id,
            contract_id: id,
            display_name: trade.payload.display_name,
            buy_price: contract.buy_price ?? trade.payload.buy_price,
            currency: contract.currency || trade.payload.currency,
        });
        if (!settled || trade.settled) return;

        trade.settled = true;
        const result = settleReal(contract);
        ledgerRef.current.recordReal(trade.key, result);
        refreshRealStats();
        journal?.onLogSuccess?.({
            log_type: result.won ? 'profit' : 'lost',
            extra: { currency: trade.payload.currency, profit: result.profit },
        });

        let martingaleOutcome = null;
        if (martingaleRef.current) {
            martingaleOutcome = martingaleRef.current.onResult({ won: result.won, profit: result.profit, stake: trade.stake });
            if (martingaleOutcome.cooldown) {
                const config = realConfigRef.current;
                const ticks = positiveInt(config.cooldownTicks, MARTINGALE_DEFAULTS.cooldownTicks);
                // Bot 93 counts ticks of its market; a tick is about a second on the 1s indices.
                cooldownUntilRef.current = Date.now() + ticks * 1000;
            }
            // NORMAL (Under 7) / RECOVERY (Under 6) follows the martingale, as in Bot 93.
            const nextMode = martingaleRef.current.inRecovery ? 'recovery' : 'normal';
            modeRef.current = nextMode;
            setMode(nextMode);
            refreshRealStats();
        }

        const stillOpen = [...realTradesRef.current.values()].some(item => !item.settled);
        if (!stillOpen) {
            run_panel?.setHasOpenContract?.(false);
            run_panel?.setContractStage?.(realRunningRef.current ? contract_stages.CONTRACT_CLOSED : contract_stages.NOT_RUNNING);
        }
        if (!realRunningRef.current) return;
        const config = realConfigRef.current;
        const limit = limitReached(ledgerRef.current.summary().profit, readLimit(config.takeProfit), readLimit(config.stopLoss));
        if (limit === 'take-profit') stopReal('Take profit reached: real trading stopped.');
        else if (limit === 'stop-loss') stopReal('Stop loss reached: real trading stopped.');
        else if (martingaleOutcome?.stop === 'recovery-stop') stopReal('Recovery stop loss reached: real trading stopped.');
        else if (martingaleOutcome?.reset === 'max-level') setRealMessage('Max loss level reached: martingale reset to the base stake.');
    }), [journal, publishToRunPanel, refreshRealStats, run_panel, stopReal]);

    // Stop pressed in the Run panel (or another engine started): stop mirroring.
    useEffect(() => {
        const handleExternalStop = () => {
            if (realRunningRef.current) stopReal('Real trading stopped from the Deriv run panel.');
        };
        const stopEvent = `hub360.stop.${REAL_MODULE_ID}`;
        observer.register('bot.click_stop', handleExternalStop);
        observer.register(stopEvent, handleExternalStop);
        return () => {
            if (observer.isRegistered('bot.click_stop')) observer.unregister('bot.click_stop', handleExternalStop);
            if (observer.isRegistered(stopEvent)) observer.unregister(stopEvent, handleExternalStop);
        };
    }, [stopReal]);

    const persistHistory = useCallback(() => {
        try {
            window.localStorage.setItem(HISTORY_KEY, JSON.stringify(historiesRef.current));
        } catch (error) {
            console.warn('Bot 93 Gate could not persist its local tick history:', error);
        }
    }, []);

    const persistShadow = useCallback(() => {
        try {
            window.localStorage.setItem(SHADOW_KEY, JSON.stringify({
                results: resultsRef.current,
                pending: pendingRef.current,
                consumed: consumedRef.current,
                lastMarketIndex: lastMarketIndexRef.current,
            }));
        } catch (error) {
            console.warn('Bot 93 Gate could not persist its shadow ledger:', error);
        }
    }, []);

    const schedulePersist = useCallback(() => {
        if (persistTimerRef.current) return;
        persistTimerRef.current = window.setTimeout(() => {
            persistTimerRef.current = null;
            persistHistory();
        }, PERSIST_DELAY_MS);
    }, [persistHistory]);

    // The Gate's own shadow-performance brake (3 straight shadow losses, or 7 of the last 10), for the current mode and minimum score.
    const getShadowRisk = useCallback(() => {
        const compatibleShadow = resultsRef.current.filter(result => result.mode === modeRef.current && Number(result.minScorePct) === Number(minScoreRef.current));
        const recentShadow = compatibleShadow.slice(-10);
        let shadowLossStreak = 0;
        for (let index = compatibleShadow.length - 1; index >= 0 && !compatibleShadow[index].won; index -= 1) shadowLossStreak += 1;
        const recentShadowLosses = recentShadow.filter(result => !result.won).length;
        const shadowRisk = compatibleShadow.length >= 5 && (shadowLossStreak >= 3 || (recentShadow.length >= 10 && recentShadowLosses >= 7));
        return { shadowRisk, shadowLossStreak, recentShadow, recentShadowLosses };
    }, []);

    const refreshSnapshot = useCallback(() => {
        const now = Date.now();
        if (pendingRef.current && now - Number(pendingRef.current.entryEpoch) > BOT93_DEFAULTS.staleAfterMs) {
            const expired = pendingRef.current;
            pendingRef.current = null;
            setShadowStats(previous => ({ ...previous, pending: null }));
            setLastEvent({ type: 'CANCELLED · EXIT TICK NOT RECEIVED', symbol: expired.symbol, entryDigit: expired.entryDigit, barrier: expired.barrier, score: expired.score });
            persistShadow();
        }
        const rows = BOT93_MARKETS.map(symbol => {
            const history = historiesRef.current[symbol] || [];
            const digits = history.map(row => row.d);
            const assessment = assessBot93Market(digits, {
                ...BOT93_DEFAULTS,
                symbol,
                mode: modeRef.current,
                minScorePct: minScoreRef.current,
            });
            const latest = history[history.length - 1] || null;
            const ageMs = getMarketAgeMs(symbol, latest);
            return {
                ...assessment,
                symbol,
                ageMs,
                latestEpoch: latest?.t ?? null,
                fresh: ageMs <= BOT93_DEFAULTS.staleAfterMs,
                signalCurrent: Boolean(assessment.strategyQualified && latest),
                shadowAvailable: Boolean(assessment.strategyQualified && latest && consumedRef.current[symbol] !== latest.t),
            };
        });

        const freshSignals = rows.filter(row => row.signalCurrent && row.fresh);
        const candidate = selectBot93Candidate(freshSignals, lastMarketIndexRef.current);
        const patternRows = rows.filter(row => row.replay?.fired && row.score?.ready && row.fresh);
        const bestPattern = patternRows.sort((a, b) => (b.score?.scorePct ?? 0) - (a.score?.scorePct ?? 0))[0] || null;
        const pending = pendingRef.current;
        const { shadowRisk, shadowLossStreak, recentShadow, recentShadowLosses } = getShadowRisk();
        let decision = 'WAIT';
        let reasons = [];

        if (modeRef.current === 'recovery' && recoveryStopRef.current) {
            decision = 'NO';
            reasons = ['Bot 93 recovery stop / maximum recovery protection is marked active. Do not continue recovery trades.'];
        } else if (cooldownRef.current) {
            decision = 'NO';
            reasons = ['Bot 93 recovery cooldown is marked active. Wait for its own cooldown to finish.'];
        } else if (candidate) {
            if (shadowRisk) {
                decision = 'NO';
                reasons = [`Shadow Bot 93 replay has ${shadowLossStreak} consecutive losses / ${recentShadowLosses} losses in the last ${recentShadow.length} settled contracts.`, 'Wait for the shadow performance to stabilise before running Bot 93.'];
            } else if (candidate.gateEligible) {
                decision = 'RUN';
                reasons = ['Current Bot 93 entry pattern is confirmed.', `Masika score ${candidate.score.scorePct}% meets the ${minScoreRef.current}% minimum.`, `Danger ${candidate.danger}/100 and distribution shift are inside the gate limits.`];
                if (pending) reasons.push(`Shadow replay is tracking an open one-tick contract on ${pending.symbol}; this does not block the live gate.`);
            } else {
                decision = 'NO';
                reasons = candidate.reasons.length ? candidate.reasons : ['The market failed an additional regime-risk check.'];
            }
        } else if (pending) {
            reasons = [`Shadow contract open on ${pending.symbol}; waiting for its next tick to settle.`];
        } else if (bestPattern) {
            decision = 'NO';
            reasons = bestPattern.reasons.filter(reason => !reason.includes('entry pattern'));
            if (!reasons.length) reasons = ['The entry pattern appeared, but no market passed all Bot 93 qualification rules.'];
        } else if (rows.every(row => row.sampleSize < BOT93_DEFAULTS.scoreTicks)) {
            reasons = [`Collecting the ${BOT93_DEFAULTS.scoreTicks}-tick history required by Bot 93. Current maximum: ${Math.max(0, ...rows.map(row => row.sampleSize))} ticks.`];
        } else if (rows.every(row => !row.fresh)) {
            reasons = ['No monitored market has delivered a fresh tick within the feed-staleness limit.'];
        } else {
            reasons = ['No market currently completes Bot 93’s entry sequence on its latest tick.'];
        }

        if (candidate && !candidate.fresh) {
            decision = 'WAIT';
            reasons = ['The candidate market feed is stale.'];
        }

        setSnapshot({ rows, decision, candidate: candidate || bestPattern, reasons, updatedAt: now, pending, shadowRisk, shadowLossStreak });
    }, [getShadowRisk, persistShadow]);

    useEffect(() => {
        try { window.localStorage.setItem('apex-bot93-gate-mode', mode); } catch { /* storage unavailable */ }
    }, [mode]);

    useEffect(() => {
        try { window.localStorage.setItem('apex-bot93-gate-min-score', String(minScorePct)); } catch { /* storage unavailable */ }
    }, [minScorePct]);

    useEffect(() => {
        try { window.localStorage.setItem('apex-bot93-gate-cooldown', String(cooldownActive)); } catch { /* storage unavailable */ }
    }, [cooldownActive]);

    useEffect(() => {
        try { window.localStorage.setItem('apex-bot93-gate-recovery-stop', String(recoveryStopActive)); } catch { /* storage unavailable */ }
    }, [recoveryStopActive]);

    useEffect(() => {
        if (!monitoring) {
            setFeedStatus('idle');
            refreshSnapshot();
            return undefined;
        }

        // Reuse Apex Sentinel's shared Deriv tick bus; do not create a competing WebSocket.
        const release = derivBus.subscribe(BOT93_MARKETS);
        const offHistory = derivBus.onHistory((symbol, ticks) => {
            if (!BOT93_MARKETS.includes(symbol)) return;
            const digits = derivBus.getDigits(symbol);
            const incoming = ticks.map((tick, index) => ({ t: Number(tick.t), d: Number(digits[index]) }))
                .filter(row => Number.isFinite(row.t) && Number.isInteger(row.d));
            historiesRef.current[symbol] = mergeRows(historiesRef.current[symbol] || [], incoming);
            schedulePersist();
            refreshSnapshot();
        });
        const offTick = derivBus.onTick((symbol, tick) => {
            if (!BOT93_MARKETS.includes(symbol)) return;
            const digits = derivBus.getDigits(symbol);
            const digit = Number(digits[digits.length - 1]);
            if (!Number.isInteger(digit) || digit < 0 || digit > 9) return;

            const current = historiesRef.current[symbol] || [];
            if (!current.length || tick.t > current[current.length - 1].t) {
                historiesRef.current[symbol] = [...current, { t: tick.t, d: digit }].slice(-HISTORY_LIMIT);
                schedulePersist();
            }

            let settled = false;
            const pending = pendingRef.current;
            if (pending && pending.symbol === symbol && tick.t > pending.entryEpoch) {
                const won = digit < pending.barrier;
                const result = {
                    symbol,
                    entryDigit: pending.entryDigit,
                    exitDigit: digit,
                    barrier: pending.barrier,
                    mode: pending.mode,
                    minScorePct: pending.minScorePct,
                    score: pending.score,
                    won,
                    entryEpoch: pending.entryEpoch,
                    exitEpoch: tick.t,
                };
                resultsRef.current = [...resultsRef.current, result].slice(-250);
                pendingRef.current = null;
                const wins = resultsRef.current.filter(item => item.won).length;
                const losses = resultsRef.current.length - wins;
                setShadowStats({
                    trades: resultsRef.current.length,
                    wins,
                    losses,
                    winRate: resultsRef.current.length ? (wins / resultsRef.current.length) * 100 : null,
                    pending: null,
                    lastResult: result,
                });
                setLastEvent({ type: won ? 'WIN' : 'LOSS', ...result });
                persistShadow();
                shadowSettledRef.current?.(result);
                settled = true;
            }

            // One global shadow contract at a time. The exit tick is never reused as another entry.
            if (!settled && !pendingRef.current && !cooldownRef.current && !(modeRef.current === 'recovery' && recoveryStopRef.current)) {
                const assessments = BOT93_MARKETS.map(market => {
                    const history = historiesRef.current[market] || [];
                    const assessment = assessBot93Market(history.map(row => row.d), {
                        ...BOT93_DEFAULTS,
                        symbol: market,
                        mode: modeRef.current,
                        minScorePct: minScoreRef.current,
                    });
                    const latest = history[history.length - 1] || null;
                    const ageMs = getMarketAgeMs(market, latest);
                    return {
                        ...assessment,
                        symbol: market,
                        latestEpoch: latest?.t ?? null,
                        fresh: ageMs <= BOT93_DEFAULTS.staleAfterMs,
                        signalCurrent: Boolean(assessment.strategyQualified && latest),
                        shadowAvailable: Boolean(assessment.strategyQualified && latest && consumedRef.current[market] !== latest.t),
                    };
                });
                const candidate = selectBot93Candidate(
                    assessments.filter(item => item.shadowAvailable && item.fresh),
                    lastMarketIndexRef.current
                );
                if (candidate && candidate.latestEpoch !== null) {
                    // Shadow-replay the native Bot 93 qualification even if the additional risk gate says NO.
                    const history = historiesRef.current[candidate.symbol] || [];
                    const entry = history[history.length - 1];
                    pendingRef.current = {
                        symbol: candidate.symbol,
                        createdAt: Date.now(),
                        entryDigit: entry.d,
                        entryEpoch: entry.t,
                        barrier: candidate.barrier,
                        mode: candidate.mode,
                        minScorePct: minScoreRef.current,
                        score: candidate.score.scorePct,
                    };
                    consumedRef.current[candidate.symbol] = entry.t;
                    lastMarketIndexRef.current = BOT93_MARKETS.indexOf(candidate.symbol);
                    setShadowStats(previous => ({ ...previous, pending: pendingRef.current }));
                    setLastEvent({ type: 'ENTRY', symbol: candidate.symbol, entryDigit: entry.d, barrier: candidate.barrier, score: candidate.score.scorePct, minScorePct: minScoreRef.current, entryEpoch: entry.t });
                    persistShadow();
                    // The real twin of this shadow contract, bought only if the Gate itself says RUN at this moment.
                    const risk = getShadowRisk();
                    const gateRun = Boolean(candidate.gateEligible) && !risk.shadowRisk;
                    const gateReason = risk.shadowRisk
                        ? `shadow replay has ${risk.shadowLossStreak} losses in a row`
                        : candidate.reasons?.[0] || 'a regime-risk check failed';
                    void placeRealTradeRef.current?.({ ...pendingRef.current }, { run: gateRun, reason: gateReason });
                }
            }

            refreshSnapshot();
        });
        const offStatus = derivBus.onStatus(status => {
            setFeedStatus(status);
            refreshSnapshot();
        });
        const heartbeat = window.setInterval(refreshSnapshot, 1200);
        refreshSnapshot();

        const flushOnExit = () => {
            // The browser may close between a shadow entry and its exit tick. Never carry that open pair across reloads.
            pendingRef.current = null;
            persistHistory();
            persistShadow();
        };
        window.addEventListener('pagehide', flushOnExit);

        return () => {
            if (pendingRef.current) pendingRef.current = null;
            release();
            offHistory();
            offTick();
            offStatus();
            window.clearInterval(heartbeat);
            window.removeEventListener('pagehide', flushOnExit);
            if (persistTimerRef.current) {
                window.clearTimeout(persistTimerRef.current);
                persistTimerRef.current = null;
            }
            persistHistory();
            persistShadow();
        };
    }, [getShadowRisk, monitoring, persistHistory, persistShadow, refreshSnapshot, schedulePersist]);

    const selected = useMemo(
        () => snapshot.rows.find(row => row.symbol === selectedSymbol) || snapshot.candidate || null,
        [snapshot.rows, snapshot.candidate, selectedSymbol]
    );
    const decisionLabel = snapshot.decision === 'RUN' ? 'RUN BOT 93' : snapshot.decision === 'NO' ? 'DO NOT RUN' : 'WAIT / MONITOR';
    const selectedAge = selected ? formatAge(selected.ageMs) : 'WAITING';

    const openFreeBots = () => {
        window.location.hash = '#free_bots';
    };

    const toggleMonitoring = () => {
        if (monitoring) {
            if (realRunningRef.current) stopReal('Monitoring stopped, so real trading stopped with it.');
            persistHistory();
            pendingRef.current = null;
            persistShadow();
            setShadowStats(previous => ({ ...previous, pending: null }));
            setMonitoring(false);
        } else setMonitoring(true);
    };

    const modeLabel = mode === 'recovery' ? 'RECOVERY · UNDER 6' : 'NORMAL · UNDER 7';

    return (
        <section className='b93-gate'>
            <header className='b93-gate__header'>
                <div>
                    <div className='b93-gate__eyebrow'>APEX SENTINEL / SIGNAL TOOLS</div>
                    <h2>BOT 93 · MARKET GATE</h2>
                    <p>Masika Recovery Watch · 13-market surveillance · one-tick shadow replay</p>
                </div>
                <div className='b93-gate__controls'>
                    <span className={`b93-gate__feed b93-gate__feed--${feedStatus}`}><i /> {monitoring ? feedStatus.toUpperCase() : 'STOPPED'}</span>
                    <button type='button' className={monitoring ? 'b93-btn b93-btn--stop' : 'b93-btn b93-btn--start'} onClick={toggleMonitoring}>
                        {monitoring ? 'STOP MONITORING' : 'START MONITORING'}
                    </button>
                </div>
            </header>

            <div className={`b93-gate__decision b93-gate__decision--${monitoring ? snapshot.decision.toLowerCase() : 'wait'}`}>
                <div className='b93-gate__decision-main'>
                    <span className='b93-gate__decision-kicker'>CURRENT RECOMMENDATION</span>
                    <strong>{monitoring ? decisionLabel : 'MONITORING STOPPED'}</strong>
                    <span>{!monitoring ? 'Start monitoring to obtain a current recommendation' : snapshot.candidate ? `${snapshot.candidate.symbol} · ${snapshot.candidate.mode === 'recovery' ? 'UNDER 6' : 'UNDER 7'} · SCORE ${snapshot.candidate.score?.scorePct ?? 0}%` : 'No currently qualified Bot 93 market'}</span>
                </div>
                <div className='b93-gate__decision-reasons'>
                    {(monitoring ? snapshot.reasons : ['Monitoring is stopped; the displayed market data is historical.']).slice(0, 3).map((reason, index) => <div key={index}>{reason}</div>)}
                </div>
                {snapshot.decision === 'RUN' && monitoring && (
                    <button type='button' className='b93-btn b93-btn--open' onClick={openFreeBots}>OPEN FREE BOTS</button>
                )}
            </div>

            <div className='b93-gate__toolbar'>
                <div className='b93-gate__mode'>
                    <label htmlFor='b93-mode'>BOT 93 STATE</label>
                    <select id='b93-mode' value={mode} disabled={realRunning && realConfig.martingale} onChange={event => setMode(event.target.value)}>
                        <option value='normal'>Normal · Under 7</option>
                        <option value='recovery'>Recovery · Under 6</option>
                    </select>
                    <small>{realRunning && realConfig.martingale ? 'Controlled by the real-trading split martingale.' : 'Set this to match Bot 93’s actual Blockly state.'}</small>
                </div>
                <label className='b93-gate__cooldown'>
                    <input type='checkbox' checked={cooldownActive} onChange={event => setCooldownActive(event.target.checked)} />
                    <span>Bot 93 cooldown active</span>
                </label>
                <label className='b93-gate__cooldown'>
                    <input type='checkbox' checked={recoveryStopActive} onChange={event => setRecoveryStopActive(event.target.checked)} />
                    <span>Recovery stop / max level reached</span>
                </label>
                <div className='b93-gate__mode'>
                    <label htmlFor='b93-min-score'>MINIMUM SCORE %</label>
                    <input id='b93-min-score' type='number' min='0' max='100' step='5' value={minScorePct} onChange={event => setMinScorePct(event.target.value === '' ? BOT93_DEFAULTS.minScorePct : Math.min(100, Math.max(0, Number(event.target.value) || 0)))} />
                    <small>Match the setting in Bot 93</small>
                </div>
                <div className='b93-gate__meta'>
                    <span>Minimum score <b>{minScorePct}%</b></span>
                    <span>Score history <b>{BOT93_DEFAULTS.scoreTicks} ticks</b></span>
                    <span>Last analysis <b>{snapshot.updatedAt ? new Date(snapshot.updatedAt).toLocaleTimeString() : '—'}</b></span>
                </div>
            </div>

            <div className='b93-gate__stats'>
                <div><span>RECENT SHADOW CONTRACTS</span><strong>{shadowStats.trades}</strong><small>Last 250 settled results retained</small></div>
                <div><span>SHADOW WINS</span><strong className='is-good'>{shadowStats.wins}</strong><small>{shadowStats.winRate === null ? 'No settled trades' : `${shadowStats.winRate.toFixed(1)}% of retained sample`}</small></div>
                <div><span>SHADOW LOSSES</span><strong className='is-bad'>{shadowStats.losses}</strong><small>Within the retained 250-contract sample</small></div>
                <div><span>PENDING</span><strong>{shadowStats.pending ? '1' : '0'}</strong><small>{shadowStats.pending ? `${shadowStats.pending.symbol} · awaiting exit tick` : 'No open shadow contract'}</small></div>
                <div><span>SHADOW LOSS RUN</span><strong className={snapshot.shadowRisk ? 'is-bad' : ''}>{snapshot.shadowLossStreak ?? 0}</strong><small>Blocks at 3 straight or 7/10 losses</small></div>
            </div>

            <div className={`b93-gate__real${realRunning ? ' is-live' : ''}`}>
                <div className='b93-gate__section-head'>
                    <div>
                        <h3>REAL TRADING · MIRROR EVERY SHADOW RUN</h3>
                        <span>While ON, a real contract (same market, same Under barrier, 1 tick) is bought only at the moments this Gate says RUN BOT 93. WAIT and DO NOT RUN buy nothing. Results appear in the Run panel.</span>
                    </div>
                    <span className={`b93-gate__mode-pill${client?.is_virtual ? ' b93-gate__mode-pill--good' : ''}`}>
                        {client?.loginid ? `${client.loginid} · ${client.is_virtual ? 'DEMO' : 'REAL'} · ${client.currency}` : 'NOT LOGGED IN'}
                    </span>
                </div>
                <div className='b93-gate__real-controls'>
                    <label><span>{realConfig.martingale ? 'BASE STAKE' : 'STAKE PER RUN'}</span>
                        <input type='number' min='0.35' step='0.05' value={realConfig.stake} disabled={realRunning} onChange={event => setRealConfig({ ...realConfig, stake: event.target.value })} />
                    </label>
                    <label><span>TAKE PROFIT (0 = OFF)</span>
                        <input type='number' min='0' step='1' value={realConfig.takeProfit} disabled={realRunning} onChange={event => setRealConfig({ ...realConfig, takeProfit: event.target.value })} />
                    </label>
                    <label><span>STOP LOSS (0 = OFF)</span>
                        <input type='number' min='0' step='1' value={realConfig.stopLoss} disabled={realRunning} onChange={event => setRealConfig({ ...realConfig, stopLoss: event.target.value })} />
                    </label>
                    <button type='button' className={realRunning ? 'b93-btn b93-btn--stop' : 'b93-btn b93-btn--start'} onClick={() => (realRunning ? stopReal('Real trading stopped.') : startReal())}>
                        {realRunning ? 'STOP REAL TRADING' : 'START REAL TRADING'}
                    </button>
                </div>
                <div className='b93-gate__real-controls'>
                    <label className='b93-gate__cooldown'>
                        <input type='checkbox' checked={realConfig.martingale} disabled={realRunning} onChange={event => setRealConfig({ ...realConfig, martingale: event.target.checked })} />
                        <span>Split martingale (Bot 93 recovery: Under 6, loss won back in parts)</span>
                    </label>
                    {realConfig.martingale && [
                        ['parts', 'SPLIT PARTS', '1'],
                        ['capMult', 'STAKE CAP × BASE', '1'],
                        ['maxLossLevel', 'MAX LOSS LEVEL', '1'],
                        ['recStopMult', 'RECOVERY STOP × BASE', '1'],
                        ['cooldownAfter', 'COOLDOWN AFTER LOSSES', '1'],
                        ['cooldownTicks', 'COOLDOWN TICKS', '1'],
                    ].map(([field, label, min]) => (
                        <label key={field}><span>{label}</span>
                            <input type='number' min={min} step='1' value={realConfig[field]} disabled={realRunning} onChange={event => setRealConfig({ ...realConfig, [field]: event.target.value })} />
                        </label>
                    ))}
                </div>
                {realRunning && (
                    <div className='b93-gate__real-note'>
                        {realStats.martingale
                            ? `${realStats.martingale.inRecovery ? `RECOVERY · UNDER 6 · ${realStats.martingale.accLoss.toFixed(2)} to recover · win ${realStats.martingale.winsInRec}/${realStats.martingale.parts} · loss level ${realStats.martingale.lossLevel}` : 'NORMAL · UNDER 7'} · next stake ${Number(realStats.martingale.stake).toFixed(2)}`
                            : `Flat stake ${realConfig.stake} · ${mode === 'recovery' ? 'UNDER 6' : 'UNDER 7'}`}
                        {cooldownUntilRef.current > Date.now() ? ` · COOLDOWN ${Math.ceil((cooldownUntilRef.current - Date.now()) / 1000)} s` : ''}
                        {' · Gate: '}{snapshot.decision === 'RUN' ? 'RUN' : snapshot.decision === 'NO' ? 'DO NOT RUN' : 'WAIT'}
                    </div>
                )}
                <div className='b93-gate__stats'>
                    <div><span>REAL RUNS</span><strong>{realStats.runs}</strong><small>{realStats.open ? `${realStats.open} still open` : 'Settled contracts this session'}</small></div>
                    <div><span>REAL WINS</span><strong className='is-good'>{realStats.wins}</strong><small>Won on your account</small></div>
                    <div><span>REAL LOSSES</span><strong className='is-bad'>{realStats.losses}</strong><small>Lost on your account</small></div>
                    <div><span>REAL P/L</span><strong className={realStats.profit > 0 ? 'is-good' : realStats.profit < 0 ? 'is-bad' : ''}>{realStats.profit.toFixed(2)}</strong><small>{client?.currency || 'USD'} · limits apply to this</small></div>
                    <div><span>SAME RESULT AS SHADOW</span><strong>{realStats.compared ? `${realStats.sameResult}/${realStats.compared}` : '—'}</strong><small>{realStats.differentTick ? `${realStats.differentTick} settled on a different exit tick than the shadow run` : 'Real run vs its shadow twin'}</small></div>
                </div>
                {realMessage && <div className='b93-gate__real-note'>{realMessage}</div>}
            </div>

            <div className='b93-gate__table-wrap'>
                <div className='b93-gate__section-head'>
                    <div><h3>MARKET WATCH</h3><span>All 13 Bot 93 markets · highest qualified score wins</span></div>
                    <span className='b93-gate__mode-pill'>{modeLabel}</span>
                </div>
                <div className='b93-gate__table-scroll'>
                    <table className='b93-gate__table'>
                        <thead><tr><th>MARKET</th><th>LOWER REGIME</th><th>MASIKA</th><th>ENTRY</th><th>DANGER</th><th>UNDER RATE</th><th>HISTORY</th><th>FEED</th></tr></thead>
                        <tbody>
                            {snapshot.rows.map(row => (
                                <tr key={row.symbol} className={selectedSymbol === row.symbol ? 'is-selected' : ''} onClick={() => setSelectedSymbol(row.symbol)}>
                                    <td><b>{row.symbol}</b></td>
                                    <td><span className='b93-tag'>{row.lowerRegime?.label || row.regime}</span></td>
                                    <td><span className={`b93-score b93-score--${scoreTone(row.score?.scorePct ?? 0)}`}>{row.score?.ready ? `${row.score.scorePct}%` : '—'}</span></td>
                                    <td>{row.replay?.fired ? <span className='b93-entry b93-entry--yes'>CONFIRMED</span> : <span className='b93-entry'>—</span>}</td>
                                    <td><span className={row.danger >= 65 ? 'b93-danger is-high' : 'b93-danger'}>{row.danger}</span></td>
                                    <td>{row.underRate === null ? '—' : `${(row.underRate * 100).toFixed(1)}%`}</td>
                                    <td>{row.sampleSize.toLocaleString()}</td>
                                    <td><span className={row.fresh ? 'b93-live' : 'b93-stale'}>{formatAge(row.ageMs)}</span></td>
                                </tr>
                            ))}
                            {!snapshot.rows.length && <tr><td colSpan='8'>Waiting for Deriv tick history…</td></tr>}
                        </tbody>
                    </table>
                </div>
            </div>

            {selected && (
                <div className='b93-gate__detail'>
                    <div className='b93-gate__section-head'>
                        <div><h3>{selected.symbol} · DIAGNOSTICS</h3><span>{selected.regime} · {selectedAge} · {selected.sampleSize.toLocaleString()} stored ticks</span></div>
                        <span className='b93-gate__danger-pill'>DANGER {selected.danger}/100</span>
                    </div>
                    <div className='b93-gate__detail-grid'>
                        <div className='b93-gate__metric'><span>MASIKA SCORE</span><strong>{selected.score?.ready ? `${selected.score.scorePct}%` : 'COLLECTING'}</strong><small>Five original weighted checks</small></div>
                        <div className='b93-gate__metric'><span>UNDER WIN RATE</span><strong>{selected.underRate === null ? '—' : `${(selected.underRate * 100).toFixed(1)}%`}</strong><small>Recent {BOT93_DEFAULTS.riseWindow} ticks · baseline {(selected.baseline * 100).toFixed(0)}%</small></div>
                        <div className='b93-gate__metric'><span>95% WILSON RANGE</span><strong>{selected.interval ? `${selected.interval.lower.toFixed(1)}–${selected.interval.upper.toFixed(1)}%` : '—'}</strong><small>Frequentist interval · descriptive only</small></div>
                        <div className='b93-gate__metric'><span>J-S DIVERGENCE</span><strong>{selected.divergence === null ? '—' : selected.divergence.toFixed(4)}</strong><small>Latest 300 vs preceding 300</small></div>
                        <div className='b93-gate__metric'><span>NORMALIZED ENTROPY</span><strong>{selected.entropy === null ? '—' : selected.entropy.toFixed(3)}</strong><small>0 = concentrated · 1 = uniform</small></div>
                        <div className='b93-gate__metric'><span>LONGEST LOSING RUN</span><strong>{selected.lossRun}</strong><small>Within the latest 300 ticks</small></div>
                    </div>
                    <div className='b93-gate__detail-grid b93-gate__advanced-grid'>
                        <div className='b93-gate__metric'><span>BAYESIAN UNDER ESTIMATE</span><strong>{selected.bayesian ? `${selected.bayesian.mean.toFixed(1)}%` : '—'}</strong><small>Jeffreys prior · approximate 95% range {selected.bayesian ? `${selected.bayesian.lower.toFixed(1)}–${selected.bayesian.upper.toFixed(1)}%` : ''}</small></div>
                        <div className='b93-gate__metric'><span>MARKOV P(UNDER | UNDER)</span><strong>{selected.markov?.underAfterUnder === null ? '—' : `${(selected.markov.underAfterUnder * 100).toFixed(1)}%`}</strong><small>{selected.markov?.transitions ?? 0} transitions · conditional, not predictive certainty</small></div>
                        <div className='b93-gate__metric'><span>KALMAN UNDER-RATE</span><strong>{selected.kalman ? `${selected.kalman.estimate.toFixed(1)}%` : '—'}</strong><small>{selected.kalman ? `Trend ${selected.kalman.trend >= 0 ? '+' : ''}${selected.kalman.trend.toFixed(1)} pp · ±${selected.kalman.standardError.toFixed(1)} pp` : 'Collecting rate blocks'}</small></div>
                        <div className='b93-gate__metric'><span>LOSS CUSUM</span><strong>{selected.lossCusum.toFixed(2)}</strong><small>Persistent loss-pressure detector · block at 6</small></div>
                        <div className='b93-gate__metric'><span>LOSS ACCELERATION</span><strong>{selected.lossAcceleration === null ? '—' : `${selected.lossAcceleration >= 0 ? '+' : ''}${(selected.lossAcceleration * 100).toFixed(1)} pp`}</strong><small>Latest 100 vs preceding 100 · block at +20 pp</small></div>
                        <div className='b93-gate__metric'><span>DIGIT FLUCTUATION</span><strong>{selected.fluctuation ? `${selected.fluctuation.score.toFixed(0)}/100` : '—'}</strong><small>{selected.fluctuation ? `Mean move ${selected.fluctuation.meanAbsMove.toFixed(2)} · changes ${(selected.fluctuation.changeRate * 100).toFixed(1)}%` : 'Collecting transitions'}</small></div>
                    </div>
                    <div className='b93-gate__lower-regime'>
                        <div className='b93-gate__section-head'>
                            <div><h3>LOWER-DIGIT REGIME CONFIDENCE</h3><span>Independent evidence layer · baseline {(selected.lowerRegime?.baseline ?? selected.baseline * 100).toFixed(0)}%</span></div>
                            <span className={selected.lowerRegime?.dominant ? 'b93-gate__mode-pill b93-gate__mode-pill--good' : 'b93-gate__danger-pill'}>{selected.lowerRegime?.label || 'COLLECTING HISTORY'} · {selected.lowerRegime?.score ?? '—'}/100</span>
                        </div>
                        <div className='b93-gate__window-grid'>
                            {selected.lowerRegime?.rates?.map(item => (
                                <div className='b93-gate__window' key={item.window}>
                                    <span>{item.window} TICK CONFIRMATION</span>
                                    <strong>{item.ready ? `${(item.rate * 100).toFixed(1)}%` : '—'}</strong>
                                    <small>{item.sampleSize.toLocaleString()}/{item.window} observations</small>
                                </div>
                            ))}
                        </div>
                        <div className='b93-gate__checks'>
                            <h4>POSITIVE LOWER-DIGIT EVIDENCE</h4>
                            {selected.lowerRegime?.checks?.length ? selected.lowerRegime.checks.map(check => (
                                <div className='b93-gate__check' key={check.id}>
                                    <span className={check.passed ? 'is-pass' : 'is-fail'}>{check.passed ? 'PASS' : 'FAIL'}</span>
                                    <div><b>{check.label}</b><small>{check.detail}</small></div>
                                    <strong>{check.passed ? check.points : 0}/{check.points}</strong>
                                </div>
                            )) : <p>Collecting the 1,000-tick sample for this independent assessment.</p>}
                            {selected.lowerRegime?.reasons?.map((reason, index) => <p key={index}>{reason}</p>)}
                        </div>
                    </div>
                    <div className='b93-gate__rolling'>
                        <div className='b93-gate__rolling-head'><b>ROLLING UNDER WINDOWS</b><span>Observed Under win share · entropy shown as H</span></div>
                        <div className='b93-gate__window-grid'>
                            {selected.rollingWindows?.map(window => (
                                <div className='b93-gate__window' key={window.window}>
                                    <span>{window.window >= 1000 ? `${(window.window / 1000).toFixed(window.window % 1000 ? 1 : 0)}K` : window.window} TICKS</span>
                                    <strong>{window.ready ? `${window.underRate.toFixed(1)}%` : '—'}</strong>
                                    <small>{window.sampleSize.toLocaleString()}/{window.window.toLocaleString()} · H {window.entropy === null ? '—' : window.entropy.toFixed(2)}</small>
                                </div>
                            ))}
                        </div>
                    </div>
                    <div className='b93-gate__risk-breakdown'>
                        <span>RISK CONTRIBUTIONS</span>
                        {Object.entries(selected.dangerParts || {}).map(([key, value]) => (
                            <small key={key}>{key.replace('Risk', '').toUpperCase()} <b>{value.toFixed(1)}</b></small>
                        ))}
                    </div>
                    <div className='b93-gate__checks'>
                        <h4>BOT 93 SCORE BREAKDOWN</h4>
                        {selected.score?.components?.length ? selected.score.components.map(component => (
                            <div className='b93-gate__check' key={component.id}>
                                <span className={component.passed ? 'is-pass' : 'is-fail'}>{component.passed ? 'PASS' : 'FAIL'}</span>
                                <div><b>{component.label}</b><small>{component.detail}</small></div>
                                <strong>{component.passed ? component.points : 0}/{component.points}</strong>
                            </div>
                        )) : <p>At least 1,000 valid digits are required to calculate the original score.</p>}
                    </div>
                </div>
            )}

            {lastEvent && (
                <div className='b93-gate__last-event'>
                    <b>LAST SHADOW EVENT · {lastEvent.type}</b>
                    <span>{lastEvent.symbol} · {lastEvent.entryDigit ?? '—'} → {lastEvent.exitDigit ?? 'pending'} · {lastEvent.barrier ? `Under ${lastEvent.barrier}` : ''} · {lastEvent.score !== undefined ? `score ${lastEvent.score}%` : ''}</span>
                </div>
            )}

            <footer className='b93-gate__footnote'>
                This tool never starts Bot 93 itself. It places trades only while you have switched REAL TRADING on: then every shadow contract is also bought as a real one-tick Under contract on the account you are logged into (demo or real money), and the result counts in the Run panel. Real contracts are bought only when this Gate says RUN BOT 93, one at a time, and the optional split martingale (Bot 93’s own rules: loss won back over 3 wins on Under 6, stake cap, max loss level, recovery stop, cooldown after 3 losses) sizes the stake and switches NORMAL / RECOVERY. The real contract’s result is decided by Deriv’s own exit tick, so it can differ from its shadow twin; the SAME RESULT counter shows how often it matched. Shadow results are a capped 250-contract rolling sample. “RUN BOT 93” requires the original Masika score, entry replay, risk checks and independent lower-digit dominance layer to pass; you still start Bot 93 yourself in Free Bots. Lower-regime confidence is a historical evidence score, not a probability that the next tick will be low. Bayesian ranges are approximate, the Kalman filter smooths 50-tick Under-rate blocks, and all regime thresholds are research heuristics—not proof of predictability or manipulation. Monitoring uses Apex Sentinel’s shared Deriv feed in this browser session; closing the app stops live monitoring. Tick history and settled shadow results are retained locally. Set NORMAL / RECOVERY, cooldown and recovery-stop controls to match Bot 93’s actual internal state. Match the minimum-score control to Bot 93. Keep its reference Under 7 / recovery Under 6, ConfirmCount 2, MinLosingDigits 1, MaxWait 20 and 60-tick replay settings unchanged; this gate does not introspect Blockly's private runtime variables.
            </footer>
        </section>
    );
};

export default Bot93Gate;
