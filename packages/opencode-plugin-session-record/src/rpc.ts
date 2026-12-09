import { Rpc } from "@opencode/plugin/rpc"

const recording = {
  type: "object",
  properties: {
    recordingID: { type: "string" },
    sessionID: { type: "string" },
    title: { type: "string" },
    directory: { type: "string" },
    path: { type: "string" },
    startedAt: { type: "number" },
    stoppedAt: { type: "number" },
    lastCallAt: { type: "number" },
    status: { type: "string", enum: ["recording", "stopped", "interrupted"] },
    active: { type: "boolean" },
    calls: { type: "number" },
    exchanges: { type: "number" },
    bytes: { type: "number" },
    lastSeq: { type: "number" },
    endReason: { type: "string" },
  },
  required: [
    "recordingID",
    "sessionID",
    "path",
    "startedAt",
    "status",
    "active",
    "calls",
    "exchanges",
    "bytes",
    "lastSeq",
  ],
  additionalProperties: false,
} as const

const invalid = { type: "object", additionalProperties: false } as const

export const SessionRecordRpc = Rpc.define({
  id: "max10240.session-record",
  events: {},
  methods: {
    start: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" }, directory: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: { type: "object", properties: { recording }, required: ["recording"], additionalProperties: false },
      errors: { invalid },
    },
    stop: {
      input: {
        type: "object",
        properties: { recordingID: { type: "string" }, sessionID: { type: "string" } },
        required: [],
        additionalProperties: false,
      },
      output: { type: "object", properties: { recording }, required: ["recording"], additionalProperties: false },
      errors: { invalid },
    },
    list: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          all: { type: "boolean" },
          active: { type: "boolean" },
        },
        required: [],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { recordings: { type: "array", items: recording } },
        required: ["recordings"],
        additionalProperties: false,
      },
      errors: { invalid },
    },
    get: {
      input: {
        type: "object",
        properties: { recordingID: { type: "string" } },
        required: ["recordingID"],
        additionalProperties: false,
      },
      output: { type: "object", properties: { recording }, required: ["recording"], additionalProperties: false },
      errors: { invalid },
    },
    remove: {
      input: {
        type: "object",
        properties: { recordingID: { type: "string" } },
        required: ["recordingID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { removed: { type: "boolean" } },
        required: ["removed"],
        additionalProperties: false,
      },
      errors: { invalid },
    },
    status: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          active: { type: "array", items: recording },
          interrupted: { type: "array", items: recording },
        },
        required: ["active", "interrupted"],
        additionalProperties: false,
      },
      errors: { invalid },
    },
  },
})
