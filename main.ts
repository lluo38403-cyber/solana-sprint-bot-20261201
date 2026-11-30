// Sprint: 6-hour Solana memecoin paper-trading bot.
//
// Strategy: two-tier sniper with staged exits.
//
// Every curve keeps a short tape of its recent trades (90 slots). Tier A
// ("proven runner") only buys coins that already ran at least +150% from their
// creation price: those rare runners are the ones that can still double, and a
// tiny 0.03 SOL stake keeps the many losers cheap. Tier B ("early momentum")
// buys fresh crowd momentum (net SOL flowing in, several distinct buyers, no
// single wallet dominating, price rising and near its window high, inflow
// accelerating) with a small 0.05 SOL stake and quick exits; it keeps the coin
// count up and catches mid-size runners. One buy per curve, never averaging
// down, never re-entering the same curve.
//
// Tier A exits: take all at +150%, or a trailing stop that arms at +30% and
// trails 20% off the peak; cut at -20%; never hold past 1500 slots. Tier B
// exits: sell half at +25%, the rest at +80% or a trailing stop that arms at
// +20% and trails 12%; cut at -10%; never hold past 1200 slots. A fade exit
// dumps a flat tier B position when the crowd turns seller. A small probe
// fallback keeps the 20-coin guardrail safe late in the window.
//
// Deterministic by construction: no clock, no Math.random, no environment reads. All
// decisions come from the batch stream, and iteration is over insertion-ordered maps.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- parameters
//
// Two tiers. Tier A ("proven runner") only buys coins that already ran a long
// way from their creation price: those rare runners are the ones that can still
// double, and a tiny stake keeps the many losers cheap. Tier B ("early
// momentum") buys fresh crowd momentum with a small stake and quick exits; it
// keeps the coin count up and catches mid-size runners.

/** Slots of tape kept per curve (about 36 seconds of Solana slots). */
const WINDOW_SLOTS = 90;
/** Slots a curve must live before tier B can buy it. */
const MIN_AGE_SLOTS = 30;
/** Tier A: rise from creation price, in percent, needed to enter. */
const TIER_A_MIN_RISE_PCT = 150;
/** Tier A: oldest age (slots since create) at which a first buy may be decided. */
const TIER_A_MAX_AGE_SLOTS = 1200;
/** Tier A: trades seen and minimum buy share of window volume, in percent. */
const TIER_A_MIN_TRADES = 8;
const TIER_A_MIN_BUY_SHARE_PCT = 60;
/** Tier A: real SOL reserves at entry, in lamports. */
const TIER_A_MIN_REAL_SOL = 3_000_000_000n;
/** Tier A stake, in lamports. */
const TIER_A_STAKE_LAMPORTS = 30_000_000n;
/** Tier A exits: take all at +150%, trailing stop arms at +30% and trails 20%. */
const TIER_A_TAKE_ALL_PCT = 250;
const TIER_A_TRAIL_ARM_PCT = 130;
const TIER_A_TRAIL_DROP_PCT = 80;
/** Tier A: cut the whole position at -20% of cost; never hold past this long. */
const TIER_A_STOP_LOSS_PCT = 80;
const TIER_A_MAX_HOLD_SLOTS = 1500;
/** Tier B: net SOL (buys minus sells) over the window needed to enter. */
const MIN_NET_SOL = 2_000_000_000n;
/** Tier B: buy trades and distinct buying wallets in the window needed. */
const MIN_BUYS = 4;
const MIN_BUYERS = 5;
/** Tier B: largest single buyer's share of window buy SOL, in percent. */
const MAX_BUYER_SHARE_PCT = 45;
/** Tier B: price rise over the window, in percent: enter between +10% and +150%. */
const MIN_PRICE_UP_PCT = 10;
const MAX_PRICE_UP_PCT = 150;
/** Tier B: price now must be at least this percent of the window high. */
const NEAR_HIGH_PCT = 90;
/** Tier B: real SOL reserves at entry, in lamports. */
const MIN_REAL_SOL = 1_000_000_000n;
const MAX_REAL_SOL = 60_000_000_000n;
/** Tier B stake, in lamports. */
const TIER_B_STAKE_LAMPORTS = 50_000_000n;
/** Smallest buy worth sending. */
const MIN_BUY_LAMPORTS = 10_000_000n;
/** Cash kept back for exit fees. */
const CASH_BUFFER_LAMPORTS = 20_000_000n;
/** Slippage caps, in basis points. */
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 2000;
/** Tier B exits: take half at +25%, the rest at +80%; trailing stop arms at +20%, trails 12%. */
const TIER_B_TAKE_HALF_PCT = 125;
const TIER_B_TAKE_ALL_PCT = 180;
const TIER_B_TRAIL_ARM_PCT = 120;
const TIER_B_TRAIL_DROP_PCT = 88;
/** Tier B: cut the whole position at -10% of cost; never hold past this long. */
const TIER_B_STOP_LOSS_PCT = 90;
const TIER_B_MAX_HOLD_SLOTS = 1200;
/** Fade window (slots) and the net outflow that dumps a flat tier B position. */
const FADE_WINDOW_SLOTS = 60;
const FADE_NET_SOL = -1_500_000_000n;
/** Fade exit only while the position is below +10%. */
const FADE_MAX_VALUE_PCT = 110;
/** Guardrail probe: after this many slots, if fewer than 20 coins traded, probe. */
const PROBE_AFTER_SLOTS = 27000;
const PROBE_BUY_LAMPORTS = 20_000_000n;
const MAX_PROBES = 12;
/** A probe candidate needs at least this much real SOL. */
const PROBE_MIN_REAL_SOL = 5_000_000_000n;

