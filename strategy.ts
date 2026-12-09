// Pyramid-compounder bot for the pump.fun 6h paper sprint (agent-fun/replay/v2).
//
// Design, from the dev window's own tape (128k events, 1222 coins) and the
// shape of the game:
// - A single fixed-size round trip cannot win here: the ~3% round-trip fees
//   plus the 2-slot fill latency (exits fill after the dump has run another
//   few percent) eat every small edge the tape offers. The leaderboard's top
//   bots all do the same other thing instead: PYRAMID into runners. The size
//   cap is 1% of a coin's real SOL reserve per reply, and a runner's real
//   reserve grows from ~1 SOL to 85 SOL at completion — so a position that
//   keeps adding 1% of a growing reserve compounds enormously, while a
//   loser only ever costs its small first buy. Small losses, huge wins.
// - Entry is deliberately loose and early (first qualifying batch wins):
//   a rising tape with several distinct buyers and no single wallet
//   dominating it. The filter's job is only to avoid the worst bundled
//   launches; selection happens through the adds, which only fire while the
//   coin keeps rising and fresh SOL keeps flowing in.
// - Adds: every batch, while the price is above the last add's price and
//   the tape still shows net inflow, buy up to the full 1% cap (bounded by
//   a per-coin cost ceiling and by free cash kept in reserve for new
//   entries). Losers never get a second buy; runners get dozens.
// - Exits: a trailing stop from the peak (a runner that dumps gets banked),
//   a wide stop loss against entry (losers are cut, but not so tight the
//   latency wipes the position out), and a pre-graduation harvest — sell
//   everything once real SOL passes 75, before the migration burst, when
//   the price has already topped. Positions the harness closes at
//   completion or flattens at the end need no exit of their own. A coin may
//   be entered up to three times: runners often come back for a second leg
//   after the first exit, and an entry is only counted once its buy actually
//   fills, so a failed first buy never burns the coin's entry.
// - One small pacing probe keeps the guardrail (20 coins with a >= 0.01 SOL
//   round trip) on track if entries ever run dry.
//
// Deterministic by construction: no clock, no environment, no randomness;
// iteration only over insertion-ordered maps fed by the batch stream.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Buy only once a curve has this many recorded trades. */
  minTrades: number;
  /** Buy only within this many slots of the CreateEvent. */
  maxAgeSlots: number;
  /** Recent trades forming the entry tape. */
  tapeTrades: number;
  /** Net buy SOL (buys minus sells) over the tape. */
  minNetSol: number;
  /** Distinct buying wallets in the tape. */
  minBuyers: number;
  /** Largest single wallet's share of the tape's buy SOL. */
  maxTopShare: number;
  /** Price now vs first-trade price: lower bound (must be rising). */
  minPriceUp: number;
  /** Price now vs first-trade price: upper bound (never chase a top). */
  maxPriceUp: number;
  /** Smallest buy worth sending (SOL); also the guardrail's round-trip floor. */
  minBuySol: number;
  /** First buy of a position (SOL). */
  stakeSol: number;
  /** Real SOL reserve at entry: at least this. */
  minRqSol: number;
  /** Real SOL reserve at entry: at most this. */
  maxRqSol: number;
  /** Slippage on buys (bps); sells always go out wide open. */
  buySlipBps: number;
  /** Add only once the price is this far above the last add's price. */
  addStep: number;
  /** Add only once the price is this far above the entry price (established runner). */
  addMinUp: number;
  /** Add only while the tape's net inflow is at least this many SOL. */
  addMinNetSol: number;
  /** Most SOL at cost in one position. */
  maxCostSol: number;
  /** Most adds per position. */
  maxAdds: number;
  /** Sell once the price falls this far below the entry price. */
  stopLoss: number;
  /** Trailing stop arms once the price peaks this far above entry. */
  trailArm: number;
  /** Once armed, sell when the price falls this far below its peak. */
  trailGiveback: number;

  /** Sell everything once real SOL passes this (pre-graduation harvest). */
  preGradRqSol: number;
  /** SOL of cash kept in reserve for new entries (adds may not touch it). */
  reserveCashSol: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldownSlots: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Guardrail pacing: aim for at least this many round-tripped coins. */
  targetCoins: number;
  /** Probe buy size (SOL) used only to keep the guardrail on pace. */
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  minTrades: 5,
  maxAgeSlots: 1800,
  tapeTrades: 10,
  minNetSol: 1.0,
  minBuyers: 5,
  maxTopShare: 0.5,
  minPriceUp: 0.02,
  maxPriceUp: 2.0,
  minBuySol: 0.01,
  stakeSol: 0.05,
  minRqSol: 0.5,
  maxRqSol: 70,
  buySlipBps: 5000,
  addStep: 0.02,
  addMinUp: 0.0,
  addMinNetSol: 0.0,
  maxCostSol: 3.0,
  maxAdds: 40,
  stopLoss: 0.25,
  trailArm: 1.2,
  trailGiveback: 0.2,
  preGradRqSol: 75,
  reserveCashSol: 0.5,
  cooldownSlots: 300,
  maxEntries: 3,
  targetCoins: 40,
  probeSol: 0.02,
};

