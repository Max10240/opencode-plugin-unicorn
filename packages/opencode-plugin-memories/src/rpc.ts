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

const entry = {
  type: "object",
  properties: {
    id: { type: "string" },
    seqs: { type: "array", items: { type: "number" }, minItems: 1, maxItems: 1 },
    createdAt: { type: "number" },
    updatedAt: { type: "number" },
  },
  required: ["id", "seqs", "createdAt", "updatedAt"],
  additionalProperties: false,
} as const

const turn = {
  type: "object",
  properties: {
    seq: { type: "number" },
    createdAt: { type: "number" },
    text: { type: "string" },
    imageIDs: { type: "array", items: { type: "string" } },
    agent: { type: "string" },
    tools: { type: "array", items: { type: "string" } },
  },
  required: ["seq", "createdAt", "text", "imageIDs", "agent", "tools"],
  additionalProperties: false,
} as const

const recallUsage = {
  type: "object",
  properties: {
    turns: { type: "number" },
    chars: { type: "number" },
  },
  required: ["turns", "chars"],
  additionalProperties: false,
} as const

const usage = {
  type: "object",
  properties: {
    memory: {
      type: "object",
      properties: {
        count: { type: "number" },
        chars: { type: "number" },
      },
      required: ["count", "chars"],
      additionalProperties: false,
    },
    recall: recallUsage,
  },
  required: ["memory", "recall"],
  additionalProperties: false,
} as const

const preview = {
  type: "object",
  properties: {
    text: { type: "string" },
    chars: { type: "number" },
    count: { type: "number" },
    updatedAt: { type: "number" },
    recall: recallUsage,
  },
  required: ["text", "chars", "count", "updatedAt", "recall"],
  additionalProperties: false,
} as const

const invalid = { type: "object", additionalProperties: false } as const

export const MemoriesRpc = Rpc.define({
  id: "max10240.memories",
  events: {},
  methods: {
    list: {
      input: target,
      output: { type: "object", properties: { entries: { type: "array", items: entry } }, required: ["entries"], additionalProperties: false },
      errors: { invalid },
    },
    messages: {
      input: { ...target, properties: { ...target.properties, query: { type: "string" } } } as const,
      output: { type: "object", properties: { turns: { type: "array", items: turn } }, required: ["turns"], additionalProperties: false },
      errors: { invalid },
    },
    add: {
      input: { ...target, properties: { ...target.properties, seqs: { type: "array", items: { type: "number" } } }, required: [...target.required, "seqs"] } as const,
      output: { type: "object", properties: { entries: { type: "array", items: entry } }, required: ["entries"], additionalProperties: false },
      errors: { invalid },
    },
    remove: {
      input: { ...target, properties: { ...target.properties, id: { type: "string" } }, required: [...target.required, "id"] } as const,
      output: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false },
      errors: { invalid },
    },
    clear: {
      input: target,
      output: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false },
      errors: { invalid },
    },
    usage: {
      input: target,
      output: usage,
      errors: { invalid },
    },
    preview: {
      input: target,
      output: { type: "object", properties: { preview }, required: ["preview"], additionalProperties: false },
      errors: { invalid },
    },
  },
})
