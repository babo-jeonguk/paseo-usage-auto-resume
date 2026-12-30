# Reservations

## Features

- `server/reservations/` serializes edits and rechecks preconditions where writes take effect. An old attempt cannot overwrite a replacement.
- Reconciles interrupted claims, filters lists and records delivery outcomes.

## Relationships

- **Accounts**: Requests to verify the delivery route, identity and available usage.
- **Session**: Checks that the current launch still matches the reservation.
- **Paseo**: Live agent reads, access checks and continuation messages.
- **Server**: Change notifications for saved jobs and history.
