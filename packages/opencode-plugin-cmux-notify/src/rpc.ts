import { Rpc } from "@opencode/plugin/rpc"

const invalid = { type: "object", additionalProperties: false } as const

const target = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    workspace: { type: "string" },
    surface: { type: "string" },
    pid: { type: "number" },
    current: { type: "boolean" },
    at: { type: "number" },
  },
  required: ["sessionID", "workspace", "current", "at"],
  additionalProperties: false,
} as const

export const CmuxNotifyRpc = Rpc.define({
  id: "max10240.cmux-notify",
  events: {
    notified: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          workspace: { type: "string" },
          surface: { type: "string" },
          pid: { type: "number" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
    },
  },
  methods: {
    register: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          workspace: { type: "string" },
          surface: { type: "string" },
          pid: { type: "number" },
          current: { type: "boolean" },
        },
        required: ["sessionID", "workspace"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { registered: { type: "boolean" } },
        required: ["registered"],
        additionalProperties: false,
      },
      errors: { invalid },
    },
    clear: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { cleared: { type: "boolean" } },
        required: ["cleared"],
        additionalProperties: false,
      },
      errors: { invalid },
    },
    // Read-only diagnostic surface. The system screenshot test uses it to wait for a TUI
    // registration before sending a prompt.
    status: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: { targets: { type: "array", items: target } },
        required: ["targets"],
        additionalProperties: false,
      },
      errors: { invalid },
    },
  },
})
