import { Rpc } from "@opencode/plugin/rpc"

const unavailable = { type: "object", additionalProperties: false } as const

export const OpencodeUsageRpc = Rpc.define({
  id: "max10240.opencode-usage",
  events: {
    changed: {
      schema: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
    },
  },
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
          allowanceCount: { type: "number" },
          listCost: { type: "number" },
          listCostCount: { type: "number" },
          liveCost: { type: "number" },
          liveCount: { type: "number" },
          estimated: { type: "number" },
          pendingCount: { type: "number" },
          firstCapturedAt: { type: "number" },
        },
        required: [
          "allowance",
          "allowanceCount",
          "listCost",
          "listCostCount",
          "liveCost",
          "liveCount",
          "estimated",
          "pendingCount",
          "firstCapturedAt",
        ],
        additionalProperties: false,
      },
      errors: { unavailable },
    },
  },
})

// The session-cost footer is on by default once the plugin is installed.
// The master `enabled: false` switch disables the whole plugin; the
// sessionCost switch (or features.sessionCost) disables only the footer.
export function sessionCostEnabled(options: Readonly<Record<string, unknown>>) {
  if (options.enabled === false) return false
  if (options.sessionCost === false) return false
  const features = options.features
  return !(isRecord(features) && features.sessionCost === false)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
