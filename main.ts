// FLOWHOUND — a momentum paper-trading bot for the pump.fun 6-hour replay.
//
// The hello/batch/orders protocol (agent-fun/replay/v2) is handled by the
// vendored shim; this file is the strategy. On every batch the bot updates
// per-coin flow statistics from the slot's events (unique buyers, buy/sell
// SOL, creator behaviour, price path), then decides orders:
//
//   ENTRY  — only young coins (seconds to a few minutes old) whose order
//            flow is one-sided: many distinct buyers, buy SOL dominating
//            sell SOL overall and in the last two minutes, price already
//            rising but not yet multiplied beyond recognition, real SOL
//            reserve deep enough that the 1%-of-reserve order cap still
//            allows a meaningful stake, and a creator who has not sold.
//   SIZING — stake capped by the harness size cap, by a fixed SOL ceiling,
//            and shrunk when equity has drawn down; never more than the
//            free cash allows, at most max_open_positions coins at once.
//   EXIT   — sell the whole position on a hard take-profit, a trailing
//            stop off the peak realizable value, a hard stop-loss, a flow
//            reversal, or a time stop. Value is estimated by pricing the
//            exit through the bonding curve itself (what the curve would
//            actually pay), not by the last trade price.
//   PACING — the guardrail needs round trips on at least 20 coins, so if
//            the 6-hour window is passing with too few coins traded, the
//            entry bar is lowered in stages and stakes shrink; late in
//            the window new buys stop unless the guardrail is still unmet.
//
// Everything is a pure function of the batches seen: no clock, no random,
// no network, no lookahead — decisions use only events already delivered.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- strategy constants (SOL amounts are in whole SOL unless named) ----
const WINDOW_SECONDS = 6 * 3600; // the final replay window
const MAX_STAKE_SOL = 0.35; // ceiling per entry before drawdown scaling
const MIN_STAKE_SOL = 0.03; // below this, fees eat the trade
const ENTRY_MIN_AGE_S = 6;
const ENTRY_MAX_AGE_S = 420;
const MIN_REAL_RESERVE_SOL = 2.0; // cap (1% of reserve) must allow >= 0.02
const MAX_REAL_RESERVE_SOL = 55; // near completion the easy move is gone
const MIN_UNIQUE_BUYERS = 7;
const MIN_BUY_SHARE = 0.72; // buy SOL / (buy + sell SOL), lifetime
const MIN_RECENT_BUY_SHARE = 0.62; // same, last 120 seconds
const MIN_RECENT_NET_SOL = 0.6; // net inflow in the last 120 seconds
const MAX_PRICE_MULTIPLE = 4.5; // vs the creation price
const MIN_MOMENTUM = 1.12; // price vs ~90 seconds ago (or vs creation)
const MAX_CREATOR_BUY_SOL = 9; // a huge dev buy is a dump waiting to happen
const TAKE_PROFIT = 1.9; // realizable value / cost
const TRAIL_ARM = 1.35; // trailing stop arms above this value ratio
const TRAIL_KEEP = 0.78; // sell if value falls to this share of its peak
const STOP_LOSS = 0.76; // realizable value / cost
const SOFT_TIME_STOP_S = 720; // exit a flat position after this long
const HARD_TIME_STOP_S = 1500; // exit anything after this long
const REVERSAL_NET_SOL = -0.9; // net flow in last 120s that signals exit
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 3000;
const GUARDRAIL_COINS = 20;

interface CoinFlow {
  createdAt: number; // event timestamp (seconds), -1 if first seen trading
  creator: string;
  creatorBuySol: number;
  creatorSellSol: number;
  buyers: Set<string>;
  buyerSol: Map<string, number>; // per-wallet buy total, for whale checks
  buySol: number;
  sellSol: number;
  trades: number;
  firstPrice: number; // SOL per token at creation (virtual reserves)
  price: number;
  peakPrice: number;
  // recent signed flow and price checkpoints, pruned to a few minutes
  flow: Array<[number, number]>; // [timestamp, signed SOL]
  prices: Array<[number, number]>; // [timestamp, price]
  lastTradeAt: number;
}

