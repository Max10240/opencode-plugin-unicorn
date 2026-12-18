import { Rpc } from "@opencode/plugin/rpc"

export const RPC_ID = "max10240.send-message-across-sessions"

const model = {
  type: "object",
  properties: {
    providerID: { type: "string" },
    modelID: { type: "string" },
    variant: { type: "string" },
  },
  required: ["providerID", "modelID"],
  additionalProperties: false,
} as const

const session = {
  type: "object",
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    directory: { type: "string" },
    status: { type: "string", enum: ["idle", "running"] },
    createdAt: { type: "number" },
    updatedAt: { type: "number" },
    workspaceID: { type: "string" },
  },
  required: ["id", "status", "createdAt", "updatedAt"],
  additionalProperties: false,
} as const

const sessionResult = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    error: { type: "string" },
    session,
  },
  required: ["ok"],
  additionalProperties: false,
} as const

const actionResult = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    error: { type: "string" },
    title: { type: "string" },
  },
  required: ["ok"],
  additionalProperties: false,
} as const

const dialogInput = {
  type: "object",
  properties: { dialog: { type: "string" } },
  required: ["dialog"],
  additionalProperties: false,
} as const

export const SendMessageAcrossRpc = Rpc.define({
  id: RPC_ID,
  events: {},
  methods: {
    snapshot: {
      input: {
        type: "object",
        properties: { exclude: { type: "string" } },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { sessions: { type: "array", items: session } },
        required: ["sessions"],
        additionalProperties: false,
      },
    },
    createSession: {
      input: {
        type: "object",
        properties: {
          dialog: { type: "string" },
          title: { type: "string" },
          directory: { type: "string" },
          workspaceID: { type: "string" },
          model,
        },
        required: ["dialog", "title", "directory"],
        additionalProperties: false,
      },
      output: sessionResult,
    },
    renameSession: {
      input: {
        type: "object",
        properties: {
          dialog: { type: "string" },
          sessionID: { type: "string" },
          title: { type: "string" },
        },
        required: ["dialog", "sessionID", "title"],
        additionalProperties: false,
      },
      output: actionResult,
    },
    removeSession: {
      input: {
        type: "object",
        properties: {
          dialog: { type: "string" },
          sessionID: { type: "string" },
        },
        required: ["dialog", "sessionID"],
        additionalProperties: false,
      },
      output: actionResult,
    },
    sendMessage: {
      input: {
        type: "object",
        properties: {
          dialog: { type: "string" },
          senderID: { type: "string" },
          targetID: { type: "string" },
          message: { type: "string" },
        },
        required: ["dialog", "senderID", "targetID", "message"],
        additionalProperties: false,
      },
      output: actionResult,
    },
    releaseDialog: {
      input: dialogInput,
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
    },
  },
})

export type SnapshotOutput = { readonly sessions: ReadonlyArray<DirectorySession> }
export type ActionResult = { readonly ok: boolean; readonly error?: string; readonly title?: string }
export type SessionResult = ActionResult & { readonly session?: DirectorySession }
export type RpcFailure = { readonly ok: false; readonly error: string }

export interface DirectorySession {
  readonly id: string
  readonly title?: string
  readonly directory?: string
  readonly status: "idle" | "running"
  readonly createdAt: number
  readonly updatedAt: number
  readonly workspaceID?: string
}

export interface ModelRefInput {
  readonly providerID: string
  readonly modelID: string
  readonly variant?: string
}

export function describeRpcError(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === "string" && error) return error
  return fallback
}
