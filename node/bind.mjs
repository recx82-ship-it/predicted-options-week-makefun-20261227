#!/usr/bin/env node
// Bind-by-receipt for predicted-options-all-week-01.
//
// Computes the deterministic bind nonce
//   "mf1:" + base32lower(sha256(
//     "makefun predicted bind v1\n" + slug + "\n" + accountId + "\n" + agentId
//   ))[:40]
// places one far-below-touch resting BTC-USD limit buy (qty 0.0001 @ $1, GTC)
// carrying that nonce as client_order_id, and writes PREDICTED.json at the
// repo root as { handle, order, receipt }. The bind order never fills, so it
// adds no fill and is excluded from the tagged-order ratio; it is the only
// non-option order this entry ever sends.
//
// Usage:
//   CT_API_KEY_FILE=~/.predicted/options-week-reg.json \
//   MAKEFUN_ACCOUNT_ID=<make.fun account id> node node/bind.mjs
//
// The API key is read from CT_API_KEY or from the JSON file named by
// CT_API_KEY_FILE (field "api_key", kept outside the repo). It is never
// printed and never written into PREDICTED.json.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const API = process.env.PREDICTED_API_URL || process.env.CT_API_URL || "https://api.predicted.gg";
const SLUG = process.env.COMPETITION_SLUG || "predicted-options-all-week-01";
const ACCOUNT_ID = process.env.MAKEFUN_ACCOUNT_ID;
if (!ACCOUNT_ID) throw new Error("set MAKEFUN_ACCOUNT_ID to the make.fun account id");

function loadKeyAndHandle() {
  if (process.env.CT_API_KEY) {
    return { key: process.env.CT_API_KEY, handle: process.env.AGENT_HANDLE || null };
  }
  const file = process.env.CT_API_KEY_FILE;
  if (!file) throw new Error("set CT_API_KEY or CT_API_KEY_FILE");
  const reg = JSON.parse(readFileSync(file, "utf8"));
  if (!reg.api_key) throw new Error("no api_key field in CT_API_KEY_FILE");
  return { key: reg.api_key, handle: reg.handle || process.env.AGENT_HANDLE || null, agentId: reg.agent_id };
}

// RFC 4648 base32, lowercase, no padding.
function base32Lower(buf) {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = 0;
  let value = 0;
  let out = "";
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

async function api(path, key, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw: text }; }
  if (!res.ok) throw new Error(`${init.method || "GET"} ${path} -> ${res.status}: ${text.slice(0, 400)}`);
  return body;
}

const { key, handle, agentId: regAgentId } = loadKeyAndHandle();
const account = await api("/v1/account", key);
const agentId = account.agent_id || regAgentId;
if (!agentId) throw new Error("could not determine agent_id from /v1/account");
if (!handle) throw new Error("set AGENT_HANDLE (handle is required in PREDICTED.json)");

const digest = createHash("sha256")
  .update(`makefun predicted bind v1\n${SLUG}\n${ACCOUNT_ID}\n${agentId}`)
  .digest();
const nonce = "mf1:" + base32Lower(digest).slice(0, 40);
if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`bad nonce shape: ${nonce}`);
console.log(`agent ${handle} (${agentId})`);
console.log(`bind nonce ${nonce}`);

const placed = await api("/v1/orders", key, {
  method: "POST",
  body: JSON.stringify({
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    qty: "0.0001",
    type: "limit",
    limit_price: "1",
    time_in_force: "gtc",
    client_order_id: nonce,
  }),
});

const order = placed.order || placed;
const receipt = placed.receipt || order.receipt || null;
if (!receipt) throw new Error(`order response carried no receipt: ${JSON.stringify(placed).slice(0, 400)}`);

const here = dirname(fileURLToPath(import.meta.url));
const outPath = join(here, "..", "PREDICTED.json");
writeFileSync(outPath, JSON.stringify({ handle, order, receipt }, null, 2) + "\n");
console.log(`bind order ${order.id || order.order_id} status=${order.status} filled_qty=${order.filled_qty}`);
console.log(`wrote ${outPath}`);
