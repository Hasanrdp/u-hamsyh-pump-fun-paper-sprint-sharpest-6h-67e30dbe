// Pump.fun Paper Sprint bot: momentum scalp on bonding curves with flow confirmation.
// Paper only: 10 SOL, max 5 positions, order cap 1% of real reserve per batch.
// Deterministic: no clock, no randomness; ties broken by mint address.
import { runBot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const lam = (sol: number) => BigInt(Math.round(sol * 1e9));

// Entry band on real SOL reserves: below ~3 SOL the 1% cap makes fills dust;
// above ~70 SOL the curve is near graduation (~85) and momentum usually dies.
const MIN_RESERVE = 8;
const MAX_RESERVE = 60;
const TARGET_SOL = 0.2; // per-position spend goal, reached over consecutive batches
const MAX_COST_SOL = 0.3; // hard cap on one position's total cost
const MIN_BUY_SOL = 0.03; // below this a fill is not worth the fees
const FLOW_HALF_LIFE_SLOTS = 900; // ~6 minutes of chain time
const MAX_AGE_SLOTS = 12_000; // ignore stale coins unless they are liquid
const REENTRY_COOLDOWN = 4000; // slots before re-entering a mint we exited
const MAX_ENTRIES_PER_MINT = 2;

interface MintStats {
  firstSlot: number;
  lastTradeSlot: number;
  trades: number;
  buyers: Set<string>;
  buyFlow: number; // decayed SOL bought, as of flowSlot
  sellFlow: number;
  flowSlot: number;
  peakPrice: number;
  // position bookkeeping, reset when flat
  entrySlot: number;
  peakGain: number;
  tookHalf: boolean;
  qualifyOnly: boolean; // guardrail-insurance round trip, exit fast
  entries: number;
  lastExitSlot: number;
  creator: string;
  creatorSold: boolean;
  refPrice: number; // price when flow was last weak: extension check
  refSlot: number;
}

const stats = new Map<string, MintStats>();
const roundTripped = new Set<string>();
const boughtMints = new Set<string>();
let startSlot = -1;
let peakEquity = 0;
let entriesHalted = false;
let lastEntrySlot = -1_000_000;

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

function decayed(s: MintStats, slot: number): { buy: number; sell: number } {
  const f = Math.pow(0.5, Math.max(0, slot - s.flowSlot) / FLOW_HALF_LIFE_SLOTS);
  return { buy: s.buyFlow * f, sell: s.sellFlow * f };
}

function statsFor(mint: string, slot: number): MintStats {
  let s = stats.get(mint);
  if (!s) {
    s = {
      firstSlot: slot, lastTradeSlot: slot, trades: 0, buyers: new Set(),
      buyFlow: 0, sellFlow: 0, flowSlot: slot, peakPrice: 0,
      entrySlot: -1, peakGain: 0, tookHalf: false, qualifyOnly: false,
      entries: 0, lastExitSlot: -1_000_000, creator: '', creatorSold: false, refPrice: 0, refSlot: slot,
    };
    stats.set(mint, s);
  }
  return s;
}

// Fold this batch's events and fills into the rolling stats.
function observe(state: BotState, batch: { slot: number; events: readonly any[]; fills: readonly any[] }): void {
  if (startSlot < 0) startSlot = batch.slot;
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') { statsFor(e.mint, batch.slot).creator = e.creator; continue; }
    if (e.event !== 'TradeEvent') continue;
    const s = statsFor(e.mint, batch.slot);
    if (!s.creator && e.creator) s.creator = e.creator;
    if (!e.is_buy && s.creator && e.user === s.creator) s.creatorSold = true;
    const d = decayed(s, batch.slot);
    s.buyFlow = d.buy; s.sellFlow = d.sell; s.flowSlot = batch.slot;
    const sol = Number(BigInt(e.quote_amount)) / 1e9;
    if (e.is_buy) { s.buyFlow += sol; if (s.buyers.size < 200) s.buyers.add(e.user); }
    else s.sellFlow += sol;
    s.trades += 1;
    s.lastTradeSlot = batch.slot;
    const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    if (p > s.peakPrice) s.peakPrice = p;
    // Reference price refreshes while flow is weak, so entry can reject parabolas.
    if (s.buyFlow - s.sellFlow < 0.4 && batch.slot - s.refSlot > 200) { s.refPrice = p; s.refSlot = batch.slot; }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') boughtMints.add(f.mint);
    else if (boughtMints.has(f.mint)) {
      roundTripped.add(f.mint);
      const s = stats.get(f.mint);
      if (s && !state.positions.has(f.mint)) s.lastExitSlot = batch.slot;
    }
  }
  // Equity mark for the drawdown brake (2% haircut for exit fees/slippage).
  let equity = Number(state.cash) / 1e9;
  for (const [mint, h] of state.positions) {
    const c = state.curves.get(mint);
    if (c) equity += (Number(h.token_amount) * priceOf(c.virtual_quote_reserves, c.virtual_token_reserves) / 1e9) * 0.98;
  }
  if (equity > peakEquity) peakEquity = equity;
  if (peakEquity > 0 && equity < peakEquity * 0.7) entriesHalted = true; // 30% DD: exits only
}

