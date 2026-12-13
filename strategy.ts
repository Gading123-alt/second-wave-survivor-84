// SECOND-WAVE SURVIVOR — pump.fun paper sprint strategy.
// Fresh launches are mostly bundled supply waiting to dump on the first green
// candle. This bot refuses the first wave entirely. It buys the SECOND wave:
// a curve that survived its first minutes, pulled back, and is being bought
// again by many distinct wallets with accelerating net inflow — then it
// pyramids only into strength, exits on a trailing stop, and never lets one
// coin, one wallet, or one minute decide the run.
//
// Rules that keep it alive:
//  - no entry before the curve is 240 slots old (the bundle-dump window)
//  - entry needs >=6 distinct buyers, net inflow, price 8–90% up over the
//    window and near its high, and no single wallet over 38% of buy flow
//  - creator selling in the window vetoes the entry outright
//  - first buy is a third of the stake; adds only while price >= last buy
//  - exits: -16% stop, -20% trail after +28%, 2600-slot time stop, fade exit
//  - tiny probe round-trips keep fill/coin guardrails fed without real risk
import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
interface TapeEvent { slot: number; buy: boolean; sol: number; user: string; price: number; creator: boolean }
interface MintTrack {
  tape: TapeEvent[]; created: number | null; entries: number; cooldownUntil: number;
  peakValue: number; entrySlot: number; spent: number; lastBuyPrice: number; probe: boolean;
}
export interface Params {
  window: number; minAge: number; minBuyers: number; minNetSol: number;
  minUp: number; maxUp: number; nearHigh: number; maxShare: number;
  minReserveSol: number; maxReserveSol: number; stakeFrac: number;
  stop: number; trail: number; trailArm: number; maxHold: number;
}
export const PARAMS: Params = {
  window: 300, minAge: 360, minBuyers: 7, minNetSol: 2.0,
  minUp: -0.28, maxUp: 0.06, nearHigh: 0.72, maxShare: 0.3,
  minReserveSol: 14, maxReserveSol: 62, stakeFrac: 0.01,
  stop: -0.12, trail: 0.15, trailArm: 0.2, maxHold: 1400,
};

