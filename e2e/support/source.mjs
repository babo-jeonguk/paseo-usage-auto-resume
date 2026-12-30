import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Paseo makes a partial clone of a plugin source. From a repository that lacks part of its history, that clone kept
// starting Git without end.
export function refuseShallowSource(source) {
  if (!source.startsWith("file://")) return;
  const path = fileURLToPath(source);
  if (
    execFileSync("git", ["-C", path, "rev-parse", "--is-shallow-repository"], {
      encoding: "utf8",
    }).trim() === "false"
  )
    return;
  throw new Error(
    `${path} is a shallow clone, which Paseo cannot install from. Fetch its complete history first: git fetch --unshallow (in GitHub Actions, check out with fetch-depth: 0)`,
  );
}
