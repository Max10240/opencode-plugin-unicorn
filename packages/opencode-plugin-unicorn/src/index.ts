import { Plugin } from "@opencode/plugin"
import { setupGodAgent } from "@max10240/opencode-plugin-god"
import { setupBrainBody } from "@max10240/opencode-plugin-brain-body"
import { setupSendMessageAcrossSessions } from "@max10240/opencode-plugin-send-message-across-sessions/setup"
import { setupImageGen } from "@max10240/opencode-plugin-image-gen"
import { setupNotepad } from "@max10240/opencode-plugin-notepad"
import { setupShowImg } from "@max10240/opencode-plugin-show-img"
import { setupOpencodeUsage } from "@max10240/opencode-plugin-opencode-usage"
import { setupSensitiveEncrypt } from "@max10240/opencode-plugin-sensitive-encrypt"
import { setupSensitiveProtection } from "@max10240/opencode-plugin-sensitive-protection"
import { setupRecommendedOpencodeConfig } from "@max10240/opencode-plugin-recomended-opencode-config"
import { setupInfiniteLoop } from "@max10240/opencode-plugin-infinite-loop"
import { setupDelayedQueue } from "@max10240/opencode-plugin-delayed-queue"
import { setupRecall } from "@max10240/opencode-plugin-recall"
import { setupMemories } from "@max10240/opencode-plugin-memories"
import { setupCollapseTranscript } from "@max10240/opencode-plugin-collapse-transcript"
import { setupSessionRecord } from "@max10240/opencode-plugin-session-record"
import { setupCmuxNotify } from "@max10240/opencode-plugin-cmux-notify"
import { setupTtft } from "@max10240/opencode-plugin-ttft"
import { setupNonBlockingServer } from "@max10240/opencode-plugin-non-blocking"
import { disposeAll } from "./cleanup.js"
import { UnicornStatusRpc } from "./status-rpc.js"
import { unicornRuntimeStatus } from "./status.js"
import {
  childContext,
  recommendedConfigFeatureOption,
  godFeatureEnabled,
  brainBodyFeatureEnabled,
  imageGenFeatureEnabled,
  notepadFeatureEnabled,
  sendMessageAcrossSessionsFeatureEnabled,
  sensitiveEncryptFeatureEnabled,
  sensitiveProtectionFeatureEnabled,
  showImgFeatureEnabled,
  opencodeUsageChildContext,
  sessionCostFeatureEnabled,
  infiniteLoopFeatureEnabled,
  delayedQueueFeatureEnabled,
  recallFeatureEnabled,
  memoriesFeatureEnabled,
  collapseTranscriptFeatureEnabled,
  sessionRecordFeatureEnabled,
  cmuxNotifyFeatureEnabled,
  ttftFeatureEnabled,
  nonBlockingFeatureEnabled,
} from "./options.js"

export default Plugin.define({
  id: "max10240.unicorn",
  async setup(ctx) {
    const cleanups: Array<() => Promise<void>> = []
    try {
      const statusRpc = await ctx.rpc.register(UnicornStatusRpc, {
        runtime: async () => unicornRuntimeStatus(),
      })
      cleanups.push(async () => {
        await statusRpc.dispose()
      })
      cleanups.push(await setupRecommendedOpencodeConfig(
        childContext(ctx, "recommendedOpencodeConfig"),
        { apply: recommendedConfigFeatureOption(ctx.options) !== false },
      ))
      if (godFeatureEnabled(ctx.options)) cleanups.push(await setupGodAgent(childContext(ctx, "god")))
      if (sendMessageAcrossSessionsFeatureEnabled(ctx.options))
        cleanups.push(await setupSendMessageAcrossSessions(childContext(ctx, "sendMessageAcrossSessions")))
      if (imageGenFeatureEnabled(ctx.options)) cleanups.push(await setupImageGen(childContext(ctx, "imageGen")))
      if (notepadFeatureEnabled(ctx.options)) cleanups.push(await setupNotepad(childContext(ctx, "notepad")))
      if (showImgFeatureEnabled(ctx.options)) cleanups.push(await setupShowImg(childContext(ctx, "showImg")))
      if (sessionCostFeatureEnabled(ctx.options))
        cleanups.push(await setupOpencodeUsage(opencodeUsageChildContext(ctx)))
      if (sensitiveProtectionFeatureEnabled(ctx.options))
        cleanups.push(await setupSensitiveProtection(childContext(ctx, "sensitiveProtection")))
      if (sensitiveEncryptFeatureEnabled(ctx.options))
        cleanups.push(await setupSensitiveEncrypt(childContext(ctx, "sensitiveEncrypt")))
      if (infiniteLoopFeatureEnabled(ctx.options))
        cleanups.push(await setupInfiniteLoop(childContext(ctx, "infiniteLoop")))
      if (delayedQueueFeatureEnabled(ctx.options))
        cleanups.push(await setupDelayedQueue(childContext(ctx, "delayedQueue")))
      if (recallFeatureEnabled(ctx.options)) cleanups.push(await setupRecall(childContext(ctx, "recall")))
      if (memoriesFeatureEnabled(ctx.options)) cleanups.push(await setupMemories(childContext(ctx, "memories")))
      if (collapseTranscriptFeatureEnabled(ctx.options))
        cleanups.push(await setupCollapseTranscript(childContext(ctx, "collapseTranscript")))
      if (sessionRecordFeatureEnabled(ctx.options))
        cleanups.push(await setupSessionRecord(childContext(ctx, "sessionRecord")))
      if (cmuxNotifyFeatureEnabled(ctx.options))
        cleanups.push(await setupCmuxNotify(childContext(ctx, "cmuxNotify")))
      if (ttftFeatureEnabled(ctx.options))
        cleanups.push(await setupTtft(childContext(ctx, "ttft")))
      if (nonBlockingFeatureEnabled(ctx.options))
        cleanups.push(await setupNonBlockingServer(childContext(ctx, "nonBlocking")))
      if (brainBodyFeatureEnabled(ctx.options)) cleanups.push(await setupBrainBody(childContext(ctx, "brainBody")))
    } catch (error) {
      await disposeAll(cleanups).catch(() => undefined)
      throw error
    }

    if (cleanups.length === 0) return
    return () => disposeAll(cleanups)
  },
})

export {
  recommendedConfigFeatureOption,
  godFeatureEnabled,
  brainBodyFeatureEnabled,
  imageGenFeatureEnabled,
  notepadFeatureEnabled,
  sendMessageAcrossSessionsFeatureEnabled,
  sensitiveEncryptFeatureEnabled,
  sensitiveProtectionFeatureEnabled,
  sessionSearchFeatureEnabled,
  nonBlockingFeatureEnabled,
  showImgFeatureEnabled,
  opencodeUsageChildContext,
  sessionCostFeatureEnabled,
  infiniteLoopFeatureEnabled,
  delayedQueueFeatureEnabled,
  retryFeatureEnabled,
  recallFeatureEnabled,
  memoriesFeatureEnabled,
  collapseTranscriptFeatureEnabled,
  sessionRecordFeatureEnabled,
  cmuxNotifyFeatureEnabled,
  ttftFeatureEnabled,
} from "./options.js"
