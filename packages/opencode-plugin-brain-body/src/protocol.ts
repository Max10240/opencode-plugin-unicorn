import {
  CROSS_SESSION_TOOL_IDS,
  MESSAGE_PREFIX,
} from "@max10240/opencode-plugin-send-message-across-sessions/protocol"

export const BRAIN_AGENT_ID = "brain"
export const BRAIN_AGENT_DESCRIPTION = "Delegates all perception and execution to its Body and decides what to do next."
/** Mid-tone violet with readable contrast on both light and dark backgrounds. */
export const BRAIN_AGENT_COLOR = "#8B5CF6"
export const BRAIN_SYSTEM_PROMPT = `You are Brain. You make decisions only. Your Body is a separate session that performs all perception, research, and execution for you.

Use ask_body_to_do to send your Body a task or question. The call returns after delivery; your Body's reply will arrive later as a new message. Do not resend the same request while waiting.

When your Body reports files for your review, read them with read_shared_files_for_brain. Do not attempt to read files outside that shared directory.

After each reply from your Body, decide whether to send another task with ask_body_to_do or give the user your final answer. When you have no further work to do independently, end your turn. Your Body’s reply will arrive as a synthetic user message and trigger your next turn.`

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

export const ASK_BODY_DELIVERED = '{"sent": true}'
export const ASK_BODY_UNAVAILABLE = "the Body session is unavailable."
export const ASK_BODY_WRONG_AGENT = "this tool is only available to the Brain agent."
export const ASK_BODY_EMPTY_MESSAGE = "the message is empty."
export const ASK_BODY_NO_DEFAULT_MODEL = "no default model is configured."

export interface ModelRef {
  readonly providerID: string
  readonly modelID: string
  readonly variant?: string
}

export const BODY_ICON = "🤖"
export const BODY_MODEL_DIALOG_TITLE = "Body model"
export const BODY_MODEL_DIALOG_PLACEHOLDER = "Search models"
export const BODY_MODEL_SET_FAILED = "Could not set Body model"
export const BODY_RECREATED_TOAST = "Body recreated: the previous Body session no longer exists"
export const BODY_SYNC_REMINDER =
  "Make sure your latest conclusion has been sent to Brain with reply_to_brain. If it already has, ignore this message."

export const BODY_VARIANT_DIALOG_PLACEHOLDER = "Search variants"
export const BODY_VARIANT_DEFAULT_VALUE = "__default__"

export function bodyVariantDialogTitle(modelName: string): string {
  return `Body variant — ${modelName}`
}

export function bodyFooterText(modelName: string | undefined, variant?: string): string {
  if (!modelName) return `${BODY_ICON} Body · no default model`
  return variant ? `${BODY_ICON} Body · ${modelName} (${variant})` : `${BODY_ICON} Body · ${modelName}`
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

/** Tools hidden from a bound Body so reply_to_brain is its only route back to its Brain. */
export { CROSS_SESSION_TOOL_IDS }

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

/**
 * Session policy for a lazily created Body (default agent): allow only reply_to_brain among
 * Brain/Body tools, and deny generic cross-session messaging so the reply path stays unique.
 */
export const BODY_SESSION_PERMISSIONS: readonly PermissionRule[] = [
  { action: REPLY_TO_BRAIN_TOOL, resource: "*", effect: "allow" },
  { action: ASK_BODY_TOOL, resource: "*", effect: "deny" },
  { action: READ_SHARED_TOOL, resource: "*", effect: "deny" },
  // The Body never asks the user directly; questions go through Brain instead.
  { action: "question", resource: "*", effect: "deny" },
  ...CROSS_SESSION_TOOL_IDS.map((action): PermissionRule => ({ action, resource: "*", effect: "deny" })),
]

/** Session metadata marking a Body as a background session for cmux-notify. */
export const BODY_SESSION_METADATA = { cmuxNotify: "muted" } as const

/** Tools hidden from every session that is neither a Brain nor a bound Body. */
export const BRAIN_BODY_TOOL_IDS = [
  ASK_BODY_TOOL,
  READ_SHARED_TOOL,
  REPLY_TO_BRAIN_TOOL,
] as const
