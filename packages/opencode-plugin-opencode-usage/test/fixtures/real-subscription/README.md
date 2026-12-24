# Real subscription sanitized fixtures (2026-12-25)

These fixtures are derived from isolated OpenCode 2.6.7 server sessions in an empty temporary workspace using the local logged-in OpenCode Go and ChatGPT subscriptions. Each provider received one short two-turn task with a read-only `read` tool call; test sessions were deleted afterward.

Only whitelisted protocol metadata, numeric usage/billing fields, anonymized ids and relative timings are stored. No prompts, model output, reasoning text, tool input/output, raw bodies, headers, credentials, or account identifiers are present. Opaque provider response ids were not retained in the real recording; the replay uses unique active primary-step lifecycle correlation, while local loopback E2E tests cover the provider response-id/native-id path.

- `go-ws.json`: real OpenCode Go request over WebSocket; terminal `response.completed` frames retained with only whitelisted token and `usage.opencode` quota fields. Expected totals: 3 steps, quota `0.0002414`, list fallback 0, estimated 0.
- `chatgpt-http.json`: real ChatGPT subscription request over HTTP; raw normalized token counts and official step tokens match. Expected totals: 3 steps, catalog value `0.0003378`, estimated 0. `localOfficialPaidControl` is the same token set priced with the official host catalog formula for comparison; it is not a real paid API request.

Evidence level: real local subscription requests, sanitized after capture; replay tests use these values against the real plugin server code. Local loopback E2E tests are self-built protocol simulations, not real subscription recordings. Official source comparison establishes the host catalog rates and WebSocket hook shape.
