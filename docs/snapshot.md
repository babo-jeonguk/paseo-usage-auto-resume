# Testing one commit

`tests/snapshot.mjs` tests a commit in a temporary clone, so work can continue in the checkout meanwhile. It changes no branch, publishes nothing and uses no device or real account.

## Run

It needs Git, Node 24, a checkout without uncommitted changes, and the dependencies of both locks:

```sh
npm ci --ignore-scripts
npm ci --prefix tests/simulation --ignore-scripts
node tests/snapshot.mjs [--ref <commit>] [--suite release]
```

| Suite             | Steps, in order                                                                                      |
| ----------------- | ---------------------------------------------------------------------------------------------------- |
| `check` (default) | `npm run check`, then building and loading the plugin with every pinned Paseo                        |
| `release`         | The same, then each weekly [simulation lane](../tests/simulation/README.md) of this operating system |

The first failure ends the run, and later steps are recorded as `not-run`. The release suite runs on Linux and Windows, the systems with lanes. It downloads the [pinned provider CLIs](../tests/providers/catalog.mjs) into the temporary folder. The simulations then use a local fake model API.

The clone shares the checkout's installed dependencies. A commit whose locks differ from the checkout's is refused: check that commit out and install its dependencies first. The runner compares the locks, not the installed packages, so run both `npm ci` commands again after changing either lock.

## Result

Each run writes `test-results/snapshots/<commit>-<time>/snapshot.json` with the commit, the lock IDs, the system, and each step's result, time and exit code. Simulation results are in `simulation/` beside it. Error messages go to the terminal only, because they can hold local paths. An interrupted run may leave its `uar-snapshot-*` folder in the system's temporary folder.

A passing snapshot does not complete a release. `outstanding` in the file, also printed at the end, names what this run did not cover:

| Outstanding                                                                      | How to check it                                                      |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Lanes of other systems                                                           | Run the release suite there                                          |
| Install from GitHub, update from the previous release, rollback, and the web app | The [end-to-end run](../e2e/README.md)                               |
| Native desktop and mobile apps                                                   | `tests/native-app/signoff.mjs`, for the same commit                  |
| Account checks against installed CLIs                                            | `npm run test:native`, or the CI native CLI jobs for the same commit |