interface OpenTrade {
  boughtAt: number; // timestamp when the buy was decided
  peakValueRatio: number;
  stakeSol: number;
}

const coins = new Map<string, CoinFlow>();
const openTrades = new Map<string, OpenTrade>();
const everBought = new Set<string>();
const exitPending = new Set<string>();
let windowStart = -1; // timestamp of the first event seen
let now = -1; // timestamp of the latest event seen
let peakEquitySol = 10;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function coinFor(mint: string): CoinFlow {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      createdAt: -1,
      creator: '',
      creatorBuySol: 0,
      creatorSellSol: 0,
      buyers: new Set(),
      buyerSol: new Map(),
      buySol: 0,
      sellSol: 0,
      trades: 0,
      firstPrice: 0,
      price: 0,
      peakPrice: 0,
      flow: [],
      prices: [],
      lastTradeAt: -1,
    };
    coins.set(mint, c);
  }
  return c;
}

function prune(c: CoinFlow): void {
  const flowCut = now - 180;
  while (c.flow.length > 0 && c.flow[0][0] < flowCut) c.flow.shift();
  const priceCut = now - 300;
  while (c.prices.length > 2 && c.prices[0][0] < priceCut) c.prices.shift();
}

function recentFlow(c: CoinFlow, seconds: number): { net: number; buyShare: number } {
  let buy = 0;
  let sell = 0;
  for (const [t, signed] of c.flow) {
    if (t < now - seconds) continue;
    if (signed >= 0) buy += signed;
    else sell -= signed;
  }
  const total = buy + sell;
  return { net: buy - sell, buyShare: total > 0 ? buy / total : 0 };
}

function momentum(c: CoinFlow): number {
  // Price now vs the checkpoint closest to 90 seconds ago; young coins
  // fall back to the creation price.
  let reference = c.firstPrice;
  for (const [t, p] of c.prices) {
    if (t <= now - 60) reference = p;
    else break;
  }
  if (reference <= 0 || c.price <= 0) return 1;
  return c.price / reference;
}

/** What the curve would pay for the whole position right now, in SOL,
 *  after the protocol+creator fee share (about 1.25% each way). */
function realizableValueSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  const holding = state.positions.get(mint);
  if (curve === undefined || holding === undefined) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const tokens = Number(holding.token_amount);
  if (vt <= 0 || tokens <= 0) return 0;
  const gross = (vq * tokens) / (vt + tokens);
  return (gross * 0.9875) / SOL;
}

function equitySol(state: BotState): number {
  let equity = Number(state.cash) / SOL;
  for (const mint of state.positions.keys()) equity += realizableValueSol(state, mint);
  return equity;
}

interface EntryBar {
  minBuyers: number;
  minBuyShare: number;
  minRecentNet: number;
  maxAge: number;
  stakeCeiling: number;
}

/** The entry bar, loosened in stages if the 20-coin guardrail is behind
 *  pace, tightened (smaller stakes) when equity has drawn down. */
function entryBar(equity: number): EntryBar {
  const elapsed = windowStart >= 0 ? now - windowStart : 0;
  const traded = everBought.size;
  const bar: EntryBar = {
    minBuyers: MIN_UNIQUE_BUYERS,
    minBuyShare: MIN_BUY_SHARE,
    minRecentNet: MIN_RECENT_NET_SOL,
    maxAge: ENTRY_MAX_AGE_S,
    stakeCeiling: MAX_STAKE_SOL,
  };
  // Behind pace: expected coins by now if spread over 75% of the window.
  const expected = (GUARDRAIL_COINS * elapsed) / (WINDOW_SECONDS * 0.75);
  if (traded + 3 < expected && elapsed > WINDOW_SECONDS * 0.25) {
    bar.minBuyers = 5;
    bar.minBuyShare = 0.64;
    bar.minRecentNet = 0.3;
    bar.maxAge = 900;
    bar.stakeCeiling = 0.18;
  }
  if (traded < GUARDRAIL_COINS && elapsed > WINDOW_SECONDS * 0.7) {
    bar.minBuyers = 4;
    bar.minBuyShare = 0.56;
    bar.minRecentNet = 0.12;
    bar.maxAge = 1800;
    bar.stakeCeiling = 0.09;
  }
  // Drawdown guard: protect the 50% max-drawdown guardrail.
  if (equity < peakEquitySol * 0.82) bar.stakeCeiling = Math.min(bar.stakeCeiling, 0.14);
  if (equity < peakEquitySol * 0.68 && traded >= GUARDRAIL_COINS) bar.stakeCeiling = 0;
  return bar;
}

