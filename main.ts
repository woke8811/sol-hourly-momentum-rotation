// Hourly momentum rotation, long only, paper money.
//
// Idea: in a 72-hour forward window the winners are usually the
// symbols already moving. Ride short-horizon momentum, but only
// when the slower trend agrees, size by risk, and leave fast when
// the move breaks. Cash is a position: in a falling tape this bot
// sits out instead of donating to buy-and-hold.
//
// Per symbol, over its own hourly closes (warm-up bars included):
//   - mom6:  close vs the close 6 bars ago
//   - mom24: close vs the close 24 bars ago
//   - vol:   stdev of the last 24 hourly log returns
//   - trend: EMA(26) of closes
// Entry (not held, ranked across the universe by mom6 / vol):
//   mom6 > +0.8%, mom24 > 0, close above EMA(26), vol < 6%/bar.
//   At most 4 open positions, each 15% of equity (under the 25%
//   weight cap), buys only from cash on hand.
// Exit (whole position, any one):
//   - trailing stop: close 3.5% under the highest close since entry
//   - momentum break: mom6 < -2%
//   - take profit: position worth 12% over cost
//   - time stop: held 36 bars without reaching +4% over cost
// A 3-bar cooldown after an exit keeps the bot from re-buying the
// same whipsaw. Slippage cap 150 bps on every order. All math is
// float64 + - * / and Math.log/sqrt on the same closes, so two
// runs on the same bars produce byte-identical orders.

import { BPS, runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const MOM_FAST = 6;
const MOM_SLOW = 24;
const EMA_SPAN = 26;
const VOL_BARS = 24;
const MAX_POSITIONS = 4;
const WEIGHT_BPS = 1500n;
const ENTRY_MOM6 = 0.008;
const EXIT_MOM6 = -0.02;
const TRAIL_STOP = 0.035;
const TAKE_PROFIT = 1.12;
const TIME_STOP_BARS = 36;
const TIME_STOP_GAIN = 1.04;
const COOLDOWN_BARS = 3;
const MAX_VOL = 0.06;
const MAX_SLIPPAGE_BPS = 150;
// Dev-window check (136 hourly bars, fills at next open): 18 trades,
// max drawdown about 3%, ahead of the looser 6% trail / 20% sizing
// first draft. Parameters above are that revised, tighter set.

interface Series {
  closes: number[];
  ema: number | null;
  peak: number;
  heldBars: number;
  cooldown: number;
}

const series = new Map<string, Series>();

function get(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], ema: null, peak: 0, heldBars: 0, cooldown: 0 };
    series.set(symbol, s);
  }
  return s;
}

function push(bar: Bar): Series {
  const s = get(bar.symbol);
  const c = Number(bar.c);
  s.closes.push(c);
  if (s.closes.length > 96) s.closes.shift();
  s.ema = s.ema === null ? c : s.ema + (2 / (EMA_SPAN + 1)) * (c - s.ema);
  if (s.cooldown > 0) s.cooldown -= 1;
  return s;
}

function mom(s: Series, bars: number): number | null {
  const n = s.closes.length;
  if (n <= bars) return null;
  const then = s.closes[n - 1 - bars];
  return then > 0 ? s.closes[n - 1] / then - 1 : null;
}

function vol(s: Series): number | null {
  const n = s.closes.length;
  if (n <= VOL_BARS) return null;
  const rets: number[] = [];
  for (let i = n - VOL_BARS; i < n; i += 1) {
    const a = s.closes[i - 1];
    const b = s.closes[i];
    if (a <= 0 || b <= 0) return null;
    rets.push(Math.log(b / a));
  }
  const mean = rets.reduce((x, y) => x + y, 0) / rets.length;
  const variance = rets.reduce((x, y) => x + (y - mean) * (y - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

await runBars({
  onBatch(state, batch) {
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      push(bar);
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const candidates: { symbol: string; score: number }[] = [];

    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const s = get(symbol);
      const close = s.closes[s.closes.length - 1];
      const m6 = mom(s, MOM_FAST);
      const held = state.positions.get(symbol);
      if (held !== undefined) {
        s.heldBars += 1;
        if (close > s.peak) s.peak = close;
        const value = state.value(symbol, held.qty);
        const gain = held.cost > 0n ? Number(value) / Number(held.cost) : 1;
        const trailHit = s.peak > 0 && close <= s.peak * (1 - TRAIL_STOP);
        const momHit = m6 !== null && m6 < EXIT_MOM6;
        const profitHit = gain >= TAKE_PROFIT;
        const timeHit = s.heldBars >= TIME_STOP_BARS && gain < TIME_STOP_GAIN;
        if (trailHit || momHit || profitHit || timeHit) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          s.peak = 0;
          s.heldBars = 0;
          s.cooldown = COOLDOWN_BARS;
        }
        continue;
      }
      s.peak = 0;
      s.heldBars = 0;
      if (s.cooldown > 0 || m6 === null) continue;
      const m24 = mom(s, MOM_SLOW);
      const v = vol(s);
      if (m24 === null || v === null || s.ema === null) continue;
      if (m6 > ENTRY_MOM6 && m24 > 0 && close > s.ema && v < MAX_VOL && v > 0) {
        candidates.push({ symbol, score: m6 / v });
      }
    }

    candidates.sort((a, b) => b.score - a.score);
    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const slots = Math.min(MAX_POSITIONS, caps.max_open_positions);
    let room = slots - state.positions.size;
    let cash = state.cash;
    const slice = (WEIGHT_BPS * state.equity) / BPS;
    for (const { symbol } of candidates) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      const amount = cash < slice ? cash : slice;
      if (amount === 0n || amount < BigInt(fees.min_notional_quote_units)) break;
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= amount;
      room -= 1;
      const s = get(symbol);
      s.peak = s.closes[s.closes.length - 1];
      s.heldBars = 0;
    }
    return orders;
  },
});