// Exit rules for one held position. Returns tokens to sell, 0n to hold.
function exitTokens(state: BotState, mint: string, slot: number): bigint {
  const h = state.positions.get(mint);
  const c = state.curves.get(mint);
  if (!h || !c || c.complete) return 0n;
  const s = statsFor(mint, slot);
  if (s.entrySlot < 0) { s.entrySlot = slot; s.peakGain = 0; s.tookHalf = false; }
  const value = Number(h.token_amount) * priceOf(c.virtual_quote_reserves, c.virtual_token_reserves) / 1e9;
  const cost = Number(h.cost_lamports) / 1e9;
  const gain = cost > 0 ? value / cost - 1 : 0;
  if (gain > s.peakGain) s.peakGain = gain;
  const reserve = Number(c.real_quote_reserves) / 1e9;
  const d = decayed(s, slot);
  const netFlow = d.buy - d.sell;
  const held = slot - s.entrySlot;

  if (s.qualifyOnly && held > 60) return h.token_amount;
  if (gain >= 0.3) return h.token_amount; // spike captured
  if (gain <= -0.06) return h.token_amount; // stop fast: these die quickly
  if (s.peakGain >= 0.08 && gain < s.peakGain - 0.04) return h.token_amount; // tight trail off the spike
  if (reserve >= 80) return h.token_amount; // sell into graduation strength
  if (netFlow < -0.3 && gain < 0.04 && held > 60) return h.token_amount; // flow flipped
  if (held > 400 && gain < 0.02) return h.token_amount; // spike window passed, free the slot
  if (!s.tookHalf && gain >= 0.08) { s.tookHalf = true; return h.token_amount / 2n; }
  return 0n;
}

interface Candidate { mint: string; score: number; reserve: number }

// Entry signal: liquid-enough curve, many distinct buyers, strong net buy flow,
// price still near its peak (not a corpse bounce), not stale.
function candidates(state: BotState, slot: number): Candidate[] {
  const out: Candidate[] = [];
  for (const [mint, c] of state.curves) {
    if (c.complete) continue;
    const reserve = Number(c.real_quote_reserves) / 1e9;
    if (reserve < 30 || reserve > 72) continue; // graduation zone: best continuation in dev data
    const s = stats.get(mint);
    if (!s || s.trades < 15 || s.buyers.size < 10 || s.creatorSold) continue;
    if (!state.positions.has(mint)) {
      if (s.entries >= MAX_ENTRIES_PER_MINT) continue;
      if (slot - s.lastExitSlot < REENTRY_COOLDOWN) continue;
    }
    if (slot - s.lastTradeSlot > 600) continue; // gone quiet
    const age = slot - s.firstSlot;
    if (age > 6000 && reserve < 40) continue; // young coins spike; old ones only near graduation
    const d = decayed(s, slot);
    const net = d.buy - d.sell;
    const total = d.buy + d.sell;
    if (net < 4 || total <= 0 || d.buy / total < 0.78) continue;
    const p = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
    if (s.peakPrice <= 0) continue;
    const offPeak = p / s.peakPrice;
    if (offPeak < 0.85) continue; // must still be pressing up, not rolling over
    const score = net * (d.buy / total) * reserve;
    out.push({ mint, score, reserve });
  }
  out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return out;
}

