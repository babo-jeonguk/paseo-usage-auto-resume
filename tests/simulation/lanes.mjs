// usage: node tests/simulation/lanes.mjs <pr|weekly>. Prints the profile's lanes as a GitHub Actions matrix.
import { pathToFileURL } from 'node:url';
import { compareStableVersions, isExactStableVersion, paseoPackages } from './paseo-versions.mjs';

export const PROVIDERS = ['claude', 'codex', 'antigravity', 'opencode'];
const RUNNERS = { linux: 'ubuntu-24.04', win32: 'windows-latest' };
const lane = (platform, paseo, provider, suite, more = {}) => ({ os: RUNNERS[platform], platform, paseo, provider, suite, ...more });

export function lanes(profile, versions = paseoPackages.keys()) {
  const stable = [...versions].filter(isExactStableVersion).sort(compareStableVersions), oldest = stable[0], newest = stable.at(-1);
  if (profile === 'pr') return [lane('linux', oldest, 'claude', 'smoke'), lane('linux', newest, 'codex', 'smoke')];
  if (profile !== 'weekly') throw new Error(`Unknown profile: ${profile}`);
  return [
    ...PROVIDERS.flatMap((provider) => stable.map((paseo) => lane('linux', paseo, provider, [oldest, newest].includes(paseo) ? 'full' : 'smoke'))),
    // Codex and Antigravity change how Paseo runs them after the oldest line.
    ...['codex', 'antigravity'].map((provider) => lane('linux', stable[1], provider, 'upgrade', { upgradeFrom: oldest })),
    lane('win32', oldest, 'codex', 'smoke'), lane('win32', newest, 'claude', 'smoke'),
  ];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify({ include: lanes(process.argv[2]) }));
}
