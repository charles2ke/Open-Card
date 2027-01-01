'use strict';

(function () {
  const $ = (id) => document.getElementById(id);
  const path = `/v1/challenges/${encodeURIComponent(location.pathname.split('/').pop())}`;

  async function api(method, body) {
    const res = await fetch(path, {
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

  async function load() {
    const challenge = await api('GET');
    if (challenge.error) {
      $('summary').textContent = '';
      showStatus(challenge.error.message, 'bad');
      return;
    }
    const { brand, last4 } = challenge.card;
    $('summary').textContent = `${challenge.merchantName} \u2014 ${brand} \u2022\u2022\u2022\u2022 ${last4}`;
    $('total').textContent = `${(challenge.amount / 100).toFixed(2)} ${challenge.currency}`;
    if (challenge.status === 'pending') $('actions').hidden = false;
    else showStatus('This challenge has already been completed.', '');
  }

  async function answer(outcome) {
    $('approve-btn').disabled = true;
    $('fail-btn').disabled = true;
    try {
      const payment = await api('POST', { outcome });
      $('actions').hidden = true;
      if (payment.error) showStatus(payment.error.message, 'bad');
      else if (payment.status === 'declined') showStatus(`Declined: ${payment.failureMessage}`, 'bad');
      else {
        showStatus('Payment complete. You can return to the shop.', 'ok');
        if (payment.successUrl) {
          $('continue').href = payment.successUrl;
          $('continue').hidden = false;
        }
      }
    } catch {
      showStatus('The answer could not be sent. Try again.', 'bad');
    } finally {
      $('approve-btn').disabled = false;
      $('fail-btn').disabled = false;
    }
  }

  $('approve-btn').addEventListener('click', () => answer('succeeded'));
  $('fail-btn').addEventListener('click', () => answer('failed'));
  load().catch(() => showStatus('The challenge could not be loaded.', 'bad'));
})();
