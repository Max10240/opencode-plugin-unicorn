import { Plugin } from "@opencode/plugin/tui"
import { setupPromptSearch } from "@max10240/opencode-plugin-prompt-search/tui"
import { setupImagePreview } from "@max10240/opencode-plugin-show-img/tui"
import { setupOpencodeUsageTui } from "@max10240/opencode-plugin-opencode-usage/tui"
import { setupNotepadTui } from "@max10240/opencode-plugin-notepad/tui"
import { setupSessionSearch } from "@max10240/opencode-plugin-session-search/tui"
import { setupNonBlocking } from "@max10240/opencode-plugin-non-blocking/tui"
import { setupSensitiveEncryptTui } from "@max10240/opencode-plugin-sensitive-encrypt/tui"
import { setupSensitiveProtectionTui } from "@max10240/opencode-plugin-sensitive-protection/tui"
import { setupRecommendedConfigTui } from "@max10240/opencode-plugin-recomended-opencode-config/tui"
import { setupInfiniteLoopTui } from "@max10240/opencode-plugin-infinite-loop/tui"
import { setupDelayedQueueTui } from "@max10240/opencode-plugin-delayed-queue/tui"
import { setupRetryTui } from "@max10240/opencode-plugin-retry/tui"
import { setupMemoriesTui } from "@max10240/opencode-plugin-memories/tui"
import { setupRecallTui } from "@max10240/opencode-plugin-recall/tui"
import { setupCollapseTranscript } from "@max10240/opencode-plugin-collapse-transcript/tui"
import { setupSessionRecordTui } from "@max10240/opencode-plugin-session-record/tui"
import { setupCmuxNotifyTui } from "@max10240/opencode-plugin-cmux-notify/tui"
import { setupTtftTui } from "@max10240/opencode-plugin-ttft/tui"
import { setupSendMessageTui } from "@max10240/opencode-plugin-send-message-across-sessions/tui"
import { setupBrainBodyTui } from "@max10240/opencode-plugin-brain-body/tui"
import { unicornStatusCommand } from "./status-dialog.js"
import { childContext, nonBlockingFeatureEnabled, notepadFeatureEnabled, opencodeUsageChildContext, promptSearchFeatureEnabled, sessionCostFeatureEnabled, sensitiveEncryptFeatureEnabled, sensitiveProtectionFeatureEnabled, sessionSearchFeatureEnabled, showImgFeatureEnabled, infiniteLoopFeatureEnabled, delayedQueueFeatureEnabled, retryFeatureEnabled, memoriesFeatureEnabled, recallFeatureEnabled, collapseTranscriptFeatureEnabled, sessionRecordFeatureEnabled, cmuxNotifyFeatureEnabled, ttftFeatureEnabled, sendMessageAcrossSessionsFeatureEnabled, brainBodyFeatureEnabled } from "./options.js"
import { disposeAllSync } from "./cleanup.js"

export default Plugin.define({
  id: "max10240.unicorn.tui",
  setup(context) {
    const cleanups: Array<() => void> = []
    unicornStatusCommand(context)
    setupRecommendedConfigTui(childContext(context, "recommendedOpencodeConfig"))
    if (promptSearchFeatureEnabled(context.options)) cleanups.push(setupPromptSearch(childContext(context, "promptSearch")))
    if (sessionSearchFeatureEnabled(context.options)) cleanups.push(setupSessionSearch(childContext(context, "sessionSearch")))
    if (nonBlockingFeatureEnabled(context.options)) cleanups.push(setupNonBlocking(childContext(context, "nonBlocking")))
    if (showImgFeatureEnabled(context.options)) cleanups.push(setupImagePreview(childContext(context, "showImg")))
    if (sessionCostFeatureEnabled(context.options))
      cleanups.push(setupOpencodeUsageTui(opencodeUsageChildContext(context)))
    if (notepadFeatureEnabled(context.options)) {
      const cleanup = setupNotepadTui(childContext(context, "notepad"))
      if (cleanup) cleanups.push(cleanup)
    }
    if (sensitiveEncryptFeatureEnabled(context.options)) {
      setupSensitiveEncryptTui(childContext(context, "sensitiveEncrypt"))
    }
    if (sensitiveProtectionFeatureEnabled(context.options)) {
      const cleanup = setupSensitiveProtectionTui(childContext(context, "sensitiveProtection"))
      if (cleanup) cleanups.push(cleanup)
    }
    if (infiniteLoopFeatureEnabled(context.options)) {
      const cleanup = setupInfiniteLoopTui(childContext(context, "infiniteLoop"))
      if (cleanup) cleanups.push(cleanup)
    }
    if (delayedQueueFeatureEnabled(context.options)) {
      const cleanup = setupDelayedQueueTui(childContext(context, "delayedQueue"))
      if (cleanup) cleanups.push(cleanup)
    }
    if (retryFeatureEnabled(context.options)) {
      const cleanup = setupRetryTui(childContext(context, "retry"))
      if (cleanup) cleanups.push(cleanup)
    }
    if (memoriesFeatureEnabled(context.options)) {
      const cleanup = setupMemoriesTui(childContext(context, "memories"))
      if (cleanup) cleanups.push(cleanup)
    }
    if (recallFeatureEnabled(context.options)) {
      const cleanup = setupRecallTui(childContext(context, "recall"))
      if (cleanup) cleanups.push(cleanup)
    }
    if (collapseTranscriptFeatureEnabled(context.options)) {
      const cleanup = setupCollapseTranscript(childContext(context, "collapseTranscript"))
      if (cleanup) cleanups.push(cleanup)
    }
    if (sessionRecordFeatureEnabled(context.options)) {
      const cleanup = setupSessionRecordTui(childContext(context, "sessionRecord"))
      if (cleanup) cleanups.push(cleanup)
    }
    if (cmuxNotifyFeatureEnabled(context.options)) {
      const cleanup = setupCmuxNotifyTui(childContext(context, "cmuxNotify"))
      if (cleanup) cleanups.push(cleanup)
    }
    if (ttftFeatureEnabled(context.options)) {
      const cleanup = setupTtftTui(childContext(context, "ttft"))
      if (cleanup) cleanups.push(cleanup)
    }
    if (sendMessageAcrossSessionsFeatureEnabled(context.options)) {
      const cleanup = setupSendMessageTui(childContext(context, "sendMessageAcrossSessions"))
      if (cleanup) cleanups.push(cleanup)
    }
    if (brainBodyFeatureEnabled(context.options)) {
      const cleanup = setupBrainBodyTui(childContext(context, "brainBody"))
      if (cleanup) cleanups.push(cleanup)
    }
    return () => disposeAllSync(cleanups)
  },
})