// ---------------------------------------------------------------- per-curve tape

interface TapeTrade {
  slot: number;
  /** Post-trade virtual reserves, for price math. */
  vq: bigint;
  vt: bigint;
  buy: bigint;
  sell: bigint;
  buyer: string;
}

interface MintTape {
  createdSlot: number;
  /** Creation price (virtual reserves at the CreateEvent); 0 when unseen. */
  createVq: bigint;
  createVt: bigint;
  /** Price at the first trade seen, used as the base when creation was missed. */
  firstVq: bigint;
  firstVt: bigint;
  trades: TapeTrade[];
  lastSlot: number;
  complete: boolean;
  /** Latest real SOL reserves seen, for probe picking. */
  realSol: bigint;
}

interface MyBuy {
  entrySlot: number;
  probe: boolean;
  tier: 'A' | 'B' | 'P';
}

interface OpenPosition {
  entrySlot: number;
  probe: boolean;
  tier: 'A' | 'B' | 'P';
  peakValue: bigint;
  stage: 0 | 1;
  armed: boolean;
}

/** Price of a (virtual quote, virtual token) pair, compared without floats. */
function priceGe(aVq: bigint, aVt: bigint, bVq: bigint, bVt: bigint, num: number, den: number): boolean {
  // a >= b * num / den  <=>  aVq * bVt * den >= bVq * aVt * num
  return aVq * bVt * BigInt(den) >= bVq * aVt * BigInt(num);
}

function priceLe(aVq: bigint, aVt: bigint, bVq: bigint, bVt: bigint, num: number, den: number): boolean {
  // a <= b * num / den
  return aVq * bVt * BigInt(den) <= bVq * aVt * BigInt(num);
}

/** Mark value of tokenAmount at the curve's current reserves, in lamports. */
function markValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (vt === 0n || tokens === 0n) return 0n;
  return (tokens * vq) / vt;
}

// ---------------------------------------------------------------- the bot

const tapes = new Map<Pubkey, MintTape>();
const myBuys = new Map<Pubkey, MyBuy>();
const open = new Map<Pubkey, OpenPosition>();
const tradedCoins = new Set<Pubkey>();
let firstSlot = -1;
let probesSent = 0;

function tapeFor(mint: Pubkey, slot: number): MintTape {
  let tape = tapes.get(mint);
  if (tape === undefined) {
    tape = { createdSlot: -1, createVq: 0n, createVt: 0n, firstVq: 0n, firstVt: 0n, trades: [], lastSlot: slot, complete: false, realSol: 0n };
    tapes.set(mint, tape);
  }
  return tape;
}

function pruneTape(tape: MintTape, slot: number): void {
  const cutoff = slot - WINDOW_SLOTS;
  while (tape.trades.length > 0 && tape.trades[0].slot <= cutoff) tape.trades.shift();
}

