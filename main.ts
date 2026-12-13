// Surge-probe pyramid bot for the pump.fun paper replay.
//
// Idea, from the dev window: most coins decay, so a position starts as a tiny
// probe and only earns a bigger ceiling after the recorded curve itself has
// moved in our favour. Entries need broad demand (many distinct buyers) plus
// fresh net buy flow; exits bank part of a spike, trail the rest, and cut
// stale or reversing curves quickly. A late breadth filler loosens the entry
// gate so the run still reaches twenty traded coins in a six-hour window.
import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const PROBE = 0.3 * SOL; // first ticket on a coin, lamports
const FILLER_PROBE = 0.012 * SOL;
const STAKE_MAX = 6 * SOL; // hard ceiling for one coin, however well it does
const EARNED = 45; // ceiling multiplier earned per unit of peak profit
const ADD_EVERY = 3; // slots between pyramid adds on one coin
const STOP_LOSS = -0.12;
const TAKE_PROFIT = 0.3;
const TP_FRACTION = 0.3;
const TRAIL_ARM = 0.15;
const TRAIL = 0.12;
const STALE_SLOTS = 350;
const MAX_HOLD = 1500;

interface Coin {
  created: number;
  creator: string;
  price: number;
  peak: number;
  real: number; // recorded real quote reserve, SOL
  trades: number;
  buyers: Set<string>;
  buyQ: number;
  sellQ: number;
  creatorSold: number;
  complete: boolean;
  flow: Array<[number, number]>; // [slot, signed SOL]
  realHist: Array<[number, number]>;
  holdings: Map<string, number>;
  firstBuyers: Set<string>;
  exits: number;
}

