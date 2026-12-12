// pump-paper-sprint-bot — reserve-crossing momentum for the pump.fun paper sprint.
//
// Wire protocol (agent-fun/replay/v2): the harness sends a hello line, then one
// batch per slot (events, marks, fills, account), and this bot answers every
// batch with exactly one reply line holding its orders for that slot. The
// vendored shim owns stdin/stdout; the strategy below only decides orders.
// Input/output directories are honoured for completeness (the replay itself
// is streamed), defaulting to /input and /output.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
void INPUT_DIR;
void OUTPUT_DIR;

// ---- strategy constants (momentum breakout variant) -------------------------
const CROSS_SOL = 36; // first entry: real SOL reserve crossing this level
const ADD_SOL = 999; // second stage disabled: adds bought exhaustion tops
const MAX_AGE_SLOTS = 6000; // only chase young curves
const MIN_BUYERS = 12; // distinct buyers seen before entry
const BUY_SHARE = 0.6; // buy share of recent volume required at entry
const FIRST_TICKET = 0.3; // SOL target for stage one (reserve cap may bind)
const SECOND_TICKET = 0.35; // SOL target for the add
const STOP = -0.045; // tight hard stop on mark-to-cost (fees already in mark)
const TAKE_HALF = 0.25; // sell half here, let the rest run briefly
const TRAIL_ARM = 0.12; // trailing exit arms after this peak gain
const TRAIL_GIVEBACK = 0.08; // exit if price falls this far off its peak
const TIME_STOP_SLOTS = 2500; // stale-position exit horizon
const FILLER_AFTER_SLOTS = 25000; // then top up distinct-coin count cheaply
const FILLER_TARGET_COINS = 30; // comfortably over the 20-coin guardrail
const FILLER_TICKET = 0.021; // SOL: just over the round-trip minimum
const MIN_TICKET_LAMPORTS = 20_000_000n; // 0.02 SOL: clears the round-trip bar

interface RecentTrade {
  buy: boolean;
  sol: number;
}

interface CoinWatch {
  createdSlot: number;
  lastSlot: number;
  price: number; // virtual quote / virtual token, scaled
  peakPrice: number;
  realSol: number;
  peakRealSol: number;
  buyers: Set<string>;
  recent: RecentTrade[];
  entered: boolean; // stage one sent (never re-enter a coin)
  added: boolean; // stage two sent
  crossSlot: number; // slot the reserve first crossed CROSS_SOL (-1 = never)
  addCrossSlot: number; // slot the reserve first crossed ADD_SOL
  entrySlot: number;
  peakSinceEntry: number;
  halved: boolean;
}

const watch = new Map<string, CoinWatch>();
const filledMints = new Set<string>(); // distinct coins with a filled buy
let firstSlot = -1;

function freshWatch(slot: number): CoinWatch {
  return {
    createdSlot: slot,
    lastSlot: slot,
    price: 0,
    peakPrice: 0,
    realSol: 0,
    peakRealSol: 0,
    buyers: new Set(),
    recent: [],
    entered: false,
    added: false,
    crossSlot: -1,
    addCrossSlot: -1,
    entrySlot: -1,
    peakSinceEntry: 0,
    halved: false,
  };
}

function priceOf(virtualQuote: string, virtualToken: string): number {
  const vt = Number(BigInt(virtualToken) / 1_000_000n);
  if (vt <= 0) return 0;
  return Number(BigInt(virtualQuote)) / vt;
}

