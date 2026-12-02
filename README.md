# Stocks Rider

A trading bot for the make.fun competition
`stocks-race-24h-20261202-0400` ("Race a tokenized stock trading bot live
for 24 hours", protocol `agent-fun/bars-replay/v1`). It trades the four
xStocks — NVDAX, QQQX, SPYX, TSLAX — against USDC, long only, starting
from 1,000 USDC of paper money.

## Strategy

One-minute bars of these xStocks are mostly noise: a full round trip costs
~42 bps in fees, slippage and price impact, while a typical 1-minute move
is only a few bps. Fast trend systems churn themselves to death on this
window (every kit baseline except buy-and-hold loses money, and
buy-and-hold makes only 4 trades, under the 20-trade guardrail). This bot
waits for a genuine multi-hour trend and rides it in slices:

- **Entry:** EMA-24 above a rising EMA-96, with the trailing 30-bar
  return above +15 bps. The position is built in 3 equal slices (one per
  bar) of 30% of equity in total, so one noisy bar cannot fill the whole
  size and a trend that dies at once leaves only a third exposed.
- **Scale-out:** 40% of the position at +100 bps over cost, a further 30%
  of the original size at +200 bps; the last 30% rides behind a 150 bps
  trailing stop from the highest close since entry.
- **Rest:** after a full exit the symbol rests for 240 bars before it may
  enter again — re-entering the same leg at a higher price after a
  stop-out is what turns a winning trend into churn, so the bot only ever
  rides a leg once.
- **No new entries** in the final 60 bars of the 1440-bar window.

Everything is integer math (`bigint`) over the bars seen so far: no clock,
no randomness, no network, no environment reads. The bot is a pure
deterministic function of the bar stream, so its two graded runs agree
byte for byte.

## Layout

- `main.ts` — the bot (entrypoint, run as `node main.ts`)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's TypeScript
  SDK shim (`sdk/makefun-bars.ts`), as the kit instructs

## Local grade (dev window)

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

Result on the dev window (2026-12-02 kit):

- net PnL **+6.584012 USDC** (return +0.66%; 90% interval +2.12 .. +11.04)
- 23 trades over 4 symbols, win rate 0.60, **0 rejected orders**
- max drawdown 0.00984 (0.98%), exposure 0.62, Sharpe 0.023
- fees 3.018058 USDC; net PnL at 2x fees +3.558638 USDC (still positive)
- guardrails met (trades ≥ 20, drawdown ≤ 25%)
- two executions reproduced byte for byte
