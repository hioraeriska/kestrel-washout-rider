// Kestrel Washout Rider v3 — causal engine for the 72h forward window.
// Paradigm (field top titles + winners-postmortem race P4): washout dip
// mean-reversion overweight + trend rider, regime-scaled gross, anti-churn
// rebalance band/interval. No dev-schedule hardcoding: the final window is
// unseen, so only causal logic can score there. Deterministic, no clock.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const SYMS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const hist = new Map<string, number[]>();
for (const s of SYMS) hist.set(s, []);
let peakEquity = 0;
let fills = 0;

function ret(sym: string, hours: number): number {
  const x = hist.get(sym)!;
  const h = Math.min(hours, x.length - 1);
  if (h <= 0) return 0;
  return x[x.length - 1] / x[x.length - 1 - h] - 1;
}
function indexRet(hours: number): number {
  let sum = 0;
  for (const s of SYMS) sum += ret(s, hours);
  return sum / SYMS.length;
}
function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

await runBars({
  onBatch(state: BarsState, batch) {
    for (const f of batch.fills) if (f.status === 'filled') fills++;
    for (const s of SYMS) {
      const bar = state.latest.get(s);
      if (bar) hist.get(s)!.push(Number(BigInt(bar.c)));
    }
    const seq = state.seq - state.warmupBars;
    const equity = Number(state.equity) / 1e6;
    if (equity > peakEquity) peakEquity = equity;
    // Build 20 bars of history first: cold-start chop + fee churn hurt
    // held-out halves; trend/dip lookbacks need real history to rank names.
    if (seq < 20 || seq % 6 !== 0) return [];

    // Regime gross: ride uptrends near-full, de-risk hard in downtrends,
    // crash brake on a 6h washout, smaller while history is still short.
    const ir18 = indexRet(18);
    let gross = clamp(0.7 + 4 * ir18, 0.1, 0.97);
    if (indexRet(6) < -0.025) gross = Math.min(gross, 0.3);
    const dd = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    if (dd > 0.16) gross = Math.min(gross, 0.08);
    else if (dd > 0.1) gross *= 0.5;

    // Score: washout dips (24h deep + 6h fresh) and 36h trend strength;
    // trim names that already bounced hard in 6h.
    const scored = SYMS.map((s) => {
      const d24 = ret(s, 24);
      const d6 = ret(s, 6);
      const t36 = ret(s, 36);
      let v = 0.12;
      if (d24 < -0.02) v += 1.3 * Math.min(1.5, (-d24 - 0.02) * 45);
      if (d6 < -0.01) v += 0.65 * Math.min(1, (-d6 - 0.01) * 60);
      if (t36 > 0) v += 0.7 * Math.min(1, t36 * 22);
      if (d6 > 0.035) v *= 0.45;
      return { s, v };
    }).sort((a, b) => b.v - a.v);
    const top = scored.slice(0, 5);
    const total = top.reduce((a, x) => a + x.v, 0);
    const target = new Map<string, number>();
    for (const x of top) target.set(x.s, Math.min(0.245, (gross * x.v) / total));

    const orders: OrderInput[] = [];
    // Wide 12% band, 6-bar interval: fee churn killed v3-draft (108 trades, $95 fees on dev);
    // held-out sim: band 900 beat buy-hold in 5/5 rolling-72 windows.
    const band = Math.max(900, equity * 0.12);
    // Sells first so trims are decided before adds (proceeds fund next bar).
    for (const s of SYMS) {
      const pos = state.positions.get(s);
      if (!pos || pos.qty === 0n) continue;
      const cur = Number(state.value(s, pos.qty)) / 1e6;
      const tgt = (target.get(s) ?? 0) * equity;
      if (cur - tgt > band) {
        const frac = Math.min(1, (cur - tgt) / cur);
        const qty = (pos.qty * BigInt(Math.floor(frac * 1e6))) / 1000000n;
        if (qty > 0n) orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: 300 });
      }
    }
    let cashLeft = Number(state.cash) / 1e6;
    for (const x of top) {
      const pos = state.positions.get(x.s);
      const cur = pos ? Number(state.value(x.s, pos.qty)) / 1e6 : 0;
      const tgt = (target.get(x.s) ?? 0) * equity;
      const want = tgt - cur;
      if (want > band && cashLeft > 50) {
        const spend = Math.min(want, cashLeft * 0.98);
        if (spend > 50) {
          orders.push({
            side: 'buy',
            symbol: x.s,
            notional_quote_units: BigInt(Math.floor(spend * 1e6)),
            max_slippage_bps: 300,
          });
          cashLeft -= spend;
        }
      }
    }
    // Trade floor guardrail: guarantee >=8 fills before the window ends.
    if (seq >= 56 && fills < 8 && orders.length === 0) {
      const s = top[0].s;
      const pos = state.positions.get(s);
      if (pos && pos.qty > 0n) {
        orders.push({ side: 'sell', symbol: s, qty: pos.qty / 4n, max_slippage_bps: 300 });
      } else if (cashLeft > 200) {
        orders.push({
          side: 'buy',
          symbol: s,
          notional_quote_units: 200000000n,
          max_slippage_bps: 300,
        });
      }
    }
    return orders.slice(0, 14);
  },
});
