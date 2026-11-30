# Sixfold Intelligence

Sixfold Intelligence is a read-only quantitative research module. It runs six independent one-tick shadow ledgers on each of the twelve supported Volatility indices:

- Under 6, Under 7, Under 8
- Over 1, Over 2, Over 3

## Settlement contract

Every accepted live tick opens one shadow entry for each of the six contracts on that market. The next accepted tick settles those six entries and simultaneously becomes the next batch's entry tick. The first tick after startup only opens the first batch.

Ticks are deduplicated by market epoch. If the observed time gap exceeds the market's expected cadence, pending entries are marked unconfirmed and discarded; they are never settled against a later tick. Historical warm-up data seeds the state estimators but is not included in the live shadow ledgers.

## Model stack

- **Scalar Kalman filter:** tracks a smoothed latent digit-level estimate and its uncertainty.
- **Three-state HMM:** estimates posterior probabilities for quiet, normal and turbulent absolute digit movement.
- **GARCH(1,1):** estimates conditional variance of digit-step returns.
- **Beta-Binomial change detector:** compares a recent shock frequency with its preceding baseline window.
- **Distribution diagnostics:** digit entropy, short/long realised fluctuation ratio, rolling loss rates at 20/50/100/200/500/1,000/2,500/5,000 observations, loss velocity, loss acceleration, drawdown velocity, current/maximum drawdown, cross-contract dependence and multi-contract loss clustering.
- **Risk composite:** combines these diagnostics into a 0–100 monitoring score. It is not a probability forecast.
- **Multiple-testing control:** a normal-score p-value screen is adjusted across all mature market/contract hypotheses with Benjamini-Hochberg before candidates enter the global watchlist.

The HMM emission parameters, GARCH coefficients and danger-score weights are transparent initial model settings. They require calibration and walk-forward evaluation before being treated as validated market models.

## Performance and economics

The six contract baselines assume uniformly distributed last digits. The watchlist requires an effective sample size of at least 100 after a lag-one autocorrelation adjustment (with at least 100 settled observations), a one-sided 95% Wilson lower bound above the relevant baseline, and a Benjamini-Hochberg adjusted q-value at or below 10% across all mature hypotheses. The p-value uses a normal-score approximation and a lag-one effective-sample-size correction on the same rolling outcome window; higher-order dependence can remain. The q-value and confidence interval are screening diagnostics, not guarantees. This is a statistical screening signal only.

The module requests read-only, one-tick Deriv proposals for the 72 market/contract combinations and refreshes them every five minutes. When both a live shadow win-rate sample (n ≥ 100) and a current proposal quote are available, it calculates break-even win rate and payout-adjusted expected value from the quoted ask price and payout using the rolling 5,000-outcome win rate (or all available outcomes until 5,000 settle). The watchlist requires positive EV in addition to statistical and danger filters. Proposal requests do not purchase contracts or spend balance; no buy, sell or account-balance operation is called.

## Data and persistence

Live ticks use the existing `PremiumDerivApiService.subscribeTicks` shared TickHub. Settled shadow ledgers and bounded recent outcomes are stored in browser local storage. An open batch is recorded as unconfirmed and discarded when the page reloads, preventing an unknown reconnect interval from becoming a fabricated one-tick result.

Historical tick data is kept separately from live results. Browser-local persistence is not cross-device or server-side storage.
