import { Rpc } from "@opencode/plugin/rpc"

const target = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    directory: { type: "string" },
  },
  required: ["sessionID", "directory"],
  additionalProperties: false,
} as const

const usage = {
  type: "object",
  properties: {
    turns: { type: "number" },
    chars: { type: "number" },
  },
  required: ["turns", "chars"],
  additionalProperties: false,
} as const

const turn = {
  type: "object",
  properties: {
    seq: { type: "number" },
    createdAt: { type: "number" },
    text: { type: "string" },
  },
  required: ["seq", "createdAt", "text"],
  additionalProperties: false,
} as const

const panel = {
  type: "object",
  properties: {
    text: { type: "string" },
    chars: { type: "number" },
    turns: { type: "array", items: turn },
  },
  required: ["text", "chars", "turns"],
  additionalProperties: false,
} as const

const invalid = { type: "object", additionalProperties: false } as const

export const RecallRpc = Rpc.define({
  id: "max10240.recall",
  events: {},
  methods: {
    usage: {
      input: target,
      output: usage,
      errors: { invalid },
    },
    panel: {
      input: target,
      output: panel,
      errors: { invalid },
    },
  },
})
