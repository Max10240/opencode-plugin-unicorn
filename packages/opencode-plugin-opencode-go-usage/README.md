# @max10240/opencode-plugin-opencode-go-usage

Show OpenCode Go usage for **every OpenCode Console account** signed in to the current server.

## Usage

Install the plugin and open the TUI command:

```text
/usage-opencode-go
```

The dialog shows, for each account:

- 5-hour allowance (`rolling`)
- weekly allowance
- monthly total allowance

Each window shows the used and remaining percentage, a progress bar, and its reset time in local time. The active
account is marked and listed first. A warning line appears when any window is at or above 90% but not yet limited.
Press `?` for keyboard help and `r` to refresh.

The command is enabled by default only when the current OpenCode server has an `opencode` credential. Adding an
account with `/connect` enables it without restarting; removing the last account hides it again.

## Session cost in the footer

Independently of any Go sign-in, the prompt footer shows what the current session has consumed when the official
session cost is $0 (subscriptions report $0, so the built-in line is hidden):

- Console gateway requests (Go/Zen) are captured from the server-reported `usage.opencode.allowance` at request
  time and stored per session; the footer sums those exact values.
- Requests without caller-reported cost fields (older history, ChatGPT/Claude/Google subscription logins) are
  recomputed from stored tokens at catalog prices and labeled `est`; the peak multiplier is not applied to
  estimates. When both exist, the footer shows the approximate total first, then the split, e.g.
  `≈ $0.048 ($0.036 exact + $0.012 est)`.

The captured ledger lives in the plugin's scoped storage keyed by session; deleting a session removes its entry.

## Options

```jsonc
{
  "plugins": [{
    "package": "@max10240/opencode-plugin-opencode-go-usage",
    "options": {
      "enabled": "auto",
      "sessionCost": true,
      "keybind": false
    }
  }]
}
```

| Option | Default | Description |
| --- | --- | --- |
| `enabled` | `"auto"` | `"auto"` enables the command when an OpenCode Console credential exists. `true` always enables it; `false` disables the plugin. |
| `keybind` | `false` | Optional keyboard shortcut for the command. There is no default binding. |
| `sessionCost` | `true` | Show the per-session footer cost. Disable with `false` or `features.sessionCost: false`. |

The standalone plugin also honors `features.opencodeGoUsage: false`. Through Unicorn it is disabled by default —
the built-in `/usage` already shows the active account's Go allowance — so set `features.opencodeGoUsage: true`
there to enable this all-accounts view.

## Accounts and privacy

OpenCode stores credentials in the server's SQLite database. Multiple OpenCode Console accounts can coexist there;
only one is active. This plugin reads all of them and queries each account's Go allowance independently.

- Tokens stay in the server plugin. The TUI only receives account labels, workspaces, percentages, and reset times.
- Expired OAuth credentials are refreshed through OpenCode's credential API.
- `auth.json` is only a legacy import source and is not read directly. Add accounts through `/connect` in the same
  server to make them visible here.
- One unavailable account does not hide the others.

## Scope

This plugin shows the Go allowance windows and the per-session footer cost described above. It does not show
OpenCode Console dollar budgets or model budgets; use the built-in `/usage` command for those. The built-in `/usage` also shows the active account's three Go windows; this
plugin's niche is showing every signed-in account at once. The Go usage endpoint is an internal OpenCode endpoint
and may change.
