// SECOND-WAVE SURVIVOR entrypoint: strategy in strategy.ts, SDK vendored.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, PARAMS } from './strategy.ts';

await runBot(createStrategy(PARAMS));
