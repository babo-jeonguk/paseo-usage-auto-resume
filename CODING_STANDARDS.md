# Coding standards

For each finding, cite the heading, identify the decision or guarantee at risk and explain how the change breaks it. Check paths that pass [lint](eslint.config.mjs) but defeat the intent of a rule.

## Ownership

Give each policy one owner. Trace all entry points that make the same decision. Flag independent interpretations that can drift, including copies hidden behind different names. Keep differences in inputs and authority explicit. Sharing a decision does not make one caller's observations valid for another.

## Import direction

Follow the dependency order in [eslint.config.mjs](eslint.config.mjs) for every way code is loaded. Trace indirect dependencies through re-exports, runtime resolution and shared abstractions. Flag a lower layer that needs to know its caller's implementation or a shared layer that requires one host.

## State changes

Identify the subject of a change, the state it assumes and the point where it takes effect. Check what can change while work is pending. Reject writes that can affect a replacement, erase an unrelated edit or apply a stale decision. Enforce the preconditions where the write is accepted.

For external effects, trace interruption and replay on both sides of the call. Require a defined outcome when success is unknown. Flag recovery that can repeat an effect or discard newer work.

A change in layout alone should preserve the user's place and ongoing interaction with content that remains available.

## Evidence and authority

Trace permission to act back to the evidence for this agent, session and route. Keep absence, failed verification and confirmed rejection distinct wherever they require different outcomes. Flag fallbacks that broaden authority or expose data beyond the purpose for which it was obtained. Include failure reports and persistent state in that review.

## Paseo compatibility

The app and the daemon update separately, so one side's version does not tell what the other supports. Branch on whether the running side supplies the feature, such as `theme.fontSize` or `navigation.supportsFocusHost`, rather than on a version number. If the feature itself cannot be detected, another that first shipped in the same release can stand in for it. Say so at the check. Only the E2E harness, which chooses its Paseo, may compare versions. Keep the checks for a feature in one module.

Tag every shim for an older Paseo at the site that must be deleted. Name the first Paseo version that has the feature, any other condition for removal, such as saved data, and what to keep if only part of the site goes:

```ts
// COMPAT(focusHost): added in v0.17.0, remove once floor >= v0.17.0.
```

The floor is the minimum Paseo version in [paseo-plugin.json](paseo-plugin.json). When raising it, run `git grep "COMPAT("` and remove the shims it no longer needs. Flag compatibility hidden in an untagged fallback, including `??`.

## Tests

A test should fail when the promised outcome breaks and survive a change in how it is achieved. Flag assertions that can pass on pre-existing state, depend on incidental scheduling or derive the expected result from the decision under test. Ground assumptions about external systems in independently observed behavior. If expected behavior fails a check, first narrow the check to the subject it is meant to judge instead of exempting the failure.

When a supervisor can restart a process, test that startup output cannot bury the original failure. Keep a bounded summary of the evidence alongside the latest log lines. Do not infer the cause from a disconnect alone.

## Comments

Express constraints through names, types and tests wherever possible. Keep a comment only for a reason, external constraint or attribution that would otherwise be lost at that site. Flag comments that excuse a fragile design or substitute for enforcing its constraints. Keep change history in version control and name tests for the behavior they protect.

## Documentation tiers

Judge each addition by the decision its reader needs to make.

| Document | Responsibility |
| --- | --- |
| [Overview](OVERVIEW.md) | Decide whether to install from the registry. |
| [English](README.md) and [Korean](README.ko.md) READMEs | Set up, operate and remove the plugin with the same understanding of costs, controls and data use. |
| [Behavior](docs/behavior.md) and its linked specifications | Determine the required outcome, including exceptions, ordering and races. |
| [Troubleshooting](docs/troubleshooting.md) | Choose the next action from an observed symptom. |
| [Development](docs/development.md) | Locate the owner of a change and choose how to verify it. |

- **Accuracy.** Trace changed outcomes to the specification, implementation and tests. Flag missing or contradictory rules. Update affected user guidance when capabilities, terms, controls or consequences change. A summary may omit detail only if the omission preserves the reader's decision.
- **Single purpose.** Keep each rule in one authoritative place. Link to it when another task needs its details. Flag parallel definitions, inventories copied from configuration and prose that repeats a diagram.
- **Durability.** Describe observable guarantees and constraints. If a behavior-preserving refactor would invalidate a passage, keep the detail only where readers need it to perform a specific task.
- **Clarity.** Prefer ASCII diagrams for paths and relationships, tables for competing conditions and ordered steps for procedures. Check that labels, branches and stated scope preserve the distinctions that affect the result. Remove material whose deletion changes no decision or action.
