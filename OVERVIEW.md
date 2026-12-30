**Let Auto Resume handle the wait for usage limits to reset.**

When Codex, Claude, Antigravity or OpenCode hits a usage limit halfway through a task, you don’t have to come back just to type “continue.” Usage Auto Resume schedules a message asking the same agent to finish the work in the same conversation. The plugin leaves Paseo subagents to their parent and never resumes them directly.

You can close the app while the Paseo daemon keeps running. If you come back early and send your own message, the scheduled resume is canceled. Archiving the agent also cancels it. If the agent needs your approval or input when the resume is due, the plugin cancels it.

- **See what’s next.** Open **Auto Resume** in the sidebar for upcoming resumes across providers and workspaces. Check **Recent activity** to see how earlier attempts ended.
- **Adjust a resume.** Skip it, move it or add one-time instructions. If your limit lifts early, open **Auto Resume** beside the message box and choose **Resume now**.
- **Set your defaults.** Choose for each provider whether resumes are automatic, wait for your decision or are off, and customize the continue message. Background agents and experimental overload retries are off by default.

## Requirements

Use Paseo app and daemon **0.18.2 or later** with plugins enabled. Keep the daemon host awake. Sign in to the provider CLI there or configure a trusted Claude or Codex gateway.

For direct subscriptions, the plugin checks ChatGPT, claude.ai and OpenCode Go usage before sending. If Claude confirms that a setup token cannot read the profile, the plugin follows the limit notice instead. Other verification failures delay the resume. Antigravity follows the limit notice. OpenCode free models rely on recorded free-usage limits. OpenCode requires **2.2.2 or later**.

## Privacy and billing

The plugin reads agent activity, CLI sign-ins and, for OpenCode, local session and authentication data. Reservations, extra instructions, settings and recent activity are stored on the daemon host. Usage checks can contact providers. A trusted codex-lb gateway receives its configured key with each usage request. The plugin never saves or logs sign-in tokens, gateway keys or OpenCode keys.

Resumed work can use tools and incur charges. Known API billing routes are excluded. Verify subscription billing before trusting a gateway. The plugin cannot verify it for you.

See the [README](README.md) for setup, controls and troubleshooting.
