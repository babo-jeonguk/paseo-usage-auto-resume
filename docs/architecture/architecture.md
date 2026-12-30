# Architecture

The modules of Usage Auto Resume and which ones connect.

## Modules

| Module                          | Responsibility                                                         |
| ------------------------------- | ---------------------------------------------------------------------- |
| [Client](client.md)             | Displays reservations, recent activity and settings in the Paseo app.  |
| [Server](server.md)             | Connects Paseo hooks, settings, RPC handlers and timers to the daemon. |
| [Resumer](resumer.md)           | Coordinates live events, recovery scans and scheduled work.            |
| [Stops](stops.md)               | Recognizes qualifying limit and overload stops.                        |
| [Reservations](reservations.md) | Owns the persistent queue, delivery claims and recent activity.        |
| [Accounts](accounts.md)         | Verifies subscription identity, billing routes and usage.              |
| [Session](session.md)           | Tracks the relationship between an agent and the session it opened.    |
| [Paseo](paseo.md)               | Adapts host connections and enforces caller access.                    |
| [Shared](shared.md)             | Defines the contracts and rules used on both sides of the plugin.      |

## Relationships

Arrows point from the sender to the receiver of a request, event, result or shared definition. The graph omits routine return values.

```text
Client         ---> Server
Server         ---> Client
               +--> Paseo
               +--> Accounts
               +--> Resumer
Resumer        ---> Stops
               +--> Session
               +--> Accounts
               +--> Paseo
               +--> Reservations
Stops          ---> Paseo
               +--> Session
               +--> Reservations
               +--> Resumer
Reservations   ---> Accounts
               +--> Session
               +--> Paseo
               +--> Server
Accounts       ---> Session
Session        ---> Paseo
Paseo          ---> Paseo host (external)
Shared         ---> Client
               +--> Server
```
