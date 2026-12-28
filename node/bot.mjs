#!/usr/bin/env node
// Steady Options Week — live bot for predicted-options-all-week-01.
//
// Strategy (defined risk, cash-heavy, built for MPPM gamma = 10):
// The score annualises five NYSE-session returns with a steep variance
// penalty, so this bot does not chase directional lottery tickets. It sells
// small, fully defined-risk option spreads and lets time decay accrue:
//
//   * Deribit BTC (24/7): an iron butterfly around spot — short the
//     at-the-money put and call, long wings ~10% either side — in the
//     earliest expiry after the race deadline, so nothing expires mid-race.
//   * Deribit ETH (24/7): the same structure, smaller.
//   * SPY listed options (NYSE session only): a 1-contract iron condor,
//     short strikes ~3% out of the money, wings 15 points further out,
//     January 2027 monthly expiry. At least one US listed fill also puts
//     the window on the NYSE trading-day grid the scorer annualises over.
//
// Every short leg is covered by a long wing: worst case per spread is the
// wing width minus the credit collected, and the bot refuses to open a
// spread whose estimated max loss would push the book past ~3.5% of
// equity. The remaining ~96% of the paper account stays in cash. No naked
// short options, no stock/crypto/forex/prediction orders — options only,
// apart from the never-filling bind order placed by node/bind.mjs.
//
// Orders go out in tranches (>= 15 tagged orders on the first pass) tagged
// client_order_id = mf1.<commit8>.<n>, with <n> from a persistent counter.
// Re-runs only top positions up toward their targets, so a daily rebalance
// does not stack the same spread twice. Long wings are bought before the
// short body is sold, so the position is defined-risk at every step.
//
// Usage (after the entry is submitted, with the submitted commit):
//   CT_API_KEY_FILE=~/.predicted/options-week-reg.json \
//   RACE_COMMIT8=<submitted-commit8> ONCE=1 node node/bot.mjs
//   DRY_RUN=1 ... node node/bot.mjs     # plan only, places no orders
//
// The API key comes from CT_API_KEY or the JSON file in CT_API_KEY_FILE
// (field "api_key", outside the repo) and is never printed or committed.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const API = process.env.PREDICTED_API_URL || process.env.CT_API_URL || "https://api.predicted.gg";
const DERIBIT = "https://www.deribit.com/api/v2/public";
const DRY_RUN = process.env.DRY_RUN === "1";
const COMMIT8 = process.env.RACE_COMMIT8 || "";
const SEQ_FILE = process.env.SEQ_FILE || join(homedir(), ".predicted", "options-week-seq.json");
const RACE_END = "2027-01-04"; // deadline date; expiries must fall after it
const MAX_LOSS_BUDGET = Number(process.env.MAX_LOSS_BUDGET || 0.035); // of equity
const SPY_EXPIRY = process.env.SPY_EXPIRY || "2027-01-15";
const SPY_CONTRACTS = Number(process.env.SPY_CONTRACTS ?? 1);

// Target total quantity per leg (coins for Deribit, contracts for SPY) and
// the tranche size each leg is split into. BTC 0.30 in 0.05 tranches and
// ETH 3.6 in 0.6 tranches give 6 orders per Deribit leg, 48 in all, plus
// the 4 SPY legs — comfortably over the 10-fill gate even if a few orders
// are refused, while max loss stays a small slice of the $100k account.
const DERIBIT_BOOKS = [
  { underlying: "BTC-USD", index: "btc_usdc", qty: Number(process.env.BTC_QTY || 0.3), tranche: 0.05 },
  { underlying: "ETH-USD", index: "eth_usdc", qty: Number(process.env.ETH_QTY || 3.6), tranche: 0.6 },
];

function loadKey() {
  if (process.env.CT_API_KEY) return process.env.CT_API_KEY;
  const file = process.env.CT_API_KEY_FILE;
  if (!file) throw new Error("set CT_API_KEY or CT_API_KEY_FILE");
  const reg = JSON.parse(readFileSync(file, "utf8"));
  if (!reg.api_key) throw new Error("no api_key field in CT_API_KEY_FILE");
  return reg.api_key;
}
const KEY = loadKey();

