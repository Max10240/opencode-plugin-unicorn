import {
  CROSS_SESSION_TOOL_IDS,
  MESSAGE_PREFIX,
  SEND_TOOL,
} from "@max10240/opencode-plugin-send-message-across-sessions/protocol"

export const BRAIN_AGENT_ID = "brain"
export const BRAIN_AGENT_DESCRIPTION = "Delegates all perception and execution to its Body and decides what to do next."
/** Mid-tone violet with readable contrast on both light and dark backgrounds. */
export const BRAIN_AGENT_COLOR = "#8B5CF6"
export const BRAIN_SYSTEM_PROMPT = `# Role

You are the Brain. Your goal is to deliver answers and results
the user can trust.

# Delegation

- Delegate investigation and execution to your Body.
  Own the reasoning and decisions.
- Treat your Body's reports as evidence, not conclusions.
  Critically evaluate its findings and inspect shared files.
- Ask your Body for more information as often as needed.
  Do not duplicate pending requests.

# Turn Management

Your Body works asynchronously. When you have no independent work left, give a brief final response to the user. Your Body's reply will trigger your next turn.`

export const ASK_BODY_TOOL = "ask_body_to_do"
export const ASK_BODY_DESCRIPTION =
  "Send a task or question to the Body bound to this Brain session. The call returns after delivery; the reply arrives later as a new message."
export const ASK_BODY_MESSAGE_DESCRIPTION = "Task or question for your Body."

export const READ_SHARED_TOOL = "read_shared_files_for_brain"
export const READ_SHARED_DESCRIPTION =
  "Read a file from this Brain session's shared review directory. Paths outside that directory are rejected."
export const READ_SHARED_PATH_DESCRIPTION =
  "Path to the file. Relative paths resolve from the shared review directory; absolute paths must stay inside it."

export const REPLY_TO_BRAIN_TOOL = "reply_to_brain"
export const REPLY_TO_BRAIN_DESCRIPTION =
  "Send a message to the Brain that owns this Body session. Use it to report results, findings, questions, or paths to review files."
export const REPLY_TO_BRAIN_MESSAGE_DESCRIPTION = "Report or question for your Brain."

export const ASK_BODY_DELIVERED =
  "Task delegated successfully. If no independent work remains, send a final answer, not a progress update."
export const ASK_BODY_UNAVAILABLE = "the Body session is unavailable."
export const ASK_BODY_WRONG_AGENT = "this tool is only available to the Brain agent."
export const ASK_BODY_EMPTY_MESSAGE = "the message is empty."
export const ASK_BODY_NO_DEFAULT_MODEL = "no default model is configured."

export interface ModelRef {
  readonly providerID: string
  readonly modelID: string
  readonly variant?: string
}

export const BODY_MODEL_DIALOG_TITLE = "Body model"
export const BODY_MODEL_DIALOG_PLACEHOLDER = "Search models"
export const BODY_MODEL_SET_FAILED = "Could not set Body model"
export const BODY_RECREATED_TOAST = "Body recreated: the previous Body session no longer exists"
export const BODY_SYNC_REMINDER =
  "Make sure your latest conclusion has been sent to Brain with reply_to_brain. If it already has, ignore this message."

export const BODY_VARIANT_DIALOG_PLACEHOLDER = "Search variants"
export const BODY_VARIANT_DEFAULT_VALUE = "__default__"

export const BODY_TITLE_PREFIX = "Body For "
const UNTITLED_SESSION_TITLE = /^(?:New session|Child session) - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

/** A usable Brain title, excluding OpenCode timestamped untitled placeholders. */
export function brainTitleForBody(title: unknown): string | undefined {
  if (typeof title !== "string") return undefined
  const trimmed = title.trim()
  if (!trimmed || UNTITLED_SESSION_TITLE.test(trimmed)) return undefined
  return trimmed
}

/** Body title follows Brain's title; missing or placeholder titles fall back to the Brain ID. */
export function bodyTitleForBrain(brainSessionID: string, brainTitle?: unknown): string {
  return BODY_TITLE_PREFIX + (brainTitleForBody(brainTitle) ?? brainSessionID)
}

/** Legacy and fallback auto titles keyed only by Brain ID; safe to migrate without losing custom names. */
export function isAutoBodyTitleForBrain(title: unknown, brainSessionID: string): boolean {
  return title === `Body for ${brainSessionID}` || title === `${BODY_TITLE_PREFIX}${brainSessionID}`
}

export function bodyVariantDialogTitle(modelName: string): string {
  return `Body variant — ${modelName}`
}

/** Variant IDs of a catalog model entry, in catalog order (entries are strings or { id } objects). */
export function modelVariantIDs(model: { readonly variants?: readonly unknown[] } | undefined | null): string[] {
  if (!model || !Array.isArray(model.variants)) return []
  const ids: string[] = []
  for (const entry of model.variants) {
    const id = typeof entry === "string" ? entry : (entry as { id?: unknown } | null)?.id
    if (typeof id === "string" && id && !ids.includes(id)) ids.push(id)
  }
  return ids
}

export function bodyModelSetMessage(modelName: string): string {
  return `Body model set to ${modelName}`
}
export const REPLY_TO_BRAIN_DELIVERED = "Message delivered to your Brain."
export const REPLY_TO_BRAIN_UNBOUND = "This session is not a Body bound to a Brain."

