'use strict';

const { SUPPORTED_CURRENCIES } = require('./common');

// Fixed, illustrative reference rates (units of each currency per 1 USD).
// They are NOT market rates; pass `fxRates` to the gateway to override them.
const DEFAULT_FX_RATES = { USD: 1, EUR: 0.9, GBP: 0.8, KES: 130, NGN: 1500, ZAR: 18 };
const DEFAULT_FX_SOURCE = 'open-card-static-sandbox-rates';

class FxRates {
  constructor(rates) {
    this.rates = { ...DEFAULT_FX_RATES, ...rates };
    this.source = rates ? 'operator-configured' : DEFAULT_FX_SOURCE;
    for (const [currency, rate] of Object.entries(this.rates)) {
      if (!SUPPORTED_CURRENCIES.includes(currency) || typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) {
        throw new Error('fxRates must map supported currencies to positive numbers (units per 1 USD).');
      }
    }
    if (this.rates.USD !== 1) throw new Error('fxRates USD base rate must be 1.');
  }

  rate(from, to) {
    return this.rates[to] / this.rates[from];
  }

  public() {
    return { object: 'fx_rates', base: 'USD', source: this.source, rates: { ...this.rates } };
  }
}

// All supported currencies have two decimals, so minor units convert directly.
// A non-zero amount never becomes free.
function convert(amount, rate) {
  return amount === 0 ? 0 : Math.max(1, Math.round(amount * rate));
}

module.exports = { FxRates, convert };