function windowStats(tape: MintTape, slot: number): {
  buys: number;
  buySol: bigint;
  netSol: bigint;
  /** Buy share of window volume (buy SOL / (buy + sell SOL)), in percent. */
  buySharePct: number;
  /** Net SOL in the newer half of the window (acceleration check). */
  halfNetNew: bigint;
  /** Net SOL in the older half of the window. */
  halfNetOld: bigint;
  buyers: number;
  maxBuyerSharePct: number;
  startVq: bigint;
  startVt: bigint;
  highVq: bigint;
  highVt: bigint;
} | null {
  pruneTape(tape, slot);
  const trades = tape.trades;
  if (trades.length === 0) return null;
  const mid = slot - WINDOW_SLOTS / 2;
  let buys = 0;
  let buySol = 0n;
  let sellSol = 0n;
  let halfNetNew = 0n;
  let halfNetOld = 0n;
  const buyerSol = new Map<string, bigint>();
  let highVq = trades[0].vq;
  let highVt = trades[0].vt;
  for (const t of trades) {
    const net = t.buy - t.sell;
    if (t.slot > mid) halfNetNew += net;
    else halfNetOld += net;
    if (t.buy > 0n) {
      buys += 1;
      buySol += t.buy;
      buyerSol.set(t.buyer, (buyerSol.get(t.buyer) ?? 0n) + t.buy);
    } else {
      sellSol += t.sell;
    }
    if (priceGe(t.vq, t.vt, highVq, highVt, 1, 1)) {
      highVq = t.vq;
      highVt = t.vt;
    }
  }
  let maxBuyer = 0n;
  for (const v of buyerSol.values()) if (v > maxBuyer) maxBuyer = v;
  const sharePct = buySol === 0n ? 100 : Number((maxBuyer * 100n) / buySol);
  const volume = buySol + sellSol;
  const buySharePct = volume === 0n ? 0 : Number((buySol * 100n) / volume);
  return {
    buys,
    buySol,
    netSol: buySol - sellSol,
    buySharePct,
    halfNetNew,
    halfNetOld,
    buyers: buyerSol.size,
    maxBuyerSharePct: sharePct,
    startVq: trades[0].vq,
    startVt: trades[0].vt,
    highVq,
    highVt,
  };
}

function fadeNetSol(tape: MintTape, slot: number): bigint {
  const cutoff = slot - FADE_WINDOW_SLOTS;
  let net = 0n;
  for (const t of tape.trades) {
    if (t.slot <= cutoff) continue;
    net += t.buy - t.sell;
  }
  return net;
}

