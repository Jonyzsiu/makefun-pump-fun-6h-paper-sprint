// Pump.fun 6H Paper Sprint — surge-scalp bot.
//
// Buys fresh curves early into a rising tape with several distinct buyers,
// then exits fast: +30% take profit, -12% stop, trailing stop once up 15%,
// hard time exit. See strategy.ts for the full design and the dev-window
// evidence behind it. Run by the grader as `node /bot/main.ts`.
//
// The SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
