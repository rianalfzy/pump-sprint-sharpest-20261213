// Pump.fun Paper Sprint bot: aggressive dip-bounce momentum reversal.
// Chasing a pump that already ran bought local tops in local grading, so the
// quality tier instead buys an established, liquid coin after a hard dump
// (20-50% in 70 slots) once buy pressure and price bounce back, with a tight
// stop. A small-stake breadth tier banks the 20-coin guardrail.
// Protocol agent-fun/replay/v2: hello gives capital/caps, each batch gives
// events, marks, fills and the account for one slot, and we reply with orders.
// Capital is 10 SOL, at most 5 open positions, and one batch of buys on a mint
// may spend at most 1% of its real SOL reserve, so the 0.50 SOL target stake
// is always clipped by state.maxBuyLamports(mint). Guardrail: a round trip of
// at least 0.01 SOL on at least 20 coins and max drawdown at most 50%.
// Fees are about 1.25% per side plus a small tx fee, latency is 2 slots, so
// entries need a real move and exits must not be too tight. Deterministic:
// no clock, no environment, no Math.random; ties break on the mint string.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const TARGET_STAKE = LAMPORTS_PER_SOL / 2n; // 0.50 SOL per position
const MIN_STAKE = 25_000_000n; // 0.025 SOL: below this the cap is too small
const MAX_POSITIONS = 5;
const MAX_BUYS_PER_BATCH = 3;
const BUY_SLIPPAGE_BPS = 2000;
const SELL_SLIPPAGE_BPS = 3000;
const TAKE_PROFIT = 1.22; // sell value / cost: take the bounce, do not marry it
const STOP_LOSS = 0.95;
const TRAIL_ARM = 1.08; // trailing stop arms above this peak ratio
const TRAIL_GIVEBACK = 0.95; // exit after giving back 5% from the peak
const TIME_STOP_SLOTS = 90; // stale and not winning: recycle the slot
const MAX_HOLD_SLOTS = 240;
const COOLDOWN_SLOTS = 150; // no re-entry right after an exit
const WINDOW = 70; // momentum lookback in slots (about 28 seconds)
const FEE_KEEP = 0.9875; // value left after roughly 125 bps of curve fees

interface TradeRec {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface PriceRec {
  slot: number;
  price: number;
}

interface MintStats {
  firstSlot: number;
  lastSlot: number;
  trades: TradeRec[];
  prices: PriceRec[];
}

interface PositionMeta {
  entrySlot: number;
  peakRatio: number;
}

const stats = new Map<string, MintStats>();
const meta = new Map<string, PositionMeta>();
const boughtMints = new Set<string>();
const roundTripMints = new Set<string>();
const lastExitSlot = new Map<string, number>();

function statsFor(mint: string, slot: number): MintStats {
  let s = stats.get(mint);
  if (s === undefined) {
    s = { firstSlot: slot, lastSlot: slot, trades: [], prices: [] };
    stats.set(mint, s);
  }
  return s;
}

function priceAt(s: MintStats, slot: number): number | null {
  let found: number | null = null;
  for (const p of s.prices) {
    if (p.slot > slot) break;
    found = p.price;
  }
  return found;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const s = statsFor(e.mint, e.slot);
      s.firstSlot = e.slot;
      s.lastSlot = e.slot;
      const vt = Number(BigInt(e.virtual_token_reserves));
      const vq = Number(BigInt(e.virtual_quote_reserves));
      if (vt > 0 && vq > 0) s.prices.push({ slot: e.slot, price: vq / vt });
    } else if (e.event === 'TradeEvent') {
      const s = statsFor(e.mint, e.slot);
      s.lastSlot = e.slot;
      const vt = Number(BigInt(e.virtual_token_reserves));
      const vq = Number(BigInt(e.virtual_quote_reserves));
      if (vt > 0 && vq > 0) {
        const price = vq / vt;
        const last = s.prices[s.prices.length - 1];
        if (last === undefined || last.slot !== e.slot) s.prices.push({ slot: e.slot, price });
        else last.price = price;
      }
      const quote = BigInt(e.quote_amount) > 0n ? e.quote_amount : e.sol_amount;
      s.trades.push({ slot: e.slot, buy: e.is_buy, sol: Number(BigInt(quote)) / 1e9, user: e.user });
    }
  }
  // Prune history older than the windows we read, keeping one older price.
  const cutoff = batch.slot - 420;
  for (const s of stats.values()) {
    while (s.trades.length > 0 && s.trades[0].slot < cutoff) s.trades.shift();
    while (s.prices.length > 1 && s.prices[1].slot < cutoff) s.prices.shift();
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      boughtMints.add(f.mint);
      if (!meta.has(f.mint)) meta.set(f.mint, { entrySlot: batch.slot, peakRatio: 1 });
    } else if (boughtMints.has(f.mint)) {
      roundTripMints.add(f.mint);
      lastExitSlot.set(f.mint, batch.slot);
      meta.delete(f.mint);
    }
  }
}

