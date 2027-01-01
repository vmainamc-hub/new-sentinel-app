// Chooses the ENTRY DIGIT only. It has no say in which contracts become signals.
//
// A run is two ticks: the opening tick, then the closing tick that settles it. Runs never share a tick, so
// 3 7 2 7 8 is two runs (3→7, 2→7) with the 8 left open. After the entry digit prints, the bot trades one run
// after another, so each entry digit is judged by the closing digits of the next few runs, not just one tick.
// Over signals enter on an even digit, Under signals on an odd one.

/** How many back-to-back runs follow each appearance of an entry digit. */
export const ENTRY_RUNS = 3;
/** A digit seen fewer times than this is only used when no digit has been seen more. */
const MIN_APPEARANCES = 10;
/** The digit already shown stays unless another beats it by this much (share of runs won). */
const SWITCH_MARGIN = 0.05;

export const EVEN_DIGITS = [0, 2, 4, 6, 8];
export const ODD_DIGITS = [1, 3, 5, 7, 9];

export type EntryScore = { digit: number; appearances: number; runs: number; wins: number; rate: number | null };

/** Complete runs in order; a last unpaired tick is still open and is not a run. */
export function toRuns(digits: number[]): Array<[open: number, close: number]> {
    const runs: Array<[number, number]> = [];
    for (let i = 0; i + 1 < digits.length; i += 2) runs.push([digits[i], digits[i + 1]]);
    return runs;
}

/** Replays every appearance of `digit` as the opening tick of `ENTRY_RUNS` runs. Unfinished ones are skipped. */
export function scoreEntry(digits: number[], digit: number, winners: number[]): EntryScore {
    const span = ENTRY_RUNS * 2;
    let appearances = 0;
    let wins = 0;
    for (let i = 0; i + span <= digits.length; i++) {
        if (digits[i] !== digit) continue;
        appearances += 1;
        wins += toRuns(digits.slice(i, i + span)).filter(([, close]) => winners.includes(close)).length;
    }
    const runs = appearances * ENTRY_RUNS;
    return { digit, appearances, runs, wins, rate: runs ? wins / runs : null };
}

/** Best and second-best entry digit of the side's parity. */
export function pickEntry(
    digits: number[],
    side: 'OVER' | 'UNDER',
    winners: number[],
    previous?: number | null
): { best: EntryScore; alternative: EntryScore } {
    const enough = (s: EntryScore) => (s.appearances >= MIN_APPEARANCES ? 1 : 0);
    const ranked = (side === 'OVER' ? EVEN_DIGITS : ODD_DIGITS)
        .map(d => scoreEntry(digits, d, winners))
        .sort((a, b) => enough(b) - enough(a) || (b.rate ?? -1) - (a.rate ?? -1) || b.runs - a.runs);
    const held = ranked.find(s => s.digit === previous);
    const keep = held && enough(held) >= enough(ranked[0]) && (ranked[0].rate ?? 0) - (held.rate ?? 0) < SWITCH_MARGIN;
    const best = keep ? held : ranked[0];
    return { best, alternative: ranked.find(s => s !== best)! };
}
