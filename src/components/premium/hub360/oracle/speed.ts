// ORACLE SPEED OF CHANGE. Pure and framework-free.
//
// Oracle used to ask "how LOW is the share of the losing digits?" and favour the market where it was lowest. That is a LEVEL
// question, and it ranks a market that has just finished winning above one that is turning. This file asks the other question:
// how FAST is each side moving, across several windows?
//
//   For every window W (30, 60, 120, 240 ticks) the newest W/2 ticks are set against the W/2 ticks before them. The move is
//   expressed in standard errors (z), so a short window's big swing and a long window's small drift can be read on one scale.
//   A group (the winning digits, the losing digits) or a single digit is RISING when the average move across the windows (longer
//   windows count for more, they are less noisy) is at least 1.25 standard errors up, at least 2 windows moved up, and neither of the
//   two longest windows moved clearly down. FALLING is the mirror image. Otherwise FLAT. No single window decides: the short ones
//   are mostly noise and the long ones are slow, so it is the average speed that is read.
//
// A market whose losing digits are high but FALLING while the winning digits are low but RISING is the one this reads as
// TURNING_UP. A market whose losing digits are low but RISING is TURNING_DOWN (when the winners are falling with it) or AGAINST.
// The level of a share is deliberately not part of the verdict: only its direction and speed.
//
// Honest limit: Deriv's synthetic digits are random. A digit that is below its fair share is not "due", and a digit that has
// been climbing is no more likely to print next. Speed describes what the board has been doing, it cannot forecast the next tick.
import { type Contract, losingDigits, winningDigits } from '../../sixfold/bot';

/** Each window W compares its newest W/2 ticks with the W/2 before them. */
export const SPEED_WINDOWS = [30, 60, 120, 240] as const;
export const SPEED_MIN_TICKS = 240;
/** A window counts as having moved when its change is at least this many standard errors. */
const Z_MOVE = 0.5;
/** A group or digit is rising / falling when its (length-weighted) average move across the windows reaches this many standard errors... */
const TREND_Z = 1.25;
/** ...and neither of the two longest windows moves against it by this much. */
const STRONG_AGAINST = 1;
/** Index of the window used to show a digit's change in points (120 ticks: 60 against the 60 before). */
const SHOW_WINDOW = 2;

export type Trend = 'RISING' | 'FALLING' | 'FLAT';
export type SpeedVerdict = 'TURNING_UP' | 'WITH_YOU' | 'FLAT' | 'AGAINST' | 'TURNING_DOWN';

export type WindowSpeed = {
    window: number;
    /** Share of the newest W/2 ticks and of the W/2 before them, 0-1. */
    recent: number;
    prior: number;
    /** recent - prior, in percentage points. */
    deltaPp: number;
    /** The change in standard errors of a fair market. */
    z: number;
};

export type GroupSpeed = {
    digits: number[];
    /** What a fair market gives this group, %. */
    fairPct: number;
    windows: WindowSpeed[];
    risingWindows: number;
    fallingWindows: number;
    /** Average z across the windows. */
    zMean: number;
    trend: Trend;
    /** Share of the last 60 ticks, % (shown for context, never used to rank). */
    sharePct: number;
};

export type DigitSpeed = {
    digit: number;
    side: 'win' | 'lose';
    /** Share of the last 60 ticks, %. */
    sharePct: number;
    /** Change in the 120-tick window (newest 60 against the 60 before), percentage points. */
    deltaPp: number;
    /** Average z across the windows. */
    z: number;
    trend: Trend;
};

export type SpeedRead = {
    /** False while there are too few ticks; every other field is neutral then. */
    measurable: boolean;
    winning: GroupSpeed;
    losing: GroupSpeed;
    digits: DigitSpeed[];
    winDigitsRising: number;
    loseDigitsRising: number;
    fastestWinner: DigitSpeed | null;
    fastestLoser: DigitSpeed | null;
    verdict: SpeedVerdict;
    /** 0-100: 50 is flat, above 50 the winning side is gaining on the losing side. */
    score: number;
    detail: string;
};

const clamp = (x: number, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, x));
const signed = (x: number, d = 1) => `${x >= 0 ? '+' : '-'}${Math.abs(x).toFixed(d)}`;

const shareOf = (series: readonly number[], from: number, to: number, set: ReadonlySet<number>): number => {
    let n = 0;
    for (let i = from; i < to; i += 1) if (set.has(series[i])) n += 1;
    return to > from ? n / (to - from) : 0;
};

function windowSpeeds(series: readonly number[], set: ReadonlySet<number>, fair: number): WindowSpeed[] {
    const n = series.length;
    return SPEED_WINDOWS.map(w => {
        const h = w / 2;
        const recent = shareOf(series, n - h, n, set);
        const prior = shareOf(series, n - w, n - h, set);
        const se = Math.sqrt((2 * fair * (1 - fair)) / h);
        const delta = recent - prior;
        return { window: w, recent, prior, deltaPp: delta * 100, z: se > 0 ? delta / se : 0 };
    });
}

