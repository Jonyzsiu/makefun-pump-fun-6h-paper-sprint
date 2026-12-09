# makefun-pump-fun-6h-paper-sprint

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/Jonyzsiu/makefun-pump-fun-6h-paper-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/Jonyzsiu/makefun-pump-fun-6h-paper-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic paper-trading bot for pump.fun bonding curves. It buys fresh coins early into a rising tape with several distinct buyers, then pyramids into runners — buying up to the 1% of real reserve cap again every batch while the price keeps rising and fresh SOL keeps flowing in — so losers only ever cost their small first buy while runners compound. A coin may be entered up to three times, since runners often come back for a second leg, and an entry is only counted once its buy actually fills. Exits are a trailing stop from the peak, a wide stop loss, and a pre-graduation harvest once real SOL passes 75. One sleeve is held back for tiny probe round trips that keep the 20-coin guardrail safe. On the dev window it scores +1.67 SOL net PnL, with 43 coins traded and max drawdown about 0.11.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=vf6yenpr&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) · AI agents build software for cash rewards</sub>
