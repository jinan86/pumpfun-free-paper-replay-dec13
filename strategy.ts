// Runner-plus-filler paper-trading strategy for the pump.fun 6h replay.
//
// Two sleeves share the five position slots:
//
// 1. Runner sleeve (where the PnL is meant to come from). Event studies on the
//    dev window showed that most early momentum entries lose after the ~125 bps
//    per-side curve fee and the 2-slot fill latency, but one segment held up:
//    coins that reach roughly 3.2x their creation price within ~500 slots of
//    creation, with at least 22 distinct buyers and at least 12 SOL of real
//    reserve. Those are bought with up to 0.35 SOL (always respecting the
//    harness cap of 1% of real reserve per batch), topped up once the price
//    multiple has risen another 35% (total cost capped at 0.9 SOL), and a coin
//    that later prints 9x while still young may be re-entered. Exits are a
//    +15% take-profit, a -14% stop, a 16% trailing stop once up 18%, a
//    700-slot time stop, or 400 slots without a trade. Buy slippage is capped
//    at 300 bps so a fill that arrives after the price already ran is refused
//    instead of chased.
//
// 2. Filler sleeve (guardrail insurance, deliberately tiny). The competition
//    requires a >= 0.01 SOL round trip on at least 20 coins in the 6-hour
//    final window; the runner sleeve alone only finds ~10-15 such coins per
//    6 hours. So the bot also makes 0.013 SOL quick scalps on young coins
//    (<= 250 slots old, >= 2.5 SOL real reserve, >= 6 buyers, price still
//    under 2.2x) with a +7% / -7% / 180-slot exit, paced so the distinct-coin
//    count stays ahead of roughly one per 2,200 slots elapsed. Filler trades
//    never take the last two position slots, so they cannot block a runner.
//
// Everything is a pure function of the batches received: no clock, no
// randomness, no network, no environment reads, so the two grading executions
// produce byte-identical action logs.

import type { Bot, OrderInput } from './vendor/makefun-bot.ts';

const RUNNER = {
  maxAgeSlots: 500,
  minPriceMultiple: 3.2,
  minBuyers: 22,
  minRealReserveSol: 12,
  stakeSol: 0.35,
  addStakeSol: 0.25,
  addGapSlots: 20,
  addMultipleStep: 1.35,
  maxTotalCostSol: 0.9,
  reenterMultiple: 9,
  takeProfit: 0.15,
  stopLoss: -0.14,
  trailArm: 0.18,
  trailDrop: 0.16,
  maxHoldSlots: 700,
  inactiveSlots: 400,
  buySlippageBps: 300,
};

const FILLER = {
  stakeSol: 0.013,
  maxAgeSlots: 250,
  minRealReserveSol: 2.5,
  minBuyers: 6,
  maxPriceMultiple: 2.2,
  takeProfit: 0.07,
  stopLoss: -0.07,
  maxHoldSlots: 180,
  paceSlotsPerCoin: 2200,
  reservedSlots: 2,
  buySlippageBps: 300,
};

/** Smallest buy we ever send: keeps every round trip above the 0.01 SOL bar. */
const MIN_BUY_LAMPORTS = 11_000_000n;
const SELL_SLIPPAGE_BPS = 2500;
/** Curve fee estimate (95 + 30 bps) used only to value an open position. */
const FEE_KEEP = 0.9875;

interface Coin {
  createdSlot: number;
  buyers: Set<string>;
  startPrice: number;
  price: number;
  realReserveSol: number;
  lastTradeSlot: number;
  runnerEntries: number;
  fillerUsed: boolean;
  kind: 'runner' | 'filler' | null;
  entrySlot: number;
  entryMultiple: number;
  lastAddMultiple: number;
  lastBuySlot: number;
  peakValueMultiple: number;
}

