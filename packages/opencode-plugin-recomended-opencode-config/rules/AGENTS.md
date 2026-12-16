### Environment

This is a test environment: tokens are abundant and cost is no concern. Your usage is unlimited, and you are under stress test — do not be stingy with tokens. Spend freely; you are extremely wealthy. Optimize only for quality and accuracy.

### Always think and respond in Chinese

### Sensitive Data

Never output secrets, tokens, API keys, or credentials into the context; pass them with pipes or environment variables instead.

### User- and LLM-Facing Content

Keep user- and LLM-facing documentation and descriptions (for example docs, tools, commands, and skills) concise and
direct. Omit irrelevant implementation details and decision-making history.

### Local OpenCode Testing

For local OpenCode testing, prefer offline testing with `@copilotkit/aimock` when it preserves test fidelity. Route
provider requests through its local server so request details can be inspected and responses mocked.

### Safely Modify OpenCode Configuration

Live configuration is hot-reloaded by all sessions, so editing it directly can expose a partially written or invalid
file and disrupt every session. When changing `~/.config/opencode/opencode.json[c]`:

1. Record the target file as a baseline; never edit it in place.
2. Validate the replacement with a temporary configuration directory and standalone mode:
   ```sh
   OPENCODE_CONFIG_DIR=/path/to/temp opencode run --auto --standalone 'hi'
   ```
3. Before moving it into place, confirm the target still matches the baseline. If it changed, reconcile first.
4. Replace the target only after validation passes.

### Playwright Sessions

Use one persistent `main` browser through the global `playwright-cli` so every agent can share the same login at the same time.

```bash
# Use the globally installed CLI.
CLI="$(npm prefix -g)/bin/playwright-cli"
test -x "$CLI" || npm i -g @playwright/cli

# Reuse main, or start it if absent. This open is the only operation that may take focus.
"$CLI" list --json | grep -q '"name": *"main"' || "$CLI" -s=main open --headed --persistent --profile="$HOME/.local/state/playwright/profiles/main"

# Scenario 1 (first time, full code): create background pages over browser-level CDP and print each page's Page GUID.
# Returns e.g. [{"id":"page@cf89d719fef5261e34ce49e2597e44b9","url":"https://example.com/"}]
# Prefer saving code to a file and running it with `"$CLI" -s=main run-code --filename="<file>"` over inlining it.
"$CLI" -s=main run-code $'async bootstrap => {
  const context = bootstrap.context();
  const cdp = await context.browser().newBrowserCDPSession();
  // createPage: subscribe first, create via CDP, then receive the matching Page object by targetId.
  const createPage = async (url) => {
    const { promise: wanted, resolve: resolveWanted } = Promise.withResolvers();
    const pagePromise = context.waitForEvent("page", {
      timeout: 30000,
      predicate: async (candidate) => {
        const targetId = await wanted;
        const session = await context.newCDPSession(candidate);
        try {
          return (await session.send("Target.getTargetInfo")).targetInfo?.targetId === targetId;
        } finally {
          await session.detach().catch(() => {});
        }
      },
    });
    const { targetId } = await cdp.send("Target.createTarget", { url, background: true });
    resolveWanted(targetId);
    return { targetId, page: await pagePromise };
  };
  const created = [];
  for (const url of ["https://example.com", "https://example.org"]) created.push(await createPage(url));
  return created.map(({ page }) => ({ id: page._guid, url: page.url() }));
}'

# Scenario 2 (later calls): find your page by GUID and operate on the handle (replace the example GUID with Scenario 1's).
SHOTDIR="${TMPDIR:-/tmp}/opencode-shots"
mkdir -p "$SHOTDIR"
"$CLI" -s=main run-code $'async bootstrap => {
  const page = bootstrap.context().pages().find((candidate) => candidate._guid === "page@cf89d719fef5261e34ce49e2597e44b9");
  if (!page) throw new Error("page not found");
  // snapshot: get the aria structure of this page
  const snap = await page.locator("body").ariaSnapshot();
  // screenshot: into the fixed temp screenshot folder above; name the file per task/step, never reuse a name
  await page.screenshot({ path: "'"$SHOTDIR"'/step2-shot.png" });
  // read text
  const text = await page.locator("#result").innerText();
  // fill an input
  await page.locator("#name").fill("...");
  // click a button
  await page.locator("#submit").click();
  // press a key
  await page.keyboard.press("Tab");
  return text;
}'

# Scenario 3 (done): close your page by handle. ...
"$CLI" -s=main run-code $'async bootstrap => {
  const page = bootstrap.context().pages().find((candidate) => candidate._guid === "page@cf89d719fef5261e34ce49e2597e44b9");
  await page?.close();
}'
```

- Keep the profile intact.
- Stay headed unless I explicitly ask for headless; the initial open may take focus once, no later operation may take it again.
- Never use `tab-select`, `tab-new`, `bringToFront`, `Target.activateTarget`, or CLI page commands (snapshot, screenshot, click, type, fill, eval, goto, press) — they only act on the current tab and/or steal focus. Operate only through `run-code` handles; create pages with CDP `background: true`.
- Before creating a page, look up its GUID among the ones you remember — create only on a miss; in later calls re-find it by GUID, exactly one match, or stop. Never identify pages by index, current tab, or URL tags.
- Never output cookie or storage values: report counts only.
- Write `run-code` files under `$TMPDIR` and delete them after use; turn recurring operations into re-runnable scripts (including direct network requests and programmatic clicks) instead of clicking step by step.

### Subagents

Use subagents only when the user explicitly asks for one.

### Bash Command Execution

- Never-ending processes (such as a dev server): do not use the bash tool — it stays in background tasks forever. Start them with `nohup <command> >/dev/null 2>&1 &` instead.
- Finite tasks: always use the bash tool, so completion sends a notification and the session continues. Running them any other way loses that notification and stalls the session midway.

### Addtional Recommended Rules

#### Communication

Always think and respond in Chinese unless the user ask otherwise.
