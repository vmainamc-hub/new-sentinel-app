// SIXFOLD INTELLIGENCE: STATISTICAL CORE. Pure, deterministic and framework-free.
//
// Everything the validation layer needs and nothing it does not: distribution tails, exact-enough tests, multiple-testing
// control and a SEEDED random generator. The generator exists only so validation experiments (null simulations, posterior
// sampling) are reproducible. Market data never comes from here: it comes from Deriv ticks.

/** Small, fast, seedable PRNG (mulberry32). The same seed always gives the same stream. */
export function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const LANCZOS = [676.5203681218851, -1259.1392167224028, 771.3234287776531, -176.6150291621406, 12.507343278686905, -0.13857109526572012, 9.984369578019572e-6, 1.5056327351493116e-7];
export function logGamma(z: number): number {
    if (z < 0.5) return Math.log(Math.PI) - Math.log(Math.sin(Math.PI * z)) - logGamma(1 - z);
    const x0 = z - 1;
    let x = 0.9999999999998099;
    LANCZOS.forEach((v, i) => { x += v / (x0 + i + 1); });
    const t = x0 + LANCZOS.length - 0.5;
    return 0.5 * Math.log(2 * Math.PI) + (x0 + 0.5) * Math.log(t) - t + Math.log(x);
}

/** P(Z >= z) for a standard normal (Abramowitz and Stegun 26.2.17, error < 7.5e-8). */
export function normalSurvival(z: number): number {
    if (!Number.isFinite(z)) return z > 0 ? 0 : 1;
    if (z < 0) return 1 - normalSurvival(-z);
    const t = 1 / (1 + 0.2316419 * z);
    const density = Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI);
    return density * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
}

/** Regularised upper incomplete gamma Q(a, x) (Numerical Recipes: series below a+1, continued fraction above). */
function gammaQ(a: number, x: number): number {
    if (x <= 0) return 1;
    if (x < a + 1) {
        let sum = 1 / a, term = sum, n = a;
        for (let i = 0; i < 500; i += 1) {
            n += 1; term *= x / n; sum += term;
            if (Math.abs(term) < Math.abs(sum) * 1e-14) break;
        }
        return Math.max(0, Math.min(1, 1 - sum * Math.exp(-x + a * Math.log(x) - logGamma(a))));
    }
    const tiny = 1e-300;
    let b = x + 1 - a, c = 1 / tiny, d = 1 / b, h = d;
    for (let i = 1; i < 500; i += 1) {
        const an = -i * (i - a);
        b += 2;
        d = an * d + b; if (Math.abs(d) < tiny) d = tiny;
        c = b + an / c; if (Math.abs(c) < tiny) c = tiny;
        d = 1 / d;
        const delta = d * c;
        h *= delta;
        if (Math.abs(delta - 1) < 1e-14) break;
    }
    return Math.max(0, Math.min(1, Math.exp(-x + a * Math.log(x) - logGamma(a)) * h));
}

/** P(X >= x) for a chi-square variable with `df` degrees of freedom. */
export const chiSquareSurvival = (x: number, df: number): number => (df <= 0 ? 1 : gammaQ(df / 2, Math.max(0, x) / 2));

export type TestResult = { statistic: number; df: number; p: number; n: number };

/** Goodness of fit of the last digits against a fair 10-sided die. */
export function digitUniformityTest(digits: readonly number[]): (TestResult & { counts: number[]; shares: number[]; z: number[] }) {
    const counts = Array(10).fill(0) as number[];
    for (const d of digits) if (d >= 0 && d <= 9) counts[d] += 1;
    const n = counts.reduce((a, b) => a + b, 0);
    const expected = n / 10;
    const statistic = expected > 0 ? counts.reduce((s, c) => s + (c - expected) ** 2 / expected, 0) : 0;
    const se = Math.sqrt(n * 0.1 * 0.9);
    return {
        statistic, df: 9, p: n >= 50 ? chiSquareSurvival(statistic, 9) : 1, n,
        counts, shares: counts.map(c => (n ? c / n : 0)), z: counts.map(c => (se > 0 ? (c - expected) / se : 0)),
    };
}

