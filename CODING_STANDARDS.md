# Coding standards

Rules for reviewing a change in this repository. Each one is a judgement call; cite it by its heading.

## Documentation tiers

Each user-visible behavior has one precise description, in `docs/behavior.md`.

- `README.md`, `README.ko.md` and `OVERVIEW.md` are for users and the registry listing. They hold only what matters to a user: what the plugin provides, how to install, use, update and remove it, its controls and settings, and what data it touches. They change when a feature, control or term is added, removed or renamed, or a headline rule changes (such as what cancels a reservation). How a feature works at the development level, such as check order, timing, counts or events, is a finding there.
- Edge cases, races, event ordering and exceptions to a rule belong in `docs/behavior.md`. Such a sentence added to a README or `OVERVIEW.md` is a finding: move it to `docs/behavior.md`.
- `docs/behavior.md` is what the code is checked against. A behavior change without a matching `docs/behavior.md` change, or a sentence there broader than the code, is a finding. A README or `OVERVIEW.md` that says less than `docs/behavior.md` is not.

## Import direction

Imports between the folders of `server/`, `client/` and `shared/` go one way, as [development](docs/development.md#how-the-plugin-works) describes. Lint rejects one against it and a folder without a place in the order (`eslint.config.mjs`). A form lint does not see, such as a path built at run time, still breaks the rule and is a finding.

## Comments

Comments are not guaranteed to stay current when code changes, agents imitate surrounding comments as vetted conventions, and every comment line costs context whenever an agent opens a file. Keep only what cannot be read from the code itself.

- **Automated checks live in `eslint.config.mjs`.** Lint enforces `comments/no-history-comment`, `comments/no-separator-comment` and `comments/max-comment-lines` on all JS/TS files, and `comments/no-history-title` on test, suite and step titles.
- **Keep change history out of comments and test titles.** Past behavior, review rounds and delivery scope belong in git history and PR descriptions; titles state the guarded behavior. History told without a number is a finding.
- **Place contracts in stronger homes first.** Enforce and record contracts in order of strength: types and names, then tests, then `docs/behavior.md`. Comments are for single-site facts that fit none of those.
- **Keep surviving comments brief and focused on "why".** They explain facts invisible in code: external constraints, reasons for counterintuitive choices, or the basis for a constant or threshold.
- **Do not defend workarounds with comments.** Fix a fragile pattern at the root, or enforce its constraints structurally or with lint. A comment that excuses it teaches agents to copy the workaround as convention.

For every added comment, ask what would be lost if it were deleted and whether types, tests or docs already cover it; remove it if nothing is lost.
