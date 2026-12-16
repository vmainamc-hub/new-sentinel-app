// ORACLE EDGE DIGITS: the operator's rule for digits 0, 1, 8 and 9. Pure and framework-free.
//
// The four edge digits are always checked, on every Over and Under contract.
//   OVER   digits 0 and 1 lose it and must be CALM; digits 8 and 9 win it and must be ACTIVE.
//   UNDER  the mirror: digits 8 and 9 must be CALM; digits 0 and 1 must be ACTIVE.
//
//   CALM    above 10.3% of the board and not increasing (falling is best).
//   ACTIVE  still at or under 10.3% of the board (the smaller share) and increasing.
//
// "Board" is the last 1,000 ticks. A digit is moving when its share of the newest 200 ticks differs from its board share by
// more than 0.5 points: above = increasing (it is pulling its percentage up), below = falling.
//
// A CALM digit that is increasing is a hard veto. All eight conditions are needed for a STRONG signal.
//
// Honest limit: Deriv digits are generated randomly. The rule describes what the board has been doing; it does not make any
// digit more or less likely on the next tick.
export const EDGE_BOARD_TICKS = 1000;
export const EDGE_RECENT_TICKS = 200;
export const EDGE_PCT = 10.3;
export const EDGE_MOVE_PP = 0.5;

export type EdgeMove = 'RISING' | 'FALLING' | 'FLAT';

export type EdgeDigit = {
    digit: number;
    role: 'CALM' | 'ACTIVE';
    /** Share of the board, %. */
    pct: number;
    /** Share of the newest ticks, %. */
    recentPct: number;
    move: EdgeMove;
    shareOk: boolean;
    moveOk: boolean;
};

export type EdgeRead = {
    digits: EdgeDigit[];
    /** Conditions met out of 8. */
    passed: number;
    total: number;
    /** All eight hold. */
    pass: boolean;
    /** A digit that must be calm is increasing. */
    heating: boolean;
    /** 0-100. */
    score: number;
    detail: string;
};

const shareOf = (xs: readonly number[], digit: number): number => {
    let n = 0;
    for (const d of xs) if (d === digit) n += 1;
    return xs.length ? (n / xs.length) * 100 : 0;
};

export function readEdgeDigits(series: readonly number[], side: 'OVER' | 'UNDER'): EdgeRead {
    const board = series.slice(-EDGE_BOARD_TICKS);
    const recent = board.slice(-EDGE_RECENT_TICKS);
    const [calm, active] =
        side === 'OVER'
            ? [
                  [0, 1],
                  [8, 9],
              ]
            : [
                  [8, 9],
                  [0, 1],
              ];

    const read = (digit: number, role: EdgeDigit['role']): EdgeDigit => {
        const pct = shareOf(board, digit);
        const recentPct = shareOf(recent, digit);
        const drift = recentPct - pct;
        // the tiny allowance keeps a drift of exactly 0.5 points from being decided by floating point
        const move: EdgeMove =
            drift > EDGE_MOVE_PP + 1e-9 ? 'RISING' : drift < -EDGE_MOVE_PP - 1e-9 ? 'FALLING' : 'FLAT';
        const above = pct > EDGE_PCT + 1e-9;
        return {
            digit,
            role,
            pct,
            recentPct,
            move,
            shareOk: role === 'CALM' ? above : !above,
            moveOk: role === 'CALM' ? move !== 'RISING' : move === 'RISING',
        };
    };

    const digits = [...calm.map(d => read(d, 'CALM')), ...active.map(d => read(d, 'ACTIVE'))];
    const total = digits.length * 2;
    const passed = digits.reduce((t, d) => t + Number(d.shareOk) + Number(d.moveOk), 0);
    // A calm digit that is actually falling is worth more than one merely holding still.
    const falling = digits.filter(d => d.role === 'CALM' && d.move === 'FALLING').length;
    const score = Math.round((passed / total) * 90 + falling * 5);
    const words = { RISING: 'increasing', FALLING: 'falling', FLAT: 'steady' } as const;
    const detail = digits
        .map(
            d =>
                `${d.role.toLowerCase()} ${d.digit}: ${d.pct.toFixed(1)}% ${words[d.move]}${d.shareOk && d.moveOk ? '' : ' (no)'}`
        )
        .join(', ');

    return {
        digits,
        passed,
        total,
        pass: passed === total,
        heating: digits.some(d => d.role === 'CALM' && d.move === 'RISING'),
        score,
        detail,
    };
}
