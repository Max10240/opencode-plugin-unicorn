import { Rpc } from "@opencode/plugin/rpc"

const unavailable = { type: "object", additionalProperties: false } as const

export const OpencodeUsageRpc = Rpc.define({
  id: "max10240.opencode-usage",
  events: {},
  methods: {
    sessionCost: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          allowance: { type: "number" },
          listCost: { type: "number" },
          cost: { type: "number" },
          count: { type: "number" },
          firstCapturedAt: { type: "number" },
        },
        required: ["allowance", "listCost", "cost", "count", "firstCapturedAt"],
        additionalProperties: false,
      },
      errors: { unavailable },
    },
  },
})
