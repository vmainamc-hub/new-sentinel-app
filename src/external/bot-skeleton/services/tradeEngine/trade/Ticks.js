/* eslint-disable no-promise-executor-return */
import debounce from 'lodash.debounce';
import { getLocalizedErrorMessage } from '@/constants/backend-error-messages';
import { localize } from '@deriv-com/translations';
import { getLast } from '../../../utils/binary-utils';
import { observer as globalObserver } from '../../../utils/observer';
import { api_base } from '../../api/api-base';
import { getDirection, getLastDigit } from '../utils/helpers';
import { expectPositiveInteger } from '../utils/sanitize';
import * as constants from './state/constants';

export default Engine =>
    class Ticks extends Engine {
        async watchTicks(symbol) {
            if (symbol && this.symbol !== symbol) {
                const previous_symbol = this.symbol;
                // Keep the listener key on this engine instance; a module-global key lets separate bots detach
                // one another's listeners when they switch markets.
                const previous_key = this.tickListenerKey;
                this.symbol = symbol;
                const { ticksService } = this.$scope;

                // Detach only this engine's listener from the market it is leaving. Keep the stream and cached
                // ticks alive so switching back does not hit AlreadySubscribed with an empty local cache.
                if (
                    previous_symbol &&
                    previous_key &&
                    ticksService.tickListeners.hasIn([previous_symbol, previous_key])
                ) {
                    ticksService.tickListeners = ticksService.tickListeners.deleteIn([previous_symbol, previous_key]);
                }

                const callback = ticks => {
                    // A delayed tick from a market we have left must never drive the bot's current market.
                    if (this.symbol !== symbol || !ticks?.length) return;
                    if (this.is_proposal_subscription_required) {
                        this.checkProposalReady();
                    }
                    const lastTick = ticks.slice(-1)[0];
                    const { epoch } = lastTick;
                    this.store.dispatch({ type: constants.NEW_TICK, payload: epoch });
                };

                const key = await ticksService.monitor({ symbol, callback });
                if (this.symbol !== symbol) {
                    // A newer market switch completed while this subscription was opening.
                    ticksService.tickListeners = ticksService.tickListeners.deleteIn([symbol, key]);
                    return;
                }
                this.tickListenerKey = key;

                // If the stream could not populate its cache, retry its history request once.
                const cached = ticksService.ticks.get(symbol);
                if (!cached || !cached.length) {
                    ticksService.ticks_history_promise = null;
                    ticksService.tick_requests?.delete(symbol);
                    await ticksService.request({ symbol });
                }
            }
        }

        checkTicksPromiseExists() {
            return this.$scope.ticksService.ticks_history_promise;
        }

        getTicks(toString = false) {
            return new Promise(resolve => {
                this.$scope.ticksService.request({ symbol: this.symbol }).then(ticks => {
                    const ticks_list = ticks.map(tick => {
                        if (toString) {
                            return tick.quote.toFixed(this.getPipSize());
                        }
                        return tick.quote;
                    });

                    resolve(ticks_list);
                });
            });
        }

        getLastTick(raw, toString = false) {
            return new Promise((resolve, reject) =>
                this.$scope.ticksService
                    .request({ symbol: this.symbol })
                    .then(ticks => {
                        try {
                            let last_tick = raw ? getLast(ticks) : getLast(ticks).quote;
                            if (!raw && toString) {
                                last_tick = last_tick.toFixed(this.getPipSize());
                            }
                            resolve(last_tick);
                        } catch (error) {
                            reject(error);
                        }
                    })
                    .catch(e => {
                        if (e.code === 'MarketIsClosed') {
                            const localizedError = {
                                ...e,
                                message: getLocalizedErrorMessage(e.code, e.details),
                            };
                            globalObserver.emit('Error', localizedError);
                            resolve(e.code);
                        }
                    })
            );
        }

        getLastDigit() {
            return new Promise(resolve => this.getLastTick(false, true).then(tick => resolve(getLastDigit(tick))));
        }

        getLastDigitList() {
            return new Promise(resolve => this.getTicks().then(ticks => resolve(this.getLastDigitsFromList(ticks))));
        }

        // ---- Analysis Logics helpers (percentages over the last N ticks) ----
        async getLastDigitsCondition({ n = 3, op = 'LESS', digit = 0 } = {}) {
            const list = await this.getLastDigitList();
            const last_n = list.slice(-Math.max(1, Number(n) || 1));
            const target = Number(digit);
            const compare =
                {
                    LESS: x => Number(x) < target,
                    LEQ: x => Number(x) <= target,
                    GREATER: x => Number(x) > target,
                    GEQ: x => Number(x) >= target,
                    EQ: x => Number(x) === target,
                    NEQ: x => Number(x) !== target,
                }[op] || (x => Number(x) === target);
            return last_n.length > 0 && last_n.every(compare);
        }

        // "Automatic entry": Over contracts enter on last digits 0-4, Under on 5-9.
        async isOverUnderMidpointEntry(contract_type) {
            const digit = Number(await this.getLastDigit());
            if (contract_type === 'DIGITUNDER') return digit >= 5;
            if (contract_type === 'DIGITOVER') return digit <= 4;
            return true;
        }

        async getLastNDigitsText(n = 10) {
            const count = Math.max(1, Number(n) || 1);
            const list = await this.getLastDigitList();
            // Oldest to newest, e.g. "Last 2 digits: 8, 3" (matches the original bot's journal).
            return `Last ${count} digits: ${list.slice(-count).join(', ')}`;
        }

        async getDigitFrequency({ rank = 'MOST', n = 1000 } = {}) {
            const list = await this.getLastDigitList();
            const last_n = list.slice(-Math.max(1, Number(n) || 1));
            const counts = Array(10).fill(0);
            last_n.forEach(value => {
                const digit = Number(value);
                if (digit >= 0 && digit <= 9) counts[digit] += 1;
            });
            const ranked = counts.map((count, digit) => ({ digit, count })).sort((a, b) => b.count - a.count || a.digit - b.digit);
            return rank === 'LEAST' ? ranked[ranked.length - 1].digit : ranked[0].digit;
        }

        async getEvenOddPercent({ type = 'EVEN', n = 1000 } = {}) {
            const list = await this.getLastDigitList();
            const last_n = list.slice(-Math.max(1, Number(n) || 1));
            const want_even = type === 'EVEN';
            const count = last_n.filter(value => (Number(value) % 2 === 0) === want_even).length;
            return Math.round((count / Math.max(1, last_n.length)) * 100);
        }

        async getOverUnderPercent({ threshold = 4, n = 1000, type = 'OVER' } = {}) {
            const list = await this.getLastDigitList();
            const last_n = list.slice(-Math.max(1, Number(n) || 1));
            const limit = Number(threshold);
            const count = last_n.filter(value => (type === 'UNDER' ? Number(value) < limit : Number(value) > limit)).length;
            return Math.round((count / Math.max(1, last_n.length)) * 100);
        }

        async getMatchDiffPercent({ type = 'MATCH', val = 5, n = 1000 } = {}) {
            const list = await this.getLastDigitList();
            const last_n = list.slice(-Math.max(1, Number(n) || 1));
            const want_match = type === 'MATCH';
            const target = Number(val);
            const count = last_n.filter(value => (Number(value) === target) === want_match).length;
            return Math.round((count / Math.max(1, last_n.length)) * 100);
        }

        async getRiseFallPercent({ type = 'RISE', n = 1000 } = {}) {
            const candles = (await this.getOhlc()) || [];
            const last_n = candles.slice(-Math.max(1, Number(n) || 1));
            const rises = last_n.filter(candle => Number(candle.close) > Number(candle.open)).length;
            const falls = last_n.filter(candle => Number(candle.close) < Number(candle.open)).length;
            return Math.round(((type === 'RISE' ? rises : falls) / Math.max(1, last_n.length)) * 100);
        }

        async getDigitFrequencyAnalysis(analysis_type = 'MOST_FREQUENT', requested_n = 1000) {
            const digits = await this.getLastDigitList();
            const parsed_n = Math.floor(Number(requested_n));
            const n = Number.isFinite(parsed_n) && parsed_n > 0 ? Math.min(parsed_n, digits.length) : digits.length;
            const sample = digits.slice(-n);
            const counts = Array(10).fill(0);

            sample.forEach(value => {
                const digit = Number(value);
                if (Number.isInteger(digit) && digit >= 0 && digit <= 9) counts[digit] += 1;
            });

            const digits_by_most = Array.from({ length: 10 }, (_, digit) => digit).sort(
                (a, b) => counts[b] - counts[a] || a - b
            );
            const digits_by_least = Array.from({ length: 10 }, (_, digit) => digit).sort(
                (a, b) => counts[a] - counts[b] || a - b
            );

            switch (analysis_type) {
                case 'SECOND_MOST_FREQUENT':
                    return digits_by_most[1];
                case 'LEAST_FREQUENT':
                    return digits_by_least[0];
                case 'SECOND_LEAST_FREQUENT':
                    return digits_by_least[1];
                case 'MOST_FREQUENT':
                default:
                    return digits_by_most[0];
            }
        }

        getLastDigitsFromList(ticks) {
            const digits = ticks.map(tick => {
                return getLastDigit(tick.toFixed(this.getPipSize()));
            });
            return digits;
        }

        checkDirection(dir) {
            return new Promise(resolve =>
                this.$scope.ticksService
                    .request({ symbol: this.symbol })
                    .then(ticks => resolve(getDirection(ticks) === dir))
            );
        }

        getOhlc(args) {
            const { granularity = this.options.candleInterval || 60, field } = args || {};

            return new Promise(resolve =>
                this.$scope.ticksService
                    .request({ symbol: this.symbol, granularity })
                    .then(ohlc => resolve(field ? ohlc.map(o => o[field]) : ohlc))
            );
        }

        getOhlcFromEnd(args) {
            const { index: i = 1 } = args || {};

            const index = expectPositiveInteger(Number(i), localize('Index must be a positive integer'));

            return new Promise(resolve => this.getOhlc(args).then(ohlc => resolve(ohlc.slice(-index)[0])));
        }

        getPipSize() {
            return this.$scope.ticksService.pipSizes[this.symbol];
        }

        async requestAccumulatorStats() {
            const subscription_id = this.subscription_id_for_accumulators;
            const is_proposal_requested = this.is_proposal_requested_for_accumulators;
            const proposal_request = {
                ...window.Blockly.accumulators_request,
                amount: this?.tradeOptions?.amount,
                basis: this?.tradeOptions?.basis,
                contract_type: 'ACCU',
                currency: this?.tradeOptions?.currency,
                growth_rate: this?.tradeOptions?.growth_rate,
                proposal: 1,
                subscribe: 1,
                underlying_symbol: this?.tradeOptions?.symbol,
            };
            if (!subscription_id && !is_proposal_requested) {
                this.is_proposal_requested_for_accumulators = true;
                if (proposal_request) {
                    await api_base?.api?.send(proposal_request);
                }
            }
        }

        async handleOnMessageForAccumulators() {
            let ticks_stayed_in_list = [];
            return new Promise(resolve => {
                const subscription = api_base.api.onMessage().subscribe(({ data }) => {
                    if (data.msg_type === 'proposal') {
                        try {
                            this.subscription_id_for_accumulators = data.subscription.id;
                            // this was done because we can multile arrays in the respone and the list comes in reverse order
                            const stat_list = (data.proposal.contract_details.ticks_stayed_in || []).flat().reverse();
                            ticks_stayed_in_list = [...stat_list, ...ticks_stayed_in_list];
                            if (ticks_stayed_in_list.length > 0) resolve(ticks_stayed_in_list);
                        } catch (error) {
                            globalObserver.emit('Unexpected message type or no proposal found:', error);
                        }
                    }
                });
                api_base.pushSubscription(subscription);
            });
        }

        async fetchStatsForAccumulators() {
            try {
                // request stats for accumulators
                const debouncedAccumulatorsRequest = debounce(() => this.requestAccumulatorStats(), 300);
                debouncedAccumulatorsRequest();
                // wait for proposal response
                const ticks_stayed_in_list = await this.handleOnMessageForAccumulators();
                return ticks_stayed_in_list;
            } catch (error) {
                globalObserver.emit('Error in subscription promise:', error);
                throw error;
            } finally {
                // forget all proposal subscriptions so we can fetch new stats data on new call
                await api_base?.api?.send({ forget_all: 'proposal' });
                this.is_proposal_requested_for_accumulators = false;
                this.subscription_id_for_accumulators = null;
            }
        }

        async getCurrentStat() {
            try {
                const ticks_stayed_in = await this.fetchStatsForAccumulators();
                return ticks_stayed_in?.[0];
            } catch (error) {
                globalObserver.emit('Error fetching current stat:', error);
            }
        }

        async getStatList() {
            try {
                const ticks_stayed_in = await this.fetchStatsForAccumulators();
                // we need to send only lastest 100 ticks
                return ticks_stayed_in?.slice(0, 100);
            } catch (error) {
                globalObserver.emit('Error fetching current stat:', error);
            }
        }

        async getDelayTickValue(tick_value) {
            return new Promise((resolve, reject) => {
                try {
                    const ticks = [];
                    const symbol = this.symbol;

                    const resolveAndExit = () => {
                        this.$scope.ticksService.stopMonitor({
                            symbol,
                            key: '',
                        });
                        resolve(ticks);
                        ticks.length = 0;
                    };

                    const watchTicks = tick_list => {
                        ticks.push(tick_list);
                        const current_tick = ticks.length;
                        if (current_tick === tick_value) {
                            resolveAndExit();
                        }
                    };

                    const delayExecution = tick_list => watchTicks(tick_list);

                    if (Number(tick_value) <= 0) resolveAndExit();
                    this.$scope.ticksService.monitor({ symbol, callback: delayExecution });
                } catch (error) {
                    reject(new Error(`Failed to start tick monitoring: ${error.message}`));
                }
            });
        }
    };