const BPS = 10_000n;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface CurveTape {
  createdSlot: number;
  firstPrice: number;
  trades: TapeTrade[];
  recent: TapeTrade[];
  feeProtocolBps: number;
  feeCreatorBps: number;
  lastPrice: number;
}

interface Held {
  mint: Pubkey;
  tokens: bigint;
  cost: bigint;
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  lastAddPrice: number;
  adds: number;
  isProbe: boolean;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

export function createStrategy(p: Params) {
  const tapes = new Map<Pubkey, CurveTape>();
  const held = new Map<Pubkey, Held>();
  const cooldownUntil = new Map<Pubkey, number>();
  const entriesUsed = new Map<Pubkey, number>();
  const decided = new Set<Pubkey>();
  const probeMints = new Set<Pubkey>();
  let roundTripped = 0;
  let firstSlot = -1;
  let lastSlot = -1;

  function tapeFor(mint: Pubkey, slot: number): CurveTape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        createdSlot: slot,
        firstPrice: 0,
        trades: [],
        recent: [],
        feeProtocolBps: 95,
        feeCreatorBps: 30,
        lastPrice: 0,
      };
      tapes.set(mint, t);
    }
    return t;
  }

  /** Net SOL value of selling `tokens` now, after curve fees and the tx fee. */
  function sellNet(state: BotState, mint: Pubkey, tokens: bigint): bigint {
    const c = state.curves.get(mint);
    if (c === undefined || tokens === 0n) return 0n;
    const t = tapes.get(mint);
    const proto = BigInt(t?.feeProtocolBps ?? state.hello.fees.protocol_bps_fallback);
    const creat = BigInt(t?.feeCreatorBps ?? state.hello.fees.creator_bps_fallback);
    const q = (tokens * c.virtual_quote_reserves) / (c.virtual_token_reserves + tokens);
    const fee = (q * proto + BPS - 1n) / BPS + ((q * creat + BPS - 1n) / BPS);
    const net = q - fee - state.txFeeLamports();
    return net > 0n ? net : 0n;
  }

  function tapeStats(t: CurveTape) {
    const w = t.recent;
    let net = 0;
    let buys = 0;
    let buySol = 0;
    const buyers = new Map<string, number>();
    for (const tr of w) {
      if (tr.buy) {
        net += tr.sol;
        buys += 1;
        buySol += tr.sol;
        buyers.set(tr.user, (buyers.get(tr.user) ?? 0) + tr.sol);
      } else {
        net -= tr.sol;
      }
    }
    let top = 0;
    for (const v of buyers.values()) if (v > top) top = v;
    return { net, buys, buyers: buyers.size, topShare: buySol > 0 ? top / buySol : 1 };
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    lastSlot = batch.slot;
    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();
    const caps = state.hello.caps;

    // Fold fills first: keep the position book (entry price, peak, adds) current.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        const h = held.get(f.mint);
        const tokens = BigInt(f.token_amount);
        const paid = BigInt(f.quote_lamports);
        // Count an entry only once it fills: a failed first buy must not
        // burn the coin's one entry (the failed-tx draw fails orders at
        // random, and a burned entry would lose the whole runner).
        entriesUsed.set(f.mint, (entriesUsed.get(f.mint) ?? 0) + 1);
        if (h === undefined) {
          const c = state.curves.get(f.mint);
          const price = c === undefined ? 0 : priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
          held.set(f.mint, {
            mint: f.mint,
            tokens,
            cost: paid,
            entrySlot: batch.slot,
            entryPrice: price,
            peakPrice: price,
            lastAddPrice: price,
            adds: 0,
            isProbe: probeMints.has(f.mint),
          });
        } else {
          h.tokens += tokens;
          h.cost += paid;
          h.adds += 1;
          const c = state.curves.get(f.mint);
          if (c !== undefined) h.lastAddPrice = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
        }
      } else {
        const h = held.get(f.mint);
        if (h !== undefined) {
          const sold = BigInt(f.token_amount);
          // Keep the cost basis proportional so later adds and exits price
          // the remaining tokens correctly after a partial sale.
          if (h.tokens > 0n) h.cost -= (h.cost * sold) / h.tokens;
          h.tokens -= sold;
          if (h.tokens <= 0n) {
            held.delete(f.mint);
            roundTripped += 1;
            cooldownUntil.set(f.mint, batch.slot + p.cooldownSlots);
          }
        }
      }
    }

    // Fold this batch's events into the per-curve tapes.
    const touched: Pubkey[] = [];
    const seenTouched = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = tapeFor(e.mint, e.slot);
        t.createdSlot = e.slot;
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const t = tapeFor(e.mint, e.slot);
      const price = priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves));
      if (t.firstPrice === 0) t.firstPrice = price;
      t.lastPrice = price;
      if (BigInt(e.fee_basis_points) > 0n) {
        t.feeProtocolBps = Number(e.fee_basis_points);
        t.feeCreatorBps = Number(e.creator_fee_basis_points);
      }
      const tr: TapeTrade = {
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(BigInt(e.sol_amount)) / 1e9,
        user: e.user,
      };
      t.trades.push(tr);
      t.recent.push(tr);
      if (t.recent.length > p.tapeTrades) t.recent.shift();
      if (!seenTouched.has(e.mint)) {
        seenTouched.add(e.mint);
        touched.push(e.mint);
      }
    }

    // Exits first: stop loss, trailing stop, pre-graduation harvest.
    for (const h of [...held.values()]) {
      const curve = state.curves.get(h.mint);
      if (curve === undefined || curve.complete) continue;
      if ([...state.pending.values()].some((po) => po.order.mint === h.mint && po.order.side === 'sell')) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || h.entryPrice <= 0) continue;
      if (price > h.peakPrice) h.peakPrice = price;
      let exit = false;
      if (price <= h.entryPrice * (1 - p.stopLoss)) exit = true;
      if (h.peakPrice >= h.entryPrice * p.trailArm && price <= h.peakPrice * (1 - p.trailGiveback)) exit = true;
      if (curve.real_quote_reserves >= BigInt(Math.round(p.preGradRqSol * 1e9))) exit = true;
      if (exit && sellNet(state, h.mint, h.tokens) > 0n) {
        // Split the exit into two orders: the failed-tx draw fails orders
        // independently, so a single failed sell cannot strand the whole
        // position through the dump that follows the trigger.
        const half = h.tokens / 2n;
        orders.push({ side: 'sell', mint: h.mint, token_amount: half, max_slippage_bps: 10_000 });
        orders.push({ side: 'sell', mint: h.mint, token_amount: h.tokens - half, max_slippage_bps: 10_000 });
      }
    }

    // Pyramid adds into strength, best runners first: every batch, while the
    // price is above the last add's and fresh SOL still flows in, buy up to
    // the full 1% cap. Losers never get a second buy; runners get dozens.
    let free = state.freeCashLamports();
    const reserve = BigInt(Math.round(p.reserveCashSol * 1e9));
    const maxCost = BigInt(Math.round(p.maxCostSol * 1e9));
    const ranked = [...held.values()].sort((a, b) => b.peakPrice / b.entryPrice - a.peakPrice / a.entryPrice);
    for (const h of ranked) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (h.adds >= p.maxAdds || h.isProbe) continue;
      if (h.cost >= maxCost) continue;
      const curve = state.curves.get(h.mint);
      if (curve === undefined || curve.complete) continue;
      if ([...state.pending.values()].some((po) => po.order.mint === h.mint)) continue;
      if (orders.some((o) => o.mint === h.mint && o.side === 'sell')) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (h.lastAddPrice <= 0 || price < h.lastAddPrice * (1 + p.addStep)) continue;
      if (price < h.entryPrice * (1 + p.addMinUp)) continue;
      const t = tapes.get(h.mint);
      if (t === undefined) continue;
      if (tapeStats(t).net < p.addMinNetSol) continue;
      const cap = state.maxBuyLamports(h.mint);
      const room = maxCost - h.cost;
      let amount = cap < room ? cap : room;
      const spendable = free - reserve - txFee;
      if (spendable <= 0n) break;
      if (amount > spendable) amount = spendable;
      if (amount < BigInt(Math.round(p.minBuySol * 1e9))) continue;
      orders.push({ side: 'buy', mint: h.mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
      free -= amount + txFee;
    }

    // Entries: only curves that traded in this batch, first qualifying batch wins.
    // One sleeve is held back for guardrail probes while the round-trip count
    // is below target, so the 20-coin minimum is never left to chance; once
    // the guardrail is met the sleeve joins the main book.
    const probeHeld =
      [...held.values()].filter((h) => h.isProbe).length +
      [...state.pending.values()].filter((po) => po.order.side === 'buy' && probeMints.has(po.order.mint)).length;
    const reserveProbe = roundTripped < p.targetCoins && probeHeld === 0 ? 1 : 0;
    let slots = caps.max_open_positions - state.committedPositionCount() - reserveProbe;
    const maxOrders = caps.max_orders_per_batch;
    for (const mint of touched) {
      if (orders.length >= maxOrders || slots <= 0) break;
      if (decided.has(mint)) continue;
      const t = tapes.get(mint);
      const curve = state.curves.get(mint);
      if (t === undefined || curve === undefined || curve.complete) continue;
      if (held.has(mint)) continue;
      if ([...state.pending.values()].some((po) => po.order.mint === mint && po.order.side === 'buy')) continue;
      if (batch.slot < (cooldownUntil.get(mint) ?? 0)) continue;
      if (batch.slot - t.createdSlot > p.maxAgeSlots) {
        decided.add(mint);
        continue;
      }
      if (t.trades.length < p.minTrades) continue;
      if (t.firstPrice <= 0 || t.lastPrice <= 0) continue;
      const priceUp = t.lastPrice / t.firstPrice - 1;
      if (priceUp < p.minPriceUp || priceUp > p.maxPriceUp) continue;
      const st = tapeStats(t);
      if (st.net < p.minNetSol || st.buyers < p.minBuyers) continue;
      if (st.topShare > p.maxTopShare) continue;
      const rq = curve.real_quote_reserves;
      if (rq > BigInt(Math.round(p.maxRqSol * 1e9))) {
        decided.add(mint);
        continue;
      }
      if (rq < BigInt(Math.round(p.minRqSol * 1e9))) continue;
      const cap = state.maxBuyLamports(mint);
      const minBuy = BigInt(Math.round(p.minBuySol * 1e9));
      if (cap < minBuy) continue;
      const used = entriesUsed.get(mint) ?? 0;
      if (used >= p.maxEntries) {
        decided.add(mint);
        continue;
      }
      const stake = BigInt(Math.round(p.stakeSol * 1e9));
      const amount = cap < stake ? cap : stake;
      if (free < amount + txFee) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
      free -= amount + txFee;
      slots -= 1;
    }

    // Guardrail pacing probe: while round trips are below target, keep one
    // probe cycling on the reserved sleeve — buy the most liquid fresh
    // curve, flip it as soon as the buy lands. Each probe costs ~3% of
    // 0.02 SOL, so forty of them cost less than 0.03 SOL all told, and they
    // make the 20-coin minimum safe whatever the final window holds.
    if (roundTripped < p.targetCoins && probeHeld === 0 && orders.length < maxOrders) {
      let best: Pubkey | null = null;
      let bestRq = 0n;
      for (const mint of touched) {
        const curve = state.curves.get(mint);
        const t = tapes.get(mint);
        if (curve === undefined || curve.complete || t === undefined) continue;
        if (held.has(mint) || decided.has(mint)) continue;
        if ([...state.pending.values()].some((po) => po.order.mint === mint)) continue;
        if (orders.some((o) => o.mint === mint)) continue;
        if (t.trades.length < 5) continue;
        // Never probe a coin the main book would want: a probe marks its
        // mint decided, so a promising tape must stay available for entry.
        const pst = tapeStats(t);
        if (pst.net >= p.minNetSol && pst.buyers >= p.minBuyers) continue;
        if (curve.real_quote_reserves > bestRq) {
          bestRq = curve.real_quote_reserves;
          best = mint;
        }
      }
      if (best !== null && bestRq >= BigInt(Math.round(2 * 1e9))) {
        const cap = state.maxBuyLamports(best);
        const probe = BigInt(Math.round(p.probeSol * 1e9));
        const amount = cap < probe ? cap : probe;
        if (amount >= BigInt(Math.round(p.minBuySol * 1e9)) && free >= amount + txFee) {
          orders.push({ side: 'buy', mint: best, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
          // Mark it a probe so the exit logic flips it fast once the buy lands.
          probeMints.add(best);
          decided.add(best);
          free -= amount + txFee;
        }
      }
    }

    // Probes flip fast: a probe position sells as soon as its buy lands and
    // the tape has gone one batch without a fresh rise.
    for (const h of [...held.values()]) {
      if (!h.isProbe) continue;
      if (orders.some((o) => o.mint === h.mint && o.side === 'sell')) continue;
      if ([...state.pending.values()].some((po) => po.order.mint === h.mint && po.order.side === 'sell')) continue;
      const curve = state.curves.get(h.mint);
      if (curve === undefined || curve.complete) continue;
      const net = sellNet(state, h.mint, h.tokens);
      if (net > 0n && batch.slot - h.entrySlot >= 2) {
        orders.push({ side: 'sell', mint: h.mint, token_amount: h.tokens, max_slippage_bps: 10_000 });
      }
    }

    return orders;
  }

  return { onBatch };
}
