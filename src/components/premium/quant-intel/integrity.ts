// SIXFOLD INTELLIGENCE: FEED INTEGRITY. Pure.
//
// The only market data this tool accepts is a tick Deriv sent over its own WebSocket (`ticks`, `ticks_history`). This file is
// the gatekeeper: it decides how a tick becomes a last digit (Deriv's own pip_size, never a guess when pip_size is present),
// and it audits the stream the digits came from. Statistics computed on a feed that fails this audit are marked untrusted.
import { digitUniformityTest } from './statistics';
import type { MarketState } from './quant-engine';

export const DATA_SOURCE = 'Deriv WebSocket API (ticks, ticks_history)';

/**
 * Decimal places from Deriv's pip_size. Deriv sends either a count (3) or the pip step (0.001); both mean three decimals.
 * Null when the value is absent or not a usable precision, so the caller can say it fell back to a table.
 */
export function decimalsFromPip(pip: unknown): number | null {
    if (pip === undefined || pip === null || pip === '') return null;
    const n = Number(pip);
    if (!Number.isFinite(n) || n < 0) return null;
    if (n > 0 && n < 1) {
        const d = Math.round(-Math.log10(n));
        return d >= 0 && d <= 10 ? d : null;
    }
    return Number.isInteger(n) && n <= 10 ? n : null;
}

/** Last digit of a quote at a given precision (keeps trailing zeros: 1234.50 at 2 places is digit 0). */
export function lastDigitAt(quote: number, decimals: number): number {
    if (!Number.isFinite(quote)) throw new Error('Quote must be finite');
    const places = Math.max(0, Math.min(10, Math.trunc(decimals)));
    const digit = Number(quote.toFixed(places).replace(/\D/g, '').slice(-1));
    if (!Number.isInteger(digit) || digit < 0 || digit > 9) throw new Error('Could not extract the final digit from the quote');
    return digit;
}

export type IntegrityLevel = 'WARMING' | 'VERIFIED' | 'DEGRADED' | 'UNTRUSTED';
export type IntegrityIssue = { code: string; severity: 'info' | 'warn' | 'fail'; text: string };
export type IntegrityReport = {
    level: IntegrityLevel;
    source: string;
    issues: IntegrityIssue[];
    liveTicks: number;
    restoredTicks: number;
    historyTicks: number;
    duplicateRate: number;
    gapRate: number;
    uniformityP: number | null;
    lastTickAgeSeconds: number | null;
    /** Statistics may be shown as evidence only while the feed is VERIFIED or merely DEGRADED. */
    trusted: boolean;
};

export type IntegrityContext = { now: number; lastReceivedAt?: number | null };

export function assessIntegrity(state: MarketState, context: IntegrityContext): IntegrityReport {
    const issues: IntegrityIssue[] = [];
    const add = (code: string, severity: IntegrityIssue['severity'], text: string) => issues.push({ code, severity, text });
    const accepted = state.acceptedTicks;
    const live = Math.max(0, accepted - (state.restoredTicks || 0));
    const received = accepted + state.duplicateTicks;
    const duplicateRate = received ? state.duplicateTicks / received : 0;
    const gapRate = accepted ? state.gaps / accepted : 0;
    const series = [...state.historyDigits, ...state.digits];
    const uniformity = series.length >= 1000 ? digitUniformityTest(series.slice(-2500)) : null;
    const age = context.lastReceivedAt ? Math.max(0, (context.now - context.lastReceivedAt) / 1000) : null;

    if (state.wrongSymbolTicks > 0) add('WRONG_SYMBOL', 'fail', `${state.wrongSymbolTicks} tick(s) carried a different symbol and were rejected.`);
    if (state.pipChanges > 0) add('PIP_CHANGED', 'fail', `Deriv changed the quote precision ${state.pipChanges} time(s) mid-stream; digits across the change are not comparable.`);
    if (state.outOfOrderTicks > 0) add('OUT_OF_ORDER', state.outOfOrderTicks / Math.max(1, received) > 0.01 ? 'fail' : 'warn', `${state.outOfOrderTicks} tick(s) arrived older than the previous one and were rejected.`);
    if (accepted > 0 && state.fallbackDigitTicks > 0) {
        add('FALLBACK_PRECISION', 'warn', `${state.fallbackDigitTicks} of ${accepted} tick(s) were read with the built-in precision table because Deriv did not send pip_size.`);
    }
    if (state.tableMismatchTicks > 0) add('TABLE_STALE', 'info', `Deriv's pip_size differed from the built-in table on ${state.tableMismatchTicks} tick(s); Deriv's value was used.`);
    if (gapRate > 0.1) add('GAPS', 'fail', `${(gapRate * 100).toFixed(1)}% of ticks followed a missing tick; one-tick settlement cannot be trusted.`);
    else if (gapRate > 0.02) add('GAPS', 'warn', `${(gapRate * 100).toFixed(1)}% of ticks followed a missing tick.`);
    if (state.seamGapSeconds > 10) add('SEAM', 'info', `The history to live hand-over skipped about ${state.seamGapSeconds}s of ticks.`);
    if (duplicateRate > 0.25) add('DUPLICATES', 'warn', `${(duplicateRate * 100).toFixed(0)}% of received ticks were repeats and ignored.`);
    if (age !== null && accepted > 0) {
        if (age > 60) add('STALE', 'fail', `No tick for ${Math.round(age)}s: the feed is down.`);
        else if (age > 15) add('STALE', 'warn', `No tick for ${Math.round(age)}s.`);
    }
    if (uniformity) {
        if (uniformity.p < 1e-9) add('NOT_UNIFORM', 'fail', 'Digit distribution is far from the uniform digits Deriv generates: check the quote precision before trusting anything here.');
        else if (uniformity.p < 1e-4) add('NOT_UNIFORM', 'warn', 'Digit distribution is unusually far from uniform for a Deriv synthetic index.');
    }
    if (state.segments > 1) add('SESSIONS', 'info', `Shadow ledger spans ${state.segments} sessions; the time between sessions is not bridged.`);

    const worst: IntegrityLevel = issues.some(i => i.severity === 'fail') ? 'UNTRUSTED' : issues.some(i => i.severity === 'warn') ? 'DEGRADED' : 'VERIFIED';
    const level: IntegrityLevel = accepted < 2 && !issues.some(i => i.severity === 'fail') ? 'WARMING' : worst;
    return {
        level, source: DATA_SOURCE, issues, liveTicks: live, restoredTicks: state.restoredTicks || 0, historyTicks: state.historyDigits.length,
        duplicateRate, gapRate, uniformityP: uniformity ? uniformity.p : null, lastTickAgeSeconds: age, trusted: level === 'VERIFIED' || level === 'DEGRADED',
    };
}