/** Is the digit `lag` ticks later independent of the digit now? Chi-square on the 10 x 10 table, needs about 5 per cell. */
export function serialDependenceTest(digits: readonly number[], lag = 1): TestResult | null {
    const n = digits.length - lag;
    if (n < 500) return null;
    const table: number[][] = Array.from({ length: 10 }, () => Array(10).fill(0));
    const rows = Array(10).fill(0) as number[], cols = Array(10).fill(0) as number[];
    for (let i = 0; i < n; i += 1) {
        const a = digits[i], b = digits[i + lag];
        if (!(a >= 0 && a <= 9 && b >= 0 && b <= 9)) continue;
        table[a][b] += 1; rows[a] += 1; cols[b] += 1;
    }
    let statistic = 0;
    for (let a = 0; a < 10; a += 1) for (let b = 0; b < 10; b += 1) {
        const e = (rows[a] * cols[b]) / n;
        if (e > 0) statistic += (table[a][b] - e) ** 2 / e;
    }
    return { statistic, df: 81, p: chiSquareSurvival(statistic, 81), n };
}

/** Two-sample homogeneity: do two sets of digits look drawn from the same distribution? */
export function digitHomogeneityTest(a: readonly number[], b: readonly number[]): TestResult | null {
    if (a.length < 30 || b.length < 30) return null;
    const ca = Array(10).fill(0) as number[], cb = Array(10).fill(0) as number[];
    a.forEach(d => { if (d >= 0 && d <= 9) ca[d] += 1; });
    b.forEach(d => { if (d >= 0 && d <= 9) cb[d] += 1; });
    const na = ca.reduce((x, y) => x + y, 0), nb = cb.reduce((x, y) => x + y, 0), n = na + nb;
    let statistic = 0, cells = 0;
    for (let d = 0; d < 10; d += 1) {
        const tot = ca[d] + cb[d];
        if (!tot) continue;
        cells += 1;
        statistic += (ca[d] - (na * tot) / n) ** 2 / ((na * tot) / n) + (cb[d] - (nb * tot) / n) ** 2 / ((nb * tot) / n);
    }
    const df = Math.max(1, cells - 1);
    return { statistic, df, p: chiSquareSurvival(statistic, df), n };
}

/** Wald-Wolfowitz runs test for a win/loss series: too few runs = clustering, too many = alternation. Two-sided p. */
export function runsTest(outcomes: readonly boolean[]): { z: number; p: number; runs: number; n: number } | null {
    const n = outcomes.length;
    const n1 = outcomes.filter(Boolean).length, n2 = n - n1;
    if (n < 30 || n1 < 5 || n2 < 5) return null;
    let runs = 1;
    for (let i = 1; i < n; i += 1) if (outcomes[i] !== outcomes[i - 1]) runs += 1;
    const mean = (2 * n1 * n2) / n + 1;
    const variance = (2 * n1 * n2 * (2 * n1 * n2 - n)) / (n * n * (n - 1));
    const z = variance > 0 ? (runs - mean) / Math.sqrt(variance) : 0;
    return { z, p: Math.min(1, 2 * normalSurvival(Math.abs(z))), runs, n };
}

/**
 * One-sided test that a win rate EXCEEDS `threshold` (the payout break-even rate, not the fair-odds baseline: a win rate that
 * merely matches fair odds still loses money after the house margin). `nEff` shrinks the sample when outcomes are serially
 * dependent. Normal approximation with a continuity correction.
 */
export function winRateAbove(wins: number, n: number, threshold: number, nEff = n): { z: number; p: number } {
    const m = Math.max(1, Math.min(n, nEff));
    if (n <= 0 || threshold <= 0 || threshold >= 1) return { z: 0, p: 1 };
    const phat = wins / n;
    const z = (phat - threshold - 0.5 / m) / Math.sqrt((threshold * (1 - threshold)) / m);
    return { z, p: normalSurvival(z) };
}

/** Benjamini-Hochberg step-up adjusted p-values (q-values), returned in the ORDER OF THE INPUT. */
export function benjaminiHochberg(pValues: readonly number[]): number[] {
    const m = pValues.length;
    const order = pValues.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p);
    const q = Array(m).fill(1) as number[];
    let running = 1;
    for (let k = m - 1; k >= 0; k -= 1) {
        running = Math.min(running, (order[k].p * m) / (k + 1));
        q[order[k].i] = Math.min(1, running);
    }
    return q;
}