interface Held {
  entrySlot: number;
  entryReal: number;
  peak: number;
  lastAdd: number;
  banked: boolean;
  filler: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const tradedCoins = new Set<string>();
const fillerMints = new Set<string>();
let firstSlot = -1;

function netFlow(coin: Coin, slot: number, window: number): number {
  let sum = 0;
  for (const [at, q] of coin.flow) if (at >= slot - window) sum += q;
  return sum;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const touched = new Set<string>();

    for (const e of batch.events) {
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          created: e.slot,
          creator: e.creator,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          peak: 0,
          real: 0,
          trades: 0,
          buyers: new Set(),
          buyQ: 0,
          sellQ: 0,
          creatorSold: 0,
          complete: false,
          flow: [],
          realHist: [],
          holdings: new Map(),
          firstBuyers: new Set(),
          exits: 0,
        });
        const c = coins.get(e.mint)!;
        c.peak = c.price;
        continue;
      }
      const coin = coins.get(e.mint);
      if (!coin) continue;
      if (e.event === 'CompleteEvent') {
        coin.complete = true;
        continue;
      }
      coin.price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
      coin.peak = Math.max(coin.peak, coin.price);
      coin.real = Number(e.real_quote_reserves) / SOL;
      coin.trades += 1;
      const q = Number(e.quote_amount) / SOL;
      const tok = Number(e.token_amount);
      if (e.is_buy) {
        if (!coin.buyers.has(e.user) && slot <= coin.created + 5) coin.firstBuyers.add(e.user);
        coin.buyers.add(e.user);
        coin.buyQ += q;
        coin.holdings.set(e.user, (coin.holdings.get(e.user) ?? 0) + tok);
      } else {
        coin.sellQ += q;
        coin.holdings.set(e.user, (coin.holdings.get(e.user) ?? 0) - tok);
        if (e.user === coin.creator) coin.creatorSold += q;
      }
      coin.realHist.push([slot, coin.real]);
      while (coin.realHist.length && coin.realHist[0][0] < slot - 700) coin.realHist.shift();
      coin.flow.push([slot, e.is_buy ? q : -q]);
      while (coin.flow.length && coin.flow[0][0] < slot - 900) coin.flow.shift();
    }

    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      tradedCoins.add(fill.mint);
      const coin = coins.get(fill.mint);
      if (fill.side === 'buy' && coin && !held.has(fill.mint)) {
        held.set(fill.mint, {
          entrySlot: slot,
          entryReal: coin.real,
          peak: coin.price,
          lastAdd: slot,
          banked: false,
          filler: fillerMints.has(fill.mint),
        });
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) {
        held.delete(mint);
        const coin = coins.get(mint);
        if (coin) coin.exits += 1;
      }
    }

    let equity = Number(state.cash);
    for (const [mint, pos] of state.positions) {
      const coin = coins.get(mint);
      if (coin) equity += Number(pos.token_amount) * coin.price * 0.9875;
    }
    const spendable = Math.max(0, Number(state.cash) * 0.9);

    const orders: OrderInput[] = [];
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // Exits first, then earned adds, on every coin we hold.
    for (const [mint, pos] of state.positions) {
      const coin = coins.get(mint);
      const meta = held.get(mint);
      if (!coin || !meta || pendingMints.has(mint)) continue;
      meta.peak = Math.max(meta.peak, coin.price);
      const avg = Number(pos.cost_lamports) / Number(pos.token_amount);
      const pnl = avg > 0 ? coin.price / avg - 1 : 0;
      const age = slot - meta.entrySlot;
      const flow = netFlow(coin, slot, 100);

      let sellFraction = 0;
      if (pnl <= STOP_LOSS) sellFraction = 1;
      else if (meta.peak > avg * (1 + TRAIL_ARM) && coin.price < meta.peak * (1 - TRAIL)) sellFraction = 1;
      else if (age > STALE_SLOTS && coin.real < meta.entryReal + 1.5 && pnl < 0.08) sellFraction = 1;
      else if (age > MAX_HOLD && pnl < 0) sellFraction = 1;
      else if (flow < -2 && pnl < 0.05) sellFraction = 1;
      else if (pnl >= TAKE_PROFIT) {
        // Bank a slice of the spike; if price stays above the line the next
        // batches bank more, leaving a shrinking runner behind.
        sellFraction = TP_FRACTION;
        meta.banked = true;
      }

      if (sellFraction > 0) {
        // Never leave dust behind: a leftover worth a few hundredths of a SOL
        // cannot be sold for more than its fees and would squat in one of the
        // five position slots for the rest of the run.
        const positionValue = Number(pos.token_amount) * coin.price;
        if (positionValue < 0.04 * SOL) sellFraction = 1;
        const tokens = (pos.token_amount * BigInt(Math.round(sellFraction * 100))) / 100n;
        if (tokens > 0n) {
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 3000 });
        }
        continue;
      }

      // Pyramid only into proof: price above our average, the recorded curve
      // has grown since entry, and we are still near the peak.
      const peakPnl = avg > 0 ? meta.peak / avg - 1 : 0;
      const ceiling = Math.min(STAKE_MAX, PROBE * (1 + EARNED * Math.max(0, peakPnl)), equity * 0.35);
      const cost = Number(pos.cost_lamports);
      if (
        !meta.filler &&
        slot - meta.lastAdd >= ADD_EVERY &&
        cost < ceiling &&
        pnl > 0 &&
        coin.real >= meta.entryReal + 2 &&
        coin.price >= meta.peak * 0.88 &&
        orders.length < 14
      ) {
        const cap = Number(state.maxBuyLamports(mint));
        const spend = Math.min(cap, ceiling - cost, spendable);
        if (spend >= 0.01 * SOL) {
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(spend)), max_slippage_bps: 5000 });
          meta.lastAdd = slot;
        }
      }
    }

    // Fresh probes. The gate loosens late in the window if breadth is short.
    const needBreadth = tradedCoins.size < Math.min(26, (26 * elapsed) / 54000);
    let openCount = state.committedPositionCount();
    const candidates: Array<[number, string]> = [];
    for (const mint of touched) {
      const coin = coins.get(mint);
      if (!coin || coin.complete || pendingMints.has(mint)) continue;
      if (state.positions.has(mint) || coin.exits >= 3) continue;
      if (slot - coin.created > 3000) continue;
      if (coin.real < 5 || coin.real > 75) continue;
      if (coin.buyers.size < 50) continue;
      if (coin.creatorSold > 0) continue;
      const total = coin.buyQ + coin.sellQ;
      if (total > 0 && coin.buyQ / total < 0.5) continue;
      if (coin.price < coin.peak * 0.8) continue;
      const flow = netFlow(coin, slot, 100);
      if (flow < 3) continue;
      let pastReal = 0;
      for (const [at, r] of coin.realHist) if (at <= slot - 100) pastReal = r;
      // The curve must be absorbing real money right now, not merely have
      // done so earlier: at least 12 SOL of reserve growth in 100 slots.
      if (coin.real - pastReal < 12) continue;
      let heldTok = 0;
      let bundleTok = 0;
      for (const [user, tok] of coin.holdings) {
        if (tok > 0) {
          heldTok += tok;
          if (coin.firstBuyers.has(user)) bundleTok += tok;
        }
      }
      if (heldTok > 0 && bundleTok / heldTok > 0.1) continue;
      candidates.push([flow + coin.real * 0.1, mint]);
    }
    candidates.sort((a, b) => b[0] - a[0]);
    for (const [, mint] of candidates) {
      if (openCount >= 5 || orders.length >= 16) break;
      const cap = Number(state.maxBuyLamports(mint));
      const spend = Math.min(cap, PROBE, spendable);
      if (spend < 0.01 * SOL) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(spend)), max_slippage_bps: 5000 });
      openCount += 1;
    }

    if (needBreadth && openCount < 3 && orders.length < 16) {
      const fillerCandidates: Array<[number, string]> = [];
      for (const mint of touched) {
        const coin = coins.get(mint);
        if (!coin || coin.complete || pendingMints.has(mint)) continue;
        if (state.positions.has(mint) || coin.exits >= 2) continue;
        if (orders.some((o) => o.mint === mint)) continue;
        if (slot - coin.created > 6000) continue;
        if (coin.real < 3 || coin.real > 65 || coin.buyers.size < 20) continue;
        if (coin.creatorSold > 0) continue;
        if (coin.price < coin.peak * 0.7) continue;
        if (netFlow(coin, slot, 100) < 1) continue;
        fillerCandidates.push([coin.buyers.size, mint]);
      }
      fillerCandidates.sort((a, b) => b[0] - a[0]);
      const pick = fillerCandidates[0];
      if (pick) {
        const cap = Number(state.maxBuyLamports(pick[1]));
        const spend = Math.min(cap, FILLER_PROBE, spendable);
        if (spend >= 0.01 * SOL) {
          orders.push({ side: 'buy', mint: pick[1], quote_lamports: BigInt(Math.floor(spend)), max_slippage_bps: 5000 });
          fillerMints.add(pick[1]);
        }
      }
    }

    return orders.slice(0, 16);
  },
});