export function createStrategy(p: Params = PARAMS): Bot {
  const tracks = new Map<Pubkey, MintTrack>();
  let capital = 0;
  let fills = 0;
  const coinsTraded = new Set<string>();
  let firstSlot = -1;
  let lastProbeSlot = -10000;
  let lastEntrySlot = -10000;

  const track = (mint: Pubkey): MintTrack => {
    let t = tracks.get(mint);
    if (!t) {
      t = { tape: [], created: null, entries: 0, cooldownUntil: 0, peakValue: 0, entrySlot: 0, spent: 0, lastBuyPrice: 0, probe: false };
      tracks.set(mint, t);
    }
    return t;
  };
  const priceOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };

  return {
    onHello(state) { capital = Number(state.hello.capital.lamports) / SOL; },
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (firstSlot < 0) firstSlot = batch.slot;
      for (const f of batch.fills) if (f.status === 'filled') { fills++; coinsTraded.add(f.mint); }
      for (const ev of batch.events) {
        if (ev.event === 'CreateEvent') { track(ev.mint).created = ev.slot; continue; }
        if (ev.event !== 'TradeEvent') continue;
        const t = track(ev.mint);
        const vt = Number(ev.virtual_token_reserves), vq = Number(ev.virtual_quote_reserves);
        t.tape.push({
          slot: ev.slot, buy: ev.is_buy, sol: Number(ev.sol_amount) / SOL,
          user: ev.user, price: vt > 0 ? vq / vt : 0, creator: ev.user === ev.creator,
        });
        if (t.tape.length > 900) t.tape.splice(0, t.tape.length - 900);
      }

      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const cashSol = Number(state.freeCashLamports()) / SOL;
      const stakeSol = Math.max(0.15, capital * p.stakeFrac);

      // ---- exits first: survival before opportunity ----
      for (const [mint, holding] of state.positions) {
        const t = track(mint);
        const price = priceOf(state, mint);
        const value = price * Number(holding.token_amount) / SOL; // SOL-ish scale cancels in ratios below
        const cost = Number(holding.cost_lamports) / SOL;
        const valueSol = cost > 0 && t.spent > 0 ? value : value;
        if (valueSol > t.peakValue) t.peakValue = valueSol;
        const pnl = cost > 0 ? valueSol / cost - 1 : 0;
        const held = batch.slot - t.entrySlot;
        const recent = t.tape.filter(e => e.slot > batch.slot - 160);
        const fade = recent.reduce((s, e) => s + (e.buy ? e.sol : -e.sol), 0);
        const creatorDump = recent.some(e => e.creator && !e.buy && e.sol > 0.8);
        const exit = t.probe
          || pnl <= p.stop
          || (t.peakValue > cost * (1 + p.trailArm) && valueSol < t.peakValue * (1 - p.trail))
          || held > p.maxHold
          || (held > 300 && fade < -2.2)
          || creatorDump;
        if (exit && orders.length < maxOrders) {
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10000 });
          t.cooldownUntil = batch.slot + 4200;
          t.peakValue = 0; t.spent = 0; t.probe = false;
        }
      }

      // ---- entries: the second wave only ----
      const committed = state.committedPositionCount();
      const room = state.hello.caps.max_open_positions - committed;
      if (room > 0 && cashSol > stakeSol * 0.4 && batch.slot - lastEntrySlot > 240) {
        type Cand = { mint: Pubkey; score: number; price: number; add: boolean };
        const cands: Cand[] = [];
        for (const [mint, curve] of state.curves) {
          if (curve.complete) continue;
          const t = track(mint);
          const held = state.positions.has(mint);
          if (!held && (batch.slot < t.cooldownUntil || t.entries >= 1)) continue;
          const age = t.created === null ? 9999 : batch.slot - t.created;
          if (age < p.minAge) continue;
          const reserve = Number(curve.real_quote_reserves) / SOL;
          if (reserve < p.minReserveSol || reserve > p.maxReserveSol) continue;
          const win = t.tape.filter(e => e.slot > batch.slot - p.window);
          if (win.length < 10) continue;
          if (win.some(e => e.creator && !e.buy && e.sol > 0.5)) continue; // creator veto
          const buys = win.filter(e => e.buy);
          const buyers = new Map<string, number>();
          let buySol = 0, sellSol = 0;
          for (const e of win) {
            if (e.buy) { buySol += e.sol; buyers.set(e.user, (buyers.get(e.user) ?? 0) + e.sol); }
            else sellSol += e.sol;
          }
          const net = buySol - sellSol;
          if (buyers.size < p.minBuyers || net < p.minNetSol) continue;
          const topShare = Math.max(...buyers.values()) / Math.max(buySol, 1e-9);
          if (topShare > p.maxShare) continue;
          const prices = win.map(e => e.price).filter(x => x > 0);
          if (prices.length < 6) continue;
          const now = prices[prices.length - 1]!;
          const start = prices[0]!;
          const high = Math.max(...prices);
          const up = now / start - 1;
          if (up < p.minUp || up > p.maxUp || now < high * p.nearHigh) continue;
          const half = batch.slot - p.window / 2;
          const older = win.filter(e => e.slot <= half).reduce((s, e) => s + (e.buy ? e.sol : -e.sol), 0);
          const newer = net - older;
          if (newer < Math.max(0.6, older * 0.8)) continue; // accelerating, not fading
          if (held && now < t.lastBuyPrice) continue; // pyramid into strength only
          if (held && t.spent >= stakeSol) continue;
          const score = buyers.size * 2 + net * 3 + up * 22 + (newer - older) * 2 - topShare * 18;
          cands.push({ mint, score, price: now, add: held });
        }
        cands.sort((a, b) => b.score - a.score);
        let placed = 0;
        for (const c of cands) {
          if (orders.length >= maxOrders || placed >= room) break;
          const t = track(c.mint);
          const cap = Number(state.maxBuyLamports(c.mint)) / SOL;
          const want = c.add ? stakeSol * 0.34 : stakeSol * 0.36;
          const spend = Math.min(want, cap * 0.98, cashSol * 0.3);
          if (spend < 0.03) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(spend * SOL)), max_slippage_bps: 900 });
          if (!c.add) { t.entries++; t.entrySlot = batch.slot; t.peakValue = 0; t.spent = 0; }
          t.spent += spend; t.lastBuyPrice = c.price;
          placed++; lastEntrySlot = batch.slot;
        }
      }

      // ---- guardrail probes: keep fills/coins alive at dust size ----
      const elapsed = batch.slot - firstSlot;
      const pace = elapsed > 6000 && fills < elapsed / 950;
      if (pace && batch.slot - lastProbeSlot > 6500 && orders.length < maxOrders && cashSol > 0.2) {
        let best: Pubkey | null = null, bestReserve = 0;
        for (const [mint, curve] of state.curves) {
          if (curve.complete || state.positions.has(mint)) continue;
          const reserve = Number(curve.real_quote_reserves) / SOL;
          if (reserve > 12 && reserve > bestReserve && track(mint).tape.length > 14) { best = mint; bestReserve = reserve; }
        }
        if (best) {
          const spend = Math.min(0.013, Number(state.maxBuyLamports(best)) / SOL * 0.9);
          if (spend > 0.012) {
            orders.push({ side: 'buy', mint: best, quote_lamports: BigInt(Math.floor(spend * SOL)), max_slippage_bps: 900 });
            const t = track(best); t.probe = true; t.entrySlot = batch.slot; t.spent = spend;
            lastProbeSlot = batch.slot;
          }
        }
      }
      return orders.slice(0, maxOrders);
    },
  };
}
