# Testing across Paseo and provider versions

Run commands from the plugin checkout with Node 24. To choose tests for a behavior change, start with [Developing the plugin](development.md#choosing-a-check). This page covers the versions CI checks, how to reproduce a lane and how to move a version.

```text
Pinned versions                          Check workflow
  Paseo SDK locks ------------> check        types, tests and lint
  Paseo CLIs -----------------> bundle       each compiler builds, each loader starts the server
  Provider CLIs --------------> native CLI   launch and account lookup with fixture logins
  Paseo CLI + provider CLI ---> simulation   real daemon and CLI, fake model API
                                   |
                                   +--> gate: every job passed and every lane left its result,
                                        except a macOS lane without a runner (see below)
```

## Choose a command

| Question | Command |
| --- | --- |
| Do types, tests and lint pass? | `npm run check` |
| Does every pinned Paseo build and load the plugin? | `npm run test:bundle` |
| Does a committed change survive a real limit on one Paseo and provider? | `npm run test:simulation -- --paseo 0.16.0 --provider claude --cli-path <executable>` ([options](../tests/simulation/README.md)) |
| Does one commit pass the checks and bundles, unaffected by later edits? | `npm run test:snapshot` ([guide](snapshot.md)) |
| Does that commit also pass this platform's weekly simulations? | `npm run test:release` |
| Do installation, update, rollback and the web app work? | `npm run test:e2e -- <options>` ([guide](../e2e/README.md)) |
| Do the desktop and Android apps work? | See [native app testing](native-app-testing.md) |

`test:bundle`, `test:simulation`, `test:snapshot` and `test:release` need the pinned Paseo CLIs:

```sh
npm ci --prefix tests/simulation --ignore-scripts
```

## Reproduce a failed SDK lane

Work in a disposable clean checkout, because the patch replaces the installed SDK. For Paseo 0.16.0, run

```sh
git apply tests/ci/sdk-locks/0.16.0.patch
npm ci --ignore-scripts
git restore package.json package-lock.json
npm run check
```

The version in the root `package.json` has no patch. Its lane uses the package files as committed.

## Change the Paseo versions

1. Update the [version list](../tests/simulation/paseo-versions.mjs) and the [CLI aliases](../tests/simulation/package.json). Keep the minimum declared in `paseo-plugin.json` first.
2. Run `npm install --prefix tests/simulation --package-lock-only --ignore-scripts`.
3. If the root SDK moves, update the three `@getpaseo/*` packages together.
4. Run `npm run sdk-locks:generate`. Repeat this whenever a root dependency change stops a patch from applying.
5. Review the lock changes, then run `npm run check` and `npm run test:bundle`.

The root `zod` range has to admit the exact version each SDK asks for. Narrowing it to the newest one leaves an older SDK without a lock.

Provider CLIs move separately. See [Testing provider CLIs](provider-testing.md).

## Read the CI result

`gate` summarizes [Check](../.github/workflows/check.yml). It fails when a job failed, was cancelled or was skipped, and when a lane's result is missing, duplicated or from another commit. The one exception is a macOS job that GitHub gave no runner twice in a row. Uploaded results hold versions, digests, check names and counts, never logs, paths or request bodies. Read the job log for the cause of a failure.

**Ordinary pull requests.** Use the `gate` job. When only macOS is missing because no runner picked it up, the [retry workflow](../.github/workflows/retry-macos.yml) can request one rerun. If GitHub confirms two consecutive unassigned attempts for the same lane and every other job passed, the gate can pass with **macOS unverified** even when the workflow appears failed. Record that gap. A test failure, cancellation after starting or any other missing result blocks the exception.

**Releases.** Every job must pass on the candidate main commit, release PR and release merge commit. A macOS coverage warning is insufficient.

| Run | SDK checks | Simulation |
| --- | --- | --- |
| Pull request, push to main | The minimum and the newest Paseo on Linux and Windows, the newest on macOS | The minimum and the newest Paseo, one provider each, on Linux |
| Weekly, or started by hand with the `weekly` profile | Every pinned Paseo on Linux and Windows, the newest on macOS | [Every planned combination](../tests/simulation/lanes.mjs), including upgrades and Windows |

Every run builds and loads the plugin with all pinned Paseo versions.

Linux simulations have no network but loopback. Windows simulations only have a proxy that refuses connections, which a program can ignore.