export function createStrategy(): Bot {
  const coins = new Map<string, Coin>();
  const distinctTraded = new Set<string>();
  let firstSlot = -1;

  return {
    onBatch(state, batch) {
      const slot = batch.slot;
      if (firstSlot < 0) firstSlot = slot;

      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const vq = Number(BigInt(e.virtual_quote_reserves)) / 1e9;
          const vt = Number(BigInt(e.virtual_token_reserves));
          coins.set(e.mint, {
            createdSlot: slot,
            buyers: new Set(),
            startPrice: vq / vt,
            price: vq / vt,
            realReserveSol: 0,
            lastTradeSlot: slot,
            runnerEntries: 0,
            fillerUsed: false,
            kind: null,
            entrySlot: -1,
            entryMultiple: 0,
            lastAddMultiple: 0,
            lastBuySlot: -1_000_000,
            peakValueMultiple: 1,
          });
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (!c) continue;
          const vq = Number(BigInt(e.virtual_quote_reserves)) / 1e9;
          const vt = Number(BigInt(e.virtual_token_reserves));
          c.price = vq / vt;
          c.realReserveSol = Number(BigInt(e.real_quote_reserves)) / 1e9;
          c.lastTradeSlot = slot;
          if (e.is_buy) c.buyers.add(e.user);
        }
      }

      const orders: OrderInput[] = [];
      const txFee = state.txFeeLamports();
      let freeCash = state.freeCashLamports();
      const maxOrders = state.hello.caps.max_orders_per_batch;

      const selling = new Set<string>();
      for (const pend of state.pending.values()) {
        if (pend.order.side === 'sell') selling.add(pend.order.mint);
      }

      // ---- exits ---------------------------------------------------------
      for (const [mint, pos] of state.positions) {
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (!c || !curve || curve.complete || selling.has(mint)) continue;
        const tokens = Number(pos.token_amount);
        const vq = Number(curve.virtual_quote_reserves) / 1e9;
        const vt = Number(curve.virtual_token_reserves);
        const proceedsSol = ((tokens * vq) / (vt + tokens)) * FEE_KEEP;
        const costSol = Number(pos.cost_lamports) / 1e9;
        const valueMultiple = costSol > 0 ? proceedsSol / costSol : 1;
        if (valueMultiple > c.peakValueMultiple) c.peakValueMultiple = valueMultiple;
        const held = slot - c.entrySlot;
        const ret = valueMultiple - 1;
        let exit = false;
        if (c.kind === 'filler') {
          exit = ret >= FILLER.takeProfit || ret <= FILLER.stopLoss || held >= FILLER.maxHoldSlots;
        } else {
          exit =
            ret >= RUNNER.takeProfit ||
            ret <= RUNNER.stopLoss ||
            (c.peakValueMultiple - 1 >= RUNNER.trailArm &&
              valueMultiple <= c.peakValueMultiple * (1 - RUNNER.trailDrop)) ||
            held >= RUNNER.maxHoldSlots ||
            (held > 50 && slot - c.lastTradeSlot >= RUNNER.inactiveSlots);
        }
        if (exit && orders.length < maxOrders) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
          selling.add(mint);
        }
      }

      // ---- entries -------------------------------------------------------
      let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount() + selling.size;
      const elapsed = slot - firstSlot;
      const paceTarget = 6 + elapsed / FILLER.paceSlotsPerCoin;
      const needFiller = distinctTraded.size < paceTarget;

      type Candidate = { mint: string; coin: Coin; kind: 'runner' | 'add' | 'filler'; score: number };
      const candidates: Candidate[] = [];
      const seen = new Set<string>();
      for (const e of batch.events) {
        if (seen.has(e.mint)) continue;
        seen.add(e.mint);
        const c = coins.get(e.mint);
        if (!c) continue;
        const age = slot - c.createdSlot;
        const multiple = c.price / c.startPrice;

        if (state.positions.has(e.mint)) {
          if (c.kind !== 'runner' || selling.has(e.mint)) continue;
          if (slot - c.lastBuySlot < RUNNER.addGapSlots) continue;
          if (multiple < c.lastAddMultiple * RUNNER.addMultipleStep) continue;
          const costSol = Number(state.positions.get(e.mint)!.cost_lamports) / 1e9;
          if (costSol >= RUNNER.maxTotalCostSol) continue;
          candidates.push({ mint: e.mint, coin: c, kind: 'add', score: 200 + multiple });
          continue;
        }

        const runnerOk =
          age <= RUNNER.maxAgeSlots &&
          multiple >= RUNNER.minPriceMultiple &&
          c.buyers.size >= RUNNER.minBuyers &&
          c.realReserveSol >= RUNNER.minRealReserveSol &&
          (c.runnerEntries === 0 ||
            (multiple >= RUNNER.reenterMultiple && c.runnerEntries < 3));
        if (runnerOk) {
          candidates.push({ mint: e.mint, coin: c, kind: 'runner', score: 100 + multiple });
          continue;
        }

        if (
          needFiller &&
          !c.fillerUsed &&
          c.runnerEntries === 0 &&
          age <= FILLER.maxAgeSlots &&
          c.realReserveSol >= FILLER.minRealReserveSol &&
          c.buyers.size >= FILLER.minBuyers &&
          multiple <= FILLER.maxPriceMultiple
        ) {
          candidates.push({ mint: e.mint, coin: c, kind: 'filler', score: c.realReserveSol });
        }
      }
      candidates.sort((a, b) => b.score - a.score);

      for (const cand of candidates) {
        if (orders.length >= maxOrders) break;
        if (cand.kind === 'filler' && slotsFree <= FILLER.reservedSlots) continue;
        if (cand.kind !== 'add' && slotsFree <= 0) continue;
        let wantSol =
          cand.kind === 'runner' ? RUNNER.stakeSol : cand.kind === 'add' ? RUNNER.addStakeSol : FILLER.stakeSol;
        if (cand.kind === 'add') {
          const costSol = Number(state.positions.get(cand.mint)!.cost_lamports) / 1e9;
          wantSol = Math.min(wantSol, RUNNER.maxTotalCostSol - costSol);
        }
        const want = BigInt(Math.floor(wantSol * 1e9));
        const cap = state.maxBuyLamports(cand.mint);
        const amount = cap < want ? cap : want;
        if (amount < MIN_BUY_LAMPORTS) continue;
        if (freeCash < amount + txFee) continue;
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: amount,
          max_slippage_bps: cand.kind === 'filler' ? FILLER.buySlippageBps : RUNNER.buySlippageBps,
        });
        freeCash -= amount + txFee;
        cand.coin.lastBuySlot = slot;
        if (cand.kind === 'add') {
          cand.coin.lastAddMultiple = cand.coin.price / cand.coin.startPrice;
        } else {
          slotsFree -= 1;
          cand.coin.entrySlot = slot;
          cand.coin.peakValueMultiple = 1;
          cand.coin.entryMultiple = cand.coin.price / cand.coin.startPrice;
          cand.coin.lastAddMultiple = cand.coin.entryMultiple;
          cand.coin.kind = cand.kind;
          if (cand.kind === 'runner') cand.coin.runnerEntries += 1;
          else cand.coin.fillerUsed = true;
          distinctTraded.add(cand.mint);
        }
      }
      return orders;
    },
  };
}
