// ORACLE KEY DIGITS: the operator's extra rule for the only two contracts Oracle trades, Over 2 and Under 7. Pure.
//
//                                        OVER 2                UNDER 7 (mirror)
//   FLOOR   never under 10.3%, never     digit 0               digit 9
//           increasing
//   RISER   must be increasing           digit 8               digit 1
//   BONUS   under 9% and increasing      digit 9               digit 0
//           (preferred, not required)
//
// FLOOR and RISER are hard: a contract that breaks either is never signalled, not even as "best available".
// (The red bar never being 1 for Over, or 8 for Under, is enforced by the Bars layer.)
// Board and "increasing" are measured as in ./edge-digits: last 1,000 ticks, newest 200 up by more than 0.5 points.
import type { Contract } from '../../sixfold/bot';
import { lookAtDigit } from './digit-psychology';
import { EDGE_PCT } from './edge-digits';

export const BONUS_PCT = 9;

export type KeyDigitsRead = {
    pass: boolean;
    preferred: boolean;
    score: number;
    detail: string;
};

export function readKeyDigits(series: readonly number[], side: Contract['side']): KeyDigitsRead {
    const [floorDigit, riserDigit, bonusDigit] = side === 'OVER' ? [0, 8, 9] : [9, 1, 0];
    const floor = lookAtDigit(series, floorDigit);
    const riser = lookAtDigit(series, riserDigit);
    const bonus = lookAtDigit(series, bonusDigit);
    const floorOk = floor.pct >= EDGE_PCT - 1e-9 && floor.move !== 'RISING';
    const riserOk = riser.move === 'RISING';
    const preferred = bonus.pct < BONUS_PCT - 1e-9 && bonus.move === 'RISING';
    const pass = floorOk && riserOk;
    const words = { RISING: 'increasing', FALLING: 'falling', FLAT: 'steady' } as const;
    const say = (d: typeof floor) => `digit ${d.digit}: ${d.pct.toFixed(1)}% ${words[d.move]}`;
    return {
        pass,
        preferred,
        score: pass ? (preferred ? 100 : 80) : 0,
        detail: `${say(floor)} (needs ${EDGE_PCT}% or more, not increasing${floorOk ? '' : ': no'}); ${say(riser)} (needs increasing${riserOk ? '' : ': no'}); ${say(bonus)} (${preferred ? 'preferred setup' : `bonus if under ${BONUS_PCT}% and increasing`})`,
    };
}
