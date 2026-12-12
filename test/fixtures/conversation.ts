import type { OpenCodeE2E } from "../../packages/opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession, prompt } from "../../packages/opencode-plugin-show-img/test/e2e-utils.js"

/**
 * Realistic, deterministic conversation fixtures for E2E tests that need a *large* history.
 * Every plugin that reads/injects/renders conversation content should exercise it against one of
 * these scenarios instead of a couple of hand-written prompts: compaction, recall, memories,
 * tool aggregation, scrolling and image recovery all behave differently with long histories.
 *
 * The message shapes mirror what OpenCode actually stores (session_message rows exported through
 * /api/experimental/session/:id/export), including idle/synthetic messages, multiple assistant
 * fragments after background notifications, a wide mix of real tool calls with completed/error
 * statuses and long inputs that must be truncated, and inline images. Importing these messages
 * preserves their `seq`, which is what image IDs and turn anchors are based on.
 *
 * Shapes are constructed from real exports, never recorded verbatim. Turns cycle through the
 * shapes real sessions use: single-message text+tools, text-first tool loops ending in a
 * later step, reasoning+tool chains with tool-only steps, and parallel-tool steps, plus
 * occasional instruction-load synthetics and interrupted steps.
 */

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
const LONG = "x".repeat(400)

export type ConversationOptions = {
  /** Number of user turns. Default 240 (a realistic long session). */
  readonly turns?: number
  /** Auto-compact after every N turns. 0 = none. */
  readonly compactEvery?: number
  /** Turn index that carries two inline images. */
  readonly imageAt?: number
  /** Force N identical tool calls on every turn to exercise aggregation. 0 = natural variety. */
  readonly repeatedTools?: number
  /** Prefix for user/agent markers so tests can assert exact content. */
  readonly prefix?: string
  /** Append a second assistant fragment after an idle message on every turn. */
  readonly splitReplies?: boolean
}

export type Conversation = {
  readonly sessionID: string
  readonly turns: number
  readonly prefix: string
  readonly userText: (index: number) => string
  readonly agentText: (index: number, fragment?: number) => string
  readonly imageID: (index: number, image: number) => string
}

type ToolCase = { name: string; input: Record<string, unknown>; status: "completed" | "error"; error?: { type: string; message: string } }

/** Real tool names with realistic arguments, including values that must not leak into injected text. */
const TOOL_CASES: readonly ToolCase[] = [
  { name: "shell", input: { command: `bun run check fixture-${LONG}` }, status: "completed" },
  { name: "write", input: { file_path: "/repo/src/app.ts", content: `SECRET_WRITE_${LONG}` }, status: "completed" },
  { name: "edit", input: { file_path: "/repo/src/app.ts", oldString: `SECRET_OLD_${LONG}`, newString: `SECRET_NEW_${LONG}` }, status: "completed" },
  { name: "read", input: { path: "/repo/src/app.ts" }, status: "completed" },
  { name: "grep", input: { pattern: "export function", path: "/repo/src", include: "*.ts" }, status: "completed" },
  { name: "glob", input: { pattern: "src/**/*.test.ts" }, status: "completed" },
  { name: "webfetch", input: { url: `https://example.com/docs/${LONG}` }, status: "completed" },
  { name: "websearch", input: { query: `opencode plugin hooks ${LONG}` }, status: "completed" },
  { name: "task", input: { subagent_type: "explore", description: `find the handler ${LONG}` }, status: "completed" },
  { name: "show_img", input: { abs_file_path: "/repo/private.png" }, status: "completed" },
  { name: "image_gen", input: { prompt: `a diagram ${LONG}`, out: "diagram.png" }, status: "completed" },
  { name: "shell", input: { command: "git diff --stat" }, status: "error", error: { type: "tool.execution", message: "command failed with exit 1" } },
]

async function base(e2e: OpenCodeE2E) {
  const sessionID = await createSession(e2e, "Fixture-Seed")
  await prompt(e2e, sessionID, "FIXTURE_SEED")
  const exported = await api<{ data: any }>(e2e, `/api/experimental/session/${sessionID}/export`)
  const user = exported.data.messages.find((message: any) => message.type === "user")
  const assistant = exported.data.messages.find((message: any) => message.type === "assistant")
  const idle = exported.data.messages.find((message: any) => message.type === "idle")
  if (!user || !assistant) throw new Error("Fixture seed did not produce user and assistant messages")
  return { info: exported.data.info, user, assistant, idle }
}

