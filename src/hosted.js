'use strict';

// Hosted checkout sessions, reusable payment links and the simulated 3-D
// Secure challenge page. The functions that take only an id are called by the
// cardholder's browser without an API key, so they return just what the page
// needs.

const {
  GatewayError, newId, requireAmount, requireCurrency, optionalString, optionalBoolean, optionalUrl, parseMetadata,
  equals, createdFrom, createdTo, DAY_MS,
} = require('./common');

const SESSION_TTL_MS = DAY_MS;
const MAX_SESSION_ATTEMPTS = 10; // limits card testing through one session

module.exports = {
  methods: {
    parseOffer({ amount, currency, description, metadata, successUrl, cancelUrl, capture } = {}) {
      return {
        amount: requireAmount(amount),
        currency: requireCurrency(currency),
        description: optionalString(description, 'description'),
        metadata: parseMetadata(metadata),
        successUrl: optionalUrl(successUrl, 'successUrl'),
        cancelUrl: optionalUrl(cancelUrl, 'cancelUrl'),
        capture: optionalBoolean(capture, 'capture', true),
      };
    },

    createCheckoutSession(merchant, params) {
      const now = this.now();
      const session = {
        id: newId('cs'),
        merchantId: merchant.id,
        ...this.parseOffer(params),
        status: 'open',
        paymentId: null,
        attempts: 0,
        expiresAt: new Date(now.getTime() + SESSION_TTL_MS).toISOString(),
        createdAt: now.toISOString(),
      };
      this.save('checkoutSessions', session);
      return this.publicCheckoutSession(session);
    },

    // Brings the status up to date before a session is read or used.
    refreshSession(session) {
      if (session.status === 'open' && Date.parse(session.expiresAt) <= this.now().getTime()) {
        session.status = 'expired';
        this.save('checkoutSessions', session);
      }
      return session;
    },

    getCheckoutSession(merchant, sessionId) {
      return this.publicCheckoutSession(this.refreshSession(
        this.owned(this.checkoutSessions, merchant, sessionId, 'checkout session')));
    },

    listCheckoutSessions(merchant, query) {
      const sessions = this.ownedList(this.checkoutSessions, merchant).map((s) => this.refreshSession(s));
      return this.list(sessions, query, { status: equals('status'), createdFrom, createdTo },
        (s) => this.publicCheckoutSession(s), { metadata: true });
    },

    publicCheckoutSession({ attempts, ...session }) {
      return {
        object: 'checkout_session', ...session, metadata: { ...session.metadata }, url: `${this.publicUrl}/pay/${session.id}`,
      };
    },

    createPaymentLink(merchant, params) {
      const link = {
        id: newId('plink'),
        merchantId: merchant.id,
        ...this.parseOffer(params),
        active: true,
        createdAt: this.now().toISOString(),
      };
      this.save('paymentLinks', link);
      return this.publicPaymentLink(link);
    },

    listPaymentLinks(merchant, query) {
      return this.list(this.ownedList(this.paymentLinks, merchant), query, { createdFrom, createdTo },
        (link) => this.publicPaymentLink(link), { metadata: true });
    },

    deactivatePaymentLink(merchant, linkId) {
      const link = this.owned(this.paymentLinks, merchant, linkId, 'payment link');
      link.active = false;
      this.save('paymentLinks', link);
      return this.publicPaymentLink(link);
    },

    publicPaymentLink(link) {
      return {
        object: 'payment_link', ...link, metadata: { ...link.metadata }, url: `${this.publicUrl}/pay/${link.id}`,
      };
    },

    // ---- Called by the cardholder's browser ----------------------------

    findOffer(id) {
      const session = this.checkoutSessions.get(id);
      const link = this.paymentLinks.get(id);
      if (!session && !link) throw new GatewayError(404, 'not_found', 'No such checkout.');
      if (session) this.refreshSession(session);
      return { session, link, offer: session || link };
    },

    getHostedCheckout(id) {
      const { session, offer } = this.findOffer(id);
      return {
        object: 'hosted_checkout',
        merchantName: this.merchants.get(offer.merchantId).name,
        amount: offer.amount,
        currency: offer.currency,
        description: offer.description,
        status: session ? session.status : offer.active ? 'open' : 'expired',
        successUrl: offer.successUrl,
        cancelUrl: offer.cancelUrl,
      };
    },

    payHostedCheckout(id, details) {
      const { session, link, offer } = this.findOffer(id);
      if (session ? session.status !== 'open' : !link.active) {
        throw new GatewayError(409, 'invalid_state', 'This checkout can no longer be paid.');
      }
      this.expireAuthorizations();
      if (session && session.attempts >= MAX_SESSION_ATTEMPTS) {
        const previous = session.paymentId && this.payments.get(session.paymentId);
        if (!previous || previous.status !== 'requires_action') {
          session.status = 'expired';
          this.save('checkoutSessions', session);
        }
        throw new GatewayError(409, 'invalid_state', 'This checkout can no longer be paid.');
      }
      const merchant = this.merchants.get(offer.merchantId);
      const source = this.resolveSource({ card: details });
      if (session) {
        // A new attempt replaces an unfinished 3-D Secure challenge.
        const previous = session.paymentId && this.payments.get(session.paymentId);
        if (previous && previous.status === 'requires_action') this.voidPayment(merchant, previous.id);
        session.attempts += 1;
      }
      const payment = this.processPayment(merchant, source, {
        amount: offer.amount,
        currency: offer.currency,
        capture: offer.capture,
        description: offer.description,
        metadata: offer.metadata,
        ...(session ? { checkoutSessionId: session.id } : { paymentLinkId: link.id }),
      });
      if (session) {
        session.paymentId = payment.id;
        if (session.status === 'open' && payment.status === 'declined' && session.attempts >= MAX_SESSION_ATTEMPTS) {
          session.status = 'expired';
        }
        this.save('checkoutSessions', session);
      }
      return this.cardholderView(payment);
    },

    cardholderView(payment) {
      const offer = this.checkoutSessions.get(payment.checkoutSessionId) || this.paymentLinks.get(payment.paymentLinkId);
      return {
        object: 'hosted_payment',
        status: payment.status,
        failureMessage: payment.failureMessage,
        nextAction: this.nextAction(payment),
        successUrl: offer ? offer.successUrl : null,
      };
    },

    // Completes the session once its payment has been authorized.
    completeSession(payment) {
      const session = this.checkoutSessions.get(payment.checkoutSessionId);
      if (!session || session.status !== 'open') return;
      session.status = 'complete';
      session.paymentId = payment.id;
      this.save('checkoutSessions', session);
      this.emit(session.merchantId, 'checkout.session.completed', this.publicCheckoutSession(session));
    },

    findChallenge(challengeId) {
      this.expireAuthorizations();
      const payment = this.payments.get(this.challengeIndex.get(challengeId));
      if (!payment) throw new GatewayError(404, 'not_found', 'No such challenge.');
      return payment;
    },

    getChallenge(challengeId) {
      const payment = this.findChallenge(challengeId);
      return {
        object: 'three_d_secure_challenge',
        merchantName: this.merchants.get(payment.merchantId).name,
        amount: payment.amount,
        currency: payment.currency,
        card: { brand: payment.card.brand, last4: payment.card.last4 },
        status: payment.threeDSecure.status,
      };
    },

    completeChallenge(challengeId, params) {
      return this.cardholderView(this.authenticate3ds(this.findChallenge(challengeId), params));
    },
  },
};
