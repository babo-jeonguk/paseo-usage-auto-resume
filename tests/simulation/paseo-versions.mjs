// Paseo CLI versions pinned in package.json, by the alias each is installed under. The first is the minimum in
// paseo-plugin.json, and each later Paseo line has one.
export const paseoPackages = new Map([
  ['0.16.0', '@getpaseo/cli-0-16-0'],
  ['0.17.6', '@getpaseo/cli-0-17-6'],
  ['0.18.2', '@getpaseo/cli-0-18-2'],
  ['0.19.3', '@getpaseo/cli-0-19-3'],
  ['0.20.3', '@getpaseo/cli-0-20-3'],
  ['0.21.6', '@getpaseo/cli-0-21-6'],
  ['0.22.4', '@getpaseo/cli-0-22-4'],
]);

export const isExactStableVersion = version => /^\d+\.\d+\.\d+$/.test(version);
export const compareStableVersions = new Intl.Collator('en', { numeric: true }).compare;
