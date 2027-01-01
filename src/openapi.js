'use strict';

const { routes, PUBLIC, ISSUER, FULL_ACCESS } = require('./routes');
const { version } = require('../package.json');

const json = (schema) => ({ content: { 'application/json': { schema } } });

function operation(route) {
  const { method, path, access, summary, body, query = {}, headers = {}, status, type, declines } = route;
  const parameters = [
    ...(path.includes('{id}') ? [{ name: 'id', in: 'path', required: true, schema: { type: 'string', pattern: '^\\w+$' } }] : []),
    ...Object.entries(headers).map(([name, schema]) => ({ name, in: 'header', schema })),
    ...Object.entries(query).map(([name, schema]) => ({ name, in: 'query', schema })),
  ];
  const isList = method === 'GET' && 'startingAfter' in query;
  const words = path.replace(/^\/v1/, '').split(/[/_]/).filter(Boolean)
    .map((word) => (word === '{id}' ? 'ById' : word[0].toUpperCase() + word.slice(1)));
  return {
    operationId: method.toLowerCase() + words.join(''),
    summary,
    ...(access === PUBLIC ? { security: [] } : {
      security: [access === ISSUER ? { issuerKey: [] } : { merchantKey: [] }],
      description: access === ISSUER ? 'Requires the issuer key when one is configured.'
        : access === FULL_ACCESS ? 'Requires a full-access API key.' : `Requires the \`${access}\` scope.`,
    }),
    ...(parameters.length ? { parameters } : {}),
    ...(body ? { requestBody: { required: Boolean(body.required), ...json(body) } } : {}),
    responses: {
      [status]: {
        description: 'Success',
        ...(type.startsWith('text/csv') ? { content: { 'text/csv': { schema: { type: 'string' } } } }
          : json({ $ref: `#/components/schemas/${isList ? 'List' : 'Object'}` })),
      },
      ...(declines ? { 402: { description: 'The payment was declined', ...json({ $ref: '#/components/schemas/Object' }) } } : {}),
      default: { description: 'Error', ...json({ $ref: '#/components/schemas/Error' }) },
    },
  };
}

function openApiDocument() {
  const paths = {};
  for (const route of routes) {
    paths[route.path] = { ...paths[route.path], [route.method.toLowerCase()]: operation(route) };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Open-Card API',
      version,
      description: 'Sandbox payment gateway. Not PCI-DSS certified and no real money moves: never use real card details.',
      license: { name: 'AGPL-3.0-only', identifier: 'AGPL-3.0-only' },
    },
    servers: [{ url: '/' }],
    paths,
    components: {
      securitySchemes: {
        merchantKey: { type: 'http', scheme: 'bearer', description: 'Merchant API key (sk_test_… or rk_test_…).' },
        issuerKey: { type: 'http', scheme: 'bearer', description: 'OPEN_CARD_ISSUER_KEY.' },
      },
      schemas: {
        Object: {
          type: 'object',
          properties: { object: { type: 'string', description: 'The type of the object, such as "payment".' }, id: { type: 'string' } },
          additionalProperties: true,
        },
        List: {
          type: 'object',
          properties: {
            object: { const: 'list' },
            data: { type: 'array', items: { $ref: '#/components/schemas/Object' } },
            hasMore: { type: 'boolean' },
          },
          required: ['object', 'data', 'hasMore'],
        },
        Error: {
          type: 'object',
          properties: {
            error: {
              type: 'object',
              properties: { code: { type: 'string' }, message: { type: 'string' } },
              required: ['code', 'message'],
            },
          },
          required: ['error'],
        },
      },
    },
  };
}

module.exports = { openApiDocument };
