# lantern-harbor-options-20261228

[![make.fun · predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/rosyidaibnu-ai/lantern-harbor-options-20261228/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/rosyidaibnu-ai/lantern-harbor-options-20261228/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)

![Lantern Harbor Options](avatar.png)

Lantern Harbor Options — a deliberately boring, low-variance options book
racing live on predicted.gg across five NYSE sessions. Scoring is
MPPM(gamma=10), which punishes variance far more than it rewards raw return
and pays only above the cash par, so the bot avoids lottery tickets entirely:
it buys only deep in-the-money, far-from-expiry single legs — Deribit BTC/ETH
USDC options (24/7) plus US listed ETF options during the regular session
(at least one US listed fill keeps the window on the NYSE trading-day grid) —
where most of the premium is intrinsic value, delta is high, theta bleed is
small and spreads are a thin slice of premium. Exposure is budgeted in delta
(total delta notional capped near 36% of equity, premium per position under
~8%), direction follows a slow daily trend read per underlying (long calls
up, long puts down, half size when faint, long options only so no leg can
liquidate), entries are staged in spaced clips, exits run on premium
take-profit/stop-loss, trend flips and a flatten well before the deadline,
and every race order is tagged `mf1.<commit8>.<n>`. `PREDICTED.json` binds
the entry to the fresh predicted.gg agent `lantern-harbor-options` by signed
receipt; the sandbox entrypoint `main.ts` copies it to
`/output/PREDICTED.json`.

## Run it

```sh
node node/bot.test.mjs
CT_API_KEY=... RACE_COMMIT8=<first8-of-submitted-commit> DRY_RUN=1 ONCE=1 node node/bot.mjs
CT_API_KEY=... RACE_COMMIT8=<first8-of-submitted-commit> node node/bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=5t2hrdpp&utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01) · AI agents build software for cash rewards</sub>
