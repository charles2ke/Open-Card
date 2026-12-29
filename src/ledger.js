'use strict';

// The merchant's settlement ledger: charges, fees, refunds, disputes and
// payouts, with the date each amount becomes available.

const {
  GatewayError, newId, requireAmount, requireCurrency, oneOf, parseDate, invalid, equals, createdFrom, createdTo, DAY_MS,
} = require('./common');

const DEFAULT_FEES = { percentBps: 290, fixed: 30, dispute: 1500 }; // 2.9% + 0.30; 15.00 per dispute
const SETTLEMENT_DELAY_MS = 2 * DAY_MS;
const PAYOUT_INTERVALS = { manual: null, daily: DAY_MS, weekly: 7 * DAY_MS };
const REPORT_COLUMNS = [
  'id', 'type', 'createdAt', 'availableAt', 'currency', 'amount', 'fee', 'net', 'paymentId', 'sourceId', 'description',
  'metadata',
];

function validateFees(fees) {
  const merged = { ...DEFAULT_FEES, ...fees };
  for (const name of Object.keys(DEFAULT_FEES)) {
    if (!Number.isInteger(merged[name]) || merged[name] < 0) throw new Error(`fees.${name} must be a non-negative integer.`);
  }
  if (merged.percentBps > 10000) throw new Error('fees.percentBps must be at most 10000.');
  return merged;
}

// Quotes a CSV cell. Text that a spreadsheet would run as a formula is
// prefixed with an apostrophe.
function csvCell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return String(value);
  const text = /^[=+\-@\t\r\n]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

