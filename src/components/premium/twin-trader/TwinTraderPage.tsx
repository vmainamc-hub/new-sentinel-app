import { useState } from 'react';
import { marketName } from '../sixfold/feed';
import { tradable, TWIN_CONTRACTS, type TwinRead } from './engine';
import type { TwinSettings } from './money';
import { twinRunner } from './runner-instance';
import { useTwin } from './use-twin';
import './twin-trader.scss';

const Choice = <T extends string>({
    label,
    value,
    options,
    onPick,
    disabled,
}: {
    label: string;
    value: T;
    options: Array<[T, string]>;
    onPick: (v: T) => void;
    disabled: boolean;
}) => (
    <div className='twin__field'>
        <span>{label}</span>
        <div className='twin__choice' role='group' aria-label={label}>
            {options.map(([v, text]) => (
                <button key={v} type='button' aria-pressed={value === v} disabled={disabled} onClick={() => onPick(v)}>
                    {text}
                </button>
            ))}
        </div>
    </div>
);

/** A number box that only commits when you leave it, so "0.5" can be typed without being clamped mid-way. */
const NumberField = ({
    label,
    value,
    onCommit,
    disabled,
}: {
    label: string;
    value: number;
    onCommit: (n: number) => void;
    disabled: boolean;
}) => {
    const [draft, setDraft] = useState<string | null>(null);
    return (
        <label className='twin__field'>
            <span>{label}</span>
            <input
                inputMode='decimal'
                disabled={disabled}
                value={draft ?? String(value)}
                onChange={e => setDraft(e.target.value)}
                onBlur={() => {
                    if (draft !== null && draft.trim() !== '' && Number.isFinite(Number(draft)))
                        onCommit(Number(draft));
                    setDraft(null);
                }}
                onKeyDown={e => e.key === 'Enter' && e.currentTarget.blur()}
            />
        </label>
    );
};

const Check = ({
    label,
    checked,
    onChange,
    disabled,
}: {
    label: string;
    checked: boolean;
    onChange: (v: boolean) => void;
    disabled: boolean;
}) => (
    <label className='twin__check'>
        <input type='checkbox' checked={checked} disabled={disabled} onChange={e => onChange(e.target.checked)} />
        <span>{label}</span>
    </label>
);

// A read under the minimum score is never traded, so it is not called "Fair".
const verdict = (r: TwinRead) =>
    r.tier === 'STRONG' ? 'Strong' : !r.tier ? 'Blocked' : tradable(r, 'balanced') ? 'Fair' : 'Weak';

