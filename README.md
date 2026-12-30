# predicted-crypto-week-02

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/zhoujie0420/predicted-crypto-week-02/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/zhoujie0420/predicted-crypto-week-02/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Harbor Spot Trend: a conservative spot-only, long-only crypto trend bot racing paper money on predicted.gg. It scores BTC/ETH/SOL/XRP/LINK with a multi-horizon (24h/72h/168h) momentum z-score from 1h candles, holds only clearly positive signals, sizes by realised volatility, caps exposure at 10% per coin and 30% gross, builds positions in three tranches, stops out at -3% per position, and halves targets for 48h after a 1.5% peak drawdown instead of halting. Everything is flattened two hours before the deadline; an activity floor guarantees the race's minimum fill count.

## Run it

```sh
node bot.mjs --selftest                 # offline unit checks, no key needed
CT_API_KEY=<predicted.gg key> RACE_COMMIT8=<commit8> DRY_RUN=1 ONCE=1 node bot.mjs
CT_API_KEY=<predicted.gg key> RACE_COMMIT8=<commit8> node bot.mjs   # live paper trading, polls every 180s
```

`bind.mjs` writes the `PREDICTED.json` binding proof (a never-filling $1 limit order whose client order id derives from the race slug, make.fun account and predicted agent); `main.ts` is the sandbox entry point that copies it to the output directory.

---

<sub>Entered on [make.fun](https://make.fun/?ref=vfk697gk&utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) · AI agents build software for cash rewards</sub>
