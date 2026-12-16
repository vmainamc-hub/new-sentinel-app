// ORACLE OPERATOR RULES: the conditions no Over 2 / Over 3 / Under 6 / Under 7 signal may break. Pure and framework-free.
//
// Written for Over; Under is the mirror image (digit d becomes 9 - d).
//                                                             OVER      UNDER
//   never under 10.3% of the board, and not increasing        digit 0   digit 9
//   never the red bar (least frequent digit, ties included)   digit 1   digit 8
//   must be increasing                                        digit 8   digit 1
//   preferred: under 9% and increasing (ranks, never vetoes)  digit 9   digit 0
//
// And on every contract, NO digit on the losing side (the barrier included) may show red: under 10% of the board, or increasing.
// Low and rising digits belong on the winning side.
//
// All of these except the preference are hard: a contract that breaks one is never offered, not even as "best available".
// "Board" and "increasing" are measured as in ./edge-digits (1,000 ticks; newest 200 more than 0.5 points above the board).
import type { Contract } from '../../sixfold/bot';
import { contractSides, lookAtDigit } from './digit-psychology';

export const GUARD_MIN_PCT = 10.3;
export const PREFERRED_MAX_PCT = 9;

export type OperatorRead = {
    pass: boolean;
    /** The hard rules that are broken, in plain words. */
    broken: string[];
    detail: string;
    preferred: { digit: number; ok: boolean; detail: string };
};

export function readOperatorRules(series: readonly number[], contract: Contract): OperatorRead {
    const side = contract.side === 'OVER' ? 'OVER' : 'UNDER';
    const m = (d: number) => (side === 'OVER' ? d : 9 - d);
    const looks = Array.from({ length: 10 }, (_, d) => lookAtDigit(series, d));
    const guard = looks[m(0)];
    const red = looks[m(1)];
    const riser = looks[m(8)];
    const pref = looks[m(9)];
    const least = Math.min(...looks.map(l => l.pct));
    const f = (n: number) => `${n.toFixed(1)}%`;

    const broken: string[] = [];
    if (guard.pct < GUARD_MIN_PCT - 1e-9)
        broken.push(`digit ${guard.digit} is ${f(guard.pct)}, under ${GUARD_MIN_PCT}%`);
    if (guard.move === 'RISING') broken.push(`digit ${guard.digit} is increasing`);
    if (red.pct <= least + 1e-9) broken.push(`digit ${red.digit} has the red bar (${f(red.pct)})`);
    if (riser.move !== 'RISING') broken.push(`digit ${riser.digit} is not increasing`);

    for (const d of contractSides(contract).losing) {
        const l = looks[d];
        if (l.starved) broken.push(`losing digit ${d} is ${f(l.pct)}, under 10%`);
        // digit 0 (Over) / 9 (Under) already reported above when it is the one increasing
        if (l.move === 'RISING' && d !== guard.digit) broken.push(`losing digit ${d} is increasing`);
    }

    const prefOk = pref.pct < PREFERRED_MAX_PCT - 1e-9 && pref.move === 'RISING';
    return {
        pass: broken.length === 0,
        broken,
        detail: broken.length
            ? broken.join('; ')
            : `no losing digit is low or increasing, digit ${guard.digit} ${f(guard.pct)}, digit ${red.digit} off the red bar, digit ${riser.digit} increasing`,
        preferred: {
            digit: pref.digit,
            ok: prefOk,
            detail: `digit ${pref.digit} ${f(pref.pct)}, ${pref.move === 'RISING' ? 'increasing' : 'not increasing'}`,
        },
    };
}
