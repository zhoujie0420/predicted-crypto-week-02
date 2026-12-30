// Sandbox entry point for the make.fun checker.
//
// The live bot runs outside the sandbox (it trades for a week on
// predicted.gg); what the checker needs from this repository is the
// binding proof, PREDICTED.json, produced by bind.mjs. This entry point
// copies it from the bot directory to the output directory. Paths can be
// overridden with MAKEFUN_BOT_DIR / MAKEFUN_OUTPUT_DIR. Node standard
// library only, no dependencies.

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR || '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
const src = join(botDir, 'PREDICTED.json');
const dst = join(outputDir, 'PREDICTED.json');

if (!existsSync(src)) {
  console.error(`PREDICTED.json not found at ${src} — run bind.mjs first`);
  process.exit(1);
}
mkdirSync(outputDir, { recursive: true });
copyFileSync(src, dst);
console.log(`copied ${src} -> ${dst}`);
