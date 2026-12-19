import { Rpc } from "@opencode/plugin/rpc"

const modelRef = {
  type: "object",
  properties: {
    providerID: { type: "string" },
    modelID: { type: "string" },
    variant: { type: "string" },
  },
  required: ["providerID", "modelID"],
  additionalProperties: false,
} as const

const modelRefOrNull = { anyOf: [modelRef, { type: "null" }] } as const

const invalid = { type: "object", additionalProperties: false } as const

export const BrainBodyRpc = Rpc.define({
  id: "max10240.brain-body",
  events: {},
  methods: {
    getBodyModelState: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          choice: modelRefOrNull,
          lastChoice: modelRefOrNull,
          bodyModel: modelRefOrNull,
          defaultModel: modelRefOrNull,
          staleRecoveredAt: { anyOf: [{ type: "number" }, { type: "null" }] },
        },
        required: ["choice", "lastChoice", "bodyModel", "defaultModel", "staleRecoveredAt"],
        additionalProperties: false,
      },
      errors: { invalid },
    },
    setBodyModel: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          providerID: { type: "string" },
          modelID: { type: "string" },
          variant: { type: "string" },
        },
        required: ["sessionID", "providerID", "modelID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { choice: modelRef },
        required: ["choice"],
        additionalProperties: false,
      },
      errors: { invalid },
    },
  },
})
