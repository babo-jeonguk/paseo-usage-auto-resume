# Reservation behavior

[Account and route verification](accounts.md) | [Controls](#reservation-and-provider-controls) | [Recovery](#restarts-and-missed-stops) | [Data](#data-access-and-storage)

Each daemon manages at most one reservation per agent it runs. On connected hosts, enable the plugin on the daemon that runs the agent.

```text
Eligible stop --> pending --> sending (claimed) --> sent
                     |              |                |
                     |              |                +--> finished: clear record
                     |              +--> interrupted by restart: drop
                     +--> canceled, skipped or dismissed: record outcome
```

A sent record tracks consecutive attempts. A new qualifying stop can replace even an in-flight claim. The old send must never overwrite its replacement.

## From a limit stop to a resume

Usage Auto Resume detects short provider limit notices and explicit limit error codes at the end of a turn. Claude can finish a turn normally while leaving a limit notice, so detection also checks the closing assistant message. Context overflow, ordinary errors and API billing failures are excluded.

Claude's failure message “Server is temporarily limiting requests (not your usage limit)” rules out a usage reservation even when Paseo reports `rate_limit`. Codex's `usageLimitExceeded` can identify a limit without recognizable wording. The codes `rateLimitExceeded` and `responseTooManyFailedAttempts` alone cannot. A short notice such as “Too Many Requests” can still qualify.

Credit and spending notices keep their own reset rules. For other failures identified by a limit code, the plugin first looks for a stated renewal in the failure message. A diagnostic timestamp alone does not qualify. “Retry in 2 hours” supplies a delay, while “retry at” alone can refer to an earlier attempt and does not establish a reset. “Try again at” accepts a clock time or a dated time, including a 24-hour clock. If the message gives conflicting renewal times, the reset stays unknown. If it gives no renewal time, the plugin checks short limit notices in errors, non-informational notifications and the closing assistant message after the latest user prompt. Only rows matching the ended turn's nonblank ID can supply this missing time. If no time qualifies or the times disagree, the usual checks for a limit without a reset apply.

Plugin-owned timeline rows are ignored when finding that closing message for limit and overload detection. They can follow a notice or appear between chunks of the same message without hiding it. Later provider activity still determines whether the notice is the closing output.

### Which turn counts

At the end of a turn that was not canceled (except a Paseo subagent turn with no pre-existing `pending` or `sent` reservation, which returns immediately), the plugin reads the agent's latest 20 timeline items and checks those after the latest user message. A timeline carried by the turn event is never used. When they cannot be read for their own reason, the failure is logged and only the error the turn failed with is checked.

When any provider row in that tail has a nonblank turn ID, only rows matching the ended turn's nonblank ID can supply a notice, including credit and overload notices. A closing message must end the provider output. An unidentified row breaks a run of matching chunks. With no provider IDs, the plugin retains the latest-prompt check for older timelines. The failure reported by the hook can establish a stop on its own. Startup recovery uses the latest state without a hook ID.

## Scheduling a limit

Exclude [ineligible agents](#provider-and-agent-eligibility) and [API billing](accounts.md#route-selection). Bind the account and model only when the [account evidence](accounts.md#accounts-added-in-paseo) supports this stop. A failed identity check alone cannot shorten a stated wait.

| Evidence at the stop                                          | Schedule                                                                                                                       |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Notice gives a reset                                          | Use that reset. Skip the usage lookup unless a Codex access token needs it to identify the account.                            |
| No stated reset, exhausted usage                              | Use the latest reset only if every exhausted window has a known future reset. Otherwise recheck without sending in 15 minutes. |
| Required authentication or usage unavailable, no stated reset | Recheck without sending in 15 minutes.                                                                                         |
| Ready or no quota check required, no reset                    | Retry after 15, 30 and 60 minutes. Give up if the last retry hits the limit again.                                             |

Schedule a known reset two minutes after renewal and at least one minute from planning. Reaching that time only triggers [delivery checks](#checks-before-sending).

Codex and Claude use applicable five-hour and weekly windows. Codex can supply a model-specific reset through `model_usage.available_at`. [OpenCode](accounts.md#opencode) uses Go windows or the recorded free-limit delay. [Trusted gateways](accounts.md#route-and-usage) follow the notice unless codex-lb provides usable usage data.

Credit and spending notices count as limits. Credits affect whether a window can be exceeded. Refilling them cannot restart a completed retry sequence. A new limit plan based on exhaustion resets that sequence. Limit and overload stops share a ceiling of 24 consecutive continues. Read-only checks consume no attempts. After giving up at a bound, no [scan](#startup-scan) reserves that stop again.

## Which reservation can change

Moves, switches, edits and replanning preserve identity. A replacement has a new identity.

| Action                            | Target                                                                                                           |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Turn event                        | The reservation observed at the start, even if moved.                                                            |
| User edit                         | The reservation shown when editing began, subject to the [control's checks](#reservation-and-provider-controls). |
| Automatic check or **Resume now** | The checked reservation while its schedule and decision inputs still match. A move requires a fresh check.       |
| Archive, provider off or Labs off | The current pending reservation within the setting's scope. Labs affects only overloads.                         |
| API billing at a live limit stop  | Only the observed reservation for that provider.                                                                 |

### New messages

A _new message_ is one the user sent after the reservation was made, by Paseo's `lastUserMessageAt`. A Claude subagent's notification starts a turn without one.

Before sending, a prompt among the latest 20 timeline items also counts if it carries the client message ID and was recorded after the stop. Reconstructed history lacks that ID. Compare the row with the time of the live stop or the agent's last update for a recovered stop. Agent and timeline timestamps can advance in either order, and a crash can leave just the row.

Replanning preserves the first stop time. Older reservations without it rely on `lastUserMessageAt` until a new stop supplies a time.

### Delayed turn ends

The plugin remembers the reservation and the agent's message time before reading the timeline. If the first agent read fails while the connection is still open, it tries once more. If both reads fail, the first successful agent read after the timeline supplies the baseline. An observed empty message time still counts as an observation, so a first message can supersede it. It ignores an end if another identified turn or an untagged user message follows the first matching provider row. A prompt explicitly in the same turn can steer it. If no provider row matches the hook, an identified prompt from another turn still blocks the end. This freshness check applies even when the hook reports a failure. For the separate question of whether a completion counts as a finish, see [Turn events](#turn-events). A different active turn or an advance in the agent's message time blocks the end even if the timeline has yet to show the new prompt. A newer message still cancels the old pending reservation. The ignored end cannot create a reservation, treat a turn as finished or clear a sent record.

A live plan keeps the initial message time. Before writing a plan or cleaning up for API billing, the plugin rereads the latest 20 items and checks the agent again. If the initial tail had provider IDs, the plugin skips the write if all IDs disappear or the agent cannot be read. A replacement reservation is left alone. A stop for a strictly newer prompt can still create its own reservation in an empty slot when another hook has already canceled the old pending reservation. The hook has no prompt timestamp. If neither read distinguishes a follow-up from the original prompt, especially on timelines without IDs, the plugin can miss it. The reads and write are separate operations.

The plugin compares the latest message time it has observed during the hook with two different times. A message later than the pending reservation's baseline cancels that reservation as `new_message`, even if another read failed or returned an older value. A message later than the hook's initial observation also blocks a plan from that hook. A message already present at the first read can therefore cancel an older reservation and still get a fresh plan for its own stop. A failed read supplies no message time.

### Turn events

A newer message cancels the pending reservation before any event can start a new plan. Both messages and normal completion apply across provider switches. If the agent cannot be read, an ordinary finish still counts, a stop creates no plan and delivery can detect the message later.

The table assumes the same provider, no new message and an eligible stop. See [replanning](#replanning) for provider changes.

| Event                                                   | Pending reservation                          | Sent record                                                           | None                    |
| ------------------------------------------------------- | -------------------------------------------- | --------------------------------------------------------------------- | ----------------------- |
| A turn starts                                           | kept                                         | kept                                                                  | —                       |
| A completion is unconfirmed (defined below)             | kept                                         | kept                                                                  | —                       |
| A turn otherwise finishes normally                      | canceled as a finished turn                  | cleared, unrecorded                                                   | —                       |
| A turn fails without a limit                            | kept                                         | kept                                                                  | —                       |
| A turn is stopped                                       | kept                                         | kept                                                                  | —                       |
| A turn stops at a limit                                 | planned again as a limit reservation, below  | a new limit reservation, one more continue counted                    | a new limit reservation |
| A turn ends with a detected provider overload (Labs on) | kept without counting or resampling its time | next overload stage, one more continue counted, or give up at a bound | first overload stage    |

A completion is unconfirmed when the hook has a nonblank turn ID, at least one provider row in the latest 20 timeline items has a nonblank turn ID, and no provider row matches the hook. This can happen when Claude receives a background subagent's result. A completion is also unconfirmed if a provider row precedes the first match and, from that match onward, every provider row has the hook's ID and is a `task_notification` tool call with `metadata.synthetic` set to `true` and `metadata.source` set to `claude_task_notification`. Ignore plugin rows in both checks. A matching prompt alone counts as a row, even if the command produced no output. Without a nonblank hook ID or any provider ID, use the usual turn-end rules.

### Replanning

Require readable provider settings, an enabled provider and an [eligible agent](#provider-and-agent-eligibility) still on the provider that reported the stop. Recheck the agent and its session after the account lookup, before saving or clearing a record. Archive, deletion or a provider switch blocks the write. Only startup recovery or a timeline without provider IDs can defer an unreadable final agent check to delivery.

A new provider's stop replaces the former provider's record and resets its counters. Record a superseded pending reservation as `provider_changed`. A limit that reveals API billing instead cancels pending or clears sent records for its own provider only. Keep session evidence for subsequent stops.

Planning a pending reservation again keeps its switch or its [wait for you](#automatic-manual-and-off), its extra instructions, and the account and model it is bound to. A stop under another account cancels it. Its reset follows the new notice or usage lookup, and its time follows the new plan, except that a time the user chose stays while it is later. It counts no continue, since none was sent: a retry plan keeps the retry sequence where it was, or enters it at its first step, and any other plan leaves it.

## Checks before sending

Apply these checks in order. Stop at the first blocking outcome. A wait keeps the reservation pending. A cancellation or skip ends it.

| Check                                      | Blocking outcome                                                                                                                                                                                                                                                |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Labs for overloads, then provider settings | Wait if unreadable. Cancel if off.                                                                                                                                                                                                                              |
| Provider CLI                               | Cancel if unsupported or different from the saved CLI.                                                                                                                                                                                                          |
| Live Paseo subagent                        | Cancel as `subagent` before reading workspace or usage.                                                                                                                                                                                                         |
| Background resumes off                     | Cancel as `background_off` if the stored background flag is true, even for a missing agent. Otherwise check the live agent's background status when available.                                                                                                  |
| Agent and conversation                     | Cancel if missing, archived, on another provider or model, or if a [new message](#new-messages) is visible on the agent.                                                                                                                                        |
| Agent state                                | Cancel on startup or pending permission or input. A closed session can reopen. An active turn waits indefinitely without a usage lookup, even with the reservation switched off.                                                                                |
| Reservation switch                         | Skip if off. Keep a reservation [waiting for you](#automatic-manual-and-off) and send nothing.                                                                                                                                                                  |
| [Account and route](accounts.md)           | Cancel API billing or changed identity. Wait on required evidence that cannot be verified.                                                                                                                                                                      |
| Usage and reset                            | Postpone for exhausted or unverified usage or a future stated reset. Use the next renewal or verification time and clear the user-chosen time flag. Confirmed exhaustion converts an overload to a limit and clears its stage. Uncertainty preserves the stage. |

### Final checks and delivery

1. Check for a [recorded prompt](#new-messages) after the stop. Cancel if found. If the timeline is unavailable, use the agent's message time. This lookup waits until usage permits delivery because reading a closed timeline can reopen the session even if a later check cancels: always on Paseo 0.18.x, and on later versions when Paseo has no saved history for the agent, as after an upgrade. If a closed agent’s session changes during the lookup, run all delivery checks again, once, before continuing.
2. Read the live agent again, then provider settings. Reapply the provider's choice and the checks from subagent through reservation switch. Recheck Labs for overloads and [trust and route](accounts.md#delivery) for gateways. For an added account, compare the selection from the successful usage check and the required identity again before the claim, even on a direct route or a row without a stored selection.
3. [Claim the reservation](#session-changes-and-claims) before sending. A continue reopens a closed session. Record a failed reopen as a failed send. If another turn starts in the gap, steer into it where supported.

If the final identity check cannot confirm the account and has not established a cancellation, an automatic attempt schedules the next authentication check in 15 minutes and clears the user-chosen time flag, using the normal guarded postponement. **Resume now** reports that authentication is unverified and keeps the reservation and time unchanged. A stale session or trust read cannot rewrite a replacement reservation. A confirmed different account or removed trust follows the cancellation rules.

### Resume now

Apply the same cancellation rules and send the same prompt. Only these decisions differ.

| Condition                                   | Manual action                                                                                            |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Future reset in the notice                  | Ignore the notice time. Still require current [provider checks](accounts.md).                            |
| Reservation switched off or waiting for you | Allow delivery.                                                                                          |
| Active turn                                 | Report that the agent is working. Leave the reservation unchanged.                                       |
| Usage exhausted or verification unavailable | Report the reason. Preserve time, switch, kind and stage, saving any newly verified identity or session. |

### Session changes and claims

A known selected model is saved even when authentication is unavailable. A different model, a change from a previously verified Codex/Claude account identity, or a different OpenCode Go credential or key cancels the reservation, including after a restart. If usage is available but a previously verified account cannot be confirmed, the reservation waits for verification. A later successful check can supply a missing native identity. For an added direct CLI login whose opening was missed, the current account may be checked under the [account evidence rules](accounts.md#accounts-added-in-paseo). Neither an unbound trusted gateway nor an unbound Paseo-entered token slot can be adopted by a later check. A reservation saved on Paseo 0.16 can hold an Antigravity model with a thinking suffix (`gemini-4-carbon-high`). It is the same model when the runtime reports both the model and that thinking option (`gemini-4-carbon` with `high`), for the suffixes `xhigh`, `high`, `medium`, `low` and `minimal` that Paseo converts. Another thinking value or model still cancels.

A refresh invalidates a check in progress. If a stop's CLI reading comes back after that refresh, it can still reveal a conflict in the same session. The old check cannot use that result to schedule or send a continue. A create, resume, import or forget ends the comparison, so a late result from before it cannot block the new session.

The plugin discards account and usage results if it receives a session open, close or archive event for the same agent before the reservation update begins. Even an interactive reopen with identical settings counts. History-only opens and subagent opens do not count. A different runtime session ID also invalidates the check when both agent reads supply one. For a delivery check with an initial ID, the plugin rereads the agent even before applying an account cancellation or usage hold. That result requires a readable, unarchived agent on the same provider. An independently confirmed ordinary finish or newer message still settles the original reservation.

For automatic delivery and **Resume now**, the plugin checks the session and its route evidence when claiming a reservation and again immediately before sending. A conflicting CLI observation can stop a Claude or Codex delivery even while the plugin is reading the prompt. The conflict takes effect before it is written to disk.

Except for that one repeat for a [closed agent](#final-checks-and-delivery), when a session change interrupts delivery, a pending reservation can be checked again and **Resume now** reports a change. If the session changes or a route conflict becomes known after the plugin claims a reservation but before it calls Paseo to send, the plugin restores the pending reservation only if it still owns that claim. This keeps the note, time and switch as they were when claimed. If the plugin has read a new opening while the reservation was claimed, restoring it also saves the new session’s route for comparison with the original binding, even if the first save failed. Once the send starts, the normal send and recovery rules apply.

Sending is claimed in persistent storage first to prevent duplicate delivery after a crash. A send interrupted at that point may therefore be lost rather than retried. These checks do not provide an atomic guarantee against every concurrent change between checking and sending. If the provider cannot steer, the continue replaces a turn started in that gap.

### Limit prompt

The default continue prompt asks the parent agent to review the latest conversation, workspace and task status, then continue unfinished work. It also asks the parent to resume unfinished subagents using their existing identities and tools, respect user pauses/cancellations and report blockers.

The prompt can be replaced under **Continue prompt** in the plugin's settings. Saving it empty, or identical to the default, goes back to the default, which then follows later versions' changes to it. A custom prompt without the subagent instructions changes how subagents continue: the parent may start new subagents, or none, instead of resuming the unfinished ones by their existing IDs. A reservation's extra instructions, when it has them, are added below the prompt under a fixed heading. The prompt is read when the continue is sent, so a change saved while a due reservation is being checked applies to it. The plugin sends only to the parent. Actual subagent continuation depends on the tools available to it. It does not create a new agent or switch providers.

## Labs: retry after a provider overload

The `resume.overloadRetry` setting defaults to false. It enables Codex, Claude and Antigravity capacity retries only after a live final turn-end event, after the CLI has finished its own retries. Limit detection always runs first. The startup scan does not detect overloads. Persisted overload reservations still survive restart.

| Provider    | Required final evidence                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex       | Failure with the exact [capacity notice](../server/stops/fixtures/overload-codex.json).                                                                                                                                                                                                                                                                                                                                                           |
| Claude      | Failure code `overloaded_error`, or a final `API Error:` notice of at most 300 characters with a 529 status, repeated 529 give-up or `overloaded_error` body. A completed turn can qualify through its closing assistant message. A suggestion to switch models does not qualify on its own.                                                                                                                                                      |
| Antigravity | Failure code `MODEL_CAPACITY_EXHAUSTED`, or a failure message containing the executor's 503 with that reason. A completed turn can qualify when its whole closing assistant message is the CLI's notice: one line of at most 800 characters that starts with `⚠` and ends with that 503 error. Ordinary answers that mention the error do not qualify, but the plugin cannot tell an answer that repeats the whole notice from the notice itself. |

Billing, context, authentication and permission errors override a capacity match. Exclude canceled turns, generic server errors, stream interruptions, policy capacity and Flex capacity.

**Antigravity replay risk.** Partial output does not prevent a retry. Some versions report a prior capacity error even after success (observed on agy 1.4.8 and 1.4.11, not seen in our test of 1.6.4). The plugin cannot distinguish that replay from a new failure. Even after a chain gives up, the next turn can start another three retries.

### Retry stages

Each stage waits from the failure that reserved it: 3, 10 and 25 minutes, each with ±20% jitter sampled once when that stage is reserved. `overloadStep: 1 | 2 | 3` is the reserved stage, not a count of already sent prompts. After the third retry also ends in an overload, the chain gives up with `overload_retries`. Verification-only waits, duplicate events while pending, time edits and restarts consume no stage and do not resample jitter. Resume now consumes the reserved stage when sent. Switching kinds preserves the [shared attempt count](#scheduling-a-limit).

A limit event converts a pending overload to a limit reservation, keeping its identity, switch, note and later user-chosen time under the normal replan rules. A limit stop after an overload send also leaves the overload sequence. A subsequent overload starts at stage 1. An overload in between neither advances nor restarts the [limit retry sequence](#scheduling-a-limit). Normal completion ends the chain. A sent record stays until a turn finishes, and Paseo records a continue as a user message, and the plugin does not record which message was its own, so a user's own message is not told from a continue: when a retry's turn is stopped or fails with another error and the user's next turn then ends in an overload, that turn takes the next stage, or gives up if the third retry was already sent. Limit continues are counted toward the 24-continue bound the same way.

Planning checks identity and billing. A Codex access token requires a rate-limit lookup to identify the account, but usage does not set the overload retry time. Apply the [delivery checks](#checks-before-sending) when the retry runs.

The overload prompt is fixed, ignores the custom continue prompt, and asks the agent to review existing edits, tool results and subagent progress before resuming unfinished work. The reservation's note is appended and removed after sending. The built-in prompts avoid detector phrases. Arbitrary user notes are not rewritten.

Turning Labs off immediately cancels all pending overload reservations, including individually disabled ones, with `overload_off`. Turning it back on does not restore them. The setting is checked again before claiming. A request already claimed for sending is allowed to finish. Disabling Labs does not interrupt agent work. Limit reservations are unaffected. Unreadable resume settings are not Labs off. While the switch cannot be read, no overload retry is planned, the switch neither cancels nor sends a pending one (its due time waits, and **Resume now** reports that settings could not be read), and once it reads again the retry continues from its stage. Every other row of the table still applies meanwhile. In particular, an overload check that cannot read the switch or the agent's CLI leaves the turn event Labs off would see, so a Claude or Antigravity overload notice in a completed turn then reads as a finished turn and cancels or clears as one.

Older jobs with no `kind` remain limit reservations, as does a row whose `kind` this version does not recognize. An overload row whose `overloadStep` is unrecognized is sent as usual and gives up at the next overload after that. The history records the kind of the reservation each result ended. On downgrade, older versions strip `kind` and `overloadStep` and treat pending overload rows as ordinary limit reservations: the dedicated three-stage bound and fixed prompt are lost. This is not behavior-preserving rollback.

## Reservation and provider controls

Screen readers can tell whether **Recent activity**, gateway controls with expandable content and the overload explanation are open, which day is checked in the time editor and whether the reservation switch is on. The **Save** buttons for extra instructions and the continue prompt expose when a save is in progress separately from whether they can be pressed.

### Automatic, Manual and Off

A reservation **Waiting for you** stays pending until it is canceled or one of these ends the wait:

```text
waiting for you --+-- turned on or moved before its time --> on <--> off
                  +-- Resume now passes its checks --------> sending
                  +-- Dismiss -----------------------------> removed without sending
```

Once its time passes, only [Resume now](#resume-now) can send it. Its switch and time controls no longer apply. The list, the conversation and an edit refused for that reason say so. It stays listed under the day it was scheduled for, and every due check from then on can still cancel it by the [checks before sending](#checks-before-sending).

- **To Manual.** Move the provider's pending limit reservations that are on to waiting for you, once. Ones switched off stay off, and a later settings change or a restart leaves one you switched since.
- **To Automatic.** Leave listed reservations as they are. A new one still being planned turns on.
- **To Off.** Cancel all of the provider's pending reservations, including individually disabled ones. Leaving Off does not restore them, but a later limit stop or a startup scan can reserve again.
- **Overload retries** start on under Manual, and a change to Manual leaves them.

The latest readable settings win over a decision taken from older ones:

```text
new reservation stored --> read the settings --> decide --+-- still the latest --> write
                           ^                              |
                           +-------- changed since -------+

clean-up or due check ---> read the settings --> decide --+-- still the latest --> write
                                                          +-- changed since -----> drop this decision:
                                                                                   the newer clean-up or
                                                                                   the next check decides
```

Plugin versions without Manual read a waiting reservation as switched off: they skip it at its time and never send it. They also drop the list of Manual providers when they save the settings.

### Time and switches

Turning a reservation off keeps it visible and reversible until the [delivery checks](#checks-before-sending) settle it. Once it is skipped, no [scan](#startup-scan) reserves that stop again.

**+10m** adds ten minutes to the scheduled time. Disable delays outside the allowed range. Saving a different time enables the reservation. Moving a verification wait changes only when verification runs.

| Editor decision                      | Rule                                                                                                                                                      |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Days                                 | Fix Today, Tomorrow and any later reservation day at opening, even across midnight. Open on the scheduled minute, using today for a past time.            |
| Unchanged value                      | Allow Save. Close without recording a change, preserving seconds and switch state.                                                                        |
| New value                            | Check while editing and again on Save. Allow from one minute ahead or two minutes after reset, whichever is later, through seven days and one hour ahead. |
| Invalid value                        | Keep the editor open and explain why. **Too early** offers the first valid whole minute.                                                                  |
| Time comes for a waiting reservation | Keep the editor open with what was typed, disable Save, even for an unchanged value, and say why.                                                         |

The **Auto Resume** header counts the agents that will continue, or, when none will, the agents waiting for verification. When no reservation is on, it counts the ones waiting for you; otherwise their count follows the times. Below it, **Next at** names the earliest continue and **Next check at** the earliest verification check among reservations that are on. When both exist, both times are shown, the earlier first (**Next check 19:58 · Next at 21:45**). When they fall in the same minute it reads **Next check and resume at**. Reservations that are off add a skipped count. A reservation being sent is counted like any other, by its switch and whether it waits for verification, until it leaves the list. All turned off shows **All turned off** with no time.

The header switch changes only the pending reservations shown on screen. It leaves alone new reservations, ones already being sent and ones [waiting for you](#automatic-manual-and-off) past their time. **Turn all off** leaves every one waiting for you as it is. When reservations are listed, wide layouts have a **Refresh** button. On native clients that support pull to refresh, the gesture works in either layout. If a list change fails, undoing its tentative update does not restore other reservations to earlier values or bring back a reservation that has disappeared. It leaves the changed reservation alone too when a refresh has since given it another time or switch or made it wait for you.

Times use the viewing device's time zone. The time left until a due time, on the screen, in the composer popover and in the time editor, is rounded up to the minute and shown in minutes (**in 25m**), in hours and minutes under 24 hours (**in 2h 2m**), and from 24 hours on in days and hours, rounded up to the hour (**in 1d 2h**, **in 7d 1h**). A due or overdue time reads **now**. Screen readers hear it in words (**in 7 days 1 hour**).

### Conversation controls

Conversations with a reservation have an **Auto Resume** composer pill. It shows the reservation time (a **Retry** time for an overload retry), **Resume off**, **Resuming…**, **Waiting for you**, or a **Check** time for verification waits. Selecting it opens a popover on desktop or a sheet on mobile. When its contents are taller than the space, they scroll. In a browser at phone width on Paseo 0.20, dragging down on the sheet's contents does not close it. Its handle and a tap outside it do. The reservation time has an edit button for the time editor and **+10m**, **+30m** and **+1h** below it, followed by the same per-reservation switch, the reservation's **extra instructions**, **Resume now** and, for a waiting reservation, **Dismiss**. Delays start from the reservation time and use the [same editing range](#time-and-switches). The pill remains available while off and disappears after execution, skip or cancellation. Sending jobs cannot be edited.

### Shared Paseo hosts

On Paseo 0.23 and later, what an account can do with reservations follows its Paseo permissions. Role names play no part. Older versions check no account.

| Paseo permission                       | What it allows                                                                                                      |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `workspace.read`                       | See the reservations and **Recent activity** of the conversations within the account’s reach                        |
| `workspace.write` and `workspace.read` | Also change those reservations and use **Resume now**, including on reservations that came from someone else’s work |
| `daemon.manage`                        | Also use the plugin’s settings: providers, trusted gateways, the continue prompt and Labs                           |

- **Reach.** Confirm the exact conversation with the account’s own access, including its limits to projects, workspaces and folders. Leave out what it cannot read from lists, counts and change events. An account that manages the host keeps the reservations and results of agents that are gone or cannot be read just now, but not of those Paseo refuses it.
- **Changes.** Confirm write access again when a change waited longer than a second for saved reservations. Refuse a conversation out of reach the same way as one that does not exist. Turning all on or off skips the ones the account may not change.
- **Resume now.** Read the conversation and send with the requesting account’s access. A refusal never ends the reservation and is not recorded as a failed resume. For subscription checks, the plugin reads provider configuration and verifies stored credentials with its own access, as for automatic resumes. Resume now does not return that information.
- **Extra instructions.** The plugin sends them at the scheduled time, so the conversation does not show who wrote them.
- **Change events.** Confirm access before each event. Skip the event of a conversation out of reach, so the account does not learn of the change. When access cannot be checked, end the subscription and let the app open it again. Paseo ends it when the account may no longer read conversations.
- **Screens.** Read-only accounts see reservations without controls. When access is refused, the list, conversation controls and settings say so in place of what they showed, and the composer pills disappear. Open screens notice a change of access within two minutes.

### Editing a reservation

| Action                                                 | If the reservation moved since display                                                                                                                                   |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Change time, switch, dismiss or confirm **Resume now** | Refuse the stale action. Show tentative list changes only while the displayed reservation and time still match. Refresh after a bulk switch and report how many changed. |
| Save **extra instructions** (up to 2,000 characters)   | Accept while the same reservation is pending. Preserve its time and switch. Reject a stale save and keep the text until the editor closes.                               |

Open instructions from the list row or conversation. Only one editor can open at a time. While editing instructions, other rows retain delays and switches. The conversation disables delays, time editing and **Resume now**. Escape cancels a time edit. It closes instructions only if the text is unchanged after trimming.

Instructions survive edits, postponement and replanning. They accompany one continue and disappear on send, failure, skip or cancellation. A replacement starts without them. Sending or replacing the reservation closes its editor and loses unsaved text.

**[Resume now](#resume-now)** requires a second press on the same reservation. Moving or replacing it clears confirmation, even for a replacement at the same time. The app waits about 30 seconds for the answer. When the checks take longer, or the request fails, it says Resume now did not finish and refreshes. The daemon may still finish the attempt and send.

### Activity and refresh

Opening a conversation from a reservation or **Recent activity** preserves the sidebar’s host, project and label filters. If those filters exclude the conversation, it opens without appearing in the sidebar list. Clients without navigation show no open button.

The reservation list, conversation controls and plugin settings follow Paseo’s interface text size. The extra instructions and continue prompt editors follow the content size. Clients that supply no font sizes keep the original sizes.

**Recent activity**, below the list, shows how reservations ended in the last 24 hours, up to 200 results: continued, could not be sent, skipped while off, dismissed, canceled with its reason, gave up after the retry bound, or dropped by a restart. Only final results are recorded. Time changes, switches and postponements are not. It starts collapsed with a count by kind, refreshes with the list, and opens the conversation when the agent still exists. Changing the window width while the list is open does not collapse it or restart an edit on the same reservation. An archived agent's button is shown but turned off. An agent deleted since keeps the title recorded at the time. Results that Resume now caused are marked **Resume now**.

Rows in **Auto Resume** and **Recent activity** name their provider by its current name in Paseo, read from Paseo's provider list without an account or usage check, so a renamed profile shows its new name on the next refresh. A provider Paseo no longer lists, or a server too old to send the name, shows the plugin's built-in name for Claude, Codex, Antigravity, OpenCode, Claude Main and Antigravity Main, and the provider ID otherwise. A long name is cut short on one line. Reservations and results are still stored and matched by provider ID.

Refresh on changes, after local scheduling actions and every two minutes to pick up moves and renames. Opening or reconnecting a subscription supplies current state. Conversation controls share the sidebar schedule. Place reservations in the agent's current workspace, including background workspaces, without listing unrelated conversations.

| Surface            | Subscription ends                                                                                                     | Read fails                                                                                                                                                                           |
| ------------------ | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Composer directory | Refresh immediately. Retry after 5, 15 and 60 seconds, then every minute. When access is refused, retry every minute. | Show **Unavailable** instead of a time.                                                                                                                                              |
| Open screen        | Refresh immediately. Keep periodic refresh until reopened.                                                            | For a failure other than refused access, keep the list with a stale warning and **Try again**. Conversation controls retain the loaded reservation, disable changes and offer retry. |

### Provider and agent eligibility

Provider discovery follows each provider's `extends` chain to built-in Claude, Codex, Antigravity or OpenCode. The `better-paseo-antigravity` plugin provider uses the Antigravity rules and has its own choice. A shared name prefix alone does not qualify a profile such as `better-paseo-antigravity-work` for automatic resume. Profiles sharing an account still have separate choices. All supported providers, including newly discovered ones, start on [Automatic](#automatic-manual-and-off).

**Background agents.** Either the agent or its workspace can be marked background at creation. If workspace lookup fails, log once and use the agent flag. **Resume background agents** defaults off.

- Off excludes background agents from live planning and recovery. Turning it off cancels pending rows marked background, even disabled ones, including plans saved during the change. This requires an attached API and confirmation that the agent is not a live subagent. Retry unresolved cases at reconciliation or delivery. Rows missing the flag wait for delivery.
- On includes background agents in normal processing and starts the [startup scan](#startup-scan) immediately if attached, otherwise at the next attachment. Show **Background** in the list, activity and conversation controls.

**Paseo subagents.** A nonblank parent link (`paseo.parent-agent-id` on snapshots and session opens, `parentAgentId` on turn ends) excludes a child on any host, even after a direct message or with background resumes enabled. Clearing the link restores top-level eligibility. Provider-internal subagents without separate Paseo agents are unaffected.

A subagent turn end without a pending or sent record skips timeline, workspace and usage reads. Otherwise apply [turn cleanup](#turn-events) to the observed record. Never plan a stop from that event, even if a later snapshot lacks labels. [Delivery checks](#checks-before-sending) settle any remaining pending record.

### Settings failures

Settings belong to one daemon. Upgrading from one-ID-per-CLI settings enables every provider. Unreadable provider settings suspend automatic resumes. If prompt and Labs settings are unreadable, use the default limit prompt and defer overloads. Log once and offer **Retry**. For invalid data, also offer **Reset**, which disables Labs.

Only successful saves take effect. On failure retain saved values and typed prompt text. Show a plain-language toast and inline message, keeping raw errors in the client log. Offer **Reload** for a revision conflict. Otherwise retry through the control. Clear the message after a successful save or reload.

## Restarts and missed stops

Reservations survive daemon and plugin restarts. When Paseo gives the plugin its own connection at startup, the plugin uses it for due checks, the missed-stop scan, the rescan when **Resume background agents** is turned on, and settings clean-ups. None waits for an app or agent to connect. Opening **Auto Resume**, refreshing a list or closing a request does not replace that connection. A request uses the connection it arrived on for its own reads and sends.

On older hosts, the plugin gets a shared connection from a lifecycle hook that supplies it to the resumer or from an app request or change subscription. Until then, checks and scans that need Paseo wait. Opening **Auto Resume** or connecting the app supplies the shared connection; the app need not stay open afterwards. On either kind of host the daemon must stay running and awake.

A restart starts dropping the continues it finds still being sent at once, without waiting for a connection. The startup scan, and the one that turning on **Resume background agents** starts, wait for that, since a reservation being sent keeps a missed stop from being scheduled. If one cannot be dropped because the job file cannot be read or written, the error is logged and not tried again until the next restart: those scans pass over its agent while the continue is still stored, though a limit stop seen live replaces it. Other agents are scanned as usual. Before the startup scan, the plugin applies switches turned off and changes to Off or Manual made while it was not running. A failure in either settings clean-up is logged and does not hold up the scan.

### Startup scan

The startup scan searches up to 200 idle, error or closed agents active in the preceding 12 hours for missed limit stops, skipping Paseo subagents (without reading their workspaces or timelines) and including other background agents only while **Resume background agents** is on. Existing persisted reservations can wait longer, including for weekly resets.

Codex, Antigravity and OpenCode recovery checks error notices. Claude and Antigravity also check notices in their latest 20 timeline items, judged like a turn that ended normally (Paseo can end an Antigravity limit turn that way, with the notice as the last answer), and an agent whose timeline cannot be read for its own reason is logged and skipped.

A missed stop is scheduled unless the agent already has a reservation that is being sent, or pending for the stop's provider, or the stop is settled. A stop is settled when its reservation was skipped while turned off or dismissed, or gave up at a [retry bound](#scheduling-a-limit) or after the last [overload retry](#retry-stages). A stop whose reservation ended in any other way can be scheduled again. After a sent continue of the same provider it counts as one more automatic continue, and a reservation of a provider the agent has left is replaced as for a turn's stop.

After a settled stop, a scan schedules the agent again on the same provider only if its last prompt is later than the check that skipped it or the stop that was given up. Renaming the agent, restoring it from the archive or changing the provider's CLI does not count, and neither does a prompt time that is missing or, after a Paseo crash, out of date, so a later stop can then be missed. A stop seen live, or on another provider, is scheduled as usual.

A closed agent is judged only by the error notice Paseo kept on it, which lasts until the agent's next turn. Paseo 0.21 can close an eligible agent after about an hour of inactivity. Paseo also moves a closed agent's last-change time when it is marked read or unread, renamed, labelled or restored from the archive, so a closed agent is recovered only when its last prompt is within the 12 hours too, and a reset the notice gives as a wait is counted from that last change, which can make the continue later than the reset, never earlier.

Its timeline is not read, so a stop that ended a turn normally is missed when the agent was closed before the plugin started again, as every agent is after a daemon restart.

A scan cut off because the daemon's connection closed is logged as information, not as a failure, and the due-time checks still run after it. A due-time check, scan or continue cut off because the daemon is shutting down decides nothing and is logged as information, and a continue still being sent at that moment is dropped by the restart instead of being recorded as could not be sent.

### Session recovery

For interactive parent sessions, [launch evidence](#stored-records) survives with the reservation. Use it only for the provider that supplied it, even when the new provider runs the same CLI. See [token recovery](accounts.md#automation-tokens).

For a session opened before the plugin loaded, account checks use the daemon environment plus provider configuration. Environment values added by other plugins at session open are not available. For Codex and Claude, unrecognized quota shapes and custom launchers with multiple command arguments wait for verification. OpenCode waits when its agent session is not in its database or the database is unreadable. Antigravity instead preserves its notice/retry behavior. Known one-command launchers can use native account/status protocols.

When the plugin starts, stops or reloads, including on install and update, Paseo keeps the sessions of open agents running, because this plugin changes nothing in how they launch. Before an agent's next prompt, Paseo tells the reloaded plugin about the session as a refresh, not as a new opening. A session that Paseo has closed, for example at a daemon restart, reopens for its next prompt with the provider settings of that moment. A continue whose reopen fails is recorded as could not be sent.

The current direct CLI login can verify a stop the plugin recovered without an opening. If the session is still running and the account's login folder was changed since it opened, that login is not the one the session uses. A known opening that disagrees with the selection, or a failed opening read, is handled by the [account evidence rules](accounts.md#accounts-added-in-paseo), not by this recovery exception.

## Data access and storage

The plugin reads agent state, recent timeline notices and the times of recently recorded prompts, provider configuration and configured launch environments through Paseo. It reads CLI login stores and runs read-only status probes to identify the authentication actually in use.

| Route           | External requests                                                                                                                         |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Codex           | ChatGPT usage at `chatgpt.com`, directly for a login or via the app-server for an access token.                                           |
| Claude          | OAuth profile and, when applicable, usage at `api.anthropic.com`. [Token scope](accounts.md#claude) determines whether usage is readable. |
| Trusted gateway | Only [codex-lb](accounts.md#route-and-usage) can receive a usage request with its configured key.                                         |
| OpenCode Go     | Go usage at `opencode.ai` with the selected key.                                                                                          |

The plugin does not refresh or rewrite login stores, purchase credits or enable overages. Status/usage checks create no model turns. Tokens, the gateway key and OpenCode's Console or Go keys are not saved in jobs, logged or included in the continue prompt. For account verification, jobs may store one-way fingerprints of an automation token, a gateway route, and the public selection of an added account. A presence flag or fingerprint is not a credential.

Codex loading a legacy agent-identity token registers an agent task with OpenAI, as the agent's own runs do. Each check uses one app-server session for all its requests. The log records that a reservation's extra instructions changed (`note updated` or `note removed`), never their text, and never contains the continue prompt.

OpenCode reads the agent's local SQLite database in read-only mode. [OpenCode verification](accounts.md#opencode) defines session, credential and fallback rules. The Go request times out after 15 seconds. Failures log a fixed reason without record contents.

Continue prompts are sent through Paseo to the existing agent and its provider. The agent can then perform model turns and tools as usual. Local reservation storage does not mean all processing stays on the host.

### Stored records

| Stored data                                                                                                                                                                                                                                                                                                                                        | Location                                                         |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Resume jobs, CLI, hashed account/model identity (and OpenCode Go credential/model identity), sanitized launch/store selectors, Keychain lookup username, boolean credential-presence flags, one-way fingerprints of automation tokens and session gateway routes, and reservations' extra instructions until they are sent or the reservation ends | `$PASEO_HOME/plugin-data/usage-auto-resume/jobs.json`            |
| Agent ID and provider of a [settled stop](#startup-scan), and the time up to which it covers prompts, until the agent's next reservation                                                                                                                                                                                                           | `$PASEO_HOME/plugin-data/usage-auto-resume/jobs.json`            |
| Agent ID and provider for an unresolved route conflict until a fresh session opens or the agent is forgotten                                                                                                                                                                                                                                       | `$PASEO_HOME/plugin-data/usage-auto-resume/route-conflicts.json` |
| Recent activity: result and reason, agent ID, provider and the conversation title when recorded, kept for 24 hours                                                                                                                                                                                                                                 | `$PASEO_HOME/plugin-data/usage-auto-resume/history.json`         |
| Providers set to Off or Manual, the background-agents switch and each provider's trusted gateway base URLs                                                                                                                                                                                                                                         | `$PASEO_HOME/plugin-settings/usage-auto-resume/providers.json`   |
| Continue prompt (`null` uses the default) and Labs overload switch (default false)                                                                                                                                                                                                                                                                 | `$PASEO_HOME/plugin-settings/usage-auto-resume/resume.json`      |

### Storage failures

The default Paseo home is `~/.paseo`. Settings and jobs are separate from plugin source code. A job row this version cannot read is skipped and logged, and is not kept when the file is next written. The other reservations are kept. A file that is not a job list at all is read as empty. A file the system refuses to read is not: the read is tried again for a little over a second, and if it still fails, the list or change fails and the file stays as it is. Reservations still waiting are checked again later, but a stop that could not be saved then can be missed, and a continue already being sent is not sent again: it stays until a new stop or a restart settles it. When a save fails, the plugin removes the temporary copy it wrote, and logs it if it cannot. `paseo plugin remove` deletes the plugin's `plugin-settings` folder and leaves `plugin-data`, so reservations and recent activity stay until that folder is deleted.

At startup, the plugin must read the reservations successfully before claiming a continue. Concurrent checks share a read in progress. If it fails, a later check can retry. Only sends found in progress in that first successful read are candidates for interrupted-send cleanup. If a refresh needs the saved session information and still cannot read it, the refresh counts as a failed route check.

The route conflict file has stricter recovery rules than the jobs file. A missing file means no saved conflicts. If the file cannot be read or validated, including any individual row, the plugin leaves it untouched. Claude and Codex sessions whose openings the plugin missed wait for verification while it retries on subsequent checks. Opening the agent afresh establishes a new session. Failed conflict updates and failed saves of a reopened session’s route on a reservation are retried on later ticks while the plugin runs. A restart before a successful write can lose that update.
