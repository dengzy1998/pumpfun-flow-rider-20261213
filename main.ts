// Second-Wind Flow Rider: a deterministic paper-trading bot for pumpfun-replay/v2.
//
// Idea: most newborn pump.fun curves die within minutes. The ones that keep
// going usually show, very early, a crowd rather than a single wallet: many
// distinct non-creator buyers, almost no selling, and a real SOL reserve that
// has already grown past the dust stage. This bot waits for that crowd to
// confirm itself, buys one capped ticket, and then manages the exit tightly:
// a modest take-profit, a hard stop, a trailing give-back once the trade has
// run, a stall exit for positions that go nowhere, and an immediate exit if
// the creator starts selling. It never averages down and never re-enters a
// mint it has already traded.
//
// Guardrails it must satisfy in the final 6h window: round trips of at least
// 0.01 SOL on at least 20 distinct coins and max drawdown at most 50%. The
// primary gates are selective, so late in the window (judged by elapsed
// slots, the only clock a replay bot may use) the gates relax if too few
// coins have been banked, rather than failing the 20-coin bar outright.
//
// Determinism: no wall clock, no environment, no randomness. Every decision
// is a pure function of the batches seen so far, in batch order.

import { runBot, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// ---- entry gates (primary) ----
const MAX_AGE_SLOTS = 90; // decide while the curve is still newborn
const MIN_TRADES = 6;
const MIN_BUYERS = 5; // distinct non-creator buyers
const MAX_SELL_SHARE_BPS = 400; // sells <= 4% of traded SOL
const MAX_TOP_BUYER_BPS = 6_500; // no single buyer over 65% of crowd flow
const MIN_RESERVE = 4n * SOL; // real SOL reserve: past dust, still early
const MAX_RESERVE = 95n * SOL;
const MAX_CREATOR_BUY = (12n * SOL) / 10n; // creator skin in the game, not a whale
const TICKET = SOL / 2n; // 0.5 SOL ticket ceiling; the 1%-of-reserve cap binds first
const MIN_TICKET = SOL / 50n; // 0.02 SOL floor, safely above the 0.01 round-trip bar
const BUY_SLIPPAGE_BPS = 1_500;

// ---- exit rules (ratios are mark value / cost, cost includes fees) ----
const TAKE_PROFIT = 1.22;
const STOP_LOSS = 0.86;
const TRAIL_ARM = 1.3; // trailing only after a real run
const TRAIL_KEEP = 0.84; // exit if mark falls to 84% of its peak ratio
const STALL_SLOTS = 400;
const STALL_MAX_RATIO = 1.03;
const TIME_STOP_SLOTS = 700;
const SELL_SLIPPAGE_BPS = 2_500;

// ---- late-window guardrail fallback ----
const RELAX_AFTER_SLOTS = 30_000; // elapsed slots since the first batch
const RELAX_TARGET_COINS = 28; // banked + open coins wanted by then
const RELAX_MAX_AGE = 420;
const RELAX_MIN_TRADES = 5;
const RELAX_MIN_BUYERS = 3;
const RELAX_MAX_SELL_SHARE_BPS = 1_000;
const RELAX_MIN_RESERVE = (12n * SOL) / 10n;

interface MintFlow {
  createdSlot: number;
  creator: string;
  creatorBuy: bigint;
  creatorSold: boolean;
  trades: number;
  buySol: bigint;
  sellSol: bigint;
  crowdBuySol: bigint;
  buyerSol: Map<string, bigint>;
  decided: boolean;
}

interface HeldInfo {
  entrySlot: number;
  peakRatio: number;
}

const flows = new Map<string, MintFlow>();
const held = new Map<string, HeldInfo>();
const tradedMints = new Set<string>();
let firstSlot = -1;
let bankedCoins = 0;

function flowFor(mint: string, slot: number, creator: string): MintFlow {
  let f = flows.get(mint);
  if (f === undefined) {
    f = {
      createdSlot: slot,
      creator,
      creatorBuy: 0n,
      creatorSold: false,
      trades: 0,
      buySol: 0n,
      sellSol: 0n,
      crowdBuySol: 0n,
      buyerSol: new Map(),
      decided: false,
    };
    flows.set(mint, f);
  }
  return f;
}

/** Mark ratio of a held position: curve-price value of the tokens over cost. */
function markRatio(state: Parameters<Parameters<typeof runBot>[0]['onBatch']>[0], mint: string): number | null {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined || pos.cost_lamports === 0n) return null;
  if (curve.virtual_token_reserves === 0n) return null;
  // value = tokens * virtual_quote / virtual_token, scaled to avoid float loss
  const scaled = (pos.token_amount * curve.virtual_quote_reserves * 1_000_000n) / curve.virtual_token_reserves;
  return Number(scaled) / Number(pos.cost_lamports) / 1_000_000;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const elapsed = batch.slot - firstSlot;
    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;

    // 1) Fold this batch's events into the per-mint flow ledger.
    const touched: string[] = [];
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        flowFor(e.mint, e.slot, e.creator);
      } else if (e.event === 'TradeEvent') {
        const f = flowFor(e.mint, e.slot, e.creator);
        const amount = BigInt(e.quote_amount);
        f.trades += 1;
        if (e.is_buy) {
          f.buySol += amount;
          if (e.user === f.creator) {
            f.creatorBuy += amount;
          } else {
            f.crowdBuySol += amount;
            f.buyerSol.set(e.user, (f.buyerSol.get(e.user) ?? 0n) + amount);
          }
        } else {
          f.sellSol += amount;
          if (e.user === f.creator) f.creatorSold = true;
        }
        touched.push(e.mint);
      }
    }

    // 2) Exits first: freeing a slot matters more than a new entry, and a
    //    creator sell is the clearest rug signal the tape gives.
    for (const mint of [...state.positions.keys()]) {
      if (orders.length >= orderCap) break;
      const pos = state.positions.get(mint);
      if (pos === undefined) continue;
      let info = held.get(mint);
      if (info === undefined) {
        info = { entrySlot: batch.slot, peakRatio: 1 };
        held.set(mint, info);
      }
      const ratio = markRatio(state, mint);
      if (ratio !== null && ratio > info.peakRatio) info.peakRatio = ratio;
      const age = batch.slot - info.entrySlot;
      const f = flows.get(mint);
      const curve = state.curves.get(mint);
      let exit = false;
      if (curve?.complete) exit = false; // harness closes completed curves itself
      else if (f?.creatorSold) exit = true;
      else if (ratio !== null && ratio >= TAKE_PROFIT) exit = true;
      else if (ratio !== null && ratio <= STOP_LOSS) exit = true;
      else if (ratio !== null && info.peakRatio >= TRAIL_ARM && ratio <= info.peakRatio * TRAIL_KEEP) exit = true;
      else if (age >= STALL_SLOTS && ratio !== null && ratio < STALL_MAX_RATIO) exit = true;
      else if (age >= TIME_STOP_SLOTS) exit = true;
      if (!exit) continue;
      // Do not stack a second sell on a mint with one already in flight.
      let sellPending = false;
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell' && p.order.mint === mint) sellPending = true;
      }
      if (sellPending) continue;
      const sell: SellInput = {
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      };
      orders.push(sell);
      held.delete(mint);
      bankedCoins += 1;
    }

    // 3) Entries: only mints touched by this batch can newly qualify, which
    //    keeps the scan proportional to the tape instead of the universe.
    const relax = elapsed >= RELAX_AFTER_SLOTS && bankedCoins + state.committedPositionCount() < RELAX_TARGET_COINS;
    const maxAge = relax ? RELAX_MAX_AGE : MAX_AGE_SLOTS;
    const minTrades = relax ? RELAX_MIN_TRADES : MIN_TRADES;
    const minBuyers = relax ? RELAX_MIN_BUYERS : MIN_BUYERS;
    const maxSellShare = relax ? RELAX_MAX_SELL_SHARE_BPS : MAX_SELL_SHARE_BPS;
    const minReserve = relax ? RELAX_MIN_RESERVE : MIN_RESERVE;

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells sent this batch do not free their slot until they fill.
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    const seenThisBatch = new Set<string>();

    for (const mint of touched) {
      if (orders.length >= orderCap || slotsFree <= 0) break;
      if (seenThisBatch.has(mint)) continue;
      seenThisBatch.add(mint);
      if (tradedMints.has(mint) || state.positions.has(mint)) continue;
      const f = flows.get(mint);
      const curve = state.curves.get(mint);
      if (f === undefined || curve === undefined || curve.complete || f.decided) continue;
      if (batch.slot - f.createdSlot > maxAge) continue;
      if (f.trades < minTrades) continue;
      if (f.buyerSol.size < minBuyers) continue;
      if (f.creatorSold || f.creatorBuy === 0n || f.creatorBuy > MAX_CREATOR_BUY) continue;
      const traded = f.buySol + f.sellSol;
      if (traded === 0n) continue;
      if (f.sellSol * 10_000n > traded * BigInt(maxSellShare)) continue;
      if (curve.real_quote_reserves < minReserve || curve.real_quote_reserves > MAX_RESERVE) continue;
      // Crowd breadth: the largest single crowd buyer must not dominate.
      let topBuyer = 0n;
      for (const v of f.buyerSol.values()) if (v > topBuyer) topBuyer = v;
      if (f.crowdBuySol === 0n || topBuyer * 10_000n > f.crowdBuySol * BigInt(MAX_TOP_BUYER_BPS)) continue;

      const cap = state.maxBuyLamports(mint);
      const amount = cap < TICKET ? cap : TICKET;
      if (amount < MIN_TICKET) continue;
      if (free < amount + tx) continue;

      const buy: BuyInput = {
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      };
      orders.push(buy);
      f.decided = true;
      tradedMints.add(mint);
      held.set(mint, { entrySlot: batch.slot, peakRatio: 1 });
      free -= amount + tx;
      slotsFree -= 1;
    }

    return orders;
  },
});
