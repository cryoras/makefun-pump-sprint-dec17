// Second-wave confirmation bot for the pump.fun bonding-curve replay.
//
// Idea: the first minutes of a launch are mostly bundle noise. This bot waits until a curve is
// mature (age >= 350 slots), then demands a fresh, broad-based wave of buying inside a short
// 45-slot window: at least 6 buys from at least 4 distinct wallets, net inflow of at least
// 0.7 SOL, price up 4-90% over the window and still near the window high, no single buyer
// dominating, no large sell and no creator sell inside the window. It stakes 0.10 SOL per
// mint (always inside the 1%-of-real-reserve order cap; if the cap clips the first buy, a
// top-up tranche at most every 25 slots may fill the stake while the position is not
// underwater and net flow stays positive). Exits sell the whole position on a stop, a trailing
// stop, a take-profit, a creator sell, heavy net selling, or a time limit.
//
// Two hard lessons from earlier sprints are structural here, not parameters:
//  1. Sell-retry: an exit decision is remembered (exitWanted) until the position is actually
//     gone and no order for the mint is pending. A failed or rejected sell is therefore
//     re-sent on the next batch instead of stranding the position until the harness flattens
//     it. While a sell is in flight no second sell for the same mint is sent. A held position
//     with no metadata (for any reason) gets a reconstructed entry so it can still exit.
//  2. Attempt cap: at most MAX_ATTEMPTED_MINTS mints are ever attempted in the whole replay.
//     Reliable exits free position slots; without a lifetime cap the bot refills them forever
//     and churns fees. A mint counts as attempted the moment its first buy is emitted, even
//     if that buy later fails or is rejected.
//
// Deterministic: no clock, no randomness, no environment, no I/O. Iteration is over
// insertion-ordered maps fed by the batch stream, and candidates are ranked by a total order.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// Entry signal.
const MIN_AGE_SLOTS = 350;
const MAX_AGE_SLOTS = 100000;
const WINDOW_SLOTS = 45;
const MIN_BUYS = 6;
const MIN_BUYERS = 4;
const MIN_NET_SOL = 0.7;
const MIN_PRICE_UP = 0.04;
const MAX_PRICE_UP = 0.9;
const NEAR_HIGH = 0.94;
const MAX_BUYER_SHARE = 0.55;
const MAX_SINGLE_SELL_SOL = 0.8;
const MIN_RESERVE_SOL = 2.5;
const MAX_RESERVE_SOL = 55;

// Sizing. Every buy is also bounded by state.maxBuyLamports (the per-reply size cap).
const INITIAL_SOL = 0.10;
const ADD_SOL = 0.03;
const MAX_STAKE_SOL = 0.10;
const MIN_BUY_SOL = 0.012;
const ADD_DELAY_SLOTS = 25;
const ADD_MIN_NET_SOL = 0.2;
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 10_000;

// Lifetime attempt cap: bounds churn and total fee drag (see header).
const MAX_ATTEMPTED_MINTS = 30;
// The final window is 6 hours; the dev window is longer and sampled. Attempts are therefore
// paced against elapsed block time: a budget that grows over 6 hours spreads entries across
// regimes instead of spending the whole cap in the first burst, and if the strict signal is
// running behind the pace needed for the 20-round-trip guardrail, a relaxed tier opens.
const WINDOW_SECONDS = 21_600;
const PACE_TARGET_ATTEMPTS = 26;
const BUDGET_START = 14;

// Exits, measured on estimated liquidation value over reported cost.
const STOP_RATIO = 0.88;
const TRAIL_ARM_RATIO = 1.08;
const TRAIL_KEEP = 0.85;
const TAKE_PROFIT_RATIO = 1.6;
const MAX_HOLD_SLOTS = 900;
const FADE_WINDOW_SLOTS = 30;
const FADE_NET_SOL = -0.5;
const CURVE_FEE_KEEP = 0.9875; // ~1.25% curve fee on the way out

interface TapePoint {
  slot: number;
  sol: number;
  buy: boolean;
  user: string;
  price: number; // virtual_quote / virtual_token after this trade
}