function entryScore(mint: string, bar: EntryBar): number {
  const c = coins.get(mint);
  if (c === undefined || c.createdAt < 0) return -1;
  const age = now - c.createdAt;
  if (age < ENTRY_MIN_AGE_S || age > bar.maxAge) return -1;
  if (c.creatorSellSol > 0.01) return -1; // creator already dumping
  if (c.creatorBuySol > MAX_CREATOR_BUY_SOL) return -1;
  if (c.buyers.size < bar.minBuyers) return -1;
  const total = c.buySol + c.sellSol;
  if (total <= 0 || c.buySol / total < bar.minBuyShare) return -1;
  const recent = recentFlow(c, 120);
  if (recent.net < bar.minRecentNet || recent.buyShare < MIN_RECENT_BUY_SHARE) return -1;
  if (c.firstPrice <= 0 || c.price / c.firstPrice > MAX_PRICE_MULTIPLE) return -1;
  const mom = momentum(c);
  if (mom < MIN_MOMENTUM) return -1;
  if (c.price < c.peakPrice * 0.82) return -1; // already rolling over
  // One wallet supplying most of the buy flow is a bundled launch whose
  // exit will be the whole move, so breadth beyond headcount is rewarded
  // in the ranking rather than demanded outright.
  let whaleSol = 0;
  for (const sol of c.buyerSol.values()) if (sol > whaleSol) whaleSol = sol;
  const whaleShare = c.buySol > 0 ? whaleSol / c.buySol : 0;
  // Rank: flow strength, breadth of buyers, momentum, freshness.
  return (
    recent.net * 2 +
    c.buyers.size * 0.35 +
    (mom - 1) * 6 +
    (c.buySol / total) * 3 -
    whaleShare * 2 -
    age / 300
  );
}

function decideExits(state: BotState, orders: OrderInput[]): void {
  for (const [mint, holding] of state.positions) {
    if (exitPending.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const trade = openTrades.get(mint);
    const costSol = Number(holding.cost_lamports) / SOL;
    if (costSol <= 0) continue;
    const ratio = realizableValueSol(state, mint) / costSol;
    if (trade !== undefined && ratio > trade.peakValueRatio) trade.peakValueRatio = ratio;
    const heldFor = trade === undefined ? 0 : now - trade.boughtAt;
    const c = coins.get(mint);
    const reversal = c === undefined ? 0 : recentFlow(c, 120).net;

    let sell = false;
    if (ratio >= TAKE_PROFIT) sell = true;
    else if (ratio <= STOP_LOSS) sell = true;
    else if (
      trade !== undefined &&
      trade.peakValueRatio >= TRAIL_ARM &&
      ratio <= trade.peakValueRatio * TRAIL_KEEP
    )
      sell = true;
    else if (reversal <= REVERSAL_NET_SOL && ratio < 1.25) sell = true;
    else if (heldFor >= HARD_TIME_STOP_S) sell = true;
    else if (heldFor >= SOFT_TIME_STOP_S && ratio < 1.18) sell = true;

    if (sell && orders.length < state.hello.caps.max_orders_per_batch) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      exitPending.add(mint);
    }
  }
}