export function wilsonBounds(wins: number, n: number, z = 1.645): { low: number; high: number } {
    if (n <= 0) return { low: 0, high: 1 };
    const p = wins / n, z2 = z * z, den = 1 + z2 / n;
    const center = (p + z2 / (2 * n)) / den;
    const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / den;
    return { low: Math.max(0, center - half), high: Math.min(1, center + half) };
}

/** Lag-one autocorrelation based effective sample size of a win/loss series. */
export function effectiveSampleSize(outcomes: readonly boolean[]): number {
    const n = outcomes.length;
    if (n < 3) return n;
    const values = outcomes.map(v => (v ? 1 : 0));
    const mean = values.reduce((s, v) => s + v, 0) / n;
    const denominator = values.reduce((s, v) => s + (v - mean) ** 2, 0);
    if (!denominator) return n;
    let lagOne = 0;
    for (let i = 1; i < n; i += 1) lagOne += (values[i] - mean) * (values[i - 1] - mean);
    const rho = Math.max(-0.95, Math.min(0.95, lagOne / denominator));
    return Math.max(1, Math.min(n, (n * (1 - rho)) / (1 + rho)));
}

const average = (values: readonly number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);

/** Spearman rank correlation with an approximate (Fisher z) two-sided p-value. Null below 20 pairs. */
export function spearman(x: readonly number[], y: readonly number[]): { rho: number; p: number; n: number } | null {
    const n = Math.min(x.length, y.length);
    if (n < 20) return null;
    const rank = (v: readonly number[]) => {
        const idx = v.slice(0, n).map((value, i) => ({ value, i })).sort((a, b) => a.value - b.value);
        const r = Array(n).fill(0) as number[];
        for (let i = 0; i < n;) {
            let j = i;
            while (j + 1 < n && idx[j + 1].value === idx[i].value) j += 1;
            const mid = (i + j) / 2 + 1;
            for (let k = i; k <= j; k += 1) r[idx[k].i] = mid;
            i = j + 1;
        }
        return r;
    };
    const rx = rank(x), ry = rank(y);
    const mx = average(rx), my = average(ry);
    let sxy = 0, sxx = 0, syy = 0;
    for (let i = 0; i < n; i += 1) { sxy += (rx[i] - mx) * (ry[i] - my); sxx += (rx[i] - mx) ** 2; syy += (ry[i] - my) ** 2; }
    const rho = sxx && syy ? sxy / Math.sqrt(sxx * syy) : 0;
    const z = Math.atanh(Math.max(-0.999999, Math.min(0.999999, rho))) * Math.sqrt(n - 3);
    return { rho, p: Math.min(1, 2 * normalSurvival(Math.abs(z))), n };
}

/** Welch-style z for the difference of two means. */
export function meanDifference(a: readonly number[], b: readonly number[]): { diff: number; z: number; p: number } | null {
    if (a.length < 5 || b.length < 5) return null;
    const ma = average(a), mb = average(b);
    const va = a.reduce((s, v) => s + (v - ma) ** 2, 0) / (a.length - 1);
    const vb = b.reduce((s, v) => s + (v - mb) ** 2, 0) / (b.length - 1);
    const se = Math.sqrt(va / a.length + vb / b.length);
    const z = se > 0 ? (ma - mb) / se : 0;
    return { diff: ma - mb, z, p: Math.min(1, 2 * normalSurvival(Math.abs(z))) };
}

function normalSample(rng: () => number): number {
    const u = Math.max(rng(), 1e-12), v = rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
/** Gamma(shape, 1) for shape >= 1 (Marsaglia and Tsang). */
function gammaSample(shape: number, rng: () => number): number {
    const d = shape - 1 / 3, c = 1 / Math.sqrt(9 * d);
    for (;;) {
        let x: number, v: number;
        do { x = normalSample(rng); v = 1 + c * x; } while (v <= 0);
        v = v * v * v;
        const u = rng();
        if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
    }
}
/** One draw from a Dirichlet(counts + prior) posterior over the ten digit probabilities. */
export function sampleDigitPosterior(counts: readonly number[], rng: () => number, prior = 1): number[] {
    const g = counts.map(c => gammaSample(Math.max(1, c + prior), rng));
    const total = g.reduce((a, b) => a + b, 0) || 1;
    return g.map(v => v / total);
}