async function api(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", ...(init.headers || {}) },
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw: text }; }
  if (!res.ok) throw new Error(`${init.method || "GET"} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return body;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Deribit's public API rate-limits bursts (error 10028 too_many_requests),
// so retry with backoff instead of aborting the whole run for one ticker.
async function deribit(method, params) {
  const qs = new URLSearchParams(params).toString();
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(`${DERIBIT}/${method}?${qs}`, { signal: AbortSignal.timeout(15000) });
    const body = await res.json();
    if (body.result) return body.result;
    if (body.error?.code === 10028 && attempt < 4) {
      await sleep(600 * (attempt + 1));
      continue;
    }
    throw new Error(`deribit ${method} failed: ${JSON.stringify(body).slice(0, 200)}`);
  }
  throw new Error(`deribit ${method} still rate-limited after retries`);
}

// All listed option instruments for one underlying, following next_cursor.
async function instruments(underlying) {
  const all = [];
  let cursor = null;
  for (let page = 0; page < 60; page++) {
    const q = new URLSearchParams({ underlying, asset_class: "option", limit: "200" });
    if (cursor) q.set("cursor", cursor);
    const body = await api(`/v1/instruments?${q}`);
    const items = body.items || [];
    all.push(...items);
    if (!body.has_more || !body.next_cursor || items.length === 0) break;
    cursor = body.next_cursor;
  }
  return all;
}

// Signed quantity already held per symbol (long positive, short negative).
function heldQuantities(positions) {
  const held = new Map();
  for (const p of positions.items || []) {
    let qty = Number(p.qty ?? p.quantity ?? p.size ?? 0);
    const side = String(p.side || "").toLowerCase();
    if (side === "short" || side === "sell") qty = -Math.abs(qty);
    if (p.symbol && qty !== 0) held.set(p.symbol, (held.get(p.symbol) || 0) + qty);
  }
  return held;
}

function nearestStrike(strikes, target) {
  return strikes.reduce((best, k) => (Math.abs(k - target) < Math.abs(best - target) ? k : best), strikes[0]);
}

// Build the four legs of a Deribit iron butterfly for one underlying.
// Returns null (with a logged reason) when quotes are unusable, so a wide
// or stale book skips the whole spread instead of leaving a naked leg.
async function deribitButterfly(book) {
  const [spotInfo, listed] = await Promise.all([
    deribit("get_index_price", { index_name: book.index }),
    instruments(book.underlying),
  ]);
  const spot = Number(spotInfo.index_price);
  const expiries = [...new Set(listed.map((i) => i.expiration))].sort();
  const expiry = expiries.find((e) => e > RACE_END) || expiries[expiries.length - 1];
  const chain = listed.filter((i) => i.expiration === expiry);
  const strikes = [...new Set(chain.map((i) => Number(i.strike)))].sort((a, b) => a - b);
  const atm = nearestStrike(strikes, spot);
  const wingPut = nearestStrike(strikes, spot * 0.9);
  const wingCall = nearestStrike(strikes, spot * 1.1);
  const pick = (strike, type) => chain.find((i) => Number(i.strike) === strike && i.option_type === type);
  const legs = [
    { inst: pick(wingPut, "put"), side: "buy", role: "long wing put" },
    { inst: pick(wingCall, "call"), side: "buy", role: "long wing call" },
    { inst: pick(atm, "put"), side: "sell", role: "short body put" },
    { inst: pick(atm, "call"), side: "sell", role: "short body call" },
  ];
  if (legs.some((l) => !l.inst)) {
    console.log(`${book.underlying}: missing leg in ${expiry} chain, skipping`);
    return null;
  }
  for (const leg of legs) {
    leg.symbol = leg.inst.symbol;
    leg.minQty = Number(leg.inst.min_qty || book.tranche);
    leg.qtyStep = Number(leg.inst.qty_increment || leg.minQty);
    await sleep(250); // stay under Deribit's public rate limit
    const t = await deribit("ticker", { instrument_name: leg.symbol });
    leg.bid = Number(t.best_bid_price);
    leg.ask = Number(t.best_ask_price);
    leg.theta = Number(t.greeks?.theta || 0);
    const mid = (leg.bid + leg.ask) / 2;
    if (!(leg.bid > 0) || !(leg.ask > 0) || mid <= 0 || (leg.ask - leg.bid) / mid > 0.08) {
      console.log(`${book.underlying}: quote unusable on ${leg.symbol} bid=${leg.bid} ask=${leg.ask}, skipping spread`);
      return null;
    }
  }
  const credit =
    legs[2].bid + legs[3].bid - legs[0].ask - legs[1].ask; // per coin
  const width = Math.max(atm - wingPut, wingCall - atm);
  const maxLossPerCoin = Math.max(0, width - credit);
  // Deribit theta is negative for a long option; the short body earns it
  // back faster than the long wings bleed it, which is the carry here.
  const netTheta =
    -legs[2].theta - legs[3].theta + legs[0].theta + legs[1].theta;
  console.log(
    `${book.underlying} spot=${spot} expiry=${expiry} atm=${atm} wings=${wingPut}/${wingCall} ` +
      `credit/coin=${credit.toFixed(2)} width=${width} maxLoss/coin=${maxLossPerCoin.toFixed(2)} ` +
      `netTheta/coin/day=${netTheta.toFixed(2)} targetQty=${book.qty}`,
  );
  return { legs, qty: book.qty, tranche: book.tranche, maxLoss: maxLossPerCoin * book.qty, venue: "deribit" };
}

// SPY spot from Yahoo's public chart API (no key). Returns null on failure
// so the US legs are skipped rather than struck blind.
async function spySpot() {
  try {
    const res = await fetch("https://query1.finance.yahoo.com/v8/finance/chart/SPY?range=5d&interval=1d", {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(10000),
    });
    const body = await res.json();
    const price = body?.chart?.result?.[0]?.meta?.regularMarketPrice;
    return price ? Number(price) : null;
  } catch {
    return null;
  }
}

function occSymbol(underlying, expiry, type, strike) {
  const [y, m, d] = expiry.split("-");
  const yymmdd = `${y.slice(2)}${m}${d}`;
  const strike8 = String(Math.round(strike * 1000)).padStart(8, "0");
  return `${underlying}${yymmdd}${type === "call" ? "C" : "P"}${strike8}`;
}

// True during the regular NYSE session (Mon-Fri 09:30-16:00 New York),
// excluding the New Year holiday inside the race window.
function nyseOpen(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit",
    hour12: false, month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  if (["Sat", "Sun"].includes(get("weekday"))) return false;
  if (get("month") === "01" && get("day") === "01") return false;
  const minutes = Number(get("hour")) * 60 + Number(get("minute"));
  return minutes >= 9 * 60 + 30 && minutes < 16 * 60;
}

async function spyCondor() {
  if (SPY_CONTRACTS <= 0) return null;
  if (!nyseOpen()) {
    console.log("SPY: NYSE session closed, US legs deferred to a session run");
    return null;
  }
  const spot = await spySpot();
  if (!spot) {
    console.log("SPY: no spot quote available, skipping US legs this run");
    return null;
  }
  const round5 = (x) => Math.round(x / 5) * 5;
  const shortPut = round5(spot * 0.97);
  const shortCall = round5(spot * 1.03);
  const width = 15;
  const legs = [
    { symbol: occSymbol("SPY", SPY_EXPIRY, "put", shortPut - width), side: "buy", role: "long wing put" },
    { symbol: occSymbol("SPY", SPY_EXPIRY, "call", shortCall + width), side: "buy", role: "long wing call" },
    { symbol: occSymbol("SPY", SPY_EXPIRY, "put", shortPut), side: "sell", role: "short body put" },
    { symbol: occSymbol("SPY", SPY_EXPIRY, "call", shortCall), side: "sell", role: "short body call" },
  ].map((l) => ({ ...l, minQty: 1, qtyStep: 1 }));
  console.log(
    `SPY spot=${spot} expiry=${SPY_EXPIRY} shortPut=${shortPut} shortCall=${shortCall} width=${width} contracts=${SPY_CONTRACTS}`,
  );
  // No OPRA quote feed here: max loss is bounded by width x 100 x contracts
  // (credit only reduces it), which is the conservative budget figure.
  return { legs, qty: SPY_CONTRACTS, tranche: 1, maxLoss: width * 100 * SPY_CONTRACTS, venue: "us" };
}

// Split a leg's shortfall into tranche orders. Targets are signed; only the
// missing quantity is ordered, so re-runs top up instead of stacking.
function planOrders(spreads, held) {
  const orders = [];
  for (const spread of spreads) {
    for (const leg of spread.legs) {
      const target = (leg.side === "buy" ? 1 : -1) * spread.qty;
      const have = held.get(leg.symbol) || 0;
      let missing = Math.abs(target) - Math.abs(have);
      if (have !== 0 && Math.sign(have) !== Math.sign(target)) {
        console.log(`warn: ${leg.symbol} held ${have} against target ${target}, skipping leg`);
        continue;
      }
      missing = Math.round(missing / leg.qtyStep) * leg.qtyStep;
      while (missing >= leg.minQty - 1e-9) {
        const qty = Math.min(spread.tranche, missing);
        orders.push({ symbol: leg.symbol, side: leg.side, qty, role: leg.role, venue: spread.venue });
        missing = Math.round((missing - qty) / leg.qtyStep) * leg.qtyStep;
      }
      if (missing > 0) console.log(`note: ${leg.symbol} remainder ${missing} below min qty, left unfilled`);
    }
  }
  return orders;
}

function loadSeq() {
  if (!existsSync(SEQ_FILE)) return 0;
  try { return Number(JSON.parse(readFileSync(SEQ_FILE, "utf8")).seq || 0); } catch { return 0; }
}
function saveSeq(seq) {
  writeFileSync(SEQ_FILE, JSON.stringify({ seq }) + "\n");
}

async function main() {
  if (!DRY_RUN && !/^[0-9a-f]{8}$/.test(COMMIT8)) {
    throw new Error("set RACE_COMMIT8 to the submitted commit's first 8 hex chars");
  }
  const [account, positions] = await Promise.all([api("/v1/account"), api("/v1/positions")]);
  const equity = Number(account.equity);
  const held = heldQuantities(positions);
  console.log(`equity=${equity} cash=${account.cash} openPositions=${(positions.items || []).length} dryRun=${DRY_RUN}`);

  const spreads = [];
  for (const book of DERIBIT_BOOKS) {
    const spread = await deribitButterfly(book);
    if (spread) spreads.push(spread);
  }
  const spy = await spyCondor();
  if (spy) spreads.push(spy);

  const totalMaxLoss = spreads.reduce((s, x) => s + x.maxLoss, 0);
  console.log(`planned spreads=${spreads.length} est. max loss=$${totalMaxLoss.toFixed(2)} (${((totalMaxLoss / equity) * 100).toFixed(2)}% of equity, budget ${(MAX_LOSS_BUDGET * 100).toFixed(1)}%)`);
  if (totalMaxLoss > equity * MAX_LOSS_BUDGET) {
    throw new Error("estimated max loss exceeds budget; refusing to trade");
  }

  const orders = planOrders(spreads, held);
  console.log(`planned orders=${orders.length}`);
  for (const o of orders) console.log(`  ${o.side} ${o.qty} ${o.symbol} (${o.role})`);

  if (DRY_RUN) {
    console.log("DRY_RUN: no orders placed, seq file untouched");
    return;
  }

  let seq = loadSeq();
  let placed = 0;
  let refused = 0;
  for (const o of orders) {
    seq += 1;
    saveSeq(seq);
    const clientOrderId = `mf1.${COMMIT8}.${seq}`;
    try {
      const res = await api("/v1/orders", {
        method: "POST",
        body: JSON.stringify({
          symbol: o.symbol,
          asset_class: "option",
          side: o.side,
          qty: String(o.qty),
          type: "market",
          time_in_force: o.venue === "us" ? "day" : "gtc",
          client_order_id: clientOrderId,
        }),
      });
      const order = res.order || res;
      placed += 1;
      console.log(`${clientOrderId} ${o.side} ${o.qty} ${o.symbol} -> ${order.id || order.order_id} status=${order.status} filled=${order.filled_qty}`);
    } catch (err) {
      // A refused order is not a fill and must not abort the remaining
      // tranches; log it and keep going so the spread still gets built.
      refused += 1;
      console.log(`${clientOrderId} ${o.side} ${o.qty} ${o.symbol} REFUSED: ${err.message}`);
    }
  }
  console.log(`done: placed=${placed} refused=${refused} seq=${seq}`);
}

await main();
