# @max10240/opencode-plugin-opencode-usage

Show what the current session has consumed, in the prompt footer.

## Usage

When the official session cost is $0 — subscription logins report $0, so the built-in cost line is hidden — the
footer shows this session's consumed amount instead:

- Console gateway requests (Go/Zen) are captured from the server-reported `usage.opencode.allowance` at request
  time and stored per session; the footer sums those exact values (`allowance` already includes each model's
  multiplier and peak/long-context pricing).
- Requests without caller-reported cost fields (older history, ChatGPT/Claude/Google subscription logins) are
  recomputed from stored tokens at catalog prices and labeled `est`; the peak multiplier is not applied to
  estimates. When both exist, the footer shows the approximate total first, then the split, e.g.
  `≈$0.048 (+$0.012 est)`, where the parenthesized part is the estimated portion.

Switching models keeps accumulating per message; compaction calls count too; reverting does not refund captured
allowance; a fork starts at zero.

## Options

```jsonc
{
  "plugins": [{
    "package": "@max10240/opencode-plugin-opencode-usage",
    "options": {
      "enabled": true,
      "sessionCost": true
    }
  }]
}
```

| Option | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Master switch. `false` disables the plugin. |
| `sessionCost` | `true` | Show the per-session footer cost. Disable with `false` or `features.sessionCost: false`. |

Through Unicorn the same switch is `features.sessionCost` (enabled by default).

## Privacy and scope

Captured amounts live in the plugin's scoped storage keyed by session; deleting a session removes its entry.
No credentials are read. Estimates are labeled `est` wherever they appear and never overwrite recorded costs:
sessions the official cost already covers show no extra line.
