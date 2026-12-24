# @max10240/opencode-plugin-opencode-usage

Shows Go plan quota consumption and the catalog-price value of subscription-covered usage in the prompt footer.

## Usage

The official footer only shows positive charged cost. OpenCode Go within quota reports zero charged cost, and ChatGPT/Codex OAuth zeroes live model prices in the host, so these sessions need extra footer information. This plugin displays only when official cost is zero and never duplicates positive official cost.

| Value | Meaning | Footer example |
| --- | --- | --- |
| Go plan quota | Sum of server-reported `usage.opencode.allowance`. This is the dollar amount counted against plan limits, including per-model plan multipliers and peak/long-context rules; it is **not** model catalog value. | `quota $0.036` |
| Missing-allowance catalog fallback | Only when a Go response really lacks `allowance` but has `opencode.list_cost`, that server-reported list price is labelled separately. It never impersonates or gets added to quota. | `list $0.020` |
| Live subscription catalog price | Official final step usage events provide protocol-normalized stored tokens (non-overlapping fresh input, output including reasoning, cache reads/writes). Priced from the host raw official catalog with the same formula as the API. Shows normal `$` without `≈`/`est`. | `$0.048` |
| Historical backfill only | Durable history rows predating installation or lacking official usage details use stored normalized tokens × an available catalog price, explicitly marked `est`. | `≈$0.012 est` |
| Missing price pending | A subscription-covered live or historical step whose catalog price is not available yet keeps its model/usage/source durably. Existing amounts stay visible and `calculating` is appended; it settles once the price appears and is never charged twice. | `quota $0.036 · calculating` |

Catalog prices are the value of tokens at host catalog rates, **not actual OpenAI/ChatGPT charges, invoices, or extra subscription fees**; in-plan charged cost may be $0. Go `opencode.list_cost` is also a server list-price amount, not a balance charge. The plugin hides itself when positive official cost exists.

### Local catalog fallback and reliable mapping

