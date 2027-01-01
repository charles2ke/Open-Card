'use strict';

(function () {
  const $ = (id) => document.getElementById(id);
  const state = { apiKey: null, cardId: null, paymentId: null };

  async function api(method, path, body, apiKey) {
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = 'Bearer ' + apiKey;
    const res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const data = await res.json();
    return { status: res.status, data };
  }

  function formatAmount(minor, currency) {
    return `${(minor / 100).toFixed(2)} ${currency}`;
  }

  function brandOf(number) {
    const n = number.replace(/\D/g, '');
    if (/^99/.test(n)) return 'Open-Card';
    if (/^4/.test(n)) return 'Visa';
    if (/^(5[1-5]|2[2-7])/.test(n)) return 'Mastercard';
    if (/^3[47]/.test(n)) return 'Amex';
    if (/^(6011|65|64[4-9])/.test(n)) return 'Discover';
    return '\u00a0';
  }

  async function refreshCard() {
    if (!state.cardId) return;
    const { data } = await api('GET', `/v1/cards/${encodeURIComponent(state.cardId)}`);
    if (data.available !== undefined) $('card-available').textContent = formatAmount(data.available, data.currency);
  }

  function showPayment(status, payment) {
    $('result').hidden = false;
    const el = $('result-status');
    if (payment.error) {
      el.textContent = `Error: ${payment.error.message}`;
      el.className = 'status bad';
      $('result-id').textContent = '-';
      $('result-card').textContent = '-';
      $('result-amount').textContent = '-';
      $('result-auth').textContent = '-';
      $('refund-btn').hidden = true;
      $('result-action').hidden = true;
      return;
    }
    const waiting = payment.status === 'requires_action';
    const approved = payment.status !== 'declined';
    $('result-action').hidden = !waiting;
    if (waiting) $('result-challenge').href = payment.nextAction.url;
    el.textContent = waiting ? 'Waiting for 3-D Secure verification' : approved
      ? `Approved \u2014 ${payment.status.replace('_', ' ')}`
      : `Declined \u2014 ${payment.failureMessage}`;
    el.className = waiting ? 'status' : approved ? 'status ok' : 'status bad';
    $('result-id').textContent = payment.id;
    $('result-card').textContent = `${payment.card.brand} \u2022\u2022\u2022\u2022 ${payment.card.last4}`;
    $('result-amount').textContent =
      formatAmount(payment.amount, payment.currency) +
      (payment.amountRefunded ? ` (refunded ${formatAmount(payment.amountRefunded, payment.currency)})` : '');
    $('result-auth').textContent = payment.authorizationCode || '-';
    state.paymentId = payment.id;
    $('refund-btn').hidden = !(payment.status === 'captured' || payment.status === 'partially_refunded');
  }

  // Follows a payment until the cardholder has answered the challenge.
  async function waitForChallenge(paymentId, apiKey) {
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      if (state.apiKey !== apiKey || state.paymentId !== paymentId) return;
      const { status, data } = await api('GET', `/v1/payments/${encodeURIComponent(paymentId)}`, undefined, apiKey);
      if (state.apiKey !== apiKey || state.paymentId !== paymentId) return;
      if (status === 200 && data.status === 'requires_action') continue;
      showPayment(status, data);
      await refreshCard();
      return;
    }
  }

  $('number').addEventListener('input', (e) => {
    $('brand').textContent = brandOf(e.target.value);
  });

  $('setup-btn').addEventListener('click', async (e) => {
    e.target.disabled = true;
    try {
      const merchant = await api('POST', '/v1/merchants', { name: 'Demo Shop' });
      state.apiKey = merchant.data.apiKey;
      state.paymentId = null;
      $('result').hidden = true;
      $('refund-btn').hidden = true;
      const currency = $('currency').value;
      const card = await api('POST', '/v1/cards', { holderName: 'Demo Customer', creditLimit: 100000, currency });
      state.cardId = card.data.id;
      $('merchant-id').textContent = `${merchant.data.merchant.name} (${merchant.data.merchant.id})`;
      $('card-id').textContent = `Open-Card \u2022\u2022\u2022\u2022 ${card.data.last4} (${card.data.currency})`;
      $('setup-info').hidden = false;
      $('number').value = card.data.number.replace(/(\d{4})(?=\d)/g, '$1 ');
      $('brand').textContent = brandOf(card.data.number);
      $('exp-month').value = String(card.data.expMonth).padStart(2, '0');
      $('exp-year').value = String(card.data.expYear);
      $('cvc').value = card.data.cvc;
      await refreshCard();
    } finally {
      e.target.disabled = false;
    }
  });

  $('checkout-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.apiKey) {
      showPayment(0, { error: { message: 'Run the sandbox setup first.' } });
      return;
    }
    const apiKey = state.apiKey;
    $('pay-btn').disabled = true;
    try {
      const token = await api('POST', '/v1/tokens', {
        number: $('number').value,
        expMonth: Number($('exp-month').value),
        expYear: Number($('exp-year').value),
        cvc: $('cvc').value,
      });
      if (state.apiKey !== apiKey) return;
      if (token.status !== 201) {
        showPayment(token.status, token.data);
        return;
      }
      const amount = Math.round(Number($('amount').value) * 100);
      const payment = await api(
        'POST',
        '/v1/payments',
        { amount, currency: $('currency').value, token: token.data.id, description: 'Demo checkout' },
        apiKey,
      );
      if (state.apiKey !== apiKey) return;
      showPayment(payment.status, payment.data);
      await refreshCard();
      if (payment.data.status === 'requires_action') waitForChallenge(payment.data.id, apiKey).catch(() => {});
    } finally {
      $('pay-btn').disabled = false;
    }
  });

  $('refund-btn').addEventListener('click', async () => {
    const apiKey = state.apiKey;
    const res = await api('POST', `/v1/payments/${encodeURIComponent(state.paymentId)}/refunds`, {}, apiKey);
    if (state.apiKey !== apiKey) return;
    showPayment(res.status, res.data);
    await refreshCard();
  });
})();
