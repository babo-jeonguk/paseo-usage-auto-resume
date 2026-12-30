# Testing provider CLIs

Tests install Claude Code, Codex, Antigravity and OpenCode from pins, so a run a month later starts the same binaries. A weekly run tries newer releases and proposes the ones that pass. Run commands from the plugin checkout with Node 24.

```text
pins/<install>/  --> install.mjs --> account check (npm run test:native)
     ^                          \--> simulation (one Paseo version, fake model API)
     |
     +-- pull request <-- passed -- weekly update: newer release, same checks
                          failed --> issue, pin unchanged
```

## Install a pinned CLI

```sh
node tests/providers/install.mjs --id codex-npm-current --root /tmp/provider-cli
node tests/simulation/run.mjs --paseo 0.18.2 --provider codex --cli-path <cliPath from the output>
```

The [catalog](../tests/providers/catalog.mjs) lists the installs. `--root` must be new, empty or left by an earlier run, because it is deleted first. The CLI gets a home inside it and your own installation is not used. An install fails if a digest differs, the executable reports another version, or the platform has no pin. Pins cover x64 Linux and Windows. The four simulation installs also cover arm64 and x64 macOS.

`npm` installs use a lockfile. `claude-native` downloads a verified release and runs its own `install` command, as Anthropic's installer script does. It does not test that script. Antigravity comes from its GitHub release and does not test Google's installer script.

## How far each install is checked

| Check     | Installs                                   | Shows                                                                                                         |
| --------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| Account   | `claude-native`, `claude-npm`, `codex-npm` | The plugin reads a ready subscription from a fixture login.                                                   |
| Handshake | `codex-npm-current`                        | Codex starts its server and an unanswered login is given up on. It does not show that an account can be read. |
| Launch    | `antigravity-github`, `opencode-npm`       | The CLI starts and reports its version. Their account checks have no real-CLI coverage.                       |

`codex-npm` is held at the release whose fixture login still works. The weekly update never moves it.

## Weekly update

[Provider update](../.github/workflows/provider-update.yml) runs on Monday and by hand. It picks the newest stable release that has been out for three days. Each install the release changes is checked on Linux with the oldest and newest pinned Paseo, and on Windows with the newest.

| Outcome                                                                                            | Result                                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every lane passed                                                                                  | One pull request for that release, on a new branch from the commit the lanes ran on. It contains the exact pins they installed. An older proposal stays open for a maintainer to close. |
| Installation, account check or simulation failed                                                   | One issue per provider, naming the lanes and the stage. Later failures are added as comments.                                                                                           |
| Any lane was cancelled, missing or failed elsewhere, even if another failed because of the release | The run fails. Nothing is proposed or reported for that provider, and the next run checks it again.                                                                                     |
| `main` moved during the checks                                                                     | The run fails and publishes nothing. Start it again.                                                                                                                                    |

The update never force-pushes and never writes to a branch that exists.

A release that has the workflow's own pull request, open or closed, or its failure issue is not checked again until a manual run. `dry_run` checks the releases and writes nothing. To see what the next run would pick, with `gh` signed in, run

```sh
GITHUB_REF=refs/heads/main node tests/providers/update-cli.mjs select --out /tmp/proposals
```

The jobs that start a new release have a read-only token and no secret. The job that can write starts no provider CLI and refuses pins that differ from the selected ones.

Pull requests need **Allow GitHub Actions to create and approve pull requests** in the repository's Actions settings. Without it, a release that passed is pushed to its branch and the run fails. The run summary names the pushed commit and links to a prepared pull request. Open it only while the branch is still at that commit.

Only a pull request the workflow opened itself settles a release. A branch without one may have changed since its run, so its name counts for nothing, and neither does a pull request a person opened from it. The release is checked again each week and a failure still opens an issue. If it passes while such a branch exists, nothing is pushed. The run fails and links to the branch as unverified. Merge or delete the branch to have the newest release proposed.

Checks on a pull request that GitHub Actions opened wait for a maintainer to select **Approve workflows to run**.

## Change a pin by hand

```sh
node tests/providers/update-cli.mjs pin --id claude-npm --version 2.1.357
node --test "tests/providers/*.test.mjs"
```

Pin `claude-native` and `claude-npm` to the same release. Install the new pin and run its checks before committing it.
