import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useStore } from '@/hooks/useStore';
import { loadSignalBot, SIGNAL_BOTS, type SignalBotId } from './bot';
import { engine, oneShot } from './engine';
import {
    canLoad,
    type CardState,
    type Cell,
    isSignal,
    type MarketCard,
    MIN_ANALYSIS_TICKS,
    RECENT_TICKS,
} from './model';
import { MIN_STAKE } from './one-shot';
import PatternLab from './PatternLab';
import { type BotForm, lossesBeforeStop, parseSettings, readForm, type Recovery, saveForm } from './settings';
import { mayLoad, type Steady, STEADY_TICKS } from './steady';
import './signals.scss';

const STATE_TEXT: Record<CardState, string> = {
    ready: 'Ready to trade',
    signal: 'Signal',
    forming: 'Waiting for entry',
    near: 'Near signal',
    watch: 'No trade',
    blocked: 'Blocked',
    scanning: 'Scanning',
};

type Filter = 'all' | 'signals' | 'close' | 'blocked';
const FILTERS: { id: Filter; label: string; match: (s: CardState) => boolean }[] = [
    { id: 'all', label: 'All markets', match: () => true },
    { id: 'signals', label: 'Tradable', match: isSignal },
    { id: 'close', label: 'Forming', match: s => s === 'forming' || s === 'near' },
    { id: 'blocked', label: 'Not tradable', match: s => s === 'watch' || s === 'blocked' },
];
const EVENT_TEXT = { waiting: 'waiting for entry', entered: 'entered', won: 'won', lost: 'lost', expired: 'no entry' };

const SOUND_KEY = 'signals.sound';
const read = (key: string) => {
    try {
        return window.localStorage.getItem(key);
    } catch {
        return null;
    }
};
const write = (key: string, value: string) => {
    try {
        window.localStorage.setItem(key, value);
    } catch {
        /* remembering preferences is optional */
    }
};

function beep() {
    try {
        const audio = new window.AudioContext();
        const tone = audio.createOscillator();
        const volume = audio.createGain();
        tone.frequency.value = 880;
        volume.gain.value = 0.08;
        tone.connect(volume).connect(audio.destination);
        tone.onended = () => void audio.close();
        tone.start();
        tone.stop(audio.currentTime + 0.18);
    } catch {
        /* sound is optional */
    }
}

const stateOf = (card: MarketCard): CardState => card.lead?.state ?? 'scanning';

const Digits = ({ digits, cell, tickAt }: { digits: number[]; cell: Cell | null; tickAt: number | null }) => (
    <div className='sg__digits' aria-label='Recent last digits'>
        {digits.slice(-10).map((d, i, shown) => {
            const tone = cell ? (cell.winners.includes(d) ? 'win' : 'loss') : 'flat';
            const entry = cell && isSignal(cell.state) && d === cell.entryDigit && i === shown.length - 1;
            const newest = i === shown.length - 1;
            return (
                <span
                    // A new key on each tick replays the arrival animation, at this market's own pace.
                    key={newest ? `new-${tickAt}` : i}
                    className={`sg__digit sg__digit--${tone}${entry ? ' sg__digit--entry' : ''}${newest ? ' sg__digit--new' : ''}`}
                >
                    {d}
                </span>
            );
        })}
    </div>
);

const Detail = ({ card }: { card: MarketCard }) => (
    <div className='sg__detail'>
        <table>
            <thead>
                <tr>
                    <th>Contract</th>
                    <th>Status</th>
                    <th title='Position among all 90 cells'>Rank</th>
                    <th title={`Share of the last ${RECENT_TICKS} ticks that would have won`}>Last {RECENT_TICKS}</th>
                    <th>Entry</th>
                </tr>
            </thead>
            <tbody>
                {card.cells.map(c => (
                    <tr key={c.contractId}>
                        <td>{c.label}</td>
                        <td className={`sg__state--${c.state}`}>{STATE_TEXT[c.state]}</td>
                        <td>{c.rank}</td>
                        <td>{c.recent === null ? '–' : `${c.recent}%`}</td>
                        <td>{c.entryDigit ?? '–'}</td>
                    </tr>
                ))}
            </tbody>
        </table>
        {card.lead && card.lead.blockers.length > 0 && !isSignal(card.lead.state) && (
            <>
                <h4>Why {card.lead.label} is not tradable</h4>
                <ul>
                    {card.lead.blockers.slice(0, 6).map(b => (
                        <li key={b}>{b}</li>
                    ))}
                </ul>
            </>
        )}
    </div>
);

type CardProps = {
    card: MarketCard;
    open: boolean;
    onOpen: () => void;
    onTrade: (cell: Cell) => void;
    onLoad: (cell: Cell, bot: SignalBotId) => void;
    armed: boolean;
    busy: boolean;
    /** Outside the chosen filter: faded, but still in its place. */
    dimmed: boolean;
    steady: Steady | undefined;
    guard: boolean;
};