// Estimated lamports from selling the whole holding into the curve now.
function sellValue(state: BotState, mint: string): number {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (holding === undefined || curve === undefined) return 0;
  const tokens = Number(holding.token_amount);
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  if (tokens <= 0 || vt <= 0 || vq <= 0) return 0;
  const gross = (tokens * vq) / (vt + tokens);
  return gross * FEE_KEEP - Number(state.txFeeLamports());
}

function recentFlow(s: MintStats, slot: number, window: number) {
  let buys = 0;
  let sells = 0;
  let buySol = 0;
  let sellSol = 0;
  let biggestBuy = 0;
  const buyers = new Set<string>();
  for (const t of s.trades) {
    if (t.slot < slot - window) continue;
    if (t.buy) {
      buys += 1;
      buySol += t.sol;
      if (t.sol > biggestBuy) biggestBuy = t.sol;
      buyers.add(t.user);
    } else {
      sells += 1;
      sellSol += t.sol;
    }
  }
  return { buys, sells, buySol, sellSol, biggestBuy, uniqueBuyers: buyers.size };
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const pendingSell = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === 'sell') pendingSell.add(p.order.mint);
  for (const [mint, holding] of state.positions) {
    if (pendingSell.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    let m = meta.get(mint);
    if (m === undefined) {
      m = { entrySlot: batch.slot, peakRatio: 1 };
      meta.set(mint, m);
    }
    const cost = Number(holding.cost_lamports);
    if (cost <= 0) continue;
    const ratio = sellValue(state, mint) / cost;
    if (ratio > m.peakRatio) m.peakRatio = ratio;
    const age = batch.slot - m.entrySlot;
    const s = stats.get(mint);
    const flow = s === undefined ? null : recentFlow(s, batch.slot, 40);
    const fading =
      flow !== null && flow.sellSol > flow.buySol * 1.2 && flow.sells >= 3 && ratio > 1.08 && age > 20;
    const shouldSell =
      (age >= 3 && ratio >= TAKE_PROFIT) ||
      (age >= 3 && ratio <= STOP_LOSS) ||
      (m.peakRatio >= TRAIL_ARM && ratio <= m.peakRatio * TRAIL_GIVEBACK) ||
      (age > TIME_STOP_SLOTS && ratio < 1.02) ||
      age > MAX_HOLD_SLOTS ||
      fading;
    if (shouldSell) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  stake: bigint;
  score: number;
}

function entryOrders(state: BotState, batch: Batch, room: number): OrderInput[] {
  if (room <= 0) return [];
  // Drawdown brake: once the 20-coin guardrail is banked, protect equity;
  // before that, only a deep hole stops new entries.
  let equity = Number(state.cash);
  for (const mint of state.positions.keys()) equity += sellValue(state, mint);
  const equitySol = equity / 1e9;
  if (roundTripMints.size >= 20 && equitySol < 7.5) return [];
  if (equitySol < 6) return [];

  const committed = new Set<string>(state.positions.keys());
  for (const p of state.pending.values()) committed.add(p.order.mint);

  const candidates: Candidate[] = [];
  for (const curve of state.curves.values()) {
    const mint = curve.mint;
    if (curve.complete || committed.has(mint)) continue;
    // Breadth first: until 30 distinct round trips, never re-enter a coin.
    if (roundTripMints.size < 30 && boughtMints.has(mint)) continue;
    const exited = lastExitSlot.get(mint);
    if (exited !== undefined && batch.slot - exited < COOLDOWN_SLOTS) continue;
    const reserveSol = Number(curve.real_quote_reserves) / 1e9;
    if (reserveSol < 10 || reserveSol > 95) continue;
    const cap = state.maxBuyLamports(mint);
    let stake = (cap * 97n) / 100n;
    if (stake > TARGET_STAKE) stake = TARGET_STAKE;
    if (stake < MIN_STAKE) continue;
    const s = stats.get(mint);
    if (s === undefined || batch.slot - s.lastSlot > 6) continue;
    if (batch.slot - s.firstSlot < 300) continue; // established coin, not a fresh rug
    const flow = recentFlow(s, batch.slot, 35); // bounce confirmation, not the dump
    if (flow.buys + flow.sells < 10 || flow.buys < 6) continue;
    if (flow.uniqueBuyers < 5) continue;
    const totalSol = flow.buySol + flow.sellSol;
    if (totalSol <= 0) continue;
    const pressure = flow.buySol / totalSol;
    if (pressure < 0.65) continue;
    if (flow.buySol - flow.sellSol < 0.4) continue;
    if (flow.biggestBuy > flow.buySol * 0.6) continue;
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    if (vt <= 0 || vq <= 0) continue;
    const now = vq / vt;
    const then = priceAt(s, batch.slot - WINDOW);
    const recent = priceAt(s, batch.slot - 25);
    if (then === null || then <= 0 || recent === null || recent <= 0) continue;
    const momentum = now / then - 1;
    if (momentum < -0.5 || momentum > -0.2) continue; // dumped hard in the window
    if (now / recent - 1 < 0.04) continue; // but bouncing in the last 25 slots
    const older = priceAt(s, batch.slot - 300);
    if (older === null || older <= 0 || now / older - 1 < -0.6) continue; // pullback, not collapse
    const score =
      Math.min(-momentum, 1) * 2 +
      pressure +
      Math.min(flow.uniqueBuyers, 12) / 12 +
      Math.min(reserveSol, 50) / 50 +
      Math.min(flow.buySol - flow.sellSol, 3) / 3;
    candidates.push({ mint, stake, score });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  const orders: OrderInput[] = [];
  let free = state.freeCashLamports();
  const txFee = state.txFeeLamports();
  for (const c of candidates) {
    if (orders.length >= Math.min(room, MAX_BUYS_PER_BATCH)) break;
    if (c.stake + txFee > free) continue;
    free -= c.stake + txFee;
    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: c.stake,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
  }
  return orders;
}

// Breadth tier: the strict quality signal above is too rare to bank the
// 20-coin round-trip guardrail alone, so a looser dip-bounce signal trades a
// small 0.02 SOL stake (still above the 0.01 SOL guardrail minimum) until 30
// distinct coins have been bought. It never takes the last two position
// slots, so a quality entry always has room.
const BREADTH_STAKE = 20_000_000n;

function breadthOrders(state: BotState, batch: Batch, exclude: Set<string>): OrderInput[] {
  if (boughtMints.size >= 30) return [];
  const committed = new Set<string>(state.positions.keys());
  for (const p of state.pending.values()) committed.add(p.order.mint);
  const candidates: Candidate[] = [];
  for (const curve of state.curves.values()) {
    const mint = curve.mint;
    if (curve.complete || committed.has(mint) || exclude.has(mint)) continue;
    if (boughtMints.has(mint)) continue;
    const reserveSol = Number(curve.real_quote_reserves) / 1e9;
    if (reserveSol < 3 || reserveSol > 95) continue;
    const cap = state.maxBuyLamports(mint);
    if (cap < BREADTH_STAKE) continue;
    const s = stats.get(mint);
    if (s === undefined || batch.slot - s.lastSlot > 6) continue;
    if (batch.slot - s.firstSlot < 60) continue;
    const flow = recentFlow(s, batch.slot, 35);
    if (flow.buys + flow.sells < 8 || flow.buys < 4) continue;
    if (flow.uniqueBuyers < 4) continue;
    const totalSol = flow.buySol + flow.sellSol;
    if (totalSol <= 0) continue;
    const pressure = flow.buySol / totalSol;
    if (pressure < 0.55) continue;
    if (flow.buySol - flow.sellSol < 0.15) continue;
    if (flow.biggestBuy > flow.buySol * 0.6) continue;
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    if (vt <= 0 || vq <= 0) continue;
    const now = vq / vt;
    const then = priceAt(s, batch.slot - WINDOW);
    const recent = priceAt(s, batch.slot - 25);
    if (then === null || then <= 0 || recent === null || recent <= 0) continue;
    const momentum = now / then - 1;
    if (momentum < -0.45 || momentum > -0.12) continue;
    if (now / recent - 1 < 0.02) continue;
    const score = Math.min(-momentum, 1) * 2 + pressure + Math.min(reserveSol, 50) / 50;
    candidates.push({ mint, stake: BREADTH_STAKE, score });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  const best = candidates[0];
  if (best === undefined) return [];
  if (best.stake + state.txFeeLamports() > state.freeCashLamports()) return [];
  return [
    {
      side: 'buy',
      mint: best.mint,
      quote_lamports: best.stake,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    },
  ];
}

await runBot({
  onBatch(state, batch) {
    ingest(batch);
    const sells = exitOrders(state, batch);
    const committed = state.committedPositionCount();
    const room = MAX_POSITIONS - committed;
    const buys = entryOrders(state, batch, room);
    const taken = new Set<string>(buys.map((o) => o.mint));
    const breadth =
      committed + buys.length < MAX_POSITIONS - 2 ? breadthOrders(state, batch, taken) : [];
    return [...sells, ...buys, ...breadth].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
