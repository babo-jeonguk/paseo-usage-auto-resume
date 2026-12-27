// usage: node tests/simulation/lanes.mjs <pr|weekly>. Prints the profile's lanes as a GitHub Actions matrix.
import { pathToFileURL } from 'node:url';
import { placement } from '../ci/placement.mjs';
import { paseoPackages } from './paseo-versions.mjs';

export const PROVIDERS = ['claude', 'codex', 'antigravity', 'opencode'];

export function lanes(profile, versions = paseoPackages.keys()) {
  if (!['pr', 'weekly'].includes(profile)) throw new Error(`Unknown profile: ${profile}`);
  const { jobs, oldest, second, newest } = placement(versions);
  const checks = jobs.flatMap(job => {
    const full = profile === 'weekly' && job.platform === 'linux' && [oldest, newest].includes(job.paseo);
    return PROVIDERS.map(provider => ({ ...job, provider, suite: full ? 'full' : 'smoke' }));
  });
  if (profile === 'pr') return checks;
  // Codex and Antigravity change how Paseo runs them after the oldest line.
  const target = jobs.find(job => job.platform === 'linux' && job.paseo === second);
  if (!target) throw new Error('Weekly upgrades require two pinned Paseo versions');
  return checks.concat(['codex', 'antigravity'].map(provider => ({ ...target, provider, suite: 'upgrade', upgradeFrom: oldest })));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify({ include: lanes(process.argv[2]) }));
}