const Card = ({ card, open, onOpen, onTrade, onLoad, armed, busy, dimmed, steady, guard }: CardProps) => {
    const lead = card.lead;
    const state = stateOf(card);
    // Why the gate is holding a loadable contract, or nothing when it lets it through.
    const held =
        !lead || !canLoad(lead) || mayLoad(steady, guard)
            ? ''
            : !steady?.climbing
              ? `Held: digits ${lead.side === 'OVER' ? '4–9' : '0–5'} not rising`
              : steady.rising
                ? 'Held: losing digits rising'
                : `Steadying ${steady?.ticks ?? 0} of ${STEADY_TICKS} ticks`;
    return (
        <article className={`sg__card sg__card--${state}${dimmed ? ' sg__card--dim' : ''}`}>
            <header>
                <div>
                    <h3>{card.name}</h3>
                    <small>
                        {card.symbol}
                        {card.tickSeconds ? ` · a digit every ${card.tickSeconds}s` : ''}
                    </small>
                </div>
                <i className={card.ticks ? 'sg__dot sg__dot--on' : 'sg__dot'} />
            </header>

            {!lead ? (
                <div className='sg__scan'>
                    <div className='sg__ring' />
                    <strong>SCANNING</strong>
                    <progress max={MIN_ANALYSIS_TICKS} value={Math.min(card.ticks, MIN_ANALYSIS_TICKS)} />
                    <small>
                        {card.ticks} of {MIN_ANALYSIS_TICKS} ticks
                    </small>
                </div>
            ) : (
                <div className='sg__body'>
                    <span className={`sg__pill sg__pill--${state}`}>{lead.label.toUpperCase()}</span>
                    <b className={`sg__state--${state}`}>{STATE_TEXT[state]}</b>
                    <small>
                        {lead.recent === null
                            ? '\u00a0'
                            : `${lead.recent}% of last ${RECENT_TICKS} ticks · fair ${lead.fair}%`}
                    </small>
                    <small className={lead.direction === 'AGAINST' ? 'sg__state--blocked' : undefined}>
                        {lead.direction ? `Structural direction: ${lead.direction}` : '\u00a0'}
                    </small>
                    <small className={steady?.rising ? 'sg__state--blocked' : undefined}>
                        {steady?.usual
                            ? `Losing digits ${steady.now}% now, ${steady.usual}% usual · steady ${steady.ticks} ticks`
                            : '\u00a0'}
                    </small>
                    <small>
                        {steady?.winningUsual
                            ? `Digits ${lead.side === 'OVER' ? '4–9' : '0–5'}: ${steady.winningNow}% now, ${steady.winningUsual}% usual`
                            : '\u00a0'}
                    </small>
                    <small>
                        {isSignal(state)
                            ? `Entry digit ${lead.entryDigit}${lead.altDigit === null ? '' : ` · alternative ${lead.altDigit}`}${lead.entryRate === null ? '' : ` · won ${lead.entryRate}% of ${lead.entryRuns} runs`}`
                            : (lead.blockers[0] ?? 'No validated entry digit yet')}
                    </small>
                    {isSignal(state) && canLoad(lead) && !held ? (
                        <button type='button' className='sg__trade' disabled={busy} onClick={() => onTrade(lead)}>
                            {armed ? `Waiting for ${lead.entryDigit}…` : `Trade on digit ${lead.entryDigit} →`}
                        </button>
                    ) : (
                        <span className='sg__trade sg__trade--space' aria-hidden='true' />
                    )}
                    {canLoad(lead) && !held ? (
                        SIGNAL_BOTS[lead.side].map(bot => (
                            <button
                                key={bot.id}
                                type='button'
                                className='sg__trade'
                                onClick={() => onLoad(lead, bot.id)}
                            >
                                Load {lead.label}, recover {bot.recovery}
                            </button>
                        ))
                    ) : (
                        <>
                            <button type='button' className='sg__trade' disabled>
                                {held ||
                                    (lead.direction === 'AGAINST'
                                        ? 'Blocked: direction is against'
                                        : 'Blocked: cannot load')}
                            </button>
                            <span className='sg__trade sg__trade--space' aria-hidden='true' />
                        </>
                    )}
                </div>
            )}

            <Digits digits={card.digits} cell={lead} tickAt={card.lastTickAt} />
            {lead && (
                <button type='button' className='sg__more' aria-expanded={open} onClick={onOpen}>
                    {open ? 'Hide the six contracts' : 'All six contracts'}
                </button>
            )}
            {open && lead && <Detail card={card} />}
        </article>
    );
};