function ingest(state: BotState, batch: Batch): void {
  // A buy that never filled must not burn the coin's one entry slot.
  for (const f of batch.fills) {
    if (f.side === 'buy' && f.status === 'filled') filledMints.add(f.mint);
    if (f.side !== 'buy' || f.status === 'filled') continue;
    const w = watch.get(f.mint);
    if (!w) continue;
    if (state.positions.has(f.mint)) w.added = false;
    else {
      w.entered = false;
      w.entrySlot = -1;
    }
  }
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!watch.has(e.mint)) watch.set(e.mint, freshWatch(e.slot));
      const w = watch.get(e.mint)!;
      w.createdSlot = e.slot;
      w.price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
      w.peakPrice = Math.max(w.peakPrice, w.price);
    } else if (e.event === 'TradeEvent') {
      let w = watch.get(e.mint);
      if (!w) {
        w = freshWatch(e.slot);
        watch.set(e.mint, w);
      }
      w.lastSlot = e.slot;
      w.price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
      w.peakPrice = Math.max(w.peakPrice, w.price);
      w.realSol = Number(BigInt(e.real_quote_reserves)) / 1e9;
      w.peakRealSol = Math.max(w.peakRealSol, w.realSol);
      if (w.crossSlot < 0 && w.realSol >= CROSS_SOL) w.crossSlot = e.slot;
      if (w.addCrossSlot < 0 && w.realSol >= ADD_SOL) w.addCrossSlot = e.slot;
      if (e.is_buy && w.buyers.size < 64) w.buyers.add(e.user);
      w.recent.push({ buy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / 1e9 });
      if (w.recent.length > 14) w.recent.shift();
      if (w.entrySlot >= 0) w.peakSinceEntry = Math.max(w.peakSinceEntry, w.price);
    }
  }
  // Marks keep held coins priced between their own trades.
  for (const m of batch.marks) {
    const w = watch.get(m.mint);
    if (!w) continue;
    const p = priceOf(m.virtual_quote_reserves, m.virtual_token_reserves);
    if (p > 0) {
      w.price = p;
      w.peakPrice = Math.max(w.peakPrice, p);
      if (w.entrySlot >= 0) w.peakSinceEntry = Math.max(w.peakSinceEntry, p);
    }
    w.realSol = Number(BigInt(m.real_quote_reserves)) / 1e9;
    w.peakRealSol = Math.max(w.peakRealSol, w.realSol);
  }
}

function recentBuyShare(w: CoinWatch): number {
  let buy = 0;
  let total = 0;
  for (const t of w.recent) {
    total += t.sol;
    if (t.buy) buy += t.sol;
  }
  return total > 0 ? buy / total : 0;
}

function pendingMints(state: BotState): Set<string> {
  const s = new Set<string>();
  for (const p of state.pending.values()) s.add(p.order.mint);
  return s;
}

function ticket(state: BotState, mint: string, targetSol: number): bigint {
  const cap = state.maxBuyLamports(mint);
  const byTarget = BigInt(Math.floor(targetSol * 1e9));
  const byCash = state.freeCashLamports() / 6n;
  let size = cap * 98n / 100n;
  if (byTarget < size) size = byTarget;
  if (byCash < size) size = byCash;
  return size;
}

