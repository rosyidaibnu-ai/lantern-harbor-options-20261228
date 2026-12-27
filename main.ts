// Sandbox entrypoint for predicted-options-all-week-01 (program/v1, Node 22, standard library only).
// Copies PREDICTED.json from the repository root (/bot) to /output/PREDICTED.json.
// Lantern Harbor Options is our entry: the sandbox side only copies PREDICTED.json,
// the proof of the bot's bind receipt on predicted.gg, while the live low-variance
// deep-ITM options strategy itself runs in node/bot.mjs on our own infrastructure.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  copyFileSync(join(BOT_DIR, 'PREDICTED.json'), join(OUTPUT_DIR, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
