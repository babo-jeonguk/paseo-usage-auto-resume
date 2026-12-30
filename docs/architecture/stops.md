# Stops

## Features

- `server/stops/` interprets final turn output and separates provider evidence from the decision to schedule.
- Checks that a live observation still belongs to the turn being evaluated.

## Relationships

- **Paseo**: Agent, timeline and provider configuration reads.
- **Session**: Requests to track the freshness of an observed turn.
- **Reservations**: Turn updates for pending work.
- **Resumer**: Qualified stop evidence for consideration.
