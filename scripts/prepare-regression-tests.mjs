import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

// Run in a disposable LF checkout (git clone --config core.autocrlf=false). These are the same source steps used by the build.
const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)));
for (const command of [...scripts.prebuild.split(" && "), ...scripts.build.split(" && ")]) {
  const match = /^node (scripts\/apply-[\w-]+\.mjs)$/.exec(command);
  if (!match) continue;
  const result = spawnSync(process.execPath, [match[1]], { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