interface MintInfo {
  creator: string | null;
  tape: TapePoint[];
  lastTradeSlot: number;
  creatorSoldAt: number; // slot of latest creator sell seen, -1 if none
}

interface Held {
  entrySlot: number;
  lastBuySlot: number;
  peakRatio: number;
  exitWanted: boolean;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createStrategy(): Strategy {
  const infos = new Map<Pubkey, MintInfo>();
  const held = new Map<Pubkey, Held>();
  const attempted = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let firstSlot: number | null = null;

  function infoFor(mint: Pubkey): MintInfo {
    let info = infos.get(mint);
    if (info === undefined) {
      info = { creator: null, tape: [], lastTradeSlot: -1, creatorSoldAt: -1 };
      infos.set(mint, info);
    }
    return info;
  }

  function pendingSide(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  }

  function netFlow(info: MintInfo, sinceSlot: number): number {
    let net = 0;
    for (const t of info.tape) {
      if (t.slot < sinceSlot) continue;
      net += t.buy ? t.sol : -t.sol;
    }
    return net;
  }

  // Estimated SOL received for selling the whole position into the curve now, over cost.
  function valueRatio(state: BotState, mint: Pubkey): number | null {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined || pos.cost_lamports === 0n) return null;
    const tokens = Number(pos.token_amount);
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    if (!(tokens > 0) || !(vt > 0) || !(vq > 0)) return null;
    const out = (vq * tokens) / (vt + tokens) * CURVE_FEE_KEEP;
    return out / Number(pos.cost_lamports);
  }