- **Host price first**: existing host provider/model catalog prices are always preferred, including mapped original provider models. Free models, Console balance, BYOK and APIs that do not explicitly zero live cost are not classified as subscription usage.
- **Official local models.dev sources only, no network**: when a subscription-covered model has a missing price, the plugin may read the official models.dev public cache from the OpenCode SQLite `kv` table (only the exact public `models-dev:v10:catalog` key and, for a configured `OPENCODE_MODELS_URL`, its official SHA1 cache key; never plugin KV namespaces or private data), or `OPENCODE_MODELS_PATH` (official raw v2 or v1 catalog file). Cache entries must match the host app version. Normalized cache snapshots, `dateCosts`, speeds/alias models, context tiers, cache-write TTL prices, token units and v1 conversion are decoded with size limits and async decompression; corrupt/missing data falls back or keeps pending without disturbing Go/host prices or the host. The file path is watched for late appearance/changes; settlement is event-driven, not interval polling.
- **Reliable mappings**: Google AI Plan maps its model ID directly to the original `google` provider model (the official plan copies that exact model and forces `cost: []`). Claude Agent maps only against the original Anthropic catalog (never another vendor's same-name/same-ID model whose price may differ): explicit normalized IDs (strip `[1m]`, optional `anthropic.` prefix, `@default`) or a uniquely matching public `family` + display name/context. Ambiguous/unknown Claude aliases keep a pending record and are never guessed. A host live model must be explicitly cost-zeroed for a known subscription path (OpenAI/ChatGPT zeroing, Claude Agent, Google AI Plan; other providers require a real host/local price); final `model.list` metadata/zeroing is authoritative even when a host zeroing transform runs after this plugin. Empty host startup preserves known plan candidates; unknown OpenAI candidates wait confirmed host zeroing (never priced as paid API) and are discarded if the host exposes non-zero cost. Unidentifiable custom/free/API models never become permanent `calculating` entries.
- Missing-price live and historical steps persist a minimal detail (source live/history, step ID/seq, original model, normalized usage, observation time; no message text) in the plugin's scoped KV. Only the matching session's pending records are checked; SQLite history is not rescanned and pending catalog checks do not query the session database. When host catalog metadata/prices, an official `models-dev.refreshed`/`model.updated`/`provider.updated` event or a late catalog file arrives, pending steps are settled once in a serialized store, applied unit price/amount are frozen in the detail, and RPC `changed` notifies the TUI. Settled usage is never rewritten by normal catalog price increases.
- Pending records survive restart through a compact recovery index and pending keys, remain idempotent across duplicate official events, and are fully removed on session deletion (totals, step markers, pending keys, history detail chunks). Settlement work is gated by a catalog-generation epoch: unchanged RPCs never rescan pending keys, stale catalog loads cannot overwrite a newer generation, and file watchers/timers are closed on cleanup/when no pending work remains.

### Refresh, transport and mixed metrics

- The subscription boundary is persisted when the first live subscription step's official `session.step.started` arrives, using event time. Only durable history completed strictly before it is backfilled. Rows completing at or after it use final step usage and are never estimated again. Restart, mid-install and no-TUI cases use this persisted server boundary, never first-footer-open time.
- Live pricing uses transport/authentication-independent official events (`session.step.ended` and `session.step.failed` with usage), never protocol frames. HTTP JSON/SSE, WebSocket, multiple steps over one socket, and a failed WS connection falling back to HTTP for the same request are counted once at the official terminal. Counted assistant message IDs are persisted for deduplication. `http.response` and `experimental.ws.receive` are only for raw Go allowance; the inbound WebSocket frame is inspected without modification or retention, and one completed response is captured on its actual transport, never subscription pricing. Raw captures for primary steps are held until the official `session.step.ended`/`session.step.failed`: hook events carry session, agent, model and kind (no assistant message ID), so alignment uses the matching provider response id (for example OpenAI Responses `response.id` with official native `responseId`) or a unique active primary step matching session + model + agent; late captures publish immediately. WebSocket partial and completed usage frames merge per exchange, duplicate response ids are ignored, pending captures persist across restart and recover from durable terminal rows or a later matching terminal event, and ambiguous active steps without a response id are never guessed by session. Title, generate and compaction have no primary step event or native response-id correlation, so they publish on their completed response and are not aligned to `session.usage.recorded`.
- Live catalog pricing covers normal/failed model steps. `session.usage.recorded` carries `source` (title/generate/compaction) and normalized usage, but its schema has no model/provider/request correlation ID and title retries can accumulate multiple calls into one event. It cannot be reliably attributed to a model catalog rate, so it is not added to the subscription ledger and missing values are not fabricated as plain `$`. Go allowance still comes from raw HTTP or WebSocket frame capture.
- Live exact and historical estimation may coexist: `$0.060 (+$0.012 est)` marks only the $0.012 historical part; live requests are not labelled as estimates. Historical-only results show `≈… est`. Pending `calculating` is separate from both and never adds a placeholder amount.
- Metrics are never added across meanings: Go quota, subscription catalog currency and list fallback appear as separate components, e.g. `quota $0.036 · $0.048` or `quota $0.036 · list $0.020`. Resolved normal records are never marked `est`.

### Estimate coverage and limits

- Free models, `opencode`/`opencode-go` catalog rows, explicit positive official costs and APIs without a subscription zeroing path are not backfilled. `session.usage.recorded` auxiliary calls are excluded as above.
- Claude Agent's public metadata does not expose an alias's hidden resolved model version; historical alias rows can only settle when the current public catalog provides a unique mapping (direct ID or unique family/name). Alias resolution changes over time may leave old history pending rather than mis-price it. Custom Claude Agent base URLs can be indistinguishable from a plan in public model metadata; only unique catalog mappings are estimated and custom gateways may intentionally bill differently.
- **Token source**: official step events carry `SessionUsage.record` normalized stored tokens, not necessarily any provider's raw billed counts. OpenAI Chat/Responses do not set `contextTokens`, so their event tokens equal normalized billed usage. Anthropic Messages and Google Interactions can resize stored tokens to `contextTokens`; this live catalog ledger does not treat those as OpenAI pricing. Inclusive input/output normalize once into non-overlapping fresh input, output including reasoning, and cache read/write counts. Context tier uses all prompt input; reasoning is not charged twice. Catalog rates are not billed charges. No credential reads, model calls or network price fetches.
- **Versioned lazy rebuild and frozen details (KV v4)**: legacy v1 records with wrong derived estimates/watermarks and v2/v3 records with closed missing-price history are rebuilt lazily on first reliable read from official SQLite model/usage rows; an empty session DB or rows without usable subscription evidence keep the old v1 evidence rather than replacing it with zero. Old derived values are replaced, never added; Go allowance/list/cost/count, confirmed live totals, `liveSince`, old live markers and v2 `liveSteps` are preserved or migrated to markers without double counting. Missing DB or missing price does not silently delete old evidence: v1/v2/v3 values stay visible (plus pending/rebuild state) until reliable prices arrive. Each settled live/history step retains minimal repricing detail (source, step ID/seq, model, usage, applied unit price/tier, amount) not message bodies, so future migrations can recompute without replacing settled amounts with newer catalog prices. Startup never full-rebuilds valid v4 sessions; repeated restarts only do an empty incremental watermark check or pending-only work.
- Unrecoverable scope: committed revert deletes rows that were never captured; rows lacking stored model/tokens or old aggregated live markers without per-step amounts cannot be reconstructed per step. v1/v2/v3 did not retain applied-price details, so their one-time rebuild uses current reliable catalog prices.

### Revert, fork and subagents

- Official `session.cost` is cumulative: staging, clearing or committing a revert refunds neither official cost nor tokens. This plugin likewise keeps captured Go allowance, live catalog cost and historical estimates. Rows deleted by a committed revert that were never captured cannot be backfilled later.
- Fork children start at zero: official stats exclude copied history by fork creation time; the plugin counts only child rows completed after fork creation and new captures, never re-estimating inherited zero-priced history.
- Top-level sessions, including a fork with absent `parent_id`, aggregate their whole family including own subagents. A subagent child shows only itself, matching official `data.session.cost`.
- Plugin-scoped KV is isolated by sessionID; deleting a session removes totals, step markers, pending records, history detail chunks, held raw captures and recovery-index entries.

### Update timing

The footer refetches only on precise events: official `session.step.ended`, official `session.usage.updated`, and server RPC `changed` after an official subscription step terminal outcome, pending creation/settlement, or aligned Go raw HTTP/WebSocket allowance has been released/persisted. Pending settlement is also triggered by official models.dev/model/provider refresh events and the watched local catalog file. It does not listen to token/text streams or poll. Refreshes are single-flight: events during an in-flight request merge into one follow-up, and expired old responses are discarded so they never overwrite newer totals.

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
| `sessionCost` | `true` | Whether to show the session cost footer. Disable with `false` or `features.sessionCost: false`. |

Through Unicorn the same switch is `features.sessionCost` (enabled by default), enforced on server and TUI.

## Privacy and scope

Captured and server-backfilled totals, pending/step details and immutable history chunks live in plugin KV keyed by sessionID. Local historical backfill and migration read only the official SQLite session message table. Local catalog fallback reads only `OPENCODE_MODELS_PATH` and exact official public models.dev cache keys from the SQLite `kv` table; it never enumerates other KV keys, reads credentials/logs or fetches the network. Official output is never overwritten.
