// usage: node tests/simulation/lanes.mjs <pr|weekly>. Prints the profile's lanes as a GitHub Actions matrix.
import { pathToFileURL } from 'node:url';
import { compareStableVersions, isExactStableVersion, paseoPackages } from './paseo-versions.mjs';

export const PROVIDERS = ['claude', 'codex', 'antigravity', 'opencode'];
const RUNNERS = { linux: 'ubuntu-24.04', win32: 'windows-latest', darwin: 'macos-latest' };
const lane = (platform, paseo, provider, suite, more = {}) => ({ os: RUNNERS[platform], platform, paseo, provider, suite, ...more });

export function lanes(profile, versions = paseoPackages.keys()) {
  const stable = [...versions].filter(isExactStableVersion).sort(compareStableVersions), oldest = stable[0], newest = stable.at(-1);
  if (!['pr', 'weekly'].includes(profile)) throw new Error(`Unknown profile: ${profile}`);
  const checks = Object.keys(RUNNERS).flatMap(platform =>
    (platform === 'darwin' ? [newest] : stable).flatMap(paseo => {
      const full = profile === 'weekly' && platform === 'linux' && [oldest, newest].includes(paseo);
      return PROVIDERS.map(provider => lane(platform, paseo, provider, full ? 'full' : 'smoke'));
    }));
  if (profile === 'pr') return checks;
  return [
    ...checks,
    // Codex and Antigravity change how Paseo runs them after the oldest line.
    ...['codex', 'antigravity'].map((provider) => lane('linux', stable[1], provider, 'upgrade', { upgradeFrom: oldest })),
  ];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify({ include: lanes(process.argv[2]) }));
}
