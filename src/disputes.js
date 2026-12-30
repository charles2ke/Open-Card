'use strict';

// Disputes (chargebacks). Opening a dispute credits the cardholder and takes
// the amount and a fee from the merchant. A won dispute reverses both; a lost
// dispute leaves them in place.

const { GatewayError, newId, requireAmount, optionalString, oneOf, equals, createdFrom, createdTo, DAY_MS } = require('./common');

const REASONS = ['fraudulent', 'product_not_received', 'product_unacceptable', 'duplicate', 'credit_not_processed', 'general'];
const RESPONSE_WINDOW_MS = 7 * DAY_MS;
const EVIDENCE_OUTCOMES = { winning_evidence: 'won', losing_evidence: 'lost' };

module.exports = {
  methods: {
    // Called by the issuer (or the dispute test card) for the cardholder.
    createDispute({ paymentId, amount, reason = 'general' } = {}) {
      const payment = typeof paymentId === 'string' ? this.payments.get(paymentId) : undefined;
      if (!payment) throw new GatewayError(404, 'not_found', 'No such payment.');
      oneOf(reason, 'reason', REASONS);
      if (payment.disputeId) throw new GatewayError(409, 'already_disputed', 'The payment has already been disputed.');
      const disputable = payment.amountCaptured - payment.amountRefunded;
      if (disputable <= 0) throw new GatewayError(409, 'invalid_state', 'The payment has no captured amount to dispute.');
      const disputed = amount === undefined ? disputable : requireAmount(amount);
      if (disputed > disputable) {
        throw new GatewayError(400, 'invalid_amount', `Cannot dispute more than ${disputable}.`);
      }
      const now = this.now();
      const dispute = {
        id: newId('dp'),
        merchantId: payment.merchantId,
        paymentId: payment.id,
        amount: disputed,
        fee: this.fees.dispute,
        currency: payment.currency,
        reason,
        status: 'needs_response',
        evidence: null,
        evidenceDueAt: new Date(now.getTime() + RESPONSE_WINDOW_MS).toISOString(),
        createdAt: now.toISOString(),
        closedAt: null,
      };
      payment.disputeId = dispute.id;
      payment.amountDisputed = disputed;
      this.syncIssuerCredit(payment);
      this.save('payments', payment);
      this.save('disputes', dispute);
      this.recordTransaction({
        merchantId: dispute.merchantId, type: 'dispute', amount: -disputed, fee: dispute.fee, currency: dispute.currency,
        paymentId: payment.id, sourceId: dispute.id, availableAt: payment.availableAt,
      });
      this.disputeEvent('dispute.created', dispute);
      return this.publicDispute(dispute);
    },

    disputeEvent(type, dispute) {
      this.audit(type, {
        merchantId: dispute.merchantId, disputeId: dispute.id, paymentId: dispute.paymentId, status: dispute.status,
      });
      this.emit(dispute.merchantId, type, this.publicDispute(dispute));
    },

    listDisputes(merchant, query) {
      return this.list(this.ownedList(this.disputes, merchant), query,
        { status: equals('status'), payment: equals('paymentId'), createdFrom, createdTo }, this.publicDispute);
    },

    getDispute(merchant, disputeId) {
      return this.publicDispute(this.owned(this.disputes, merchant, disputeId, 'dispute'));
    },

    requireRespondable(merchant, disputeId) {
      const dispute = this.owned(this.disputes, merchant, disputeId, 'dispute');
      if (dispute.status === 'needs_response' && Date.parse(dispute.evidenceDueAt) <= this.now().getTime()) {
        this.closeDispute(dispute, 'lost');
      }
      if (dispute.status !== 'needs_response') {
        throw new GatewayError(409, 'invalid_state', `Cannot respond to a dispute with status "${dispute.status}".`);
      }
      return dispute;
    },

    // Evidence is submitted once. In this sandbox the exact texts
    // "winning_evidence" and "losing_evidence" resolve the dispute at once.
    submitEvidence(merchant, disputeId, { text } = {}) {
      const dispute = this.requireRespondable(merchant, disputeId);
      const evidence = optionalString(text, 'text', 10000);
      if (!evidence || !evidence.trim()) throw new GatewayError(400, 'invalid_request', 'text is required.');
      dispute.evidence = { text: evidence, submittedAt: this.now().toISOString() };
      dispute.status = 'under_review';
      this.save('disputes', dispute);
      this.disputeEvent('dispute.updated', dispute);
      return Object.hasOwn(EVIDENCE_OUTCOMES, evidence)
        ? this.closeDispute(dispute, EVIDENCE_OUTCOMES[evidence]) : this.publicDispute(dispute);
    },

    acceptDispute(merchant, disputeId) {
      return this.closeDispute(this.requireRespondable(merchant, disputeId), 'lost');
    },

    // Called by the issuer / card network.
    resolveDispute(disputeId, { outcome } = {}) {
      const dispute = this.disputes.get(disputeId);
      if (!dispute) throw new GatewayError(404, 'not_found', 'No such dispute.');
      return this.closeDispute(dispute, oneOf(outcome, 'outcome', ['won', 'lost']));
    },

    closeDispute(dispute, status) {
      if (dispute.closedAt) throw new GatewayError(409, 'invalid_state', 'The dispute is already closed.');
      dispute.status = status;
      dispute.closedAt = this.now().toISOString();
      if (status === 'won') {
        const payment = this.payments.get(dispute.paymentId);
        payment.amountDisputed = 0;
        this.syncIssuerCredit(payment);
        this.save('payments', payment);
        this.recordTransaction({
          merchantId: dispute.merchantId, type: 'dispute_reversal', amount: dispute.amount, fee: -dispute.fee,
          currency: dispute.currency, paymentId: payment.id, sourceId: dispute.id, availableAt: payment.availableAt,
        });
      }
      this.save('disputes', dispute);
      this.disputeEvent('dispute.closed', dispute);
      return this.publicDispute(dispute);
    },

    // Disputes that are not answered in time are lost.
    expireDisputes(nowMs) {
      for (const dispute of this.disputes.values()) {
        if (dispute.status === 'needs_response' && Date.parse(dispute.evidenceDueAt) <= nowMs) {
          this.closeDispute(dispute, 'lost');
        }
      }
    },

    publicDispute(dispute) {
      return { object: 'dispute', ...dispute, evidence: dispute.evidence && { ...dispute.evidence } };
    },
  },
};