const SignalsPage = ({ openBotBuilder }: { openBotBuilder: () => void }) => {
    const store = useStore();
    const snap = useSyncExternalStore(engine.subscribe, engine.getSnapshot);
    const trade = useSyncExternalStore(oneShot.subscribe, oneShot.getSnapshot);
    const [filter, setFilter] = useState<Filter>('all');
    const [side, setSide] = useState<'BOTH' | 'OVER' | 'UNDER'>('BOTH');
    const [open, setOpen] = useState<string | null>(null);
    const [view, setView] = useState<'signals' | 'lab'>('signals');
    const [loadError, setLoadError] = useState('');
    const [form, setForm] = useState(readForm);
    const { settings, error: settingsError } = parseSettings(form);
    const stake = form.stake;
    const edit = (patch: Partial<BotForm>) => {
        const next = { ...form, ...patch };
        setForm(next);
        saveForm(next);
        setLoadError('');
    };
    const [sound, setSound] = useState(() => read(SOUND_KEY) === 'on');
    const heard = useRef(snap.signalCount);

    useEffect(() => {
        if (!store) return;
        const { client, run_panel, summary_card, transactions, dashboard } = store as any; // eslint-disable-line @typescript-eslint/no-explicit-any
        oneShot.attach({ client, run_panel, summary_card, transactions, dashboard });
    }, [store]);

    useEffect(() => {
        if (sound && snap.signalCount > heard.current) beep();
        heard.current = snap.signalCount;
    }, [snap.signalCount, sound]);

    const match = FILTERS.find(f => f.id === filter)!.match;
    const inFilter = (c: MarketCard) => match(stateOf(c)) && (side === 'BOTH' || c.lead?.side === side);
    const { won, settled, expected } = snap.summary;

    const onTrade = (card: MarketCard) => (cell: Cell) =>
        oneShot.arm({
            symbol: card.symbol,
            name: card.name,
            label: cell.label,
            side: cell.side,
            barrier: cell.barrier,
            entryDigit: cell.entryDigit!,
            stake: Number(stake),
        });

    const onLoad = (card: MarketCard) => (cell: Cell, bot: SignalBotId) => {
        if (!settings) {
            setLoadError(`Not loaded. ${settingsError}`);
            return;
        }
        setLoadError('');
        loadSignalBot(
            {
                symbol: card.symbol,
                side: cell.side,
                barrier: cell.barrier,
                entryDigit: cell.entryDigit,
                ...settings,
            },
            bot,
            openBotBuilder
        ).catch(e => setLoadError(e instanceof Error ? e.message : 'The bot could not be loaded.'));
    };

    return (
        <section className='sg'>
            <header className='sg__top'>
                <div>
                    <h1>Signals</h1>
                    <p>15 volatilities, 6 Over/Under contracts each. Every market keeps its own place.</p>
                </div>
                <span className={`sg__live sg__live--${snap.status}`}>
                    {snap.status === 'live' ? 'Live ticks' : snap.status === 'error' ? 'Feed error' : 'Connecting'}
                </span>
            </header>

            <div className='sg__tabs sg__views'>
                {(['signals', 'lab'] as const).map(v => (
                    <button key={v} type='button' aria-pressed={view === v} onClick={() => setView(v)}>
                        {v === 'signals' ? 'Signals' : 'Pattern lab'}
                    </button>
                ))}
            </div>

            {view === 'lab' && <PatternLab snap={snap} />}

            <div className='sg__bar' hidden={view !== 'signals'}>
                <div className='sg__tabs'>
                    {FILTERS.map(f => (
                        <button key={f.id} type='button' aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
                            {f.label} <em>{snap.cards.filter(c => f.match(stateOf(c))).length}</em>
                        </button>
                    ))}
                </div>
                <div className='sg__tabs'>
                    {(['BOTH', 'OVER', 'UNDER'] as const).map(s => (
                        <button key={s} type='button' aria-pressed={side === s} onClick={() => setSide(s)}>
                            {s === 'BOTH' ? 'Over & Under' : s === 'OVER' ? 'Over' : 'Under'}
                        </button>
                    ))}
                </div>
                <div className='sg__tabs'>
                    <button type='button' aria-pressed={snap.guard} onClick={() => engine.setGuard(!snap.guard)}>
                        Steady guard {snap.guard ? 'on' : 'off'}
                    </button>
                    <button
                        type='button'
                        aria-pressed={sound}
                        onClick={() => {
                            write(SOUND_KEY, sound ? 'off' : 'on');
                            setSound(!sound);
                            if (!sound) beep();
                        }}
                    >
                        Sound {sound ? 'on' : 'off'}
                    </button>
                </div>
            </div>

            <div hidden={view !== 'signals'}>
                <section className='sg__settings' aria-labelledby='sg-settings'>
                    <h2 id='sg-settings'>Bot settings</h2>
                    <div className='sg__fields'>
                        <label>
                            Stake
                            <input
                                type='number'
                                inputMode='decimal'
                                min={MIN_STAKE}
                                step='0.05'
                                disabled={trade.phase !== 'idle'}
                                value={form.stake}
                                onChange={e => edit({ stake: e.target.value })}
                            />
                        </label>
                        <label>
                            Take profit
                            <input
                                type='number'
                                inputMode='decimal'
                                min='0'
                                step='0.5'
                                value={form.takeProfit}
                                onChange={e => edit({ takeProfit: e.target.value })}
                            />
                        </label>
                        <label>
                            Stop loss
                            <input
                                type='number'
                                inputMode='decimal'
                                min='0'
                                step='0.5'
                                value={form.stopLoss}
                                onChange={e => edit({ stopLoss: e.target.value })}
                            />
                        </label>
                        <label>
                            After a loss
                            <select
                                value={form.recovery}
                                onChange={e => edit({ recovery: e.target.value as Recovery })}
                            >
                                <option value='split'>Split recovery</option>
                                <option value='multiply'>Martingale</option>
                                <option value='off'>Same stake</option>
                            </select>
                        </label>
                        {form.recovery === 'split' && (
                            <label>
                                Recovery wins
                                <input
                                    type='number'
                                    inputMode='decimal'
                                    min='1'
                                    step='1'
                                    value={form.splitParts}
                                    onChange={e => edit({ splitParts: e.target.value })}
                                />
                            </label>
                        )}
                        {form.recovery === 'multiply' && (
                            <label>
                                Multiplier
                                <input
                                    type='number'
                                    inputMode='decimal'
                                    min='1.1'
                                    step='0.1'
                                    value={form.multiplier}
                                    onChange={e => edit({ multiplier: e.target.value })}
                                />
                            </label>
                        )}
                    </div>
                    <p className={settingsError ? 'sg__state--blocked' : undefined} role='status'>
                        {settings
                            ? `Loaded into the bot with every signal. From a fresh start, ${lossesBeforeStop(settings)} losses in a row reach your stop loss limit.`
                            : settingsError}
                    </p>
                </section>

                {trade.message && (
                    <div className={`sg__notice sg__notice--${trade.tone}`} role='status'>
                        <span>{trade.message}</span>
                        {trade.phase === 'armed' && (
                            <button type='button' onClick={() => oneShot.cancel()}>
                                Cancel
                            </button>
                        )}
                    </div>
                )}

                {loadError && (
                    <div className='sg__notice sg__notice--error' role='alert'>
                        <span>{loadError}</span>
                    </div>
                )}

                {snap.cards.length > 0 && !snap.cards.some(inFilter) && (
                    <p className='sg__empty'>No market matches this filter right now.</p>
                )}

                <div className='sg__grid'>
                    {snap.cards.map(card => (
                        <Card
                            key={card.symbol}
                            card={card}
                            dimmed={!inFilter(card)}
                            steady={snap.steady[card.symbol]}
                            guard={snap.guard}
                            open={open === card.symbol}
                            onOpen={() => setOpen(open === card.symbol ? null : card.symbol)}
                            onTrade={onTrade(card)}
                            onLoad={onLoad(card)}
                            armed={trade.phase === 'armed' && trade.order?.symbol === card.symbol}
                            busy={trade.phase === 'buying'}
                        />
                    ))}
                </div>

                <section className='sg__record'>
                    <h2>Signal record</h2>
                    <p>
                        {settled
                            ? `${won} of ${settled} signals won on paper. A fair feed would give these contracts about ${expected.toFixed(1)}.`
                            : 'Each signal is followed on paper from its entry digit, so you can judge it before staking. Nothing has settled yet.'}
                    </p>
                    <p>
                        {(['steady', 'held'] as const)
                            .map(k => {
                                const t = snap.tally[k];
                                const name = k === 'steady' ? 'Passed the steady guard' : 'Would have been held';
                                return `${name}: ${t.won} of ${t.settled} won (fair about ${t.expected.toFixed(1)})`;
                            })
                            .join('. ')}
                        .
                    </p>
                    <ul>
                        {snap.events.map(e => (
                            <li key={e.id}>
                                <time>{new Date(e.at).toLocaleTimeString()}</time>
                                <span>
                                    {e.name} · {e.label} on {e.entryDigit}
                                </span>
                                <b className={`sg__event--${e.status}`}>
                                    {EVENT_TEXT[e.status]}
                                    {e.result === null ? '' : ` (${e.result})`}
                                </b>
                            </li>
                        ))}
                    </ul>
                    <p className='sg__muted'>
                        Deriv volatility ticks are random. A signal means the rules are met, not that the next digit is
                        known. Each press buys one 1-tick contract at your stake, with no repeats and no stake
                        increases.
                    </p>
                </section>
            </div>
        </section>
    );
};

export default SignalsPage;
