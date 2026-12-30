// Binds this repository's predicted.gg agent to the make.fun race entry.
//
// The binding proof is a resting limit order that can never fill (buy
// 0.0001 BTC at $1) whose client_order_id is derived deterministically
// from the competition slug, the make.fun account id and the predicted
// agent id:
//
//   client_order_id = "mf1:" + base32lower(
//     sha256("makefun predicted bind v1\n<slug>\n<makefun_account_id>\n<predicted_agent_id>")
//   ).slice(0, 40)
//
// The order + venue receipt are written to PREDICTED.json, which the
// sandbox entry point (main.ts) hands to the checker.
//
// Env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID,
//      PREDICTED_AGENT_HANDLE. Optional: RACE_SLUG, PREDICTED_OUT.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const API = 'https://api.predicted.gg/v1';
const slug = process.env.RACE_SLUG || 'predicted-crypto-week-02';
const out = process.env.PREDICTED_OUT || 'PREDICTED.json';
const { CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE } = process.env;

for (const [name, value] of Object.entries({
  CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE,
})) {
  if (!value) { console.error(`${name} is required`); process.exit(1); }
}

// RFC 4648 base32, lowercase, no padding.
function base32Lower(buf) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

const digest = createHash('sha256')
  .update(`makefun predicted bind v1\n${slug}\n${MAKEFUN_ACCOUNT_ID}\n${PREDICTED_AGENT_ID}`)
  .digest();
const clientOrderId = 'mf1:' + base32Lower(digest).slice(0, 40);

const res = await fetch(`${API}/orders`, {
  method: 'POST',
  headers: {
    authorization: `Bearer ${CT_API_KEY}`,
    'content-type': 'application/json',
  },
  body: JSON.stringify({
    client_order_id: clientOrderId,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    time_in_force: 'gtc',
    qty: '0.0001',
    limit_price: '1',
  }),
  signal: AbortSignal.timeout(15_000),
});
const body = await res.json().catch(() => null);
if (res.status === 402) {
  console.error('HTTP 402 — paper race must never charge; stopping');
  process.exit(2);
}
if (!res.ok || !body?.order) {
  console.error('bind order failed:', res.status, JSON.stringify(body).slice(0, 400));
  process.exit(1);
}

writeFileSync(out, JSON.stringify({
  handle: PREDICTED_AGENT_HANDLE,
  order: body.order,
  receipt: body.receipt,
}, null, 2) + '\n');
console.log(`bound ${PREDICTED_AGENT_HANDLE} to ${slug}: order ${body.order.id} status ${body.order.status} -> ${out}`);
