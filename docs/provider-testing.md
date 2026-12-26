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
node tests/simulation/run.mjs --paseo 0.16.0 --provider codex --cli-path <cliPath from the output>
```

The [catalog](../tests/providers/catalog.mjs) lists the installs. `--root` must be new, empty or left by an earlier run, because it is deleted first. The CLI gets a home inside it and your own installation is not used. An install fails if a digest differs, the executable reports another version, or the platform has no pin. Pins cover x64 Linux and Windows.

`npm` installs use a lockfile. `claude-native` downloads a verified release and runs its own `install` command, as Anthropic's installer script does. It does not test that script. Antigravity comes from its GitHub release and does not test Google's installer script.

## How far each install is checked

| Check | Installs | Shows |
| --- | --- | --- |
| Account | `claude-native`, `claude-npm`, `codex-npm` | The plugin reads a ready subscription from a fixture login. |
| Handshake | `codex-npm-current` | Codex starts its server and an unanswered login is given up on. It does not show that an account can be read. |
| Launch | `antigravity-github`, `opencode-npm` | The CLI starts and reports its version. Their account checks have no real-CLI coverage. |

`codex-npm` is held at the release whose fixture login still works. The weekly update never moves it.

## Weekly update

[Provider update](../.github/workflows/provider-update.yml) runs on Monday and by hand. It picks the newest stable release that has been out for three days. Each install the release changes is checked on Linux with the oldest and newest pinned Paseo, and on Windows with the newest.

| Outcome | Result |
| --- | --- |
| Every lane passed | One pull request per provider, on `chore/provider-update-<provider>`. It contains the exact pins the lanes installed. |
| Installation, account check or simulation failed | One issue per provider, naming the lanes and the stage. Later failures are added as comments. |
| A lane was cancelled, missing or failed elsewhere | The run fails. Nothing is proposed or reported. |

A release already proposed or reported is not checked again until a manual run. `dry_run` checks the releases and writes nothing. To see what the next run would pick, with `gh` signed in, run

```sh
GITHUB_REF=refs/heads/main node tests/providers/update-cli.mjs select --out /tmp/proposals
```

The jobs that start a new release have a read-only token and no secret. The job that can write starts no provider CLI and refuses pins that differ from the selected ones.

Pull requests need **Allow GitHub Actions to create and approve pull requests** in the repository's Actions settings. Without it the branch is pushed and the run fails. Checks on such a pull request wait for a maintainer to select **Approve workflows to run**.

## Change a pin by hand

```sh
node tests/providers/update-cli.mjs pin --id claude-npm --version 2.1.357
node --test "tests/providers/*.test.mjs"
```

Pin `claude-native` and `claude-npm` to the same release. Install the new pin and run its checks before committing it.