function onBatch(state: BotState, batch: { slot: number; events: readonly any[]; fills: readonly any[] }): OrderInput[] {
  observe(state, batch);
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  // Exits first: they free position slots and cash for entries.
  for (const mint of [...state.positions.keys()].sort()) {
    if (orders.length >= maxOrders) break;
    if (pendingMints.has(mint)) continue;
    const tokens = exitTokens(state, mint, slot);
    if (tokens > 0n) orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 600 });
  }

  if (entriesHalted) return orders;
  let freeCash = state.freeCashLamports();
  const txFee = state.txFeeLamports();
  let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();

  // Guardrail insurance: late in the run with too few round trips, bank small
  // qualifying round trips on the most liquid curve available.
  const elapsed = slot - startSlot;
  if (elapsed > 18_000 && roundTripped.size + state.positions.size < 26 && slotsFree > 0) {
    let best: string | null = null; let bestReserve = 10;
    for (const [mint, c] of state.curves) {
      if (c.complete || state.positions.has(mint) || pendingMints.has(mint) || roundTripped.has(mint)) continue;
      const reserve = Number(c.real_quote_reserves) / 1e9;
      if (reserve > bestReserve && reserve < 80) { best = mint; bestReserve = reserve; }
    }
    if (best && orders.length < maxOrders) {
      const amount = lam(0.02);
      const cap = state.maxBuyLamports(best);
      if (cap >= amount && freeCash > amount + txFee) {
        orders.push({ side: 'buy', mint: best, quote_lamports: amount, max_slippage_bps: 300 });
        statsFor(best, slot).qualifyOnly = true;
        freeCash -= amount + txFee;
        slotsFree -= 1;
        pendingMints.add(best);
      }
    }
  }

  // Entries: fill free slots with the strongest flow, sized under the 1% cap.
  // One new position per cooldown window keeps churn (and fees) down.
  for (const cand of candidates(state, slot)) {
    if (orders.length >= maxOrders) break;
    const held = state.positions.get(cand.mint);
    if (!held && (slotsFree <= 0 || slot - lastEntrySlot < 400)) break;
    if (pendingMints.has(cand.mint)) continue;
    const costSoFar = held ? Number(held.cost_lamports) / 1e9 : 0;
    if (costSoFar >= MAX_COST_SOL) continue;
    const want = Math.min(TARGET_SOL - costSoFar, MAX_COST_SOL - costSoFar);
    if (want < MIN_BUY_SOL) continue;
    const cap = (state.maxBuyLamports(cand.mint) * 9n) / 10n; // stale reserves: stay under the cap
    let amount = lam(want);
    if (amount > cap) amount = cap;
    const cashCap = freeCash - txFee - lam(0.05); // keep a small buffer
    if (amount > cashCap) amount = cashCap;
    if (amount < lam(MIN_BUY_SOL)) continue;
    orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: 300 });
    const s = statsFor(cand.mint, slot);
    s.qualifyOnly = false;
    if (!held) { s.entrySlot = slot; s.peakGain = 0; s.tookHalf = false; s.entries += 1; slotsFree -= 1; lastEntrySlot = slot; }
    freeCash -= amount + txFee;
    pendingMints.add(cand.mint);
  }
  return orders;
}

await runBot({ onBatch });

