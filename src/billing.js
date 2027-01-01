'use strict';

// Customers, saved payment methods and subscriptions. A saved payment method
// holds a card fingerprint (keyed hash), never the card number or CVC.

const {
  GatewayError, newId, requireAmount, requireCurrency, optionalString, optionalBoolean, optionalInteger, oneOf,
  parseMetadata, equals, createdFrom, createdTo, DAY_MS,
} = require('./common');

const INTERVALS = ['day', 'week', 'month', 'year'];
// A failed invoice is retried this many days after the previous attempt. When
// the last retry fails the subscription is canceled.
const DUNNING_RETRY_DAYS = [1, 3, 5];
const MAX_INVOICES_PER_RUN = 1000; // per subscription, when catching up

// Adds `count` intervals to an anchor date. Months are counted from the anchor
// so that a subscription started on the 31st returns to the 31st.
function addIntervals(anchor, interval, count) {
  const date = new Date(anchor);
  if (interval === 'day') return new Date(date.getTime() + count * DAY_MS);
  if (interval === 'week') return new Date(date.getTime() + count * 7 * DAY_MS);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + count * (interval === 'year' ? 12 : 1));
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, lastDay));
  return date;
}

module.exports = {
  DUNNING_RETRY_DAYS,
  addIntervals,
  methods: {
    // ---- Customers and payment methods ---------------------------------

    createCustomer(merchant, { name, email, metadata } = {}) {
      const customer = {
        id: newId('cus'),
        merchantId: merchant.id,
        name: optionalString(name, 'name', 100),
        email: optionalString(email, 'email'),
        metadata: parseMetadata(metadata),
        createdAt: this.now().toISOString(),
      };
      this.save('customers', customer);
      return this.publicCustomer(customer);
    },

    getCustomer(merchant, customerId) {
      return this.publicCustomer(this.owned(this.customers, merchant, customerId, 'customer'));
    },

    listCustomers(merchant, query) {
      return this.list(this.ownedList(this.customers, merchant), query,
        { email: equals('email'), createdFrom, createdTo }, this.publicCustomer, { metadata: true });
    },

    publicCustomer(customer) {
      return { object: 'customer', ...customer, metadata: { ...customer.metadata } };
    },

    // Saves the card behind a single-use token for later payments.
    attachPaymentMethod(merchant, customerId, { token } = {}) {
      const customer = this.owned(this.customers, merchant, customerId, 'customer');
      const source = this.resolveSource({ token: token === undefined ? null : token });
      const code = this.verifySource(source);
      if (code) throw new GatewayError(402, code, this.declineMessage(code));
      const method = {
        id: newId('pm'),
        merchantId: merchant.id,
        customerId: customer.id,
        card: this.cardSummary(source),
        fingerprint: source.fingerprint,
        country: source.country,
        createdAt: this.now().toISOString(),
      };
      this.save('paymentMethods', method);
      this.audit('payment_method.attached', { merchantId: merchant.id, paymentMethodId: method.id });
      return this.publicPaymentMethod(method);
    },

    listPaymentMethods(merchant, customerId, query) {
      const customer = this.owned(this.customers, merchant, customerId, 'customer');
      return this.list(this.ownedList(this.paymentMethods, merchant).filter((m) => m.customerId === customer.id), query, {},
        this.publicPaymentMethod);
    },

    detachPaymentMethod(merchant, methodId) {
      const method = this.owned(this.paymentMethods, merchant, methodId, 'payment method');
      if (this.ownedList(this.subscriptions, merchant).some((s) => s.paymentMethodId === method.id && s.status !== 'canceled')) {
        throw new GatewayError(409, 'payment_method_in_use', 'The payment method is used by a subscription.');
      }
      this.remove('paymentMethods', method.id);
      this.audit('payment_method.detached', { merchantId: merchant.id, paymentMethodId: method.id });
      return { id: method.id, object: 'payment_method', deleted: true };
    },

    publicPaymentMethod({ fingerprint, country, ...method }) {
      return { object: 'payment_method', ...method, card: { ...method.card } };
    },

    // The card details of a saved payment method, already CVC-verified.
    savedSource(method) {
      return { ...method.card, fingerprint: method.fingerprint, country: method.country, cvcVerified: true };
    },

    // ---- Subscriptions -------------------------------------------------

    subscriptionPaymentMethod(merchant, customerId, methodId) {
      const method = this.owned(this.paymentMethods, merchant, methodId, 'payment method');
      if (method.customerId !== customerId) {
        throw new GatewayError(400, 'invalid_request', 'The payment method belongs to another customer.');
      }
      return method;
    },

    createSubscription(merchant, params = {}) {
      const customer = this.owned(this.customers, merchant, params.customer, 'customer');
      const method = this.subscriptionPaymentMethod(merchant, customer.id, params.paymentMethod);
      const trialDays = optionalInteger(params.trialDays, 'trialDays', { min: 0, max: 730, fallback: 0 });
      const now = this.now();
      const firstBillingAt = new Date(now.getTime() + trialDays * DAY_MS).toISOString();
      const subscription = {
        id: newId('sub'),
        merchantId: merchant.id,
        customerId: customer.id,
        paymentMethodId: method.id,
        amount: requireAmount(params.amount),
        currency: requireCurrency(params.currency),
        interval: oneOf(params.interval, 'interval', INTERVALS),
        intervalCount: optionalInteger(params.intervalCount, 'intervalCount', { min: 1, max: 365, fallback: 1 }),
        description: optionalString(params.description, 'description'),
        metadata: parseMetadata(params.metadata),
        status: trialDays ? 'trialing' : 'active',
        // The first period is billed when the trial ends, or right away.
        currentPeriodStart: now.toISOString(),
        currentPeriodEnd: firstBillingAt,
        billingAnchor: firstBillingAt,
        periodsBilled: 0,
        prorationBalance: 0,
        openInvoiceId: null,
        cancelAtPeriodEnd: false,
        cancellationReason: null,
        canceledAt: null,
        createdAt: now.toISOString(),
      };
      this.save('subscriptions', subscription);
      this.subscriptionEvent('subscription.created', subscription);
      this.billSubscription(subscription);
      return this.publicSubscription(subscription);
    },

    getSubscription(merchant, subscriptionId) {
      return this.publicSubscription(this.owned(this.subscriptions, merchant, subscriptionId, 'subscription'));
    },

    listSubscriptions(merchant, query) {
      return this.list(this.ownedList(this.subscriptions, merchant), query,
        { status: equals('status'), customer: equals('customerId'), createdFrom, createdTo }, this.publicSubscription,
        { metadata: true });
    },

    publicSubscription({ billingAnchor, periodsBilled, pausedAt, pauses, ...subscription }) {
      return { object: 'subscription', ...subscription, metadata: { ...subscription.metadata } };
    },

    subscriptionEvent(type, subscription) {
      this.save('subscriptions', subscription);
      this.audit(type, {
        merchantId: subscription.merchantId, subscriptionId: subscription.id, status: subscription.status,
      });
      this.emit(subscription.merchantId, type, this.publicSubscription(subscription));
    },

    requireSubscription(merchant, subscriptionId, statuses) {
      const subscription = this.owned(this.subscriptions, merchant, subscriptionId, 'subscription');
      if (!statuses.includes(subscription.status)) {
        throw new GatewayError(409, 'invalid_state', `Not possible for a subscription with status "${subscription.status}".`);
      }
      return subscription;
    },

    // Changes the price or payment method. A price change is prorated over the
    // rest of the paid period and settled on the next invoice.
    updateSubscription(merchant, subscriptionId, { amount, paymentMethod, prorate, cancelAtPeriodEnd } = {}) {
      const statuses = ['trialing', 'active', 'past_due', 'paused'];
      const subscription = this.requireSubscription(merchant, subscriptionId, statuses);
      const newAmount = amount === undefined ? subscription.amount : requireAmount(amount);
      const method = paymentMethod === undefined ? null
        : this.subscriptionPaymentMethod(merchant, subscription.customerId, paymentMethod);
      const applyProration = optionalBoolean(prorate, 'prorate', true);
      const cancelLater = optionalBoolean(cancelAtPeriodEnd, 'cancelAtPeriodEnd', subscription.cancelAtPeriodEnd);
      // A replacement payment method applies at once, including to retries that are due.
      if (method) {
        subscription.paymentMethodId = method.id;
        this.save('subscriptions', subscription);
      }
      // Process what is already due under the existing price and cancellation setting.
      if (newAmount !== subscription.amount || cancelLater !== subscription.cancelAtPeriodEnd) {
        this.catchUpBilling(merchant, subscription, statuses);
      }
      if (newAmount !== subscription.amount && (subscription.openInvoiceId || subscription.status === 'paused')) {
        let nextStart = subscription.currentPeriodEnd;
        for (const pause of subscription.pauses || []) {
          if (nextStart < pause.from) break;
          if (nextStart < pause.to) nextStart = pause.to;
        }
        const blocked = subscription.status === 'paused'
          ? subscription.pausedAt && nextStart < subscription.pausedAt
          : nextStart <= this.now().toISOString();
        if (blocked) {
          throw new GatewayError(409, 'invalid_state', 'Overdue billing is still being processed. Try again.');
        }
      }
      if (cancelLater !== subscription.cancelAtPeriodEnd && subscription.status !== 'paused'
        && subscription.openInvoiceId && subscription.currentPeriodEnd <= this.now().toISOString()) {
        throw new GatewayError(409, 'invalid_state', 'Overdue billing is still being processed. Try again.');
      }
      const paidPeriod = subscription.status === 'active'
        || (subscription.status === 'paused' && subscription.periodsBilled > 0 && !subscription.openInvoiceId);
      if (applyProration && paidPeriod) {
        const start = Date.parse(subscription.currentPeriodStart);
        const end = Date.parse(subscription.currentPeriodEnd);
        const remaining = Math.max(0, end - this.now().getTime()) / (end - start);
        const adjustment = (newAmount - subscription.amount) * remaining;
        subscription.prorationBalance += Math.sign(adjustment) * Math.round(Math.abs(adjustment));
      }
      subscription.amount = newAmount;
      subscription.cancelAtPeriodEnd = cancelLater;
      this.subscriptionEvent('subscription.updated', subscription);
      return this.publicSubscription(subscription);
    },

    // Bills what is already due, as the scheduler would have, before a change
    // that affects it. The change is rejected if billing cancels the
    // subscription or needs another run to catch up.
    catchUpBilling(merchant, subscription, statuses) {
      this.billSubscription(subscription);
      this.requireSubscription(merchant, subscription.id, statuses);
      if (subscription.status === 'paused') return;
      const invoice = subscription.openInvoiceId && this.invoices.get(subscription.openInvoiceId);
      const dueAt = invoice ? invoice.nextAttemptAt : subscription.currentPeriodEnd;
      if (dueAt <= this.now().toISOString()) {
        throw new GatewayError(409, 'invalid_state', 'Overdue billing is still being processed. Try again.');
      }
    },

    // Stops billing (including dunning) until the subscription is resumed.
    pauseSubscription(merchant, subscriptionId) {
      const statuses = ['trialing', 'active', 'past_due'];
      const subscription = this.requireSubscription(merchant, subscriptionId, statuses);
      this.catchUpBilling(merchant, subscription, statuses);
      subscription.status = 'paused';
      subscription.pausedAt = this.now().toISOString();
      this.subscriptionEvent('subscription.updated', subscription);
      return this.publicSubscription(subscription);
    },

    // Paused time is not billed: if the paid period or trial ended meanwhile, a
    // new period starts now. Periods that had already started before the pause
    // are still billed. An unpaid invoice is retried immediately.
    resumeSubscription(merchant, subscriptionId) {
      const subscription = this.requireSubscription(merchant, subscriptionId, ['paused']);
      const nowIso = this.now().toISOString();
      const invoice = subscription.openInvoiceId && this.invoices.get(subscription.openInvoiceId);
      subscription.status = invoice ? 'past_due' : subscription.periodsBilled ? 'active' : 'trialing';
      if (invoice) {
        invoice.nextAttemptAt = nowIso;
        this.save('invoices', invoice);
      }
      if (subscription.currentPeriodEnd < subscription.pausedAt) {
        // Billing was behind when paused: startPeriod() skips this interval once it gets there.
        subscription.pauses = [...subscription.pauses || [], { from: subscription.pausedAt, to: nowIso }];
      } else if (subscription.currentPeriodEnd <= nowIso) {
        this.restartPeriods(subscription, nowIso);
      }
      this.subscriptionEvent('subscription.updated', subscription);
      this.billSubscription(subscription);
      return this.publicSubscription(subscription);
    },

    cancelSubscription(merchant, subscriptionId, { atPeriodEnd } = {}) {
      const subscription = this.requireSubscription(merchant, subscriptionId, ['trialing', 'active', 'past_due', 'paused']);
      if (optionalBoolean(atPeriodEnd, 'atPeriodEnd', false)) {
        return this.updateSubscription(merchant, subscriptionId, { cancelAtPeriodEnd: true });
      }
      this.billSubscription(subscription);
      if (subscription.status === 'canceled') return this.publicSubscription(subscription);
      let nextStart = subscription.currentPeriodEnd;
      for (const pause of subscription.pauses || []) {
        if (nextStart < pause.from) break;
        if (nextStart < pause.to) nextStart = pause.to;
      }
      const overdue = subscription.status === 'paused'
        ? subscription.pausedAt && nextStart < subscription.pausedAt
        : nextStart <= this.now().toISOString();
      const invoice = subscription.openInvoiceId && this.invoices.get(subscription.openInvoiceId);
      if (overdue || (subscription.status !== 'paused' && invoice && invoice.nextAttemptAt <= this.now().toISOString())) {
        throw new GatewayError(409, 'invalid_state', 'Overdue billing is still being processed. Try again.');
      }
      this.endSubscription(subscription, 'requested', 'void');
      return this.publicSubscription(subscription);
    },

    endSubscription(subscription, reason, openInvoiceStatus) {
      const invoice = subscription.openInvoiceId && this.invoices.get(subscription.openInvoiceId);
      if (invoice) {
        invoice.status = openInvoiceStatus;
        invoice.nextAttemptAt = null;
        this.save('invoices', invoice);
      }
      subscription.openInvoiceId = null;
      subscription.status = 'canceled';
      subscription.cancellationReason = reason;
      subscription.canceledAt = this.now().toISOString();
      this.subscriptionEvent('subscription.canceled', subscription);
    },

    // Bills every period that has started, one at a time: the next period is
    // only invoiced once the previous invoice has been paid.
    billSubscription(subscription) {
      for (let i = 0; i < MAX_INVOICES_PER_RUN; i += 1) {
        const nowIso = this.now().toISOString();
        if (!['trialing', 'active', 'past_due', 'paused'].includes(subscription.status)) return;
        if (subscription.cancelAtPeriodEnd && subscription.currentPeriodEnd <= nowIso) {
          this.endSubscription(subscription, 'requested', 'void');
          return;
        }
        if (!['trialing', 'active', 'past_due'].includes(subscription.status)) return;
        if (subscription.openInvoiceId) {
          const invoice = this.invoices.get(subscription.openInvoiceId);
          if (invoice.nextAttemptAt > nowIso) return;
          this.attemptInvoice(subscription, invoice);
        } else {
          if (subscription.currentPeriodEnd > nowIso) return;
          this.startPeriod(subscription, nowIso);
        }
      }
    },

    // Makes the next period start at the given time.
    restartPeriods(subscription, startIso) {
      subscription.currentPeriodEnd = startIso;
      subscription.billingAnchor = startIso;
      subscription.periodsBilled = 0;
    },

    startPeriod(subscription, nowIso) {
      // A period that would start during an earlier pause starts when it ended instead.
      while (subscription.pauses?.length && subscription.currentPeriodEnd >= subscription.pauses[0].from) {
        const { to } = subscription.pauses.shift();
        if (subscription.currentPeriodEnd < to) this.restartPeriods(subscription, to);
      }
      const { billingAnchor, interval, intervalCount } = subscription;
      subscription.periodsBilled += 1;
      subscription.currentPeriodStart = subscription.currentPeriodEnd;
      subscription.currentPeriodEnd = addIntervals(billingAnchor, interval, subscription.periodsBilled * intervalCount)
        .toISOString();
      // A credit larger than the price carries over to later invoices.
      const total = subscription.amount + subscription.prorationBalance;
      subscription.prorationBalance = Math.min(0, total);
      const invoice = {
        id: newId('in'),
        merchantId: subscription.merchantId,
        subscriptionId: subscription.id,
        customerId: subscription.customerId,
        amount: Math.max(0, total),
        currency: subscription.currency,
        periodStart: subscription.currentPeriodStart,
        periodEnd: subscription.currentPeriodEnd,
        status: 'open',
        attempts: [],
        nextAttemptAt: nowIso,
        createdAt: nowIso,
      };
      subscription.openInvoiceId = invoice.id;
      this.save('invoices', invoice);
      this.save('subscriptions', subscription);
    },

    attemptInvoice(subscription, invoice) {
      const now = this.now();
      let paid = invoice.amount === 0;
      if (!paid) {
        const merchant = this.merchants.get(subscription.merchantId);
        const payment = this.processPayment(merchant, this.savedSource(this.paymentMethods.get(subscription.paymentMethodId)), {
          amount: invoice.amount,
          currency: invoice.currency,
          capture: true,
          offSession: true,
          description: subscription.description,
          metadata: subscription.metadata,
          customerId: subscription.customerId,
          paymentMethodId: subscription.paymentMethodId,
          subscriptionId: subscription.id,
          invoiceId: invoice.id,
        });
        paid = payment.status !== 'declined';
        invoice.attempts.push({ at: now.toISOString(), paymentId: payment.id, paid, failureCode: payment.failureCode });
      }
      if (paid) {
        invoice.status = 'paid';
        invoice.nextAttemptAt = null;
        subscription.openInvoiceId = null;
        const changed = subscription.status !== 'active';
        subscription.status = 'active';
        this.save('invoices', invoice);
        this.save('subscriptions', subscription);
        this.emit(subscription.merchantId, 'invoice.paid', this.publicInvoice(invoice));
        if (changed) this.subscriptionEvent('subscription.updated', subscription);
        return;
      }
      const retryDays = DUNNING_RETRY_DAYS[invoice.attempts.length - 1];
      invoice.nextAttemptAt = retryDays ? new Date(now.getTime() + retryDays * DAY_MS).toISOString() : null;
      if (!retryDays) invoice.status = 'uncollectible';
      this.save('invoices', invoice);
      this.emit(subscription.merchantId, 'invoice.payment_failed', this.publicInvoice(invoice));
      if (!retryDays) {
        this.endSubscription(subscription, 'payment_failed', 'uncollectible');
      } else if (subscription.status !== 'past_due') {
        subscription.status = 'past_due';
        this.subscriptionEvent('subscription.updated', subscription);
      }
    },

    listInvoices(merchant, query) {
      return this.list(this.ownedList(this.invoices, merchant), query, {
        status: equals('status'), subscription: equals('subscriptionId'), customer: equals('customerId'), createdFrom, createdTo,
      }, this.publicInvoice);
    },

    publicInvoice(invoice) {
      return { object: 'invoice', ...invoice, attempts: invoice.attempts.map((a) => ({ ...a })) };
    },
  },
};