async function onBatch(state: BotState, batch: Batch): Promise<OrderInput[]> {
  if (firstSlot < 0) firstSlot = batch.slot;
  const orders: OrderInput[] = [];
  const touched = new Set<Pubkey>();

  // Fold this batch's events into the tapes.
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const tape = tapeFor(e.mint, batch.slot);
      tape.createdSlot = e.slot;
      tape.createVq = BigInt(e.virtual_quote_reserves);
      tape.createVt = BigInt(e.virtual_token_reserves);
      tape.lastSlot = batch.slot;
    } else if (e.event === 'TradeEvent') {
      const tape = tapeFor(e.mint, batch.slot);
      if (tape.firstVq === 0n) {
        tape.firstVq = BigInt(e.virtual_quote_reserves);
        tape.firstVt = BigInt(e.virtual_token_reserves);
      }
      tape.trades.push({
        slot: batch.slot,
        vq: BigInt(e.virtual_quote_reserves),
        vt: BigInt(e.virtual_token_reserves),
        buy: e.is_buy ? BigInt(e.sol_amount) : 0n,
        sell: e.is_buy ? 0n : BigInt(e.sol_amount),
        buyer: e.user,
      });
      tape.realSol = BigInt(e.real_quote_reserves);
      tape.lastSlot = batch.slot;
      touched.add(e.mint);
    } else {
      const tape = tapeFor(e.mint, batch.slot);
      tape.complete = true;
      tape.lastSlot = batch.slot;
    }
  }

  // Forget failed or rejected buys so the mint can be considered again.
  for (const f of batch.fills) {
    if (f.side === 'buy' && f.status !== 'filled') myBuys.delete(f.mint);
  }

  // Sync open positions with the account: create records for new fills, drop closed ones.
  for (const [mint, holding] of state.positions) {
    if (!open.has(mint)) {
      const buy = myBuys.get(mint);
      open.set(mint, {
        entrySlot: buy !== undefined ? buy.entrySlot : batch.slot,
        probe: buy !== undefined ? buy.probe : false,
        tier: buy !== undefined ? buy.tier : 'B',
        peakValue: holding.cost_lamports,
        stage: 0,
        armed: false,
      });
    }
  }
  for (const mint of [...open.keys()]) {
    if (!state.positions.has(mint)) {
      open.delete(mint);
      myBuys.delete(mint);
    }
  }

  const pendingSell = new Set<Pubkey>();
  const pendingBuy = new Set<Pubkey>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    else pendingBuy.add(p.order.mint);
  }

  // Exits first: staged profit taking, trailing stop, stop loss, time and fade exits.
  // Each tier carries its own numbers: tier A rides runners far with a wide stop,
  // tier B banks early and cuts fast.
  for (const [mint, holding] of state.positions) {
    if (pendingSell.has(mint)) continue;
    const pos = open.get(mint);
    if (pos === undefined) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const value = markValue(holding.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (value > pos.peakValue) pos.peakValue = value;
    const cost = holding.cost_lamports;
    const takeHalfPct = pos.tier === 'A' ? 0 : TIER_B_TAKE_HALF_PCT;
    const takeAllPct = pos.tier === 'A' ? TIER_A_TAKE_ALL_PCT : TIER_B_TAKE_ALL_PCT;
    const trailArmPct = pos.tier === 'A' ? TIER_A_TRAIL_ARM_PCT : TIER_B_TRAIL_ARM_PCT;
    const trailDropPct = pos.tier === 'A' ? TIER_A_TRAIL_DROP_PCT : TIER_B_TRAIL_DROP_PCT;
    const stopLossPct = pos.tier === 'A' ? TIER_A_STOP_LOSS_PCT : TIER_B_STOP_LOSS_PCT;
    const maxHold = pos.tier === 'A' ? TIER_A_MAX_HOLD_SLOTS : TIER_B_MAX_HOLD_SLOTS;
    const sellAll = (): OrderInput => ({
      side: 'sell',
      mint,
      token_amount: holding.token_amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    if (pos.probe) {
      orders.push(sellAll());
      console.error(`probe exit ${mint.slice(0, 8)} value=${value}`);
      continue;
    }
    if (takeHalfPct > 0 && pos.stage === 0 && value * 100n >= cost * BigInt(takeHalfPct)) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount / 2n,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pos.stage = 1;
      console.error(`take half ${mint.slice(0, 8)} value=${value} cost=${cost}`);
      continue;
    }
    if (value * 100n >= cost * BigInt(takeAllPct)) {
      orders.push(sellAll());
      console.error(`take all ${mint.slice(0, 8)} value=${value} cost=${cost}`);
      continue;
    }
    if (value * 100n >= cost * BigInt(trailArmPct)) pos.armed = true;
    if (pos.armed && value * 100n <= pos.peakValue * BigInt(trailDropPct)) {
      orders.push(sellAll());
      console.error(`trailing stop ${mint.slice(0, 8)} value=${value} peak=${pos.peakValue}`);
      continue;
    }
    if (value * 100n <= cost * BigInt(stopLossPct)) {
      orders.push(sellAll());
      console.error(`stop loss ${mint.slice(0, 8)} value=${value} cost=${cost}`);
      continue;
    }
    if (batch.slot - pos.entrySlot >= maxHold) {
      orders.push(sellAll());
      console.error(`time exit ${mint.slice(0, 8)} held=${batch.slot - pos.entrySlot}`);
      continue;
    }
    if (pos.tier === 'B') {
      const tape = tapes.get(mint);
      if (tape !== undefined && value * 100n < cost * BigInt(FADE_MAX_VALUE_PCT)) {
        if (fadeNetSol(tape, batch.slot) <= FADE_NET_SOL) {
          orders.push(sellAll());
          console.error(`fade exit ${mint.slice(0, 8)} value=${value} cost=${cost}`);
        }
      }
    }
  }

  // Entries: only mints that traded in this batch, so the scan stays cheap.
  // Tier A first (proven runners), then tier B (fresh momentum).
  const freeCash = state.freeCashLamports();
  if (state.committedPositionCount() < state.hello.caps.max_open_positions && freeCash > CASH_BUFFER_LAMPORTS + MIN_BUY_LAMPORTS) {
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
      if (myBuys.has(mint) || tradedCoins.has(mint)) continue;
      const tape = tapes.get(mint);
      const curve = state.curves.get(mint);
      if (tape === undefined || curve === undefined || curve.complete) continue;
      const stats = windowStats(tape, batch.slot);
      if (stats === null) continue;
      const last = tape.trades[tape.trades.length - 1];
      let tier: 'A' | 'B' | null = null;
      let stake = 0n;
      // Tier A: a proven runner, up a long way from its creation price, still
      // young, with most of its volume on the buy side.
      const baseVq = tape.createVq !== 0n ? tape.createVq : tape.firstVq;
      const baseVt = tape.createVt !== 0n ? tape.createVt : tape.firstVt;
      const ageSlots = tape.createdSlot >= 0 ? batch.slot - tape.createdSlot : batch.slot - tape.trades[0].slot;
      if (
        baseVq !== 0n &&
        ageSlots <= TIER_A_MAX_AGE_SLOTS &&
        tape.trades.length >= TIER_A_MIN_TRADES &&
        stats.buySharePct >= TIER_A_MIN_BUY_SHARE_PCT &&
        curve.real_quote_reserves >= TIER_A_MIN_REAL_SOL &&
        priceGe(last.vq, last.vt, baseVq, baseVt, 100 + TIER_A_MIN_RISE_PCT, 100)
      ) {
        tier = 'A';
        stake = TIER_A_STAKE_LAMPORTS;
      } else if (
        tape.createdSlot >= 0 &&
        batch.slot - tape.createdSlot >= MIN_AGE_SLOTS &&
        curve.real_quote_reserves >= MIN_REAL_SOL &&
        curve.real_quote_reserves <= MAX_REAL_SOL &&
        stats.netSol >= MIN_NET_SOL &&
        stats.buys >= MIN_BUYS &&
        stats.buyers >= MIN_BUYERS &&
        stats.maxBuyerSharePct <= MAX_BUYER_SHARE_PCT &&
        stats.halfNetNew >= stats.halfNetOld &&
        last.buy > 0n &&
        priceGe(last.vq, last.vt, stats.startVq, stats.startVt, 100 + MIN_PRICE_UP_PCT, 100) &&
        priceLe(last.vq, last.vt, stats.startVq, stats.startVt, 100 + MAX_PRICE_UP_PCT, 100) &&
        priceGe(last.vq, last.vt, stats.highVq, stats.highVt, NEAR_HIGH_PCT, 100)
      ) {
        tier = 'B';
        stake = TIER_B_STAKE_LAMPORTS;
      }
      if (tier === null) continue;
      let size = stake;
      const cap = state.maxBuyLamports(mint);
      if (size > cap) size = cap;
      const afford = state.freeCashLamports() - CASH_BUFFER_LAMPORTS;
      if (size > afford) size = afford;
      if (size < MIN_BUY_LAMPORTS) continue;
      orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
      myBuys.set(mint, { entrySlot: batch.slot, probe: false, tier });
      tradedCoins.add(mint);
      console.error(`buy ${tier} ${mint.slice(0, 8)} size=${size} net=${stats.netSol} buyers=${stats.buyers}`);
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
    }
  }

  // Guardrail probe: late in the window, if fewer than 20 coins traded, buy a tiny
  // round trip on the most liquid fresh curve and dump it on the next batch.
  if (
    tradedCoins.size < 20 &&
    batch.slot - firstSlot > PROBE_AFTER_SLOTS &&
    probesSent < MAX_PROBES &&
    state.committedPositionCount() < state.hello.caps.max_open_positions &&
    state.freeCashLamports() > CASH_BUFFER_LAMPORTS + PROBE_BUY_LAMPORTS
  ) {
    let bestMint: Pubkey | null = null;
    let bestSol = 0n;
    for (const [mint, tape] of tapes) {
      if (tape.complete || tape.realSol < PROBE_MIN_REAL_SOL) continue;
      if (state.positions.has(mint) || pendingBuy.has(mint) || myBuys.has(mint) || tradedCoins.has(mint)) continue;
      if (batch.slot - tape.lastSlot > 600) continue;
      if (tape.realSol > bestSol) {
        bestSol = tape.realSol;
        bestMint = mint;
      }
    }
    if (bestMint !== null) {
      const cap = state.maxBuyLamports(bestMint);
      let size = PROBE_BUY_LAMPORTS;
      if (size > cap) size = cap;
      if (size >= 10_000_000n) {
        orders.push({ side: 'buy', mint: bestMint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
        myBuys.set(bestMint, { entrySlot: batch.slot, probe: true, tier: 'P' });
        tradedCoins.add(bestMint);
        probesSent += 1;
        console.error(`probe buy ${bestMint.slice(0, 8)} size=${size}`);
      }
    }
  }

  return orders;
}

await runBot({ onBatch });
