import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

// Only these fields leave the runner: no path, environment or log text.
export async function writeEvidence({ lane, paseo, details }) {
  const path = fileURLToPath(new URL(`../../test-results/ci/${lane}.json`, import.meta.url));
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    `${JSON.stringify(
      {
        lane,
        sha: process.env.GITHUB_SHA ?? null,
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        paseo,
        details,
      },
      null,
      2,
    )}\n`,
  );
}
