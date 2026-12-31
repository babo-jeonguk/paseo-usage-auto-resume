# Isolated daemon simulation

Installs the checked-out commit into a real, isolated Paseo daemon and drives it with one real provider CLI against a fake model API. A run covers one Paseo version and one provider. What is real and what is replaced is described in the [end-to-end README](../../e2e/README.md#what-is-real-and-what-is-fake); both share its code. Releases, the web app and updates from a published release are checked by the [end-to-end run](../../e2e/README.md#run-on-github), outside the Check workflow.

## Run

Needs Node 24, Git, the provider's CLI and the pinned Paseo versions:

```bash
npm ci --prefix tests/simulation --ignore-scripts
node tests/simulation/run.mjs --paseo 0.18.2 --provider claude --cli-path "$(command -v claude)"
```

| Option                       | Meaning                                                                                  |
| ---------------------------- | ---------------------------------------------------------------------------------------- |
| `--paseo`                    | A version in [paseo-versions.mjs](paseo-versions.mjs)                                    |
| `--provider`                 | `claude`, `codex`, `antigravity` or `opencode`                                           |
| `--cli-path`                 | The provider's native executable. On Windows, the `.exe` and not the npm `.cmd` launcher |
| `--suite`                    | `smoke` (default) or `full`; see [Suites](#suites)                                       |
| `--upgrade-from`             | Makes the reservations on this Paseo version, then continues them on `--paseo`           |
| `--expect-cli`               | Fails unless the CLI reports exactly this version, with or without a leading `v`         |
| `--require-isolated-network` | Fails when the host has a network interface other than loopback                          |
| `--tools`                    | Folder holding the pinned Paseo versions (default: this one)                             |
| `--report-dir`               | Folder for the result (default `test-results/simulation/`)                               |

The run tests the commit at `HEAD` and fails before its first check while a file the plugin ships has an uncommitted change. It needs the complete history, because Paseo cannot install from a shallow clone: run `git fetch --unshallow`, or check out with `fetch-depth: 0` in GitHub Actions.

CLIs get a proxy that refuses every connection, but a program can ignore a proxy. To enforce it on Linux, run in a network namespace that has only loopback:

```bash
unshare --map-root-user --net bash -c 'ip link set lo up && exec unshare --map-user="$1" --map-group="$2" "${@:3}"' bash "$(id -u)" "$(id -g)" \
  node tests/simulation/run.mjs --require-isolated-network --paseo 0.18.2 --provider claude --cli-path "$(command -v claude)"
```

Only bringing loopback up needs root. The inner `unshare` gives your own user back, because the Claude runs fail as root. Where the system does not let users create namespaces, as on Ubuntu 24.04, create it with `sudo` and drop to your user as the simulation job in [check.yml](../../.github/workflows/check.yml) does.

## Suites

| Check                                                   | Shows                                                                                                                                                                                                                                                                                                                                                                                                                               | Suites                                   |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `installed`                                             | The unchanged commit loads, answers and finds the provider                                                                                                                                                                                                                                                                                                                                                                          | all                                      |
| `account-instances`                                     | Two added Codex providers select different homes and native ChatGPT workspace IDs that differ from both provider IDs. The installed entry supplies synthetic account and usage adapters; Codex still reads its real fixture home and configuration. Resume now reports two distinct holds. Each timed continue reaches only its original conversation when its own window clears. This is not a live subscription or billing check. | Codex smoke/full on Paseo 0.23 and newer |
| `limit-reserved`                                        | A limit the CLI itself reports becomes a reservation for the stated reset plus two minutes, or for a retry in 15 minutes when OpenCode states none                                                                                                                                                                                                                                                                                  | all                                      |
| `upgraded`                                              | The newer Paseo lists both saved reservations and still has the task sent in the tick conversation while the manual conversation stays closed                                                                                                                                                                                                                                                                                       | upgrade                                  |
| `tick-continues-once`                                   | After a list request returns, the real 30-second tick sends one continue to the same agent and leaves a reservation that is not due alone                                                                                                                                                                                                                                                                                           | all                                      |
| `resume-now`                                            | Resume now sends nothing while the account is used up or unverified, then sends once. Antigravity has no usage check to block it                                                                                                                                                                                                                                                                                                    | all                                      |
| `provider-off`, `missed-while-off`, `closed-by-restart` | Items 9, 11 and 16 of the [end-to-end run](../../e2e/README.md#checked-items)                                                                                                                                                                                                                                                                                                                                                       | full                                     |
| `manual-waits`                                          | With Manual chosen for the provider, a reservation is still listed as waiting after its time and nothing is sent until Resume now sends once                                                                                                                                                                                                                                                                                        | full                                     |
| `background`                                            | A background agent is continued once with its switch on (Claude)                                                                                                                                                                                                                                                                                                                                                                    | full                                     |
| `shared-access`                                         | Invited accounts on the real daemon: a collaborator changes and resumes a reservation, a read-only account only sees it, and an account limited to another workspace neither sees nor changes it (Claude, Paseo 0.23 and later)                                                                                                                                                                                                     | smoke, full                              |
| `log-clean`                                             | The plugin logged no error                                                                                                                                                                                                                                                                                                                                                                                                          | all                                      |
| `released`                                              | The daemon, what it started, the fake API and the proxy are gone. Leftover processes are found on Linux only                                                                                                                                                                                                                                                                                                                        | all                                      |

## Profiles

Each SDK job shares the simulation tools and runs each provider in a separate step with a fresh home. To see the exact combinations, run `node tests/simulation/lanes.mjs pr` or replace `pr` with `weekly`.

| Profile  | Runs                                                                                                                                                         |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pr`     | All four providers run `smoke` on every pinned Paseo on Linux and Windows and on the newest pin on macOS                                                     |
| `weekly` | Same coverage, with `full` on the oldest and newest Linux pins and two extra Linux `upgrade` runs from the oldest to the next line for Codex and Antigravity |

A combination that cannot work still has a run and fails; take it out only together with the recorded reason.

## Results

Each run writes one JSON file, also when it fails. It holds the lane, the commit, the CLI's version and digest, each check with its time, and counts of requests, refused connections and refused Windows renames. A run that stops before its first check, for example because the CLI does not start or is another version, lists every check as `not-run`. Only options that name no planned run, such as a Paseo version that is not pinned, leave no file. A failure is told by its kind alone, so the file can be published. The first failure is the one it names; a passing run whose logs cannot be read or whose directory cannot be removed fails as `log-unreadable` or `cleanup-failed`, and a count that could not be read is `null`. The message goes to the output, and a failed run keeps its directory, with the daemon log, on the machine.

`node tests/simulation/verify.mjs <pr|weekly> <results folder> <commit>` fails unless each run in the profile has exactly one complete, passing result for that commit. It prints a `NOTE` when agy replayed an earlier limit and the plugin reserved it again.