  return {
    onBatch(state, batch) {
      const slot = batch.slot;
      const traded = new Set<Pubkey>();

      if (firstSlot === null) firstSlot = slot;
      for (const e of batch.events) {
        if (firstBlockTime === null && typeof e.block_time === 'number') firstBlockTime = e.block_time;
        if (e.event === 'CreateEvent') {
          const info = infoFor(e.mint);
          info.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const info = infoFor(e.mint);
          const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
          const vt = Number(BigInt(e.virtual_token_reserves));
          const vq = Number(BigInt(e.virtual_quote_reserves));
          info.tape.push({ slot: e.slot, sol, buy: e.is_buy, user: e.user, price: vt > 0 ? vq / vt : 0 });
          info.lastTradeSlot = e.slot;
          if (!e.is_buy && info.creator !== null && e.user === info.creator) {
            info.creatorSoldAt = e.slot;
          }
          traded.add(e.mint);
        }
      }
      // Keep tapes short: only the entry/fade windows ever read them.
      for (const mint of traded) {
        const info = infos.get(mint);
        if (info === undefined) continue;
        const cutoff = slot - Math.max(WINDOW_SLOTS, FADE_WINDOW_SLOTS) - 5;
        let drop = 0;
        while (drop < info.tape.length && info.tape[drop].slot < cutoff) drop += 1;
        if (drop > 0) info.tape.splice(0, drop);
      }
      // Occasionally forget dead mints so memory stays bounded over a 6h window.
      if (batch.seq % 1000 === 999) {
        for (const [mint, info] of infos) {
          if (slot - info.lastTradeSlot > 3000 && !state.positions.has(mint)) infos.delete(mint);
        }
      }

      // Reconstruct metadata for any held position we do not know, and retire metadata only
      // once the position is gone AND nothing for the mint is still in flight. This pair of
      // rules is what makes a failed sell retry instead of stranding the position.
      for (const mint of state.positions.keys()) {
        if (!held.has(mint)) {
          held.set(mint, { entrySlot: slot, lastBuySlot: slot, peakRatio: 1, exitWanted: false });
        }
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !pendingSide(state, mint, 'buy') && !pendingSide(state, mint, 'sell')) {
          held.delete(mint);
        }
      }

      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      let freeCash = state.freeCashLamports();

      // 1) Exits first: they free slots and cash, and a remembered exit retries every batch
      //    until it lands. Never double a sell that is already in flight.
      for (const [mint, meta] of held) {
        if (orders.length >= maxOrders) break;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        const curve = state.curves.get(mint);
        if (curve !== undefined && curve.complete) continue; // harness closes it
        if (pendingSide(state, mint, 'sell')) continue;

        const ratio = valueRatio(state, mint);
        if (ratio !== null && ratio > meta.peakRatio) meta.peakRatio = ratio;

        if (!meta.exitWanted) {
          const info = infos.get(mint);
          const creatorDumped = info !== undefined && info.creatorSoldAt >= meta.entrySlot;
          const fading =
            info !== undefined &&
            netFlow(info, slot - FADE_WINDOW_SLOTS) < FADE_NET_SOL &&
            (ratio === null || ratio < 1.05);
          meta.exitWanted =
            creatorDumped ||
            fading ||
            slot - meta.entrySlot >= MAX_HOLD_SLOTS ||
            (ratio !== null &&
              (ratio <= STOP_RATIO ||
                ratio >= TAKE_PROFIT_RATIO ||
                (meta.peakRatio >= TRAIL_ARM_RATIO && ratio <= meta.peakRatio * TRAIL_KEEP)));
        }
        if (!meta.exitWanted) continue;
        if (freeCash < txFee) continue; // cannot pay the tx fee yet; retry next batch
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        freeCash -= txFee;
      }

      // 2) Adds: only into strength, only while no exit is wanted or in flight.
      for (const [mint, meta] of held) {
        if (orders.length >= maxOrders) break;
        if (meta.exitWanted) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        if (pendingSide(state, mint, 'buy') || pendingSide(state, mint, 'sell')) continue;
        if (slot - meta.lastBuySlot < ADD_DELAY_SLOTS) continue;
        const spentSol = Number(pos.cost_lamports) / LAMPORTS;
        if (spentSol >= MAX_STAKE_SOL - MIN_BUY_SOL) continue;
        const ratio = valueRatio(state, mint);
        if (ratio === null || ratio < 0.98) continue;
        const info = infos.get(mint);
        if (info === undefined || netFlow(info, slot - WINDOW_SLOTS) < ADD_MIN_NET_SOL) continue;
        const cap = state.maxBuyLamports(mint);
        const want = BigInt(Math.round(Math.min(ADD_SOL, MAX_STAKE_SOL - spentSol) * LAMPORTS));
        const amount = cap < want ? cap : want;
        if (amount < BigInt(Math.round(MIN_BUY_SOL * LAMPORTS))) continue;
        if (freeCash < amount + txFee) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        freeCash -= amount + txFee;
        meta.lastBuySlot = slot;
      }

      // 3) New entries, ranked by net inflow in the window (mint as tie-break: total order).
      //    Elapsed time comes from event block times (slot difference as fallback).
      let elapsedSec = 0;
      for (const e of batch.events) {
        if (firstBlockTime !== null && typeof e.block_time === 'number') {
          elapsedSec = Math.max(elapsedSec, e.block_time - firstBlockTime);
        }
      }
      if (elapsedSec === 0 && firstSlot !== null) elapsedSec = (slot - firstSlot) * 0.4;
      const paceFrac = Math.min(1, elapsedSec / WINDOW_SECONDS);
      const attemptBudget = Math.min(
        MAX_ATTEMPTED_MINTS,
        BUDGET_START + Math.floor((MAX_ATTEMPTED_MINTS - BUDGET_START) * paceFrac),
      );
      const behindPace = elapsedSec > 1800 && attempted.size < PACE_TARGET_ATTEMPTS * paceFrac;

      interface Tier {
        minAge: number; minNet: number; minBuys: number; minBuyers: number;
        minReserve: number; minPriceUp: number; maxPriceUp: number; maxBuyerShare: number;
      }
      const strict: Tier = {
        minAge: MIN_AGE_SLOTS, minNet: MIN_NET_SOL, minBuys: MIN_BUYS, minBuyers: MIN_BUYERS,
        minReserve: MIN_RESERVE_SOL, minPriceUp: MIN_PRICE_UP, maxPriceUp: MAX_PRICE_UP,
        maxBuyerShare: MAX_BUYER_SHARE,
      };
      const relaxed: Tier = {
        minAge: 100, minNet: 0.3, minBuys: 4, minBuyers: 3,
        minReserve: 1.2, minPriceUp: 0, maxPriceUp: 1.2, maxBuyerShare: 0.7,
      };

      if (attempted.size < attemptBudget) {
        interface Candidate { mint: Pubkey; net: number; tier: number }
        const candidates: Candidate[] = [];
        const tiers = behindPace ? [strict, relaxed] : [strict];
        for (let tierIdx = 0; tierIdx < tiers.length; tierIdx++) {
          const tier = tiers[tierIdx];
          for (const mint of traded) {
            if (attempted.has(mint) || held.has(mint) || state.positions.has(mint)) continue;
            if (candidates.some((c) => c.mint === mint)) continue;
            if (pendingSide(state, mint, 'buy') || pendingSide(state, mint, 'sell')) continue;
            const curve = state.curves.get(mint);
            const info = infos.get(mint);
            if (curve === undefined || info === undefined || curve.complete) continue;
            if (curve.created_slot === null || slot - curve.created_slot < tier.minAge || slot - curve.created_slot > MAX_AGE_SLOTS) continue;
            const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
            if (reserveSol < tier.minReserve || reserveSol > MAX_RESERVE_SOL) continue;
            if (info.creatorSoldAt >= slot - WINDOW_SLOTS) continue;

            let buys = 0;
            let net = 0;
            let buySol = 0;
            const buyers = new Map<string, number>();
            let firstPrice = 0;
            let windowHigh = 0;
            let lastPrice = 0;
            let bigSell = false;
            for (const tp of info.tape) {
              if (tp.slot < slot - WINDOW_SLOTS) continue;
              if (tp.price > 0) {
                if (firstPrice === 0) firstPrice = tp.price;
                if (tp.price > windowHigh) windowHigh = tp.price;
                lastPrice = tp.price;
              }
              if (tp.buy) {
                buys += 1;
                net += tp.sol;
                buySol += tp.sol;
                buyers.set(tp.user, (buyers.get(tp.user) ?? 0) + tp.sol);
              } else {
                net -= tp.sol;
                if (tp.sol >= MAX_SINGLE_SELL_SOL) bigSell = true;
              }
            }
            if (bigSell || buys < tier.minBuys || buyers.size < tier.minBuyers || net < tier.minNet) continue;
            let topBuyer = 0;
            for (const v of buyers.values()) if (v > topBuyer) topBuyer = v;
            if (buySol <= 0 || topBuyer / buySol > tier.maxBuyerShare) continue;
            if (firstPrice <= 0 || lastPrice <= 0 || windowHigh <= 0) continue;
            const priceUp = lastPrice / firstPrice - 1;
            if (priceUp < tier.minPriceUp || priceUp > tier.maxPriceUp) continue;
            if (lastPrice < NEAR_HIGH * windowHigh) continue;
            candidates.push({ mint, net, tier: tierIdx });
          }
        }
        candidates.sort((a, b) => a.tier - b.tier || b.net - a.net || (a.mint < b.mint ? -1 : 1));

        let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
        for (const c of candidates) {
          if (orders.length >= maxOrders || slotsFree <= 0) break;
          if (attempted.size >= attemptBudget) break;
          const cap = state.maxBuyLamports(c.mint);
          const want = BigInt(Math.round(INITIAL_SOL * LAMPORTS));
          const amount = cap < want ? cap : want;
          if (amount < BigInt(Math.round(MIN_BUY_SOL * LAMPORTS))) continue;
          if (freeCash < amount + txFee) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
          freeCash -= amount + txFee;
          slotsFree -= 1;
          attempted.add(c.mint);
          held.set(c.mint, { entrySlot: slot, lastBuySlot: slot, peakRatio: 1, exitWanted: false });
        }
      }

      return orders;
    },
  };
}