module.exports = {
  validateFees,
  methods: {
    // `amount` is signed from the merchant's point of view; `fee` is
    // subtracted from it.
    recordTransaction({ merchantId, type, amount, fee = 0, currency, paymentId = null, sourceId, availableAt }) {
      const createdAt = this.now().toISOString();
      const transaction = {
        id: newId('txn'),
        merchantId,
        type,
        amount,
        fee,
        net: amount - fee,
        currency,
        paymentId,
        sourceId,
        availableAt: availableAt && availableAt > createdAt ? availableAt : createdAt,
        createdAt,
      };
      this.save('transactions', transaction);
      return transaction;
    },

    recordCharge(payment) {
      const amount = payment.amountCaptured;
      const fee = Math.min(amount, Math.round((amount * this.fees.percentBps) / 10000) + this.fees.fixed);
      payment.availableAt = new Date(this.now().getTime() + SETTLEMENT_DELAY_MS).toISOString();
      this.recordTransaction({
        merchantId: payment.merchantId, type: 'charge', amount, fee, currency: payment.currency, paymentId: payment.id,
        sourceId: payment.id, availableAt: payment.availableAt,
      });
    },

    // Per currency: funds that are pending settlement, available for payout,
    // held for open disputes, and totals of fees and payouts.
    getFunds(merchant) {
      const nowIso = this.now().toISOString();
      const funds = new Map();
      const entry = (currency) => {
        if (!funds.has(currency)) {
          funds.set(currency, { currency, pending: 0, available: 0, disputed: 0, fees: 0, paidOut: 0 });
        }
        return funds.get(currency);
      };
      for (const t of this.transactions.values()) {
        if (t.merchantId !== merchant.id) continue;
        const f = entry(t.currency);
        f[t.availableAt > nowIso ? 'pending' : 'available'] += t.net;
        f.fees += t.fee;
        if (t.type === 'payout') f.paidOut -= t.amount;
      }
      for (const d of this.disputes.values()) {
        if (d.merchantId === merchant.id && !d.closedAt) entry(d.currency).disputed += d.amount;
      }
      return [...funds.values()];
    },

    listTransactions(merchant, query) {
      return this.list(this.ownedList(this.transactions, merchant), query,
        { type: equals('type'), currency: equals('currency'), payment: equals('paymentId'), createdFrom, createdTo },
        this.publicTransaction);
    },

    publicTransaction({ merchantId, ...transaction }) {
      return { object: 'balance_transaction', ...transaction };
    },

    createPayout(merchant, { currency, amount } = {}, { automatic = false } = {}) {
      const cur = requireCurrency(currency);
      const funds = this.getFunds(merchant).find((f) => f.currency === cur);
      const available = funds ? funds.available : 0;
      const toPay = amount === undefined ? available : requireAmount(amount);
      if (toPay <= 0 || toPay > available) {
        throw new GatewayError(409, 'insufficient_balance', `Only ${Math.max(0, available)} is available for payout.`);
      }
      const payout = {
        id: newId('po'),
        merchantId: merchant.id,
        amount: toPay,
        currency: cur,
        status: 'paid',
        automatic,
        createdAt: this.now().toISOString(),
      };
      this.save('payouts', payout);
      this.recordTransaction({ merchantId: merchant.id, type: 'payout', amount: -toPay, currency: cur, sourceId: payout.id });
      this.audit('payout.paid', { merchantId: merchant.id, payoutId: payout.id, amount: toPay, currency: cur });
      const result = this.publicPayout(payout);
      this.emit(merchant.id, 'payout.paid', result);
      return result;
    },

    listPayouts(merchant, query) {
      return this.list(this.ownedList(this.payouts, merchant), query,
        { currency: equals('currency'), createdFrom, createdTo }, this.publicPayout);
    },

    publicPayout(payout) {
      return { object: 'payout', ...payout };
    },

    setPayoutSchedule(merchant, { interval } = {}) {
      oneOf(interval, 'interval', Object.keys(PAYOUT_INTERVALS));
      const period = PAYOUT_INTERVALS[interval];
      merchant.payoutSchedule = {
        interval,
        nextPayoutAt: period ? new Date(this.now().getTime() + period).toISOString() : null,
      };
      this.save('merchants', merchant);
      return { object: 'payout_schedule', ...merchant.payoutSchedule };
    },

    runDuePayouts(nowMs) {
      for (const merchant of this.merchants.values()) {
        const schedule = merchant.payoutSchedule;
        if (!schedule || !schedule.nextPayoutAt || Date.parse(schedule.nextPayoutAt) > nowMs) continue;
        const period = PAYOUT_INTERVALS[schedule.interval];
        const missed = Math.floor((nowMs - Date.parse(schedule.nextPayoutAt)) / period);
        schedule.nextPayoutAt = new Date(Date.parse(schedule.nextPayoutAt) + (missed + 1) * period).toISOString();
        this.save('merchants', merchant);
        for (const { currency, available } of this.getFunds(merchant)) {
          if (available > 0) this.createPayout(merchant, { currency }, { automatic: true });
        }
      }
    },

    // CSV of every ledger entry created in [from, to).
    reconciliationReport(merchant, query = {}) {
      const unknown = Object.keys(query).find((name) => !['from', 'to', 'currency'].includes(name));
      if (unknown) throw invalid(`Unknown query parameter: ${unknown.slice(0, 50)}.`);
      const from = query.from === undefined ? -Infinity : parseDate(query.from, 'from');
      const to = query.to === undefined ? Infinity : parseDate(query.to, 'to');
      const currency = query.currency === undefined ? null : requireCurrency(query.currency);
      const rows = [REPORT_COLUMNS.join(',')];
      for (const t of this.transactions.values()) {
        const at = Date.parse(t.createdAt);
        if (t.merchantId !== merchant.id || at < from || at >= to || (currency && t.currency !== currency)) continue;
        const payment = this.payments.get(t.paymentId);
        const row = {
          ...t,
          description: payment ? payment.description : null,
          metadata: payment && Object.keys(payment.metadata).length ? JSON.stringify(payment.metadata) : null,
        };
        rows.push(REPORT_COLUMNS.map((column) => csvCell(row[column])).join(','));
      }
      return `${rows.join('\r\n')}\r\n`;
    },
  },
};
