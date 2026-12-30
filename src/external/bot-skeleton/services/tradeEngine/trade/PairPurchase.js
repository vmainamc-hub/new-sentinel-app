import { LogTypes } from '../../../constants/messages';
import { api_base } from '../../api/api-base';
import { contract as broadcastContract, contractStatus, info, log, notify } from '../utils/broadcast';
import { tradeOptionToBuy } from '../utils/helpers';
import { openContractReceived, purchaseSuccessful, sell } from './state/actions';
import { BEFORE_PURCHASE } from './state/constants';

/**
 * Buys Only Ups (RUNHIGH) and Only Downs (RUNLOW) together and follows both until they settle.
 * A buy is never retried: after an uncertain purchase a retry could buy the same side twice.
 */
const PAIR = ['RUNHIGH', 'RUNLOW'];
const FINAL_STATUSES = ['won', 'lost', 'sold', 'expired', 'cancelled', 'closed'];
const POLL_MS = 2000;
const TICK_WAIT_MS = 3000;

const unwrap = response => (response?.data && typeof response.data === 'object' ? response.data : response || {});

export default Engine =>
    class PairPurchase extends Engine {
        async purchasePair() {
            if (this.$scope?.stopped || this.pair || this.store.getState().scope !== BEFORE_PURCHASE) return;

            const pair = { legs: new Map(), failed: 0, subscriptions: [], timer: null };
            this.pair = pair;
            this.pair_wins = -1;

            // Deriv starts a contract on the first tick after it processes the order, so send just after a tick:
            // that gives both orders the longest time to arrive before the next one.
            await this.waitForNextTick();
            if (this.$scope?.stopped) {
                this.pair = null;
                return;
            }

            const requests = PAIR.map(type => tradeOptionToBuy(type, this.tradeOptions));
            contractStatus({ id: 'contract.purchase_sent', data: this.tradeOptions.amount * PAIR.length });
            // Both requests leave before either answer is awaited.
            const results = await Promise.allSettled(requests.map(async request => api_base.api.send(request)));

            let error;
            results.forEach((result, index) => {
                const buy = result.status === 'fulfilled' ? unwrap(result.value).buy : null;
                if (!buy) {
                    pair.failed += 1;
                    error = result.reason || unwrap(result.value).error;
                    return;
                }
                pair.legs.set(Number(buy.contract_id), { type: PAIR[index], settled: null });
                log(LogTypes.PURCHASE, { transaction_id: buy.transaction_id });
                info({
                    accountID: this.accountInfo.loginid,
                    totalRuns: this.updateAndReturnTotalRuns(),
                    transaction_ids: { buy: buy.transaction_id },
                    contract_type: PAIR[index],
                    buy_price: buy.buy_price,
                });
                contractStatus({ id: 'contract.purchase_received', data: buy.transaction_id, buy });
            });

            if (this.$scope?.stopped) {
                if (pair.legs.size) notify('warn', 'Trades sent before Stop cannot be cancelled. Check Reports.');
                this.pair = null;
                return;
            }
            if (!pair.legs.size) {
                this.pair = null;
                throw error?.error || error || new Error('Neither Only Ups nor Only Downs could be bought.');
            }
            if (pair.failed) {
                notify('error', 'Only one side of the pair was bought. Check Reports before running again.');
            }

            this.contractId = [...pair.legs.keys()][0];
            this.isSold = false;
            this.store.dispatch(purchaseSuccessful());

            pair.legs.forEach((leg, id) => this.followPairLeg(pair, id, true));
            pair.timer = setInterval(() => {
                if (this.pair !== pair || this.$scope?.stopped) {
                    clearInterval(pair.timer);
                    return;
                }
                pair.legs.forEach((leg, id) => {
                    if (!leg.settled) this.followPairLeg(pair, id, false);
                });
            }, POLL_MS);
        }

        waitForNextTick() {
            const seen = this.store.getState().newTick;
            return new Promise(resolve => {
                let unsubscribe = () => {};
                const done = () => {
                    clearTimeout(timeout);
                    unsubscribe();
                    resolve();
                };
                const timeout = setTimeout(done, TICK_WAIT_MS);
                unsubscribe = this.store.subscribe(() => {
                    if (this.store.getState().newTick !== seen) done();
                });
            });
        }

        followPairLeg(pair, id, subscribe) {
            const request = { proposal_open_contract: 1, contract_id: id, ...(subscribe ? { subscribe: 1 } : {}) };
            Promise.resolve()
                .then(() => api_base.api.send(request))
                .then(response => {
                    const data = unwrap(response);
                    if (data.subscription?.id) pair.subscriptions.push(data.subscription.id);
                    if (data.proposal_open_contract) this.handlePairContract(data.proposal_open_contract);
                })
                .catch(e => console.warn('[DBot] Pair contract update failed:', e?.message || e));
        }

        // Returns true when the update belongs to the pair, so the single-contract handler leaves it alone.
        handlePairContract(contract) {
            const id = Number(contract?.contract_id);
            if (this.last_pair_ids?.includes(id)) return true;
            const pair = this.pair;
            const leg = pair?.legs.get(id);
            if (!leg) return false;
            if (leg.settled) return true;

            broadcastContract({ accountID: api_base.account_info.loginid, ...contract });
            const status = String(contract.status || '').toLowerCase();
            if (!contract.is_sold && !FINAL_STATUSES.includes(status)) {
                this.store.dispatch(openContractReceived());
                return true;
            }

            leg.settled = contract;
            this.updateTotals(contract);
            const legs = [...pair.legs.values()];
            if (legs.every(item => item.settled)) this.finishPair(pair, contract);
            else this.store.dispatch(openContractReceived());
            return true;
        }

        finishPair(pair, last_contract) {
            clearInterval(pair.timer);
            pair.subscriptions.forEach(subscription_id => {
                Promise.resolve()
                    .then(() => api_base.api.send({ forget: subscription_id }))
                    .catch(() => {});
            });

            const contracts = [...pair.legs.values()].map(leg => leg.settled);
            const sum = key => Number(contracts.reduce((total, c) => total + Number(c[key] || 0), 0).toFixed(8));
            const wins = contracts.filter(c => Number(c.profit) > 0).length;
            // A round with only one side bought is not a valid result.
            this.pair_wins = pair.failed ? -1 : wins;
            this.data.contract = {
                ...last_contract,
                buy_price: sum('buy_price'),
                sell_price: sum('sell_price'),
                profit: sum('profit'),
                status: wins ? 'won' : 'lost',
            };
            this.last_pair_ids = [...pair.legs.keys()];
            const entries = contracts.map(c => c.entry_tick_time ?? c.entry_spot_time).filter(Boolean);
            if (entries.length === 2 && entries[0] !== entries[1]) {
                notify('warn', 'Only Ups and Only Downs started on different ticks in this round.');
            }
            this.pair = null;
            this.contractId = '';
            this.isSold = true;
            contractStatus({ id: 'contract.sold', data: last_contract.contract_id, contract: last_contract });
            this.store.dispatch(openContractReceived());
            this.store.dispatch(sell());
        }

        getPairWins() {
            return this.pair_wins ?? -1;
        }
    };
