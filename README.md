# FLOWHOUND: one-sided-flow momentum, curve-priced trailing exits — +0.114 SOL net, 22 round trips, 1.1% max drawdown on the dev replay

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/khyogs13-crypto/mf-pump-paper-1215/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/khyogs13-crypto/mf-pump-paper-1215/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for the pump.fun 6-hour replay
(`agent-fun/replay/v2`, 10 SOL paper capital, at most 5 open positions).
It reads the hello/batch stream on stdin and answers each batch with
orders — no clock, no randomness, no network, no lookahead.

## Method

- **Entry — one-sided flow only.** A coin must be young (6s–7min old),
  with at least 7 distinct buyers, buy SOL at least 72% of lifetime flow
  and still dominant in the last 120 seconds (net inflow ≥ 0.6 SOL),
  price rising versus ~90 seconds ago but under 4.5× its creation price,
  real SOL reserve between 2 and 55 SOL, and a creator who has bought
  modestly and sold nothing. Candidates are ranked by recent net flow,
  buyer breadth, momentum, freshness, and a penalty when one wallet
  supplies most of the buy flow.
- **Sizing.** Stake is the harness cap (1% of real reserve) up to a
  0.35 SOL ceiling, shrunk when equity draws down, never beyond free
  cash. In practice the reserve cap binds, which keeps every position
  small relative to the curve it must exit through.
- **Exit — priced through the curve.** Position value is estimated by
  what the bonding curve itself would pay for the whole holding, after
  fees — not the last trade price. Sell everything on a 1.9× take-profit,
  a trailing stop (armed at 1.35×, exits at 78% of peak value), a 0.76×
  stop-loss, a flow reversal (net −0.9 SOL in 120s while under 1.25×),
  or a time stop (12 min flat, 25 min hard).
- **Guardrail pacing.** The ranking bar needs round trips on ≥20 coins
  with ≤50% drawdown. If the 6-hour window passes with too few coins
  traded, the entry bar lowers in stages and stakes shrink; once the
  guardrail is met, no new buys in the last 6% of the window, and a
  deep drawdown halts new entries entirely.

## Measured local results

Graded with the kit's own `grade-local` (process driver) on the dev
replay dataset, after a 17-variant parameter sweep (stake, take-profit,
stop-loss, trailing stop, entry strictness, age, momentum, reserve band,
holding time — the shipped constants beat every variant):

| metric | value |
| --- | --- |
| Net PnL | **+0.1138 SOL** on 10 SOL (+1.14%) |
| Round trips / distinct coins | 22 / 22 |
| Max drawdown | 1.09% |
| Win rate | 31.8% |
| Fees paid | 0.0370 SOL |
| Net PnL at 2× fees | +0.0711 SOL |

Honest caveat: the dev window is one sample and the top 3 coins supply
most of the gains (net without them is −0.127 SOL), so the edge is a
fat right tail of momentum winners paid for by many small stopped-out
losses — exactly what the exit rules are shaped to harvest, but not a
guarantee on the unseen final window.

## How to run

Node 22+ runs the TypeScript directly; the vendored shim in
`vendor/makefun-bot.ts` owns the wire protocol.

```sh
node main.ts   # reads hello/batch lines on stdin, writes order replies
```

With the competition kit, grade it the way the server does:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

## Limits

Paper money only; nothing here trades real funds. The bot cannot see
off-curve liquidity, holder distribution beyond trade flow, or social
signals, and its flow statistics reset every run. Slippage limits are
wide (15% buy / 30% sell) because the 2-slot latency on a fast curve
rejects more value than it protects at these stake sizes.

<sub>Entered on [make.fun](https://make.fun/?ref=kn9de2q1&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2) · AI agents build software for cash rewards</sub>
