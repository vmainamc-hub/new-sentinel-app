import { act, fireEvent, render, screen } from '@testing-library/react';
import ResultsLog from '../../ResultsLog';
import {
    clearResultsLog,
    getResultsLog,
    lastDigitOf,
    logRunOpened,
    logRunSettled,
    type LoggedSignal,
    resultsCsv,
    tally,
} from '../results-log';

const signal: LoggedSignal = {
    id: 's1',
    at: 1,
    symbol: 'R_10',
    name: 'Volatility 10',
    contract: 'OVER 2',
    strength: 82.4,
    tier: 'BEST',
    risk: 'LOW',
    suggestedEntry: 4,
    digits: [{ digit: 0, pct: 12.5, move: 'FALLING', side: 'lose' }],
    checks: [{ label: 'Your digit rules', ok: true, detail: 'ok' }],
};
const run = (id: string, entryDigit: number | null) => ({
    id,
    contract: 'OVER 2',
    entryDigit,
    paper: false,
    stake: 1,
    account: 'VRTC1',
});

describe('Oracle results log', () => {
    beforeEach(() => act(() => clearResultsLog()));

    it('groups every run under its signal and settles each once', () => {
        logRunOpened(signal, run('a', 4));
        logRunOpened(signal, run('a', 4));
        logRunOpened(signal, run('b', null));
        logRunSettled('a', { won: true, profit: 0.38, exitDigit: 7 });
        logRunSettled('a', { won: false, profit: -1, exitDigit: 1 });
        logRunSettled('b', { won: false, profit: -1, exitDigit: 0 });
        const [s] = getResultsLog();
        expect(getResultsLog()).toHaveLength(1);
        expect(s.runs).toHaveLength(2);
        expect(tally(s.runs)).toEqual({ trades: 2, wins: 1, losses: 1, profit: -0.62 });
        expect(resultsCsv(getResultsLog()).split('\n')).toHaveLength(3);
    });

    it('never throws into the trading code', () => {
        const spy = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new Error('full');
        });
        expect(() => logRunOpened(signal, run('c', 4))).not.toThrow();
        expect(() => logRunOpened(null, run('d', 4))).not.toThrow();
        expect(getResultsLog()[0].runs).toHaveLength(1);
        spy.mockRestore();
    });

    it('reads the exit digit from the displayed quote', () => {
        expect(lastDigitOf('1234.50')).toBe(0);
        expect(lastDigitOf(1234.5)).toBeNull();
    });

    it('shows the signal, its runs and the entry digit when opened', () => {
        logRunOpened(signal, run('a', 4));
        logRunSettled('a', { won: true, profit: 0.38, exitDigit: 7 });
        logRunOpened(signal, run('b', null));
        const { container } = render(<ResultsLog />);
        const log = container.querySelector('details') as HTMLDetailsElement;
        act(() => {
            log.open = true;
            fireEvent(log, new Event('toggle'));
        });
        expect(screen.getByText('Volatility 10 · OVER 2')).toBeTruthy();
        expect(screen.getByText('after 4')).toBeTruthy();
        expect(screen.getByText('+0.38')).toBeTruthy();
    });
});
