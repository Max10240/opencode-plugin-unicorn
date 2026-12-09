export type RecordingStatus = "recording" | "stopped" | "interrupted"

export type RecordingSummary = {
  readonly recordingID: string
  readonly sessionID: string
  readonly title?: string
  readonly directory?: string
  readonly path: string
  readonly startedAt: number
  readonly stoppedAt?: number
  readonly lastCallAt?: number
  readonly status: RecordingStatus
  readonly active: boolean
  readonly calls: number
  readonly exchanges: number
  readonly bytes: number
  readonly lastSeq: number
  readonly endReason?: string
}

export type StartInput = {
  readonly sessionID: string
  readonly directory?: string
}

export type StopInput = {
  readonly recordingID?: string
  readonly sessionID?: string
}

export type ListInput = {
  readonly sessionID?: string
  readonly all?: boolean
  readonly active?: boolean
}

export type RecordingList = {
  readonly recordings: RecordingSummary[]
}

export type RecordingStatusResult = {
  readonly active: RecordingSummary[]
  readonly interrupted: RecordingSummary[]
}
