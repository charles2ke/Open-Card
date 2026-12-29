'use strict';

// Fraud screening: a deterministic risk score plus merchant-defined rules.
// The heuristics are illustrative; only rules and the "highest risk" test
// card ever block a payment.

const {
  GatewayError, invalid, newId, optionalString, optionalInteger, requireAmount, requireCurrency, oneOf, DAY_MS,
} = require('./common');

const ACTIONS = ['block', 'require_3ds', 'review'];
const CONDITIONS = ['amountAtLeast', 'currency', 'countries', 'scoreAtLeast', 'velocity'];
const MAX_RULES = 50;
const MAX_VELOCITY_WINDOW_SECONDS = DAY_MS / 1000;
const MAX_TRACKED_ATTEMPTS = 1000; // per card and merchant

function parseConditions(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.keys(input).length) {
    throw invalid(`conditions must be an object with at least one of ${CONDITIONS.join(', ')}.`);
  }
  const unknown = Object.keys(input).find((name) => !CONDITIONS.includes(name));
  if (unknown) throw invalid(`Unknown condition: ${unknown.slice(0, 50)}.`);
  const conditions = {};
  if (input.amountAtLeast !== undefined) {
    if (input.currency === undefined) throw invalid('amountAtLeast requires a currency condition.');
    conditions.amountAtLeast = requireAmount(input.amountAtLeast, 'amountAtLeast');
  }
  if (input.currency !== undefined) conditions.currency = requireCurrency(input.currency);
  if (input.countries !== undefined) {
    if (!Array.isArray(input.countries) || !input.countries.length || input.countries.length > 250
      || input.countries.some((c) => typeof c !== 'string' || !/^[A-Z]{2}$/.test(c))) {
      throw invalid('countries must be an array of two-letter uppercase country codes.');
    }
    conditions.countries = [...new Set(input.countries)];
  }
  if (input.scoreAtLeast !== undefined) {
    conditions.scoreAtLeast = optionalInteger(input.scoreAtLeast, 'scoreAtLeast', { min: 0, max: 100 });
    if (conditions.scoreAtLeast === null) throw invalid('scoreAtLeast must be an integer between 0 and 100.');
  }
  if (input.velocity !== undefined) {
    const { count, windowSeconds } = input.velocity || {};
    if (!Number.isInteger(count) || count < 1 || count >= MAX_TRACKED_ATTEMPTS || !Number.isInteger(windowSeconds)
      || windowSeconds < 1 || windowSeconds > MAX_VELOCITY_WINDOW_SECONDS) {
      throw invalid(`velocity must be { count: 1-${MAX_TRACKED_ATTEMPTS - 1}, windowSeconds: 1-${MAX_VELOCITY_WINDOW_SECONDS} }.`);
    }
    conditions.velocity = { count, windowSeconds };
  }
  return conditions;
}

function level(score) {
  return score >= 90 ? 'highest' : score >= 65 ? 'elevated' : 'normal';
}

module.exports = {
  methods: {
    createRiskRule(merchant, { name, action, conditions } = {}) {
      const rule = {
        id: newId('rule'),
        merchantId: merchant.id,
        name: optionalString(name, 'name', 100),
        action: oneOf(action, 'action', ACTIONS),
        conditions: parseConditions(conditions),
        createdAt: this.now().toISOString(),
      };
      if (this.ownedList(this.riskRules, merchant).length >= MAX_RULES) {
        throw new GatewayError(409, 'limit_reached', `A merchant can have at most ${MAX_RULES} risk rules.`);
      }
      this.save('riskRules', rule);
      this.audit('risk_rule.created', { merchantId: merchant.id, ruleId: rule.id, action: rule.action });
      return this.publicRiskRule(rule);
    },

    listRiskRules(merchant, query) {
      return this.list(this.ownedList(this.riskRules, merchant), query, {}, this.publicRiskRule);
    },

    deleteRiskRule(merchant, ruleId) {
      const rule = this.owned(this.riskRules, merchant, ruleId, 'risk rule');
      this.remove('riskRules', rule.id);
      this.audit('risk_rule.deleted', { merchantId: merchant.id, ruleId: rule.id });
      return { id: rule.id, object: 'risk_rule', deleted: true };
    },

    publicRiskRule(rule) {
      return { object: 'risk_rule', ...rule };
    },

    // Remembers a payment attempt for the velocity checks.
    trackCardActivity(payment) {
      const key = `${payment.merchantId}:${payment.fingerprint}`;
      const entries = this.cardActivity.get(key) || [];
      entries.push({ at: Date.parse(payment.createdAt), payment });
      if (entries.length > MAX_TRACKED_ATTEMPTS) entries.shift();
      // Re-insert so the map stays ordered by most recent activity.
      this.cardActivity.delete(key);
      this.cardActivity.set(key, entries);
      for (const [oldKey, old] of this.cardActivity) {
        if (entries[entries.length - 1].at - old[old.length - 1].at <= DAY_MS) break;
        this.cardActivity.delete(oldKey);
      }
    },

    // Scores a payment and applies the merchant's rules. The most severe
    // action of all matching rules wins (block, then require_3ds, then review).
    assessRisk(merchant, source, amount, currency) {
      const nowMs = this.now().getTime();
      const activity = this.cardActivity.get(`${merchant.id}:${source.fingerprint}`) || [];
      const within = (ms) => activity.filter(({ at }) => nowMs - at < ms);
      const lastHour = within(60 * 60 * 1000);
      let score = this.testBehaviour(source).riskScore;
      if (score === undefined) {
        const declines = lastHour.filter(({ payment }) => payment.status === 'declined').length;
        score = Math.min(89, 5 + Math.min(45, Math.max(0, lastHour.length - 3) * 15) + Math.min(30, declines * 10)
          + (amount >= 1000000 ? 30 : amount >= 100000 ? 15 : 0));
      }
      let matched = null;
      for (const rule of this.ownedList(this.riskRules, merchant)) {
        const c = rule.conditions;
        if ((c.currency && c.currency !== currency)
          || (c.amountAtLeast && amount < c.amountAtLeast)
          || (c.countries && !c.countries.includes(source.country))
          || (c.scoreAtLeast !== undefined && score < c.scoreAtLeast)
          // `count` attempts are allowed per window; the next one matches.
          || (c.velocity && within(c.velocity.windowSeconds * 1000).length < c.velocity.count)) continue;
        if (!matched || ACTIONS.indexOf(rule.action) < ACTIONS.indexOf(matched.action)) matched = rule;
      }
      const action = score >= 90 ? 'block' : matched ? matched.action : 'allow';
      return { score, level: level(score), action, ruleId: matched ? matched.id : null, country: source.country };
    },
  },
};
