# Testing the plugin

Run commands from the plugin checkout with Node 24.

## Quality checks

Run `npm run quality` after installing the hooks. The Check workflow runs it once in the plan job. It checks workflow security, spelling, formatting, types, lint, unused code and import cycles. Keep dynamically loaded entry points in `knip.json`.

Run `npm run check:docs` for local links, headings, absolute home paths and document cycles. Every guide under `docs/` except decision records must be reachable from `AGENTS.md` or `README.md`. Links to this repository’s main branch count as local. The language switch between the READMEs is allowed.

## Choosing a check

Run `npm run check` for type checking, tests and lint. Add a regression test for each product bug. Place tests beside the behavior they exercise and whole-flow tests in `server/`. A suite that runs scenarios in a process of their own and needs `tests/support/` belongs in `tests/`. The normal suite isolates provider homes from personal credentials. CI repeats the checks across pinned Paseo and provider versions.

| Change                         | Additional evidence                                                                                                                                                                                                                            |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Provider configuration         | Run the [two-account Codex simulation](https://github.com/babo-jeonguk/paseo-usage-auto-resume/blob/main/tests/simulation/README.md#suites) on the newest pinned Paseo and smoke tests on the minimum version.                                 |
| CLI discovery, launch or login | Run `NATIVE_CLI=claude npm run test:native` or select `codex`. The installed CLI uses fixture logins in a temporary home. Check platform-specific behavior on the target OS.                                                                   |
| Paseo integration or release   | Run the [end-to-end simulation](https://github.com/babo-jeonguk/paseo-usage-auto-resume/blob/main/e2e/README.md). The development SDK may expose APIs missing from the minimum supported host. Exercise that host before relying on a new API. |
| Upgrade compatibility          | Use the [upgrade check](https://github.com/babo-jeonguk/paseo-usage-auto-resume/blob/main/e2e/README.md#upgrade-check) to carry reservations across host versions.                                                                             |
| Desktop or mobile app behavior | Complete the [native app sign-off](https://github.com/babo-jeonguk/paseo-usage-auto-resume/blob/main/docs/native-app-testing.md) for the commit and Paseo version.                                                                             |
| Overload detection             | Compare final errors with the versioned [fixtures](../server/stops/fixtures/). For Claude, capture retry and streaming paths with `node e2e/claude-overload-capture.mjs --out <dir>`.                                                          |

For an overload simulation, add `--overload 1` to the usual local E2E command. It instruments a copy of the checkout and collects fixtures under `--out`. Run upgrade and rollback separately. Historical error replay counts as failure. Keep CLI retry overrides confined to the harness.

Fixture credentials cannot reproduce macOS Keychain permission dialogs or a locked Keychain. Verify those on a Mac. For launcher and credential changes consult the [Node Windows shell rules](https://nodejs.org/api/child_process.html#spawning-bat-and-cmd-files-on-windows), [cmd quoting rules](https://learn.microsoft.com/windows-server/administration/windows-commands/cmd) and [Claude credential guide](https://code.claude.com/docs/en/authentication#credential-management).

## Testing across Paseo and provider versions

```text
Pinned versions                          Check workflow
  Paseo SDK locks ------------> check        types, tests and lint
  Paseo CLIs -----------------> check        each compiler builds, each loader starts the server
  Provider CLIs --------------> native CLI   launch and account lookup with fixture logins
  Paseo CLI + provider CLI ---> check        real daemon and CLI, fake model API
                                   |
                                   +--> gate: every job passed and every lane left its result,
                                        except a macOS lane without a runner (see below)
```

## Choose a command

| Question                                                                | Command                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Do types, tests and lint pass?                                          | `npm run check`                                                                                                                                                                                                                                         |
| Does every pinned Paseo build and load the plugin?                      | `npm run test:bundle`                                                                                                                                                                                                                                   |
| Does a committed change survive a real limit on one Paseo and provider? | `npm run test:simulation -- --paseo 0.18.2 --provider claude --cli-path <executable>` ([options](https://github.com/babo-jeonguk/paseo-usage-auto-resume/blob/main/tests/simulation/README.md))                                                         |
| Does one commit pass the checks and bundles, unaffected by later edits? | `npm run test:snapshot` ([guide](https://github.com/babo-jeonguk/paseo-usage-auto-resume/blob/main/docs/snapshot.md))                                                                                                                                   |
| Does that commit also pass this platform's weekly simulations?          | `npm run test:release`                                                                                                                                                                                                                                  |
| Do installation, update, rollback and the web app work?                 | The [End-to-end workflow](https://github.com/babo-jeonguk/paseo-usage-auto-resume/blob/main/e2e/README.md#run-on-github), or `npm run test:e2e -- <options>` ([guide](https://github.com/babo-jeonguk/paseo-usage-auto-resume/blob/main/e2e/README.md)) |
| Do the desktop and Android apps work?                                   | See [native app testing](https://github.com/babo-jeonguk/paseo-usage-auto-resume/blob/main/docs/native-app-testing.md)                                                                                                                                  |

`test:bundle`, `test:simulation`, `test:snapshot` and `test:release` need the pinned Paseo CLIs:

```sh
npm ci --prefix tests/simulation --ignore-scripts
```

## Reproduce a failed SDK lane

Work in a disposable clean checkout, because the patch replaces the installed SDK. For Paseo 0.18.2, run

```sh
git apply tests/ci/sdk-locks/0.18.2.patch
npm ci --ignore-scripts
git restore package.json package-lock.json
npm run check
```

The version in the root `package.json` has no patch. Its lane uses the package files as committed.

## Change the Paseo versions

1. Update the [version list](https://github.com/babo-jeonguk/paseo-usage-auto-resume/blob/main/tests/simulation/paseo-versions.mjs) and the [CLI aliases](https://github.com/babo-jeonguk/paseo-usage-auto-resume/blob/main/tests/simulation/package.json). Keep the minimum declared in `paseo-plugin.json` first.
2. Run `npm install --prefix tests/simulation --package-lock-only --ignore-scripts`.
3. If the root SDK moves, update the three `@getpaseo/*` packages together.
4. Run `npm run sdk-locks:generate`. Repeat this whenever a root dependency change stops a patch from applying.
5. Review the lock changes, then run `npm run check` and `npm run test:bundle`.

The root `zod` range has to admit the exact version each SDK asks for. Narrowing it to the newest one leaves an older SDK without a lock.

Provider CLIs move separately. See [Testing provider CLIs](https://github.com/babo-jeonguk/paseo-usage-auto-resume/blob/main/docs/provider-testing.md).

## Read the CI result

`gate` summarizes [Check](https://github.com/babo-jeonguk/paseo-usage-auto-resume/blob/main/.github/workflows/check.yml). It fails when a job failed, was cancelled or was skipped, and when a lane's result is missing, duplicated or from another commit. The one exception is a macOS job that GitHub gave no runner twice in a row. Uploaded results hold versions, digests, check names and counts, never logs, paths or request bodies. Read the job log for the cause of a failure.

**Ordinary pull requests.** Use the `gate` job. When only macOS is missing because no runner picked it up, the [retry workflow](https://github.com/babo-jeonguk/paseo-usage-auto-resume/blob/main/.github/workflows/retry-macos.yml) can request one rerun. If GitHub confirms two consecutive unassigned attempts for the same lane and every other job passed, the gate can pass with **macOS unverified** even when the workflow appears failed. Record the gap across the macOS SDK, bundle and simulation checks. A test failure, cancellation after starting or any other missing result blocks the exception.

**Releases.** Every job must pass on the candidate main commit, release PR and release merge commit. A macOS coverage warning is insufficient.

Each SDK job runs the [simulation profile](https://github.com/babo-jeonguk/paseo-usage-auto-resume/blob/main/tests/simulation/README.md#profiles) for its platform and version. Pull requests and pushes to main use `pr`. The scheduled run uses `weekly`. Manual runs can select either profile.

Look in the newest SDK job on each OS for bundle results across all pins. For account checks, open the Linux or Windows native CLI job and find the failed [install](https://github.com/babo-jeonguk/paseo-usage-auto-resume/blob/main/docs/provider-testing.md). A failed provider step leaves the job red even if later providers pass.

Linux simulations have no network but loopback. Windows and macOS simulations only have a proxy that refuses connections, which a program can ignore.
