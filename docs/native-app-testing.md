# Native app release sign-off

Use this before a release and when the supported Paseo version moves. The [end-to-end simulation](../e2e/README.md) drives the web app in a browser, which does not show that the desktop and mobile apps load the plugin or keep it working across a restart.

```text
same plugin commit, same Paseo version
  |
  +-- desktop runner ---> Linux, Windows ----+
  +-- Android runner ---> emulator ----------+--> results --> verify --> complete or incomplete
  +-- manual host ------> macOS, Android     |
                          device, iOS -------+
```

Every platform needs its own evidence. The [platforms and checks](../tests/native-app/signoff.mjs) are the same for a runner and a person. An emulator does not stand in for a physical device.

## What a run is made of

| Real                                                                                               | Substituted                                    |
| -------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| The released app, the Paseo daemon, Claude Code and the plugin installed from the candidate commit | The model, which answers from a local server   |
| The plugin's reservation, delivery and history                                                     | The usage reading, which comes from a file     |
| Restarting the app                                                                                 | The passing of time until a reservation is due |

The unmodified plugin has to load and answer before the usage reading is replaced in the installed copy. Real account checks belong to the native CLI tests.

A run uses a temporary home and never opens your Paseo profile or provider login.

## Prepare

1. Push the release candidate and note its full commit SHA. To try an unpushed commit, add `--source "file://$PWD"`. Verification does not count that evidence, because it does not show that users can install the candidate.
2. Install `@getpaseo/cli` in an empty folder, in the version of the app under test. The runners refuse a mismatch.
3. Download the app from the Paseo release and keep the original file.
4. Use Node 24 and an installed Claude Code. No login is needed.

The commands below use these variables:

```sh
CANDIDATE=<full commit SHA>
CLI=/absolute/path/node_modules/@getpaseo/cli
CLAUDE=/absolute/path/to/claude
```

## Desktop on Linux and Windows

Extract the app and install `playwright-core` outside the checkout. `--app` is the folder that holds the Paseo executable.

```sh
PW_ROOT=/absolute/path/node_modules xvfb-run -a -s '-screen 0 1440x900x24' \
  node tests/native-app/desktop.mjs --candidate "$CANDIDATE" --cli "$CLI" --claude "$CLAUDE" --app /absolute/path/to/Paseo
```

Omit `xvfb-run` where there is a display. On Windows, use the Windows Node from a Windows shell. Running from WSL tests the Linux app. Add `--expect-platform win32` to have a run started from the wrong shell fail as a Windows run instead of testing Linux.

## Android emulator

The runner needs Linux with KVM, Java and an Android SDK with `platform-tools`, `emulator`, `cmdline-tools;latest` and `system-images;android-34;google_atd;x86_64`. It creates its own virtual device and adb server, so attached devices are not touched.

```sh
node tests/native-app/android.mjs --candidate "$CANDIDATE" --cli "$CLI" --claude "$CLAUDE" --apk /absolute/path/to/paseo.apk
```

Add `--expect-plugin-approval required` for Paseo 0.19 or later, where the app asks before it runs a plugin. Use another even `--port` if an emulator already runs on 5584.

## Sign off by hand

Use a clean profile: a new user account on macOS, or a fresh app installation on a phone. Never use your everyday profile.

1. Start the host with `--platform desktop-macos`, `android-device` or `ios`. It prints an address, a conversation title and the path of a blank record.

   ```sh
   node tests/native-app/manual.mjs --platform desktop-macos --candidate "$CANDIDATE" --cli "$CLI" --claude "$CLAUDE"
   ```

2. Connect the app to that address with **Direct connection**. The host listens on its own machine only. For an Android device, first run `adb reverse tcp:<port> tcp:<port>`. An iPhone needs a port forward that you provide. Restrict it to a network you trust and remove it afterwards, because the daemon has no password.
3. Go through the checks in this order. Type a command at the host's prompt; each one prints the reservation, the history and the number of continues sent.

   | Check      | Do                                                        | Expect                                                                   |
   | ---------- | --------------------------------------------------------- | ------------------------------------------------------------------------ |
   | `identity` | Compare the version in the app's settings with the host's | The same version                                                         |
   | `allow`    | Allow the plugin if asked                                 | **Auto Resume** in the sidebar                                           |
   | `live`     | Open the conversation, then type `limit`                  | The pill appears within a minute, without leaving the conversation       |
   | `edit`     | Select **+10m** in the pill                               | The reservation moves by ten minutes                                     |
   | `blocked`  | Type `used-up`, then **Resume now** and **Send**          | The app says usage is used up. The reservation stays and nothing is sent |
   | `sent`     | Type `ready`, then **Resume now** and **Send**            | One continue in the same conversation, and the pill goes away            |
   | `history`  | Open **Auto Resume** and **Recent activity**              | The continue is listed                                                   |
   | `reopen`   | Type `limit`, then quit and reopen the app                | The same reservation, and nothing sent                                   |
   | `due`      | Type `due` and wait up to three minutes                   | One more continue, and the pill goes away                                |
   | `clean`    | Type `errors`                                             | No plugin error, and the app neither crashed nor updated itself          |

4. Type `quit` and fill in the record. Enter the version the app shows. Give every check a result and what you saw. Enter the build's file name and SHA-256, or its version and build number for iOS.

If a runner cannot work on a platform it covers, start the host with that platform and state the reason in `automationBlocked`. This does not override a runner that ran and failed.

## Verify the evidence

Runs and records are kept under `test-results/native-app/`. Collect those of every machine in one folder, then run

```sh
node tests/native-app/signoff.mjs verify --candidate "$CANDIDATE" --paseo <version> --evidence test-results/native-app
```

It succeeds only when every platform has passed or been signed off for this commit and Paseo version. A platform nobody could test stays `outstanding`. Report the sign-off as incomplete and name the platform. For each platform a runner covers, the run started last decides, even if it ended before the app opened. Rerun it instead of deleting a failed one. macOS, Android devices and iOS accept only a manual record. A manual record with a failed check stands for that commit.

A runner records its attempt once it knows the candidate, the platform and the Paseo version in `--cli`. From then on, a missing app, display or tool is a failed run. If it stops earlier, for example on an unknown option or a results folder it cannot write to, it leaves no record and older evidence still counts. Fix the command and run it again before you verify.

## When a run fails

Read `results.json` and `failure.png` in the run's folder. The temporary home is kept after a failure, and its path is printed. It holds the daemon, app and emulator logs. Delete it when you are done.

The connected app also refreshes every two minutes. The `live` check waits less than that, but a refresh can happen to fall inside the wait. A pass therefore shows that the open conversation updates, not which path updated it.
