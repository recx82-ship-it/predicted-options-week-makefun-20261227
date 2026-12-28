// Steady Options Week — sandbox entrypoint.
// The grader runs this offline; its only job is to copy the bind-by-receipt
// file PREDICTED.json from the repository root to /output/PREDICTED.json,
// byte for byte. All live trading happens outside the sandbox in
// node/bot.mjs against the predicted.gg paper-trading API.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

// In the sandbox the repo is mounted at /bot; locally the file sits beside
// this script. Prefer the sandbox path when it exists.
const candidates = ["/bot/PREDICTED.json", join(here, "PREDICTED.json")];
const source = candidates.find((p) => existsSync(p));
if (!source) {
  throw new Error("PREDICTED.json not found next to main.ts or at /bot");
}

mkdirSync("/output", { recursive: true });
copyFileSync(source, "/output/PREDICTED.json");
console.log(`copied ${source} -> /output/PREDICTED.json`);
