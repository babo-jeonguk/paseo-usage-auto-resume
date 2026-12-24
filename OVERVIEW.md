Usage Auto Resume asks the same Codex, Claude, Antigravity, or OpenCode agent to continue its unfinished work once a usage limit resets, so you don't have to come back just to send "continue". For Codex and Claude it first checks that your subscription has usage left. A Claude setup token, which cannot read usage, follows the limit message instead. Antigravity follows the limit message. For OpenCode, Go checks its usage windows, and free models wait for the reset OpenCode recorded with the free-usage limit.

The Auto Resume screen in the sidebar lists upcoming resumes by day, with their conversation, provider and workspace. Skip a resume, delay it, pick another time, add instructions for that continue, or turn every shown resume off at once. Recent activity shows how resumes ended over the last 24 hours. A conversation with a resume also gets an Auto Resume button next to its message box, to manage it in place or resume right away when a limit lifts early.

In the plugin's settings you can choose which providers are resumed, trust the gateways a Claude or Codex provider uses, include the agents Paseo hides as background (off by default), and change the message sent to the agent. Under Labs, an optional switch (off by default) retries a turn up to three times after the provider reports it is overloaded.

## Setup

Requires Paseo daemon and app 0.16.0 or later, plugins enabled, the host kept awake, and the provider CLI signed in on the daemon host or set up to use a trusted gateway, described below. OpenCode 2.2.2 or later is required for OpenCode agents. Agents billed through an API key or another billing route are not resumed. Subagents created by another agent are never resumed; their parent agent manages them.

Claude and Codex providers with suggested or saved gateways show a Trusted gateways row. To add a missing address, open Advanced → Trusted gateways, choose the provider and select Add gateway. A shield with a check mark identifies trusted addresses. Open the ⋯ menu to edit an address or remove trust. A suggestion grants no trust. Confirm subscription billing before trusting a URL. The plugin can't verify billing and resumes may incur charges. Agents on a trusted gateway follow the limit message, and a codex-lb gateway's own usage is checked when it can be read.

Sending your own message to an agent, or archiving it, cancels its resume, as does the agent waiting for permission when the resume is due.

## Your data

The plugin reads agent state, recent limit messages and when recent prompts were sent, provider CLI sign-ins and OpenCode's local database and auth file on the daemon host. Usage checks contact the provider's account service, or a trusted codex-lb gateway, without using model turns. Sign-in tokens, gateway keys and OpenCode's Console or Go keys are never saved or logged. Reservations, extra instructions and a changed continue message are stored on the daemon host; extra instructions are deleted once sent. The daemon host also keeps the agent ID and provider when the plugin records a session route or CLI conflict. The continue message reaches your existing agent through Paseo, like a message you send yourself.