/** Import a realistic long conversation into a new session and return its identifiers. */
export async function seedConversation(e2e: OpenCodeE2E, options: ConversationOptions = {}): Promise<Conversation> {
  const turns = Math.max(1, options.turns ?? 240)
  const prefix = options.prefix ?? "FIX"
  const compactEvery = Math.max(0, options.compactEvery ?? 0)
  const repeatedTools = Math.max(0, options.repeatedTools ?? 0)
  const splitReplies = options.splitReplies ?? true
  const root = crypto.randomUUID().replaceAll("-", "")
  const { info, user, assistant, idle } = await base(e2e)
  const id = (offset: number) => `msg_${String(offset).padStart(6, "0")}${root}`
  // Message ids come from one running offset; turnOffsets records where each turn's
  // user message lands in import order (image ids are seq-based).
  let nextOffset = 0
  const nid = () => id(nextOffset++)
  const turnOffsets: number[] = []
  const userText = (index: number) => `${prefix}_USER_${String(index).padStart(3, "0")}`
  const agentText = (index: number, fragment = 0) => `${prefix}_AGENT_${String(index).padStart(3, "0")}_${fragment}`
  const imageID = (index: number, image: number) => `U${turnOffsets[index]! + 1}.${image}`

  const messages: any[] = []
  let legacyToolCursor = 0
  for (let index = 0; index < turns; index++) {
    // Occasional instruction-load synthetic, as stored between real turns.
    if (idle && index > 0 && index % 10 === 5) {
      const synthetic: any = { ...idle }
      delete synthetic.content
      delete synthetic.finish
      delete synthetic.agent
      delete synthetic.model
      delete synthetic.error
      messages.push({
        ...synthetic,
        id: nid(),
        type: "synthetic",
        time: { created: 999 + index * 10 },
        text: `${prefix} instructions loaded`,
        description: `${prefix} instructions loaded`,
        metadata: { instruction: { paths: ["/repo/AGENTS.md"] } },
      })
    }
    turnOffsets.push(messages.length)
    const withImage = options.imageAt === index
    messages.push({
      ...user,
      id: nid(),
      time: { created: 1000 + index * 10 },
      text: userText(index),
      ...(withImage ? { files: [
        { data: PNG, mime: "image/png", name: `${prefix}-${index}.png`, source: { type: "inline" } },
        { data: PNG, mime: "image/jpeg", name: `${prefix}-${index}.jpg`, source: { type: "inline" } },
      ] } : {}),
    })
    const toolPart = (tool: number, call: ToolCase, step = 0) => ({
      type: "tool",
      id: `call_${index}_${tool}`,
      name: call.name,
      state: {
        status: call.status,
        input: call.input,
        ...(call.error ? { error: call.error } : {}),
        content: [{ type: "text", text: call.status === "error" ? "command failed" : "ok" }],
      },
      time: { created: 1001 + index * 10 + step, completed: 1002 + index * 10 + step },
    })
    // Turn shapes cycle like real sessions (measured over live histories: most turns take
    // several steps; reasoning+tool and tool-only steps dominate). index%4==0 keeps the
    // legacy single-message shape, 1 is a text-first tool loop ending in show_img_to_user,
    // 2 is a reasoning+tool chain with a tool-only step, 3 is parallel tools then show.
    const shape = repeatedTools > 0 ? "legacy" : index % 4
    const showCall: ToolCase = { name: "show_img_to_user", input: { abs_file_paths: [`/repo/${prefix}-steps-a.png`, `/repo/${prefix}-steps-b.png`] }, status: "completed" }
    const stepSets: Record<number, any[][]> = {
      1: [
        [
          { type: "reasoning", text: `${prefix} thinking ${index}` },
          { type: "text", text: agentText(index, 0) },
          toolPart(0, TOOL_CASES[0]!, 0),
        ],
        [{ type: "reasoning", text: "" }, toolPart(1, TOOL_CASES[3]!, 1)],
        [{ type: "reasoning", text: "" }, toolPart(2, showCall, 2)],
      ],
      2: [
        [{ type: "reasoning", text: `${prefix} thinking ${index}` }, toolPart(0, TOOL_CASES[0]!, 0)],
        [toolPart(1, TOOL_CASES[3]!, 1)],
        [{ type: "reasoning", text: `${prefix} wrapping up ${index}` }, { type: "text", text: agentText(index, 0) }],
      ],
      3: [
        [
          { type: "reasoning", text: `${prefix} thinking ${index}` },
          { type: "text", text: agentText(index, 0) },
          toolPart(0, TOOL_CASES[0]!, 0),
          toolPart(1, TOOL_CASES[3]!, 0),
        ],
        [{ type: "reasoning", text: "" }, toolPart(2, showCall, 1)],
      ],
    }
    const steps = shape === "legacy" ? undefined : stepSets[shape]
    if (steps) {
      steps.forEach((parts, step) => {
        messages.push({
          ...assistant,
          id: nid(),
          time: { created: 1001 + index * 10 + step, completed: 1002 + index * 10 + step },
          content: parts,
        })
      })
    } else {
      const parts: any[] = [{ type: "text", text: agentText(index, 0) }]
      const count = repeatedTools > 0 ? repeatedTools : 1 + (index % 4)
      for (let tool = 0; tool < count; tool++) {
        // With repeatedTools the same tool repeats exactly (aggregation); otherwise cycle through
        // every real tool case so long histories contain a realistic mix.
        const call = repeatedTools > 0
          ? { name: "shell", input: { command: `bun run check ${prefix} ${LONG}` }, status: "completed" as const }
          : TOOL_CASES[legacyToolCursor++ % TOOL_CASES.length]!
        parts.push(toolPart(tool, call))
      }
      messages.push({
        ...assistant,
        id: nid(),
        time: { created: 1001 + index * 10, completed: 1002 + index * 10 },
        content: parts,
      })
    }
    // Occasional interrupted step: empty content with an aborted error, as stored.
    if (index % 11 === 7) {
      messages.push({
        ...assistant,
        id: nid(),
        time: { created: 1003 + index * 10, completed: 1003 + index * 10 },
        content: [],
        finish: "error",
        error: { type: "aborted", message: "Step interrupted" },
      })
    }
    messages.push({ ...idle, id: nid(), time: { created: 1004 + index * 10 } })
    if (splitReplies) {
      messages.push({
        ...assistant,
        id: `msg_split_${index}_${root}`,
        time: { created: 1004 + index * 10, completed: 1005 + index * 10 },
        content: [{ type: "text", text: agentText(index, 1) }],
      })
    }
  }
  const created = await api<{ data: { id: string } }>(e2e, "/api/experimental/session/import", {
    info: { ...info, id: `ses_${prefix}_${root}`, title: `Fixture-${prefix}` },
    messages,
    location: { directory: e2e.workspace },
  })
  const sessionID = created.data.id
  // Real compactions via the API produce the exact DB rows the plugins read, including the
  // boundary that makes injected history come from before it.
  if (compactEvery > 0) {
    for (let boundary = compactEvery; boundary < turns; boundary += compactEvery) {
      await api(e2e, `/api/session/${sessionID}/compact`, {})
      await api(e2e, `/api/experimental/session/${sessionID}/wait`, {})
    }
  }
  return { sessionID, turns, prefix, userText, agentText, imageID }
}

/** Common presets. Use these instead of inventing small ad-hoc histories. */
export const presets = {
  /** 24 turns, one compaction, one image: fast smoke with a few real tool calls. */
  small: (): ConversationOptions => ({ turns: 24, compactEvery: 12, imageAt: 10, prefix: "SMOKE" }),
  /** 240 turns, 6 compactions, image late, every real tool type: exercises the 50-turn cap. */
  large: (): ConversationOptions => ({ turns: 240, compactEvery: 40, imageAt: 230, prefix: "LARGE" }),
  /** 180 turns x 3 identical shell calls: exercises tool aggregation and long tool lists. */
  tools: (): ConversationOptions => ({ turns: 180, repeatedTools: 3, compactEvery: 60, prefix: "TOOLS" }),
} as const