function decideEntries(state: BotState, batch: Batch, orders: OrderInput[], bar: EntryBar): void {
  const elapsed = windowStart >= 0 ? now - windowStart : 0;
  const guardrailMet = everBought.size >= GUARDRAIL_COINS;
  if (bar.stakeCeiling <= 0) return;
  if (elapsed > WINDOW_SECONDS * 0.94 && guardrailMet) return; // no late buys
  let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
  if (slots <= 0) return;
  const txSol = Number(state.txFeeLamports()) / SOL;
  let freeSol = Number(state.freeCashLamports()) / SOL;
  // Orders already queued this batch (exits) also pay the tx fee.
  freeSol -= orders.length * txSol;

  const candidates: Array<{ mint: string; score: number }> = [];
  const seenThisBatch = new Set<string>();
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent' || seenThisBatch.has(e.mint)) continue;
    seenThisBatch.add(e.mint);
    if (everBought.has(e.mint) || state.positions.has(e.mint)) continue;
    const curve = state.curves.get(e.mint);
    if (curve === undefined || curve.complete) continue;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    if (realSol < MIN_REAL_RESERVE_SOL || realSol > MAX_REAL_RESERVE_SOL) continue;
    const score = entryScore(e.mint, bar);
    if (score >= 0) candidates.push({ mint: e.mint, score });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  for (const { mint } of candidates) {
    if (slots <= 0) break;
    if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    const stake = Math.min(capSol * 0.98, bar.stakeCeiling, freeSol - txSol);
    if (stake < MIN_STAKE_SOL) continue;
    const lamports = BigInt(Math.floor(stake * SOL));
    if (lamports <= 0n) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: lamports,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    everBought.add(mint);
    openTrades.set(mint, { boughtAt: now, peakValueRatio: 1, stakeSol: stake });
    freeSol -= stake + txSol;
    slots -= 1;
  }
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  // Fold this slot's events into the flow statistics first: the orders we
  // return are decided on everything the batch delivered, nothing later.
  for (const e of batch.events) {
    const ts = Number(e.timestamp);
    if (windowStart < 0) windowStart = ts;
    if (ts > now) now = ts;
    const c = coinFor(e.mint);
    if (e.event === 'CreateEvent') {
      c.createdAt = ts;
      c.creator = e.creator;
      c.firstPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      c.price = c.firstPrice;
      c.peakPrice = c.firstPrice;
    } else if (e.event === 'TradeEvent') {
      const sol = Number(BigInt(e.sol_amount)) / SOL;
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      c.trades += 1;
      c.lastTradeAt = ts;
      if (p > 0) {
        c.price = p;
        if (p > c.peakPrice) c.peakPrice = p;
        if (c.firstPrice <= 0) c.firstPrice = p;
        c.prices.push([ts, p]);
      }
      if (e.is_buy) {
        c.buySol += sol;
        c.buyers.add(e.user);
        c.buyerSol.set(e.user, (c.buyerSol.get(e.user) ?? 0) + sol);
        c.flow.push([ts, sol]);
        if (e.user === c.creator) c.creatorBuySol += sol;
      } else {
        c.sellSol += sol;
        c.flow.push([ts, -sol]);
        if (e.user === c.creator) c.creatorSellSol += sol;
      }
      prune(c);
    }
  }
  // Fills clear the exit-pending flag; a rejected sell may be retried.
  for (const f of batch.fills) {
    if (f.side === 'sell') {
      exitPending.delete(f.mint);
      if (f.status === 'filled') openTrades.delete(f.mint);
    }
    if (f.side === 'buy' && f.status !== 'filled') {
      // The coin never entered the book; allow a later re-evaluation only
      // if it was never actually held.
      if (!state.positions.has(f.mint)) {
        everBought.delete(f.mint);
        openTrades.delete(f.mint);
      }
    }
  }

  const equity = equitySol(state);
  if (equity > peakEquitySol) peakEquitySol = equity;
  const orders: OrderInput[] = [];
  decideExits(state, orders);
  decideEntries(state, batch, orders, entryBar(equity));
  return orders;
}

await runBot({ onBatch });