const TwinTraderPage = () => {
    const snap = useTwin();
    const [open, setOpen] = useState<string | null>(null);
    const { settings: s, session, running } = snap;
    const set = (patch: Partial<TwinSettings>) => twinRunner.updateSettings(patch);

    return (
        <div className='twin'>
            <header>
                <h1>Twin Trader</h1>
                <p>Six contracts, 18 markets. Pick how each trade is judged.</p>
            </header>

            <div className='twin__stats'>
                {(
                    [
                        ['Runs', session.runs],
                        ['Won / Lost', `${session.wins} / ${session.losses}`],
                        ['Profit', session.profit.toFixed(2)],
                        ['To recover', session.toRecover.toFixed(2)],
                        ['Next stake', snap.stake.toFixed(2)],
                    ] as const
                ).map(([k, v]) => (
                    <div key={k}>
                        <span>{k}</span>
                        <strong>{v}</strong>
                    </div>
                ))}
            </div>

            <div className='twin__grid'>
                <section className='twin__panel'>
                    <h2>Trade</h2>
                    <div className='twin__chips' role='group' aria-label='Contracts'>
                        {TWIN_CONTRACTS.map(c => {
                            const on = s.contracts.includes(c.id);
                            return (
                                <button
                                    key={c.id}
                                    type='button'
                                    aria-pressed={on}
                                    disabled={running}
                                    onClick={() =>
                                        set({
                                            contracts: on
                                                ? s.contracts.filter(x => x !== c.id)
                                                : [...s.contracts, c.id],
                                        })
                                    }
                                >
                                    {c.label}
                                    {snap.counts[c.id] ? ` · ${snap.counts[c.id]}` : ''}
                                </button>
                            );
                        })}
                    </div>
                    <Choice
                        label='Pick contracts'
                        value={s.switching}
                        disabled={running}
                        onPick={v => set({ switching: v })}
                        options={[
                            ['best', 'Best market'],
                            ['random', 'Random'],
                            ['order', 'In order'],
                        ]}
                    />
                    {s.switching !== 'best' && (
                        <Check
                            label='Give every contract its turn'
                            checked={s.fairTurns}
                            disabled={running}
                            onChange={v => set({ fairTurns: v })}
                        />
                    )}
                    <Choice
                        label='Judge by'
                        value={s.rule}
                        disabled={running}
                        onPick={v => set({ rule: v })}
                        options={[
                            ['recent', 'Recent percentage'],
                            ['engines', 'App engines'],
                        ]}
                    />
                    {s.rule === 'recent' && (
                        <div className='twin__two'>
                            <NumberField
                                label='Recent ticks'
                                value={s.recentTicks}
                                disabled={running}
                                onCommit={v => set({ recentTicks: v })}
                            />
                            <NumberField
                                label='Points above fair'
                                value={s.recentMargin}
                                disabled={running}
                                onCommit={v => set({ recentMargin: v })}
                            />
                        </div>
                    )}
                    {s.switching !== 'best' && (
                        <>
                            <Choice
                                label='Analyse'
                                value={s.analyse}
                                disabled={running}
                                onPick={v => set({ analyse: v })}
                                options={[
                                    ['everyN', 'Every N runs'],
                                    ['everyRun', 'Every run'],
                                ]}
                            />
                            {s.analyse === 'everyN' && (
                                <NumberField
                                    label='Runs per signal'
                                    value={s.runsPerSignal}
                                    disabled={running}
                                    onCommit={v => set({ runsPerSignal: v })}
                                />
                            )}
                        </>
                    )}
                    {s.rule === 'engines' && (
                        <>
                            <Choice
                                label='Signal quality'
                                value={s.quality}
                                disabled={running}
                                onPick={v => set({ quality: v })}
                                options={[
                                    ['strong', 'Strong only'],
                                    ['balanced', 'Strong or fair'],
                                ]}
                            />
                            <Choice
                                label='Rise / Fall logic'
                                value={s.riseFallStyle}
                                disabled={running}
                                onPick={v => set({ riseFallStyle: v })}
                                options={[
                                    ['trend', 'Follow trend'],
                                    ['reversal', 'Reversal'],
                                ]}
                            />
                        </>
                    )}
                    <Check
                        label='Wait for an entry digit (digit contracts)'
                        checked={s.waitForEntry}
                        disabled={running}
                        onChange={v => set({ waitForEntry: v })}
                    />
                    <Check
                        label='Switch contracts while recovering'
                        checked={(s.switching !== 'best' && s.fairTurns) || s.switchWhileRecovering}
                        disabled={running || (s.switching !== 'best' && s.fairTurns)}
                        onChange={v => set({ switchWhileRecovering: v })}
                    />
                    <div className='twin__two'>
                        {s.rule === 'engines' && (
                            <NumberField
                                label='Recovery min score'
                                value={s.recoveryMinScore}
                                disabled={running}
                                onCommit={v => set({ recoveryMinScore: v })}
                            />
                        )}
                        <NumberField
                            label='Recovery min win % (0 = off)'
                            value={s.recoveryMinRate}
                            disabled={running}
                            onCommit={v => set({ recoveryMinRate: v })}
                        />
                        <NumberField
                            label='Max losses in a row (0 = off)'
                            value={s.maxLossStreak}
                            disabled={running}
                            onCommit={v => set({ maxLossStreak: v })}
                        />
                    </div>
                    <Choice
                        label='Martingale'
                        value={s.martingale}
                        disabled={running}
                        onPick={v => set({ martingale: v })}
                        options={[
                            ['split', 'Split'],
                            ['normal', 'Normal'],
                        ]}
                    />
                    <div className='twin__two'>
                        {s.martingale === 'split' && (
                            <NumberField
                                label='Recovery runs'
                                value={s.recoveryRuns}
                                disabled={running}
                                onCommit={v => set({ recoveryRuns: v })}
                            />
                        )}
                        <NumberField
                            label='Stake'
                            value={s.stake}
                            disabled={running}
                            onCommit={v => set({ stake: v })}
                        />
                        <NumberField
                            label='Max stake (0 = off)'
                            value={s.maxStake}
                            disabled={running}
                            onCommit={v => set({ maxStake: v })}
                        />
                        <NumberField
                            label='Max runs (0 = off)'
                            value={s.maxRuns}
                            disabled={running}
                            onCommit={v => set({ maxRuns: v })}
                        />
                        <NumberField
                            label='Take profit (0 = off)'
                            value={s.takeProfit}
                            disabled={running}
                            onCommit={v => set({ takeProfit: v })}
                        />
                        <NumberField
                            label='Stop loss (0 = off)'
                            value={s.stopLoss}
                            disabled={running}
                            onCommit={v => set({ stopLoss: v })}
                        />
                    </div>
                    {snap.warning && (
                        <p className='twin__error' role='alert'>
                            {snap.warning}
                        </p>
                    )}
                    <Check
                        label='Stop before exceeding stop loss'
                        checked={s.stopBeforeStopLoss}
                        disabled={running}
                        onChange={v => set({ stopBeforeStopLoss: v })}
                    />
                    <button
                        type='button'
                        className={`twin__run${running ? ' is-running' : ''}`}
                        onClick={() => (running ? twinRunner.stop() : twinRunner.start())}
                    >
                        {running ? 'Stop' : 'Run'}
                    </button>
                    <p className='twin__status' aria-live='polite'>
                        {snap.status}
                    </p>
                    {snap.error && (
                        <p className='twin__error' role='alert'>
                            {snap.error}
                        </p>
                    )}
                </section>

                <section className='twin__panel'>
                    <h2>Best right now</h2>
                    {!snap.best.length && <p className='twin__muted'>Collecting ticks from the markets…</p>}
                    {snap.best.map(r => (
                        <div key={r.id} className='twin__row'>
                            <button
                                type='button'
                                aria-expanded={open === r.id}
                                onClick={() => setOpen(open === r.id ? null : r.id)}
                            >
                                <strong>{r.label}</strong>
                                <span>{marketName(r.symbol)}</span>
                                <span>{(r.rate * 100).toFixed(1)}%</span>
                                <span>score {r.score.toFixed(0)}</span>
                                <em className={`twin__tag twin__tag--${verdict(r).toLowerCase()}`}>{verdict(r)}</em>
                            </button>
                            {open === r.id && (
                                <ul>
                                    {r.layers.map((l, i) => (
                                        <li key={i} className={l.ok ? 'is-ok' : 'is-no'}>
                                            <b>
                                                {l.ok ? '✓' : '✗'} {l.engine}: {l.label}
                                            </b>
                                            <small>{l.detail}</small>
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </div>
                    ))}
                    <p className='twin__muted'>
                        The percentage is how often the contract would have won over the last{' '}
                        {s.rule === 'recent' ? s.recentTicks : '1,000'} ticks. A random market gives 60% for Over 3 and
                        Under 6 and 50% for the others. Ticks are random, so no percentage guarantees the next result.
                        Martingale raises stakes after losses; test on a demo account first.
                    </p>
                </section>
            </div>
        </div>
    );
};

export default TwinTraderPage;