function trendOf(ws: readonly WindowSpeed[]): { trend: Trend; rising: number; falling: number; zMean: number } {
    const rising = ws.filter(w => w.z >= Z_MOVE).length;
    const falling = ws.filter(w => w.z <= -Z_MOVE).length;
    // A window of W ticks compares W/2 against W/2; weighting by W/2 lets the sturdier long windows lead the short, noisy ones.
    const weight = (w: WindowSpeed) => w.window / 2;
    const zMean = ws.reduce((t, w) => t + w.z * weight(w), 0) / ws.reduce((t, w) => t + weight(w), 0);
    const longest = ws.slice(-2);
    let trend: Trend = 'FLAT';
    if (zMean >= TREND_Z && rising >= 2 && !longest.some(w => w.z <= -STRONG_AGAINST)) trend = 'RISING';
    else if (zMean <= -TREND_Z && falling >= 2 && !longest.some(w => w.z >= STRONG_AGAINST)) trend = 'FALLING';
    return { trend, rising, falling, zMean };
}

function groupOf(series: readonly number[], digits: readonly number[]): GroupSpeed {
    const set = new Set(digits);
    const fair = digits.length / 10;
    const windows = windowSpeeds(series, set, fair);
    const t = trendOf(windows);
    return {
        digits: [...digits],
        fairPct: fair * 100,
        windows,
        risingWindows: t.rising,
        fallingWindows: t.falling,
        zMean: t.zMean,
        trend: t.trend,
        sharePct: shareOf(series, series.length - 60, series.length, set) * 100,
    };
}

function digitsOf(series: readonly number[], digits: readonly number[], side: 'win' | 'lose'): DigitSpeed[] {
    return digits.map(d => {
        const set = new Set([d]);
        const ws = windowSpeeds(series, set, 0.1);
        const t = trendOf(ws);
        return {
            digit: d,
            side,
            sharePct: shareOf(series, series.length - 60, series.length, set) * 100,
            deltaPp: ws[SHOW_WINDOW].deltaPp,
            z: t.zMean,
            trend: t.trend,
        };
    });
}

const emptyGroup = (digits: readonly number[]): GroupSpeed => ({
    digits: [...digits],
    fairPct: digits.length * 10,
    windows: [],
    risingWindows: 0,
    fallingWindows: 0,
    zMean: 0,
    trend: 'FLAT',
    sharePct: digits.length * 10,
});

const neutral = (win: readonly number[], lose: readonly number[], detail: string): SpeedRead => ({
    measurable: false,
    winning: emptyGroup(win),
    losing: emptyGroup(lose),
    digits: [],
    winDigitsRising: 0,
    loseDigitsRising: 0,
    fastestWinner: null,
    fastestLoser: null,
    verdict: 'FLAT',
    score: 50,
    detail,
});

export function readSpeed(series: readonly number[], contract: Contract): SpeedRead {
    const win = winningDigits(contract);
    const lose = losingDigits(contract);
    if (series.length < SPEED_MIN_TICKS || win.length === 0 || lose.length === 0) {
        return neutral(win, lose, `Needs ${SPEED_MIN_TICKS} ticks to read how fast the digits are moving.`);
    }
    const winning = groupOf(series, win);
    const losing = groupOf(series, lose);
    const wd = digitsOf(series, win, 'win');
    const ld = digitsOf(series, lose, 'lose');
    const winRising = wd.filter(x => x.trend === 'RISING').length;
    const winFalling = wd.filter(x => x.trend === 'FALLING').length;
    const loseRising = ld.filter(x => x.trend === 'RISING').length;
    const loseFalling = ld.filter(x => x.trend === 'FALLING').length;

    let verdict: SpeedVerdict;
    if (winning.trend === 'FALLING') verdict = 'TURNING_DOWN';
    else if (winning.trend === 'RISING') verdict = loseRising === 0 ? 'TURNING_UP' : 'WITH_YOU';
    else if (loseRising >= 2 && loseRising > winRising) verdict = 'AGAINST';
    else if (winRising > loseRising) verdict = 'WITH_YOU';
    else verdict = 'FLAT';

    const groupTerm = clamp(winning.zMean / 2, -1, 1);
    const breadth = ((winRising - winFalling) / win.length - (loseRising - loseFalling) / lose.length) / 2;
    const score = Math.round(clamp(50 + 35 * groupTerm + 15 * breadth));

    const fastest = (xs: DigitSpeed[]) => [...xs].sort((a, b) => b.z - a.z)[0];
    const fw = fastest(wd);
    const fl = fastest(ld);
    const fastestWinner = fw && fw.z > 0 ? fw : null;
    const fastestLoser = fl && fl.z > 0 ? fl : null;

    const wShow = winning.windows[SHOW_WINDOW].deltaPp;
    const lShow = losing.windows[SHOW_WINDOW].deltaPp;
    const bits = [
        `winning digits ${signed(wShow)}pp at ${winning.sharePct.toFixed(0)}% (${winning.risingWindows} of ${SPEED_WINDOWS.length} windows up)`,
        `losing digits ${signed(lShow)}pp at ${losing.sharePct.toFixed(0)}% (${losing.fallingWindows} of ${SPEED_WINDOWS.length} windows down)`,
    ];
    if (fastestWinner) bits.push(`fastest winner ${fastestWinner.digit} ${signed(fastestWinner.deltaPp, 0)}pp`);
    if (fastestLoser) bits.push(`fastest loser ${fastestLoser.digit} ${signed(fastestLoser.deltaPp, 0)}pp`);

    return {
        measurable: true,
        winning,
        losing,
        digits: [...wd, ...ld],
        winDigitsRising: winRising,
        loseDigitsRising: loseRising,
        fastestWinner,
        fastestLoser,
        verdict,
        score,
        detail: bits.join('; '),
    };
}
