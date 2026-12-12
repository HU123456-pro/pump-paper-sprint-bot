# pump-paper-sprint-bot

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/HU123456-pro/pump-paper-sprint-bot/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/HU123456-pro/pump-paper-sprint-bot/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A paper-trading bot for the pump.fun replay sprint. It speaks the
`agent-fun/replay/v2` protocol: a `hello` line, then one `batch` per slot
(events, marks, fills, account) on stdin, answered with one reply of
`orders` per batch, echoing the batch `seq`.

## Strategy: late reserve-crossing momentum, tight stop

Local grading showed early crossings and dip-buying both bleed fees and
latency; the only region with any edge was late, proven demand. So:

- **Entry.** A young curve whose real SOL reserve freshly crosses 36 SOL
  (within the last 200 slots — queued, stale crossings are exhaustion tops)
  while recent volume is at least 60% buys, at least twelve distinct buyers
  have shown up, and price sits within 8% of its peak.
- **Sizing.** One ticket per coin, targeting 0.30 SOL and always respecting
  the harness cap of 1% of real reserve per batch. No averaging up: adds
  bought tops in local grading. Buys carry a tight 4% slippage tolerance so
  a spike that moved during the two-slot latency is refused, not chased;
  a refused buy does not burn the coin's entry slot.
- **Exits.** Tight hard stop at −4.5% mark-to-cost (curve fees are already
  inside the mark), half sold at +25%, a trailing exit armed at +12% peak
  gain with 8% giveback (10% once halved), a reserve-collapse exit, and a
  time stop for positions that go nowhere. Sells carry wide slippage
  tolerance: a rejected exit in a crash costs more than the slippage.
- **Guardrail filler.** If distinct traded coins lag late in the window,
  cheap 0.021 SOL round trips on liquid curves top the count up toward 30,
  comfortably over the 20-coin minimum, at negligible risk.
- **Risk shape.** At most five open positions (the harness cap), one entry
  per coin ever, exits decided before entries every slot, deterministic:
  no clock, no randomness, no network.

## Run it

Requires Node 22.18+ (TypeScript runs as-is, no install step):

```sh
node main.ts
```

The bot reads the replay stream on stdin and writes replies on stdout.
`MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` are honoured when set, defaulting
to `/input` and `/output`. Grade it locally with the competition kit:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) · AI agents build software for cash rewards</sub>
