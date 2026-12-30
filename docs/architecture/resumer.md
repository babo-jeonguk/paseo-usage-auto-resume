# Resumer

## Features

- `server/resumer.ts` joins live and recovered stop evidence with current settings and decides when to evaluate a reservation.
- Reconciles pending work after settings changes and handles manual actions.

## Relationships

- **Stops**: Live turn observations and timeline evidence for classification.
- **Session**: Conversation opening and closing observations.
- **Accounts**: Route and usage checks for proposed reservations.
- **Paseo**: Requests for live agents, configuration and timeline data.
- **Reservations**: Scheduling decisions, user commands, list queries and delivery attempts.