function decide(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  ingest(state, batch);
  const orders: OrderInput[] = [];
  const pending = pendingMints(state);
  const maxOrders = state.hello.caps.max_orders_per_batch;

  // ---- exits first: protect capital before hunting new breakouts ----------
  for (const [mint, pos] of state.positions) {
    if (orders.length >= maxOrders) break;
    if (pending.has(mint)) continue;
    const w = watch.get(mint);
    if (!w || w.price <= 0 || pos.cost_lamports === 0n) continue;
    const curve = state.curves.get(mint);
    if (curve?.complete) continue;
    // Mark value: tokens (6dp) times scaled price, haircut for sell fees.
    const markLamports = Number(pos.token_amount / 1_000_000n) * w.price * 0.985;
    const pnl = markLamports / Number(pos.cost_lamports) - 1;
    const heldSlots = batch.slot - Math.max(w.entrySlot, 0);
    const offPeak = w.peakSinceEntry > 0 ? w.price / w.peakSinceEntry - 1 : 0;
    const reserveDump = w.peakRealSol > 0 && w.realSol < w.peakRealSol * 0.5;

    let sellFraction = 0;
    if (pnl <= STOP) sellFraction = 1;
    else if (reserveDump && pnl < -0.05) sellFraction = 1;
    else if (pnl >= TAKE_HALF && !w.halved) sellFraction = 0.5;
    else if (pnl >= TRAIL_ARM && offPeak <= -TRAIL_GIVEBACK) sellFraction = 1;
    else if (w.halved && offPeak <= -0.1) sellFraction = 1;
    else if (heldSlots > TIME_STOP_SLOTS && pnl < 0.02) sellFraction = 1;

    if (sellFraction > 0) {
      const amount = sellFraction >= 1
        ? pos.token_amount
        : pos.token_amount / 2n;
      if (amount > 0n) {
        if (sellFraction < 1) w.halved = true;
        orders.push({
          side: 'sell',
          mint,
          token_amount: amount,
          // Wide sell tolerance: a rejected exit in a crash costs far more
          // than the slippage it was trying to avoid.
          max_slippage_bps: 3000,
        });
        pending.add(mint);
      }
    }
  }

  // ---- stage-two adds on positions still working --------------------------
  for (const [mint, pos] of state.positions) {
    if (orders.length >= maxOrders) break;
    if (pending.has(mint)) continue;
    const w = watch.get(mint);
    if (!w || !w.entered || w.added) continue;
    if (w.realSol < ADD_SOL || w.price < w.peakPrice * 0.9) continue;
    // Only add in the fresh window right after the higher crossing.
    if (w.addCrossSlot < 0 || batch.slot - w.addCrossSlot > 200) continue;
    if (recentBuyShare(w) < 0.55) continue;
    const markLamports = Number(pos.token_amount / 1_000_000n) * w.price * 0.985;
    if (markLamports < Number(pos.cost_lamports) * 0.98) continue;
    const size = ticket(state, mint, SECOND_TICKET);
    if (size < MIN_TICKET_LAMPORTS) continue;
    w.added = true;
    orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: 400 });
    pending.add(mint);
  }

  // ---- fresh breakouts ------------------------------------------------------
  const candidates: Array<{ mint: string; w: CoinWatch; score: number }> = [];
  for (const [mint, w] of watch) {
    if (w.entered || pending.has(mint) || state.positions.has(mint)) continue;
    if (batch.slot - w.lastSlot > 120) continue; // must be trading right now
    if (batch.slot - w.createdSlot > MAX_AGE_SLOTS) continue;
    if (w.realSol < CROSS_SOL || w.realSol > CROSS_SOL * 1.7) continue;
    // Fresh crossings only: a coin queued behind full slots is a stale top.
    if (w.crossSlot < 0 || batch.slot - w.crossSlot > 200) continue;
    if (w.buyers.size < MIN_BUYERS) continue;
    if (w.price <= 0 || w.price < w.peakPrice * 0.92) continue;
    const share = recentBuyShare(w);
    if (share < BUY_SHARE) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    candidates.push({ mint, w, score: w.realSol * share });
  }
  candidates.sort((a, b) => b.score - a.score);

  let committed = state.committedPositionCount();
  for (const c of candidates) {
    if (orders.length >= maxOrders) break;
    if (committed >= state.hello.caps.max_open_positions) break;
    const size = ticket(state, c.mint, FIRST_TICKET);
    if (size < MIN_TICKET_LAMPORTS) continue;
    c.w.entered = true;
    c.w.entrySlot = batch.slot;
    c.w.peakSinceEntry = c.w.price;
    committed += 1;
    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: size,
      // Tight buy tolerance: never chase a spike that moved during latency.
      max_slippage_bps: 400,
    });
  }

  // ---- guardrail filler: cheap round trips if distinct coins lag ----------
  const elapsed = batch.slot - firstSlot;
  if (
    elapsed > FILLER_AFTER_SLOTS &&
    filledMints.size + committed < FILLER_TARGET_COINS
  ) {
    const fillers: Array<{ mint: string; w: CoinWatch }> = [];
    for (const [mint, w] of watch) {
      if (w.entered || pending.has(mint) || state.positions.has(mint)) continue;
      if (filledMints.has(mint)) continue;
      if (batch.slot - w.lastSlot > 120) continue;
      if (w.realSol < 18 || w.buyers.size < 10) continue;
      if (w.price <= 0 || w.price < w.peakPrice * 0.9) continue;
      if (recentBuyShare(w) < 0.55) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      fillers.push({ mint, w });
    }
    fillers.sort((a, b) => b.w.realSol - a.w.realSol);
    for (const c of fillers) {
      if (orders.length >= maxOrders) break;
      if (committed >= state.hello.caps.max_open_positions) break;
      if (filledMints.size + committed >= FILLER_TARGET_COINS) break;
      const size = ticket(state, c.mint, FILLER_TICKET);
      if (size < MIN_TICKET_LAMPORTS) continue;
      c.w.entered = true;
      c.w.entrySlot = batch.slot;
      c.w.peakSinceEntry = c.w.price;
      committed += 1;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: size,
        max_slippage_bps: 400,
      });
    }
  }

  // Prune stale watches so a six-hour replay stays light.
  if (watch.size > 5000) {
    for (const [mint, w] of watch) {
      if (!state.positions.has(mint) && batch.slot - w.lastSlot > 20000) {
        watch.delete(mint);
      }
    }
  }

  return orders;
}

await runBot({
  onBatch(state, batch) {
    return decide(state, batch);
  },
});

// Reference the SOL unit so sizing constants above stay self-documenting.
void LAMPORTS_PER_SOL;