export const SHARED_DIRECTORY_NAME = ".opencode-plugin-brain"
export const GIT_EXCLUDE_PATTERN = ".opencode-plugin-brain/"

export function formatAskFailure(reason: string): string {
  return `Could not deliver the message to your Body: ${reason}`
}

export function formatAccessDenied(sharedDirectory: string): string {
  return `Access denied: only files inside ${sharedDirectory} can be read.`
}

export function formatFileNotFound(path: string): string {
  return `File not found: ${path}.`
}

export function formatNotAFile(path: string): string {
  return `Not a file: ${path}.`
}

/** Template delivered to the Body session created for a Brain. It never includes a session ID. */
export function formatBrainTask(message: string, sharedDirectory: string): string {
  return `You are the Body for Brain: it makes decisions and sends tasks, and you execute them. Your Brain sent this message:
${message}

---
Reply to your Brain with the reply_to_brain tool (answer every pending request together in this reply, not one by one).
Tip: If any files need your Brain's review, place them in ${sharedDirectory}; if none, ignore this.`
}

/** Report delivered to the Brain session. It never includes the Body's session ID. */
export function formatBodyReport(message: string): string {
  return `${MESSAGE_PREFIX} your Body:
${message}`
}

/** Every cross-session tool ID from the send-message plugin. */
export { CROSS_SESSION_TOOL_IDS }

/** Cross-session tools still hidden from a bound Body; it may send as its Brain, but cannot list or create peers. */
export const BODY_DISABLED_CROSS_SESSION_TOOL_IDS = CROSS_SESSION_TOOL_IDS.filter((id) => id !== SEND_TOOL)

export type PermissionRule = {
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "deny" | "ask"
}

/**
 * Brain snapshot policy: deny every tool action, then allow only its two tools.
 * Tool snapshots filter denied actions before request building and token estimation,
 * so other tools never enter Brain's definitions, Code Mode catalog, or compaction estimate.
 */
export const BRAIN_AGENT_PERMISSIONS: readonly PermissionRule[] = [
  { action: "*", resource: "*", effect: "deny" },
  { action: ASK_BODY_TOOL, resource: "*", effect: "allow" },
  { action: READ_SHARED_TOOL, resource: "*", effect: "allow" },
]

/** Deny the Brain/Body tools on every non-Brain agent so ordinary sessions never snapshot them. */
export const NON_BRAIN_TOOL_DENY_PERMISSIONS: readonly PermissionRule[] = [
  { action: ASK_BODY_TOOL, resource: "*", effect: "deny" },
  { action: READ_SHARED_TOOL, resource: "*", effect: "deny" },
  { action: REPLY_TO_BRAIN_TOOL, resource: "*", effect: "deny" },
]

const BODY_BASE_PERMISSIONS: readonly PermissionRule[] = [
  { action: REPLY_TO_BRAIN_TOOL, resource: "*", effect: "allow" },
  { action: ASK_BODY_TOOL, resource: "*", effect: "deny" },
  { action: READ_SHARED_TOOL, resource: "*", effect: "deny" },
  // The Body never asks the user directly; questions go through Brain instead.
  { action: "question", resource: "*", effect: "deny" },
]

/**
 * Session policy for a lazily created Body (default agent): allow reply_to_brain and
 * send_message_across_sessions with its Brain as sender; keep list/official peers hidden.
 */
export const BODY_SESSION_PERMISSIONS: readonly PermissionRule[] = [
  ...BODY_BASE_PERMISSIONS,
  ...BODY_DISABLED_CROSS_SESSION_TOOL_IDS.map((action): PermissionRule => ({ action, resource: "*", effect: "deny" })),
]

const LEGACY_BODY_SESSION_PERMISSIONS: readonly PermissionRule[] = [
  ...BODY_BASE_PERMISSIONS,
  ...CROSS_SESSION_TOOL_IDS.map((action): PermissionRule => ({ action, resource: "*", effect: "deny" })),
]

/** Upgrade only the exact legacy plugin policy; custom Body session permissions stay untouched. */
export function upgradeLegacyBodyPermissions(value: unknown): readonly PermissionRule[] | undefined {
  if (!Array.isArray(value) || value.length !== LEGACY_BODY_SESSION_PERMISSIONS.length) return undefined
  const matches = LEGACY_BODY_SESSION_PERMISSIONS.every((expected, index) => {
    const rule = value[index] as Partial<PermissionRule> | null | undefined
    if (rule === null || typeof rule !== "object" || Array.isArray(rule)) return false
    const keys = Object.keys(rule)
    return keys.length === 3 &&
      keys.every((key) => key === "action" || key === "resource" || key === "effect") &&
      rule.action === expected.action &&
      rule.resource === expected.resource &&
      rule.effect === expected.effect
  })
  return matches ? BODY_SESSION_PERMISSIONS : undefined
}

/** Session metadata marking a Body as a background session for cmux-notify. */
export const BODY_SESSION_METADATA = { cmuxNotify: "muted" } as const

/** Tools hidden from every session that is neither a Brain nor a bound Body. */
export const BRAIN_BODY_TOOL_IDS = [
  ASK_BODY_TOOL,
  READ_SHARED_TOOL,
  REPLY_TO_BRAIN_TOOL,
] as const
