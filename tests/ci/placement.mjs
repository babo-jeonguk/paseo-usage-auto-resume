import { compareStableVersions, isExactStableVersion } from "../simulation/paseo-versions.mjs";

export function placement(versions) {
  const stable = [...versions].filter(isExactStableVersion);
  const sorted = [...stable].sort(compareStableVersions);
  const newest = sorted.at(-1);
  const jobs = stable.flatMap((paseo) => [
    { platform: "linux", os: "ubuntu-24.04", paseo },
    { platform: "win32", os: "windows-latest", paseo },
  ]);
  jobs.push({ platform: "darwin", os: "macos-latest", paseo: newest });
  return { jobs, oldest: sorted[0], second: sorted[1], newest };
}
