# End-to-end simulation

Installs the plugin into a real, isolated Paseo daemon and drives its main features with the real Claude Code, Codex, Antigravity (`agy`) and OpenCode CLIs. Linux and Windows run the same scripts. Run it before a release or after a Paseo upgrade, on [GitHub](#run-on-github) or by hand; it is not part of `npm run check` or the Check workflow. The isolated daemon simulation shares its code and runs the core items for one Paseo version and provider without GitHub.

## What is real and what is fake

The following are real:

- The Paseo daemon, with its own home and port per run.
- The plugin install from GitHub (`paseo plugin install` / `plugin update --ref`).
- The CLIs.
- The plugin's hooks, 30-second tick, settings, store and history.

Three things are replaced:

- **Model APIs.** `fake-models.mjs` serves Anthropic Messages, OpenAI Responses, Gemini and OpenAI-compatible chat completions on one local port. Each answers normally or with its usage-limit error.
  - Claude gets a 429 with the unified rate-limit headers, so the CLI itself writes `You've hit your session limit · resets …` and ends the turn normally.
  - Codex gets `usage_limit_reached`.
  - Antigravity gets `RESOURCE_EXHAUSTED … Resets in 2h.`
  - OpenCode gets a 429 `FreeUsageLimitError`, which OpenCode 2.2.6 records as `provider.free-limit`. A `hang` mode answers only after `delayMs`, so a daemon restart can interrupt a running turn.
  - Outside `hang`, an answer waits until the plugin has recorded the send it claimed, for 20 seconds at most. A real model takes seconds to answer, and an answer that ends within milliseconds of the send leaves the reservation recorded as sent.
- **Account and usage check.** A CLI pointed at a local API counts as API billing, so `patch-plugin.mjs` rewrites the installed copy's `index.server.ts` to read the subscription check from a control file. It also logs `event.timeline.length` on each turn end, whether that agent's send was still being recorded, and keeps a marker file while any send is, which is what the model API waits for.
- **Outbound connections.** CLI telemetry and updater traffic goes to `blackhole-proxy.mjs`, which refuses and records it. On Windows, where names that differ only in case are one variable, each CLI gets the proxy settings in upper case only. Given both spellings, Paseo 0.23.0 can drop the loopback exemption.

No model request leaves the host and no real account is used. Each CLI runs with its own empty config home: `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, and `HOME` for agy; OpenCode gets its own `HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME` and `XDG_CACHE_HOME` with an `opencode.json` that points `opencode-go` at the fake API.

## Requirements

- Node 22 or later.
- `@getpaseo/cli` **0.18.2 or later**, installed in its own prefix: `npm i --prefix /tmp/paseo-<v> @getpaseo/cli@<v>`. Do not use the CLI that runs your own daemon's home. The plugin requires Paseo 0.18.2, so older daemons cannot install it.
- The CLIs to test (`claude`, `codex`, `agy`, and `opencode` for `--suites opencode`). Windows also needs Git on `PATH` for the GitHub install; portable MinGit is enough.
- `--ui 1` needs Playwright and a Chromium-based browser. Set `PW_ROOT` to the `node_modules` directory that holds `playwright`. `CHROME` picks the browser binary; without it, Linux uses Playwright's Chromium and Windows uses the installed Microsoft Edge, so Windows needs no browser download (`npm i --prefix <dir> playwright` is enough).

## Run

```bash
node e2e/e2e.mjs --label linux-0.18.2 --cli /tmp/paseo-0.18.2/node_modules/@getpaseo/cli \
  --root /tmp/uar-e2e-run --suites claude,codex,antigravity,opencode \
  --claude ~/.local/bin/claude --codex ~/.local/bin/codex --agy ~/.local/bin/agy --opencode ~/.opencode/bin/opencode \
  --from v1.3.2 --to main [--ui 1] [--min 1] [--only 17,18]
```

| Flag             | Meaning                                                                                                                                                                          |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--cli`          | Directory of the `@getpaseo/cli` package to run                                                                                                                                  |
| `--root`         | Run directory. It is emptied first, so one that holds files must come from an earlier run                                                                                        |
| `--suites`       | Any of `claude,codex,antigravity,opencode`                                                                                                                                       |
| `--from`, `--to` | Release installed first and rolled back to (default `v1.2.2`), and the ref under test (default `main`)                                                                           |
| `--source`       | Plugin git source (default `git:babo-jeonguk/paseo-usage-auto-resume`); `file://<checkout>` installs an unpushed local branch with `--to <SHA>`, and must not be a shallow clone |
| `--min 1`        | Skips items 9–11, 16, the newer sections (17–20) and the `--ui 1` phase                                                                                                          |
| `--ui 1`         | Also runs `ui-steps.mjs` in the web app (items 4, 5, 6, 9, 12, 15, 21, 22 and 23). On Paseo 0.19 and later it answers **Allow** when the app asks whether to run the plugin      |
| `--only`         | Runs only the listed newer sections (`17`, `18`, `19`, `20`); items 1–16 always run                                                                                              |
| `--agy`          | Path to the `agy` binary. The harness configures it as `[path, "acp", "--disable-telemetry"]`, which starts Antigravity as an ACP server                                         |
| `--opencode`     | Path to the `opencode` binary, for `--suites opencode`                                                                                                                           |
| `--model`        | OpenCode model the fake `opencode-go` provider serves (default `opencode-go/deepseek-v4.1-flash`)                                                                                |
| `--upgrade-cli`  | A newer `@getpaseo/cli` directory; see [Upgrade check](#upgrade-check)                                                                                                           |
| `--hold 1`       | Pauses after item 3 until `<root>/release` exists                                                                                                                                |
| `--path`         | Extra `PATH` entries, such as the Windows npm prefix, MinGit and agy                                                                                                             |
| `--out`          | Results directory (default `e2e/out-<label>/`)                                                                                                                                   |

On Windows, run `node.exe e2e\e2e.mjs …` with the same flags.

Each run writes `results.json` (one row per checked item), `daemon.log` and `model.jsonl` (every fake request) to the results directory, then stops everything it started. If `results.json` cannot be written, the run fails, but it still tries to stop them; the two copies beside it are best effort. Ctrl-C also stops what the run started; a second one exits at once and may leave processes behind. `inspect-agent.mjs` prints an agent's latest timeline from a running daemon.

## Checked items

| #     | Item                                                                                                                                                                                                                                                  |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | Install `--from` from GitHub                                                                                                                                                                                                                          |
| 2     | Update to `--to`, keeping reservations and history                                                                                                                                                                                                    |
| 3     | A real limit stop schedules the stated reset plus two minutes                                                                                                                                                                                         |
| 4     | Time presets and Change time                                                                                                                                                                                                                          |
| 5     | Extra instructions and a changed continue prompt are sent together; with `--ui 1` the instructions are saved in a 1280×360 window, by scrolling the composer popover with the mouse wheel                                                             |
| 6     | Resume now: blocked while used up or unverified, otherwise sent once                                                                                                                                                                                  |
| 7     | The tick continues the same agent once                                                                                                                                                                                                                |
| 8     | A reservation turned off is skipped                                                                                                                                                                                                                   |
| 9     | Turning a provider off cancels its reservations                                                                                                                                                                                                       |
| 10    | A new message cancels the reservation                                                                                                                                                                                                                 |
| 11    | The startup scan finds a stop missed while the plugin was off                                                                                                                                                                                         |
| 12    | Recent activity and history                                                                                                                                                                                                                           |
| 13    | Rolling back to `--from`                                                                                                                                                                                                                              |
| 14    | No plugin errors in the daemon log, checked before the rollback of 13                                                                                                                                                                                 |
| 15    | The Auto Resume screen: day sections, a weekly wait shown as days and spoken in words, a row's +10m, Change time, extra instructions, Open and switch, and Turn all off/on (`--ui 1`)                                                                 |
| 16    | Reservations whose agents a daemon restart closed are continued, one at its due time and one by the first **Resume now**                                                                                                                              |
| 17a   | Background agents are skipped while **Resume background agents** is off, and a pending one is swept with `background_off` when it is turned off (`--suites claude`)                                                                                   |
| 17b   | With the switch on, the tick continues a background agent once, in the same agent (`--suites claude`)                                                                                                                                                 |
| 17c   | With the switch on, the startup scan finds a background agent stopped while the plugin was off (`--suites claude`)                                                                                                                                    |
| 17d   | Observation: the plugin list RPC and agent list visibility of background agents                                                                                                                                                                       |
| 18a–c | Restart recovery (Paseo's `agents.resumeOnStartup`/`resumePrompt`) overlapping a stale reservation: graceful stop, crash, and recovery off (`--suites claude`)                                                                                        |
| 18d   | The same restart case for Codex (`--suites codex`)                                                                                                                                                                                                    |
| 19a–c | OpenCode: a real free-limit error through the fake API becomes a reservation, the tick continues once, and the scan finds a missed stop (`--suites opencode`)                                                                                         |
| 20    | Observation: provider discovery after warm-up                                                                                                                                                                                                         |
| 21    | A reservation from a hook reaches the open Auto Resume screen and the composer pill within 5 s, without reloading (`--ui 1`)                                                                                                                          |
| 22    | A settings save that fails (read-only settings directory, or a conflict) shows a plain message and changes nothing; Reload and a retry recover (`--ui 1`, not on Windows or as root)                                                                  |
| 23    | Conditional gateway rows, manual setup through Advanced, billing confirmation, URL replacement, failed saves (where read-only directories work), unfinished edits (focus, Escape, moving to Advanced) and removal in the provider settings (`--ui 1`) |
| 24    | With **Manual** chosen in the settings, a reservation shows **Waiting for you** after its time and **Resume now** sends it once (`--ui 1`)                                                                                                            |

Item 17 turns the background switch through Paseo's settings API (`settings.providers.write`), because a direct file edit does not notify the plugin's settings subscribers. Item 18 sets the daemon's restart recovery and judges what follows: recovery prompts, plugin continues, the reservation and its history. The agent facts both items print come from the daemon's answer about that agent, not from its files. Codex and Antigravity run items 3, 6, 7, 9, 11 and 16; OpenCode runs 19a–c instead of item 3, because its limit message carries no reset. The fake-request total, the refused connections and the harness's longest event-loop stall (`loopMaxMs`) are printed in the final `SUMMARY` line. The harness keeps one daemon session open for the whole run, and the daemon closes a session that sends nothing for 45 seconds, so the harness must not block its event loop: it runs the `paseo` CLI asynchronously.

Items 6 and 7 report what the continue led to, from the final reads: whether its turn ended, whether the plugin handled that turn end (the delivered reservation is no longer being sent), whether a limit notice in the provider's error form followed it, and which reservation is left. They pass when the turn ended and was handled and either no row is left with no notice after the continue, or, for Antigravity only, a new pending reservation other than the one just continued is left after such a notice, which is a NOTE. A notice that cannot be read fails. The NOTE covers agy replaying the earlier 429 after the continue's reply, which makes the plugin reserve it again. It was seen in some runs on Paseo 0.16 and in none on 0.17.0-beta.1 or 0.17.1, where the row is cleared.

Time is advanced through the reschedule RPC, or by editing `jobs.json` to a past due time and letting the real tick fire. The tick cannot move a reservation earlier than its reset plus two minutes.

## Run on GitHub

The [End-to-end workflow](../.github/workflows/e2e.yml) runs the simulation with the pinned CLIs on Linux, one job per lane. It also runs on pull requests from this repository that change the simulation or the pinned Paseo versions.

```bash
gh workflow run e2e.yml --ref main [-f from=<release>] [-f to=<commit>]
```

`to` defaults to the head of the selected branch, and `from` to the newest release `to` contains, other than `to` itself. Both must be pushed.

| Lane               | Runs                                                                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------ |
| `newest`, `oldest` | All four suites with `--ui 1` on the newest or oldest [pinned Paseo](../tests/simulation/paseo-versions.mjs) |
| `upgrade`          | The [upgrade check](#upgrade-check) from the oldest to the newest pin                                        |

Each job uploads its results directory, including the daemon log and screenshots. Overload retry, Windows and macOS are not covered; run those by hand.

## Upgrade check

Reservations made on one Paseo version must survive the next. Run this when the Paseo line changes:

```bash
node e2e/e2e.mjs --label upgrade-0.18-0.19 --cli /tmp/paseo-0.18.2/node_modules/@getpaseo/cli \
  --upgrade-cli /tmp/paseo-0.19.3/node_modules/@getpaseo/cli --root /tmp/uar-e2e-upgrade --suites codex,antigravity \
  --codex ~/.local/bin/codex --agy ~/.local/bin/agy --from v1.3.2 --to main --min 1
```

With `--upgrade-cli`, each Codex and Antigravity suite makes its limit (item 3) and tick reservations on the `--cli` version. The `upgrade` step then stops the daemon, switches to the newer CLI on the same home, checks that every reservation is still listed, and opens the conversation of the tick reservation as the app does and requires its saved timeline. Before Paseo 0.23 this also loads the agent. The other agent stays closed. Items 6 and 7 then send them on the newer version, through **Resume now** and the tick. Each must send exactly one continue into the same agent; a reservation canceled as `model_changed` fails the item. Paseo's own restart recovery stays off during the upgrade check; restart-recovery items 18a, 18b and 18d turn it on.

## Not covered

- The real account and usage readers. The CI `native-cli` job checks these against the real CLIs.
- Real provider limits.
- Connected hosts.
- Native apps.

## Known issues

- **Background agents in the agent list.** `fetchAgents({ includeBackground: true })` may not return an agent-level background agent even though the plugin's own list and its scan see it; item 17d records what the connected client sees and is a NOTE, not a failure.
- **Windows: an item that saves a reservation or history entry fails now and then.** The plugin saves `jobs.json` and `history.json` by renaming a temporary file over them. Windows refuses that rename while another process has the file open, and the harness reads both files throughout the run, so a save that lands on a read fails. On a Windows host this failed 1.8% of saves with a reader polling every second and 3.6% every 0.3 seconds (the UI phase's pace); no save failed out of 1000 without one. The failed save is lost, so the item waiting for it times out (seen in 8, the UI phase's 4, 9 and 15). The daemon log then holds an `EPERM: operation not permitted, rename '…jobs.json.….tmp' -> '…jobs.json'` (or `history.json`) line from the same moment; rerun the item. The plugin keeps a single rename because no other program normally reads these files. Item 14 does not catch a failure on an RPC path, which the daemon logs as `Error handling message` rather than as plugin output.
