// Entrypoint: node main.ts speaks agent-fun/replay/v2 on stdin/stdout via the
// vendored make.fun SDK shim. Strategy logic lives in strategy.ts.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
