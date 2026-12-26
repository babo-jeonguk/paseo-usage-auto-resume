// What a provider update decides, without I/O: which release to try, what the finished jobs say, and the texts on GitHub.
import { compareStableVersions, isExactStableVersion } from '../simulation/paseo-versions.mjs';
import { PROVIDERS } from './catalog.mjs';

// The workflow steps that can fail because of the release itself. Any other failed step says nothing about it.
export const STAGES = {
  'Install the candidate CLI': 'install',
  'Check launch and account': 'account',
  'Simulate usage limits': 'simulation',
};

export function npmReleases({ 'dist-tags': tags, versions, time }) {
  if (!isExactStableVersion(tags?.latest) || !versions || !time) throw new Error('the npm registry answer has no stable latest tag, versions or times');
  return Object.entries(versions)
    .filter(([version, { deprecated }]) => isExactStableVersion(version) && !deprecated && compareStableVersions(version, tags.latest) <= 0)
    .map(([version]) => ({ version, published: Date.parse(time[version]) }));
}

export const githubReleases = (releases) => releases
  .map(({ tag_name: tag, draft, prerelease, published_at: published }) => ({ version: tag.replace(/^v/, ''), draft, prerelease, published: Date.parse(published) }))
  .filter(({ version, draft, prerelease }) => isExactStableVersion(version) && !draft && !prerelease);

export const selectCandidate = (releases, pinned, now, minAgeMs) => releases
  .filter(({ version, published }) => compareStableVersions(version, pinned) > 0 && now - published >= minAgeMs)
  .map(({ version }) => version).sort(compareStableVersions).at(-1) ?? null;

export function judgeLanes(lanes, jobs) {
  const failures = [], incomplete = [];
  for (const { name } of lanes) {
    const [job, ...others] = jobs.filter((each) => each.name === name);
    const stage = STAGES[job?.steps?.find(({ conclusion }) => conclusion === 'failure')?.name];
    if (!job || others.length) incomplete.push(name);
    else if (job.conclusion === 'failure' && stage) failures.push({ lane: name, stage });
    else if (job.conclusion !== 'success') incomplete.push(name);
  }
  return { result: incomplete.length ? 'incomplete' : failures.length ? 'failed' : 'passed', failures, incomplete };
}

const MARKER = /<!-- (provider-update(?:-failure)?) provider=(\S+) version=(\S+) -->/g;
const marker = (kind, { provider, candidate }) => `<!-- ${kind} provider=${provider} version=${candidate} -->`;
const markedVersions = (texts, kind, provider) => texts.flatMap((text) => [...text.matchAll(MARKER)])
  .filter(([, foundKind, foundProvider]) => foundKind === kind && foundProvider === provider).map(([, , , version]) => version);

export const proposedVersions = (body, provider) => markedVersions([body], 'provider-update', provider);
export const failedVersions = (texts, provider) => markedVersions(texts, 'provider-update-failure', provider);

export const branchOf = ({ provider, candidate }, { GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt }) => `chore/provider-update-${provider}-${candidate}-${run}-${attempt}`;
// The release a branch of `branchOf` proposes, or undefined for a branch of any other name.
export function branchVersion(branch, provider) {
  const [, name, version] = /^chore\/provider-update-([a-z]+)-(\d+\.\d+\.\d+)-\d+-\d+$/.exec(branch) ?? [];
  return name === provider ? version : undefined;
}

// What `gh pr create` prints when the repository does not let Actions open pull requests.
export const isCreationDisabled = (message) => message.includes('GitHub Actions is not permitted to create or approve pull requests');

export function waitingText({ provider, branch, title, body, passed }, { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repository }) {
  const query = new URLSearchParams({ expand: '1', ...(title && { title, body }) });
  const { name } = PROVIDERS[provider];
  return `### ${name}: branch waiting for a pull request

No pull request was opened. The branch \`${branch}\` holds the pins of a release that passed. [Open the pull request](${server}/${repository}/compare/main...${branch}?${query}), or delete the branch. Until then newer releases are checked but not pushed.
${passed ? `
${name} ${passed.candidate} passed in [this run](${passed.runUrl}) and was not pushed.
` : ''}`;
}

export const prTitle = ({ provider, candidate }) => `chore(providers): pin ${PROVIDERS[provider].name} ${candidate}`;
export const failureTitle = (provider) => `${PROVIDERS[provider].name} update fails the provider checks`;

const facts = ({ provider, candidate, pinned, runUrl }) => `- Pinned: ${pinned}
- Candidate: ${candidate}
- Release notes: ${PROVIDERS[provider].notes(candidate)}
- Run: ${runUrl}`;

export const prBody = ({ tested, older = [], ...update }) => `${marker('provider-update', update)}
Moves the test pin of ${PROVIDERS[update.provider].name} from \`${update.pinned}\` to \`${update.candidate}\`. The pins in this pull request are the ones the run installed.

${facts(update)}
- Checked on: ${tested}

Passed:
${update.lanes.map(({ name }) => `- ${name}`).join('\n')}

Checks on a pull request opened by GitHub Actions wait for a maintainer to select **Approve workflows to run**.${older.length ? ` This replaces ${older.map((number) => `#${number}`).join(', ')}; close what it replaces.` : ''}
`;

export const failureText = ({ failures, owner, ...update }) => `${marker('provider-update-failure', update)}
${owner ? `@${owner} ` : ''}${PROVIDERS[update.provider].name} **${update.candidate}** failed the provider checks. The pin stays at **${update.pinned}**.

${facts(update)}

Failed:
${failures.map(({ lane, stage }) => `- ${lane}: ${stage}`).join('\n')}
`;
