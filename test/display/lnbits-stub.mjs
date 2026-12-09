#!/usr/bin/env node
// Fake LNbits stub for display-gate fixtures (D3): just enough of the LNbits
// invoice API for the store's adapter (src/features/payments/lightning/lnbits.ts):
//   POST /api/v1/payments            -> {payment_hash, payment_request} (fixed)
//   GET  /api/v1/payments/:hash      -> {paid: false}
// Listens on 127.0.0.1 only. The store's lnbits_url setting points at
// https://cloud.sandbox.v2.trae.cn:8793 — in the sandbox environment that
// host forwards to this local port; outside it, the two-step checkout form
// still renders (availability only needs settings + vault key), only invoice
// minting needs the forward. Never expose this stub publicly.

import { createServer } from 'node:http';

const PORT = Number(process.env.DISPLAY_STUB_PORT ?? 8793);
const API_KEY = 'display-fixture-lnbits-key';
const PAYMENT_HASH = 'displayfixturehash0001';
// Fixed fixture BOLT11 (syntactically an invoice string; QR rendering only
// needs an encodable payload, settlement is never expected from the stub).
const FIXED_BOLT11 =
  'lnbc10n1pvjluezpp5qqqsyqcyq5rqwzqfpg9scrgwpugp34xsejvtdghgqn0h9ynqpjdhg9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r3psjvtdghgqn0h9ynqpjdhg9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9r9k9spshaaaaaaaa';

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const json = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  console.log(`[lnbits-stub] ${req.method} ${url.pathname}`);
  if (url.pathname === '/healthz') return json(200, { ok: true, service: 'display-lnbits-stub' });
  if (req.headers['x-api-key'] !== API_KEY) return json(401, { detail: 'bad api key' });
  if (req.method === 'POST' && url.pathname === '/api/v1/payments') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body || '{}');
        if (parsed.out !== false || !Number.isInteger(parsed.amount)) {
          return json(400, { detail: 'expected {out:false, amount:<int sats>}' });
        }
      } catch {
        return json(400, { detail: 'invalid json' });
      }
      return json(200, { payment_hash: PAYMENT_HASH, payment_request: FIXED_BOLT11 });
    });
    return;
  }
  if (req.method === 'GET' && url.pathname.startsWith('/api/v1/payments/')) {
    return json(200, { paid: false, payment_hash: PAYMENT_HASH });
  }
  return json(404, { detail: 'not found' });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[lnbits-stub] listening on http://127.0.0.1:${PORT}`);
  console.log(`[lnbits-stub] store lnbits_url should be https://cloud.sandbox.v2.trae.cn:${PORT}`);
});
