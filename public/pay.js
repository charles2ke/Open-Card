'use strict';

(function () {
  const $ = (id) => document.getElementById(id);
  const path = `/v1/hosted/${encodeURIComponent(location.pathname.split('/').pop())}`;

  async function api(method, url, body) {
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return res.json();
  }

  function showStatus(text, kind) {
    $('status').textContent = text;
    $('status').className = `status ${kind}`;
    $('status').hidden = false;
  }

  function showPaid(successUrl) {
    $('pay-form').hidden = true;
    showStatus('Payment complete. Thank you!', 'ok');
    if (successUrl) {
      $('continue').href = successUrl;
      $('continue').hidden = false;
    }
  }

  async function load() {
    const checkout = await api('GET', path);
    if (checkout.error) {
      $('merchant').textContent = 'Checkout';
      showStatus(checkout.error.message, 'bad');
      return;
    }
    $('merchant').textContent = `Pay ${checkout.merchantName}`;
    $('total').textContent = `${(checkout.amount / 100).toFixed(2)} ${checkout.currency}`;
    if (checkout.description) {
      $('description').textContent = checkout.description;
      $('description').hidden = false;
    }
    if (checkout.cancelUrl) {
      $('cancel').href = checkout.cancelUrl;
      $('cancel').hidden = false;
    }
    if (checkout.status === 'complete') showPaid(checkout.successUrl);
    else if (checkout.status === 'expired') showStatus('This checkout can no longer be paid.', 'bad');
    else $('pay-form').hidden = false;
  }

  $('pay-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('pay-btn').disabled = true;
    $('status').hidden = true;
    try {
      const payment = await api('POST', `${path}/pay`, {
        number: $('number').value,
        expMonth: Number($('exp-month').value),
        expYear: Number($('exp-year').value),
        cvc: $('cvc').value,
      });
      if (payment.error) showStatus(payment.error.message, 'bad');
      else if (payment.nextAction) location.assign(payment.nextAction.url);
      else if (payment.status === 'declined') showStatus(`Declined: ${payment.failureMessage}`, 'bad');
      else showPaid(payment.successUrl);
    } catch {
      showStatus('The payment could not be sent. Try again.', 'bad');
    } finally {
      $('pay-btn').disabled = false;
    }
  });

  load().catch(() => showStatus('The checkout could not be loaded.', 'bad'));
})();
