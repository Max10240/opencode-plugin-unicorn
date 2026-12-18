import { TextAttributes, type InputRenderable, type ScrollBoxRenderable, type TextareaRenderable } from "@opentui/core"
import type { Context } from "@opencode/plugin/tui/context"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { homedir } from "node:os"
import {
  buildDirectoryCatalog,
  buildModelOptions,
  filterSessions,
  formatDirectory,
  formatRelative,
  modelKey,
  recentDirectories,
  searchDirectories,
  searchModels,
  type DirectorySummary,
  type ModelChoice,
  type PickableSession,
  type RawModel,
  type RawProvider,
} from "./composer-model.js"
import { SendMessageAcrossRpc, describeRpcError, type ActionResult, type DirectorySession, type RpcFailure } from "./rpc.js"

type View = "main" | "create" | "directory" | "model"
type MainFocus = "message" | "sessions"
type CreateFocus = "title" | "directory" | "model"
type Busy = "" | "sending" | "creating" | "deleting" | "renaming"
type NoticeTone = "error" | "info" | "warning"
type Notice = { readonly text: string; readonly tone: NoticeTone }
type ModelSelection = { readonly providerID: string; readonly modelID: string; readonly variant?: string }

type ControlClient = {
  snapshot(input: { exclude?: string }): Promise<{ sessions?: ReadonlyArray<DirectorySession> }>
  createSession(input: {
    dialog: string
    title: string
    directory: string
    workspaceID?: string
    model?: { providerID: string; modelID: string; variant?: string }
  }): Promise<ActionResult & { session?: DirectorySession }>
  renameSession(input: { dialog: string; sessionID: string; title: string }): Promise<ActionResult>
  removeSession(input: { dialog: string; sessionID: string }): Promise<ActionResult>
  sendMessage(input: { dialog: string; senderID: string; targetID: string; message: string }): Promise<ActionResult>
  releaseDialog(input: { dialog: string }): Promise<{ ok: boolean }>
}

const DELETE_CONFIRM_MS = 2_000
const PAGE_STEP = 8
const HOME = process.env.HOME || homedir()

function rowID(sessionID: string) {
  return `send-msg-session-${sessionID}`
}
function directoryROWID(directory: string) {
  return `send-msg-directory-${encodeURIComponent(directory)}`
}
function modelROWID(key: string) {
  return `send-msg-model-${encodeURIComponent(key)}`
}
function singleLine(value: string | undefined): string {
  return (value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim()
}
function isSessionRefreshEvent(type: string) {
  return (
    type === "session.created" ||
    type === "session.viewed" ||
    type === "session.renamed" ||
    type === "session.moved" ||
    type === "session.forced" ||
    type === "session.archived" ||
    type === "session.unarchived" ||
    type === "session.deleted" ||
    type === "session.execution.started" ||
    type === "session.execution.succeeded" ||
    type === "session.execution.failed" ||
    type === "session.execution.interrupted"
  )
}

export function SendMessageDialog(props: { context: Context; originSessionID: string; token: string }) {
  const context = props.context
  const dialog = context.ui.dialog
  const theme: any = context.theme.surface("dialog")
  const rpc = context.client.rpc(SendMessageAcrossRpc) as unknown as ControlClient
  const originID = props.originSessionID

  const textColor = theme.text?.base ?? "white"
  const mutedColor = theme.text?.muted ?? "gray"
  const errorColor = theme.text?.feedback?.error?.base ?? "#ff6b6b"
  const successColor = theme.text?.feedback?.success?.base ?? "#7bd88f"
  const warningColor = theme.text?.feedback?.warning?.base ?? "#f5c451"
  const dialogBackground = theme.background?.base ?? undefined
  const formBackground = theme.background?.formfield?.base ?? theme.background?.raised?.base ?? dialogBackground
  const focusedBackground = theme.background?.formfield?.focused ?? theme.background?.raised?.high ?? formBackground
  const highlightBackground = theme.background?.raised?.high ?? theme.background?.raised?.base ?? dialogBackground

  const initialInfo: any = context.data?.session?.get?.(originID)
  const fallbackDirectory =
    initialInfo?.location?.directory ??
    (context.location as any)?.directory ??
    (context.data?.location?.default?.() as any)?.directory ??
    ""
  const initialPromptModel: any = (() => {
    try {
      return context.ui?.model?.current?.()
    } catch {
      return undefined
    }
  })()
  const initialModel: ModelSelection | undefined = initialPromptModel?.providerID && initialPromptModel?.modelID
    ? {
        providerID: initialPromptModel.providerID,
        modelID: initialPromptModel.modelID,
        ...(initialPromptModel.variant ? { variant: initialPromptModel.variant } : {}),
      }
    : initialInfo?.model?.providerID && initialInfo?.model?.id
      ? {
          providerID: initialInfo.model.providerID,
          modelID: initialInfo.model.id,
          ...(initialInfo.model.variant ? { variant: initialInfo.model.variant } : {}),
        }
      : undefined

  const [view, setView] = createSignal<View>("main")
  const [mainFocus, setMainFocus] = createSignal<MainFocus>("message")
  const [createFocus, setCreateFocus] = createSignal<CreateFocus>("title")
  const [sessions, setSessions] = createSignal<DirectorySession[]>([])
  const [loadingSessions, setLoadingSessions] = createSignal(true)
  const [loadError, setLoadError] = createSignal<string>()
  const [newIDs, setNewIDs] = createSignal<ReadonlySet<string>>(new Set())
  const [selected, setSelected] = createSignal<ReadonlySet<string>>(new Set())
  const [rowErrors, setRowErrors] = createSignal<ReadonlyMap<string, string>>(new Map())
  const [messageText, setMessageText] = createSignal("")
  const [filter, setFilter] = createSignal("")
  const [highlightedID, setHighlightedID] = createSignal<string>()
  const [notice, setNotice] = createSignal<Notice>()
  const [busy, setBusy] = createSignal<Busy>("")
  const [progress, setProgress] = createSignal({ done: 0, total: 0 })
  const [renameID, setRenameID] = createSignal<string>()
  const [renameValue, setRenameValue] = createSignal("")
  const [deleteArmedID, setDeleteArmedID] = createSignal<string>()
  const [originDirectory, setOriginDirectory] = createSignal(fallbackDirectory)
  const [preferredModel, setPreferredModel] = createSignal<ModelSelection | undefined>(initialModel)
  const [createTitle, setCreateTitle] = createSignal("")
  const [createDirectory, setCreateDirectory] = createSignal(fallbackDirectory)
  const [createModel, setCreateModel] = createSignal<ModelSelection | undefined>(initialModel)
  const [directoryQuery, setDirectoryQuery] = createSignal("")
  const [directoryHighlighted, setDirectoryHighlighted] = createSignal<string>()
  const [modelQuery, setModelQuery] = createSignal("")
  const [modelHighlighted, setModelHighlighted] = createSignal<string>()
  const [modelVersion, setModelVersion] = createSignal(0)
  const [modelLoad, setModelLoad] = createSignal<{ directory: string; state: "idle" | "loading" | "ready" | "error"; error?: string }>({
    directory: "",
    state: "idle",
  })
  const [now, setNow] = createSignal(Date.now())

  const [messageTarget, setMessageTarget] = createSignal<TextareaRenderable>()
  const [filterTarget, setFilterTarget] = createSignal<InputRenderable>()
  const [titleTarget, setTitleTarget] = createSignal<InputRenderable>()
  const [renameTarget, setRenameTarget] = createSignal<InputRenderable>()
  const [directorySearchTarget, setDirectorySearchTarget] = createSignal<InputRenderable>()
  const [modelSearchTarget, setModelSearchTarget] = createSignal<InputRenderable>()
  const [sessionScrollTarget, setSessionScrollTarget] = createSignal<ScrollBoxRenderable>()
  const [directoryScrollTarget, setDirectoryScrollTarget] = createSignal<ScrollBoxRenderable>()
  const [modelScrollTarget, setModelScrollTarget] = createSignal<ScrollBoxRenderable>()

  let disposed = false
  let deleteTimer: ReturnType<typeof setTimeout> | undefined
  let refreshTimer: ReturnType<typeof setTimeout> | undefined
  let clockTimer: ReturnType<typeof setInterval> | undefined
  let scrollTimer: ReturnType<typeof setTimeout> | undefined
  let directoryScrollTimer: ReturnType<typeof setTimeout> | undefined
  let modelScrollTimer: ReturnType<typeof setTimeout> | undefined
  let focusTimer: ReturnType<typeof setTimeout> | undefined
  let refreshSeq = 0
  let stoppingEvents: (() => void) | undefined
  const freshCreated = new Map<string, number>()
  const syncedModelDirs = new Set<string>()
  const syncingModelDirs = new Set<string>()

  const peers = createMemo(() => sessions().filter((session) => session.id !== originID))
  const filteredPeers = createMemo(() => filterSessions(peers() as PickableSession[], filter()) as DirectorySession[])
  const pinnedSessions = createMemo(() =>
    filteredPeers()
      .filter((session) => newIDs().has(session.id))
      .sort((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id)),
  )
  const otherSessions = createMemo(() => filteredPeers().filter((session) => !newIDs().has(session.id)))
  const visibleSessions = createMemo(() => [...pinnedSessions(), ...otherSessions()])

  const directoryCatalog = createMemo(() =>
    buildDirectoryCatalog(sessions() as any, originDirectory() || undefined),
  )
  const recentDirectoryList = createMemo(() =>
    recentDirectories(directoryCatalog(), [originDirectory(), createDirectory()], 10),
  )
  const directoryResults = createMemo(() =>
    directoryQuery().trim() ? searchDirectories(directoryCatalog(), directoryQuery()) : recentDirectoryList(),
  )

  const directoryRef = createMemo(() => ({ directory: createDirectory() }))
  const modelOptions = createMemo(() => {
    modelVersion()
    const directory = createDirectory()
    if (!directory) return [] as ModelChoice[]
    try {
      const models = (context.data?.location?.model?.list?.(directoryRef() as any) ?? []) as unknown as RawModel[]
      const providers = (context.data?.location?.provider?.list?.(directoryRef() as any) ?? []) as unknown as RawProvider[]
      return buildModelOptions(models, providers)
    } catch {
      return [] as ModelChoice[]
    }
  })
  const modelResults = createMemo(() => searchModels(modelOptions(), modelQuery()))
  const modelsLoading = createMemo(() => {
    const load = modelLoad()
    return load.directory === createDirectory() && load.state === "loading" && modelOptions().length === 0
  })
  const modelError = createMemo(() => {
    const load = modelLoad()
    return load.directory === createDirectory() && load.state === "error" ? load.error ?? "Could not load models" : undefined
  })

  function disarmDelete() {
    if (deleteTimer !== undefined) {
      clearTimeout(deleteTimer)
      deleteTimer = undefined
    }
    if (deleteArmedID() !== undefined) setDeleteArmedID(undefined)
  }

  function clearNotice() {
    if (notice() !== undefined) setNotice(undefined)
  }

  function fail(error: unknown, fallback: string, tone: NoticeTone = "error") {
    setNotice({ tone, text: describeRpcError(error, fallback) })
  }

  function setSelectedWith(mutator: (draft: Set<string>) => void) {
    const next = new Set(selected())
    mutator(next)
    setSelected(next)
  }

  function setNewWith(mutator: (draft: Set<string>) => void) {
    const next = new Set(newIDs())
    mutator(next)
    setNewIDs(next)
  }

  function setRowError(id: string, message: string | undefined) {
    const next = new Map(rowErrors())
    if (message === undefined) next.delete(id)
    else next.set(id, message)
    setRowErrors(next)
  }

  function titleOf(session: PickableSession | DirectorySession | undefined): string {
    if (!session) return "Untitled session"
    return singleLine(session.title) || "Untitled session"
  }

  async function refreshSessions() {
    if (disposed) return
    const seq = ++refreshSeq
    if (sessions().length === 0) setLoadingSessions(true)
    try {
      const result = await rpc.snapshot({})
      if (disposed || seq !== refreshSeq) return
      const incoming = Array.isArray(result?.sessions) ? [...result.sessions] : []
      const incomingIDs = new Set(incoming.map((session) => session.id))
      const timestamp = Date.now()
      for (const session of sessions()) {
        const holdUntil = freshCreated.get(session.id) ?? 0
        if (holdUntil > timestamp && !incomingIDs.has(session.id) && newIDs().has(session.id)) {
          incoming.push(session)
          incomingIDs.add(session.id)
        }
      }
      incoming.sort((left, right) => right.updatedAt - left.updatedAt || right.createdAt - left.createdAt || right.id.localeCompare(left.id))
      setSessions(incoming)
      for (const [id, expiry] of [...freshCreated]) if (incomingIDs.has(id) || expiry <= timestamp) freshCreated.delete(id)
      setLoadingSessions(false)
      setLoadError(undefined)
      setSelected(new Set([...selected()].filter((id) => incomingIDs.has(id))))
      setNewWith((draft) => {
        for (const id of [...draft]) if (!incomingIDs.has(id)) draft.delete(id)
      })
      for (const id of [...rowErrors().keys()]) if (!incomingIDs.has(id)) setRowError(id, undefined)
    } catch (error) {
      if (disposed || seq !== refreshSeq) return
      setLoadingSessions(false)
      setLoadError(describeRpcError(error, "Could not load sessions"))
    }
  }

  function scheduleRefresh() {
    if (disposed) return
    if (refreshTimer !== undefined) clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined
      void refreshSessions()
    }, 120)
  }

  async function ensureOriginInfo() {
    if (initialInfo?.location?.directory) return
    try {
      const info: any = await context.client.session.get({ sessionID: originID as any })
      if (disposed) return
      const directory = info?.location?.directory
      if (typeof directory === "string" && directory) {
        setOriginDirectory(directory)
        if (!createDirectory()) {
          setCreateDirectory(directory)
          if (view() === "create" || view() === "model") void syncModels(directory)
        }
      }
      if (!preferredModel() && info?.model?.providerID && info?.model?.id) {
        setPreferredModel({
          providerID: info.model.providerID,
          modelID: info.model.id,
          ...(info.model.variant ? { variant: info.model.variant } : {}),
        })
      }
    } catch {
      // The snapshot still works; the fallback directory from the TUI location is used.
    }
  }

  function moveHighlight(delta: number) {
    const list = visibleSessions()
    if (list.length === 0) return
    const current = list.findIndex((session) => session.id === highlightedID())
    const next = Math.max(0, Math.min(list.length - 1, (current < 0 ? 0 : current) + delta))
    setHighlightedID(list[next]?.id)
  }

  function jumpHighlight(position: "first" | "last") {
    const list = visibleSessions()
    if (list.length === 0) return
    setHighlightedID(position === "first" ? list[0]?.id : list[list.length - 1]?.id)
  }

  function toggleHighlighted() {
    const id = highlightedID()
    if (!id) return
    if (!visibleSessions().some((session) => session.id === id)) return
    setSelectedWith((draft) => {
      if (draft.has(id)) draft.delete(id)
      else draft.add(id)
    })
  }

  function startRename() {
    if (busy()) return
    const id = highlightedID()
    if (!id) return
    if (!newIDs().has(id)) {
      setNotice({ tone: "info", text: "Only NEW sessions created in this dialog can be renamed." })
      return
    }
    const session = sessions().find((item) => item.id === id)
    setRenameID(id)
    setRenameValue(session?.title ?? "")
    setRenameTarget(undefined)
    setNotice(undefined)
  }

  function cancelRename() {
    setRenameID(undefined)
    setRenameValue("")
    setNotice(undefined)
  }

  async function saveRename() {
    const id = renameID()
    if (!id || busy()) return
    const title = renameValue().trim()
    if (!title) {
      setNotice({ tone: "error", text: "Title is required. Enter a title or press Esc to cancel." })
      return
    }
    const current = sessions().find((session) => session.id === id)
    if (title === (current?.title ?? "")) {
      cancelRename()
      return
    }
    setBusy("renaming")
    setNotice(undefined)
    try {
      const result = await rpc.renameSession({ dialog: props.token, sessionID: id, title })
      if (disposed) return
      if (result?.ok) {
        const saved = result.title ?? title
        setSessions((list) => list.map((session) => (session.id === id ? { ...session, title: saved } : session)))
        setRenameID(undefined)
        setRenameValue("")
      } else {
        setNotice({ tone: "error", text: result?.error ?? "This session could not be renamed." })
      }
    } catch (error) {
      if (!disposed) fail(error, "This session could not be renamed.")
    } finally {
      if (!disposed) {
        setBusy("")
        setFocusLater("main", "sessions")
      }
    }
  }

  function requestDelete() {
    if (busy()) return
    const id = highlightedID()
    if (!id) return
    if (!newIDs().has(id)) {
      disarmDelete()
      setNotice({ tone: "info", text: "Only new sessions created in this dialog can be deleted." })
      return
    }
    if (deleteArmedID() === id) {
      disarmDelete()
      void removeNewSession(id)
      return
    }
    disarmDelete()
    setNotice(undefined)
    setDeleteArmedID(id)
    deleteTimer = setTimeout(() => {
      deleteTimer = undefined
      if (!disposed && deleteArmedID() === id) setDeleteArmedID(undefined)
    }, DELETE_CONFIRM_MS)
  }

  async function removeNewSession(id: string) {
    setBusy("deleting")
    try {
      const result = await rpc.removeSession({ dialog: props.token, sessionID: id })
      if (disposed) return
      if (result?.ok) {
        freshCreated.delete(id)
        setSessions((list) => list.filter((session) => session.id !== id))
        setNewWith((draft) => draft.delete(id))
        setSelectedWith((draft) => draft.delete(id))
        setRowError(id, undefined)
        setNotice({ tone: "info", text: "New session deleted." })
      } else {
        setRowError(id, result?.error ?? "This session could not be deleted.")
        setNotice({ tone: "error", text: result?.error ?? "This session could not be deleted." })
      }
    } catch (error) {
      if (!disposed) {
        const message = describeRpcError(error, "This session could not be deleted.")
        setRowError(id, message)
        setNotice({ tone: "error", text: message })
      }
    } finally {
      if (!disposed) setBusy("")
    }
  }

  async function sendSelected() {
    if (busy() || renameID()) return
    const text = messageText()
    if (!text.trim()) {
      setNotice({ tone: "error", text: "Write a message before sending." })
      setFocusLater("main", "message")
      return
    }
    const available = new Set(peers().map((session) => session.id))
    const targets = [...selected()].filter((id) => available.has(id) && id !== originID)
    if (targets.length === 0) {
      setNotice({ tone: "error", text: "Select at least one target session." })
      setFocusLater("main", "sessions")
      return
    }
    disarmDelete()
    setNotice(undefined)
    setRowErrors(new Map())
    setBusy("sending")
    setProgress({ done: 0, total: targets.length })
    const failed: Array<{ id: string; title: string; error: string }> = []
    for (let index = 0; index < targets.length; index++) {
      const id = targets[index]!
      let result: ActionResult
      try {
        result = await rpc.sendMessage({ dialog: props.token, senderID: originID, targetID: id, message: text })
      } catch (error) {
        result = { ok: false, error: describeRpcError(error, "Message delivery failed.") }
      }
      if (disposed) return
      if (result?.ok) {
        const updatedAt = Date.now()
        setSelectedWith((draft) => draft.delete(id))
        setRowError(id, undefined)
        setNewWith((draft) => draft.delete(id))
        setSessions((list) => list.map((session) => (session.id === id ? { ...session, updatedAt } : session)))
      } else {
        const error = result?.error ?? "Message delivery failed."
        setRowError(id, error)
        failed.push({ id, title: titleOf(sessions().find((session) => session.id === id)), error })
      }
      setProgress({ done: index + 1, total: targets.length })
    }
    if (failed.length === 0) {
      setBusy("")
      context.ui.toast.show({
        title: "Message sent",
        message: `Sent to ${targets.length} ${targets.length === 1 ? "session" : "sessions"}.`,
        variant: "success",
      })
      dialog.clear()
      return
    }
    setBusy("")
    setHighlightedID(failed[0]?.id)
    setFocusLater("main", "sessions")
    setNotice({
      tone: "error",
      text: `Sent to ${targets.length - failed.length} of ${targets.length}. Failed: ${failed.map((item) => item.title).join(", ")}. Only the remaining selected sessions will be retried.`,
    })
  }

  async function syncModels(directory: string) {
    if (!directory) return
    if (syncedModelDirs.has(directory)) {
      setModelLoad({ directory, state: "ready" })
      setModelVersion((value) => value + 1)
      return
    }
    if (syncingModelDirs.has(directory)) return
    syncingModelDirs.add(directory)
    setModelLoad({ directory, state: "loading" })
    setModelVersion((value) => value + 1)
    try {
      const locationData: any = context.data?.location
      if (typeof locationData?.sync === "function") await locationData.sync({ directory })
      syncedModelDirs.add(directory)
      if (!disposed) setModelLoad({ directory, state: "ready" })
    } catch (error) {
      try {
        const existing = context.data?.location?.model?.list?.({ directory } as any)
        if (Array.isArray(existing) && existing.length > 0) syncedModelDirs.add(directory)
      } catch {}
      if (!disposed) {
        if (syncedModelDirs.has(directory)) setModelLoad({ directory, state: "ready" })
        else setModelLoad({ directory, state: "error", error: describeRpcError(error, "Could not load models for this directory.") })
      }
    } finally {
      syncingModelDirs.delete(directory)
      if (!disposed) setModelVersion((value) => value + 1)
    }
  }

  function openCreate() {
    if (busy()) return
    disarmDelete()
    if (renameID()) cancelRename()
    const directory = originDirectory()
    setCreateTitle("")
    setCreateDirectory(directory)
    setCreateModel(preferredModel())
    setCreateFocus("title")
    setNotice(undefined)
    setView("create")
    void syncModels(directory)
  }

  function openDirectoryPicker() {
    if (busy()) return
    setDirectoryQuery("")
    setDirectoryHighlighted(createDirectory())
    setNotice(undefined)
    setView("directory")
  }

  function openModelPicker() {
    if (busy()) return
    setModelQuery("")
    const current = createModel()
    setModelHighlighted(current ? modelKey(current.providerID, current.modelID) : undefined)
    setNotice(undefined)
    setView("model")
    void syncModels(createDirectory())
  }

  function moveDirectory(delta: number) {
    const list = directoryResults()
    if (list.length === 0) return
    const current = list.findIndex((entry) => entry.directory === directoryHighlighted())
    const next = Math.max(0, Math.min(list.length - 1, (current < 0 ? 0 : current) + delta))
    setDirectoryHighlighted(list[next]?.directory)
  }

  function moveModel(delta: number) {
    const list = modelResults()
    if (list.length === 0) return
    const current = list.findIndex((option) => option.key === modelHighlighted())
    const next = Math.max(0, Math.min(list.length - 1, (current < 0 ? 0 : current) + delta))
    setModelHighlighted(list[next]?.key)
  }

  function chooseHighlightedDirectory() {
    const directory = directoryHighlighted()
    if (!directory) return
    setCreateDirectory(directory)
    setNotice(undefined)
    setCreateFocus("directory")
    setView("create")
    void syncModels(directory)
  }

  function chooseHighlightedModel() {
    const key = modelHighlighted()
    if (!key) return
    const option = modelOptions().find((item) => item.key === key)
    if (!option) return
    const current = createModel()
    if (!current || modelKey(current.providerID, current.modelID) !== option.key) {
      setCreateModel({ providerID: option.providerID, modelID: option.modelID })
    }
    setNotice(undefined)
    setCreateFocus("model")
    setView("create")
  }

  function directoryWorkspace(directory: string): string | undefined {
    return directoryCatalog().find((entry) => entry.directory === directory)?.workspaceID
  }

  async function submitCreate() {
    if (busy()) return
    const title = createTitle().trim()
    if (!title) {
      setNotice({ tone: "error", text: "Title is required." })
      setCreateFocus("title")
      return
    }
    const directory = createDirectory().trim()
    if (!directory) {
      setNotice({ tone: "error", text: "Choose a working directory." })
      setCreateFocus("directory")
      return
    }
    const chosen = createModel()
    const options = modelOptions()
    if (modelsLoading() && options.length === 0) {
      setNotice({ tone: "warning", text: "Models are still loading for this directory." })
      return
    }
    if (modelError() && options.length === 0) {
      setNotice({ tone: "error", text: modelError()! })
      return
    }
    if (!chosen || (options.length > 0 && !options.some((option) => option.key === modelKey(chosen.providerID, chosen.modelID)))) {
      setNotice({ tone: "error", text: "Choose an available model." })
      setCreateFocus("model")
      return
    }
    setBusy("creating")
    setNotice(undefined)
    try {
      const result = await rpc.createSession({
        dialog: props.token,
        title,
        directory,
        ...(directoryWorkspace(directory) ? { workspaceID: directoryWorkspace(directory) } : {}),
        model: { providerID: chosen.providerID, modelID: chosen.modelID, ...(chosen.variant ? { variant: chosen.variant } : {}) },
      })
      if (disposed) return
      if (result?.ok && result.session) {
        const created = result.session
        freshCreated.set(created.id, Date.now() + 8_000)
        setSessions((list) => [...list.filter((session) => session.id !== created.id), created])
        setNewWith((draft) => draft.add(created.id))
        setSelectedWith((draft) => draft.add(created.id))
        setFilter("")
        setHighlightedID(created.id)
        setCreateTitle("")
        setNotice(undefined)
        setView("main")
        setBusy("")
        setFocusLater("main", "sessions")
      } else {
        setBusy("")
        setNotice({ tone: "error", text: result?.error ?? "Could not create the session." })
      }
    } catch (error) {
      if (!disposed) {
        setBusy("")
        fail(error, "Could not create the session.")
      }
    }
  }

  function setFocusLater(nextView: View, nextFocus: MainFocus | CreateFocus) {
    if (nextView === "main") {
      setMainFocus(nextFocus as MainFocus)
    } else if (nextView === "create") {
      setCreateFocus(nextFocus as CreateFocus)
    }
  }

  function cycleMainFocus(reverse = false) {
    disarmDelete()
    setMainFocus((current) => {
      if (reverse) return current === "message" ? "sessions" : "message"
      return current === "message" ? "sessions" : "message"
    })
  }

  function cycleCreateFocus(reverse = false) {
    const order: CreateFocus[] = ["title", "directory", "model"]
    setCreateFocus((current) => {
      const index = Math.max(0, order.indexOf(current))
      return order[(index + (reverse ? order.length - 1 : 1)) % order.length]!
    })
  }

  createEffect(() => {
    const list = visibleSessions()
    const current = highlightedID()
    if (current && list.some((session) => session.id === current)) return
    setHighlightedID(list[0]?.id)
  })

  createEffect(() => {
    const id = highlightedID()
    const list = visibleSessions()
    const scrollbox = sessionScrollTarget()
    if (!id || list.length === 0 || !scrollbox) return
    if (scrollTimer !== undefined) clearTimeout(scrollTimer)
    scrollTimer = setTimeout(() => {
      scrollTimer = undefined
      if (disposed || !scrollbox || scrollbox.isDestroyed) return
      try {
        scrollbox.scrollChildIntoView(rowID(id))
      } catch {}
    }, 0)
  })

  createEffect(() => {
    const list = directoryResults()
    const current = directoryHighlighted()
    if (current && list.some((entry) => entry.directory === current)) return
    setDirectoryHighlighted(list[0]?.directory)
  })

  createEffect(() => {
    const directory = directoryHighlighted()
    const list = directoryResults()
    const scrollbox = directoryScrollTarget()
    if (!directory || list.length === 0 || !scrollbox) return
    if (directoryScrollTimer !== undefined) clearTimeout(directoryScrollTimer)
    directoryScrollTimer = setTimeout(() => {
      directoryScrollTimer = undefined
      if (disposed || !scrollbox || scrollbox.isDestroyed) return
      try {
        scrollbox.scrollChildIntoView(directoryROWID(directory))
      } catch {}
    }, 0)
  })

  createEffect(() => {
    const list = modelResults()
    const current = modelHighlighted()
    if (current && list.some((option) => option.key === current)) return
    const selectedModel = createModel()
    const preferred = selectedModel ? list.find((option) => option.key === modelKey(selectedModel.providerID, selectedModel.modelID)) : undefined
    setModelHighlighted(preferred?.key ?? list[0]?.key)
  })

  createEffect(() => {
    const key = modelHighlighted()
    const list = modelResults()
    const scrollbox = modelScrollTarget()
    if (!key || list.length === 0 || !scrollbox) return
    if (modelScrollTimer !== undefined) clearTimeout(modelScrollTimer)
    modelScrollTimer = setTimeout(() => {
      modelScrollTimer = undefined
      if (disposed || !scrollbox || scrollbox.isDestroyed) return
      try {
        scrollbox.scrollChildIntoView(modelROWID(key))
      } catch {}
    }, 0)
  })

  createEffect(() => {
    const directory = createDirectory()
    const load = modelLoad()
    if (!directory || load.directory !== directory || load.state === "loading") return
    modelVersion()
    const options = modelOptions()
    if (load.state === "error") return
    const current = createModel()
    if (options.length === 0) {
      if (current) setCreateModel(undefined)
      return
    }
    if (current && options.some((option) => option.key === modelKey(current.providerID, current.modelID))) return
    const preferred = preferredModel()
    const match = preferred ? options.find((option) => option.key === modelKey(preferred.providerID, preferred.modelID)) : undefined
    if (match) {
      setCreateModel({
        providerID: match.providerID,
        modelID: match.modelID,
        ...(preferred?.variant ? { variant: preferred.variant } : {}),
      })
      return
    }
    const first = options[0]!
    setCreateModel({ providerID: first.providerID, modelID: first.modelID })
  })

  createEffect(() => {
    const currentView = view()
    const mFocus = mainFocus()
    const cFocus = createFocus()
    const editing = renameID()
    // Read every target synchronously so a newly mounted rename/search input retriggers this effect.
    const message = messageTarget()
    const filter = filterTarget()
    const title = titleTarget()
    const rename = renameTarget()
    const directorySearch = directorySearchTarget()
    const modelSearch = modelSearchTarget()
    if (focusTimer !== undefined) clearTimeout(focusTimer)
    focusTimer = setTimeout(() => {
      focusTimer = undefined
      if (disposed) return
      const blur = (input: any) => {
        try {
          if (input && !input.isDestroyed) input.blur()
        } catch {}
      }
      const focus = (input: any) => {
        try {
          if (input && !input.isDestroyed) input.focus()
        } catch {}
      }
      if (currentView === "main") {
        if (editing) {
          blur(title)
          focus(rename)
          return
        }
        if (mFocus === "message") {
          blur(filter)
          focus(message)
        } else {
          blur(message)
          focus(filter)
        }
        return
      }
      if (currentView === "create") {
        blur(message)
        blur(filter)
        blur(rename)
        if (cFocus === "title") focus(title)
        else blur(title)
        return
      }
      if (currentView === "directory") {
        blur(title)
        focus(directorySearch)
        return
      }
      if (currentView === "model") {
        blur(title)
        focus(modelSearch)
      }
    }, 1)
  })

  function modelDisplay(selection: ModelSelection | undefined): string {
    if (!selection) return modelsLoading() ? "Loading models…" : "Select a model"
    const key = modelKey(selection.providerID, selection.modelID)
    const option = modelOptions().find((item) => item.key === key)
    if (option) return `${option.name} · ${option.providerName}${selection.variant ? ` · ${selection.variant}` : ""}`
    return selection.variant ? `${selection.modelID} · ${selection.variant}` : selection.modelID
  }

  function footerHint(): string {
    const working = busy()
    if (working === "sending") return `Sending ${progress().done}/${progress().total}…`
    if (working === "creating") return "Creating session…"
    if (working === "deleting") return "Deleting session…"
    if (working === "renaming") return "Saving title…"
    const current = view()
    if (current === "main") {
      if (renameID()) return "enter save title · esc cancel"
      if (mainFocus() === "message") return "tab sessions · ctrl+n new · ctrl+enter send · esc close"
      if (deleteArmedID()) return "ctrl+d again to delete this new session · any other key cancels"
      return "type to filter · ↑↓ move · enter select · ctrl+r rename · ctrl+d delete · ctrl+n new · ctrl+enter send · tab message · esc close"
    }
    if (current === "create") return "enter create on title · tab next field · enter change directory/model · esc back"
    if (current === "directory") return "↑↓ move · enter select · esc back"
    return "↑↓ move · enter select · esc back"
  }

  function handleKeyAction(action: string): boolean | void | Promise<void> {
    if (action !== "ctrl+d") disarmDelete()
    const working = busy()
    if (action === "escape") {
      if (working === "sending" || working === "creating" || working === "deleting" || working === "renaming") return
      if (renameID()) {
        cancelRename()
        setFocusLater("main", "sessions")
        return
      }
      const current = view()
      if (current === "main") {
        dialog.clear()
        return
      }
      clearNotice()
      if (current === "create") {
        setView("main")
        setMainFocus("sessions")
        return
      }
      setView("create")
      setCreateFocus(current === "directory" ? "directory" : "model")
      return
    }
    if (action === "tab" || action === "shift+tab") {
      if (working) return
      const reverse = action === "shift+tab"
      if (view() === "main") {
        if (renameID()) return
        cycleMainFocus(reverse)
      } else if (view() === "create") {
        cycleCreateFocus(reverse)
      }
      return
    }
    if (action === "ctrl+n") {
      if (view() === "main" && !renameID() && !working) openCreate()
      return
    }
    if (action === "ctrl+r") {
      if (view() === "main" && mainFocus() === "sessions" && !renameID() && !working) startRename()
      return
    }
    if (action === "ctrl+d") {
      if (view() === "main" && mainFocus() === "sessions" && !renameID() && !working) {
        const id = highlightedID()
        if (id && deleteArmedID() === id) {
          // Keep the arm until requestDelete confirms the same session.
        }
        requestDelete()
      }
      return
    }
    if (action === "ctrl+enter") {
      if (view() === "main" && !renameID() && !working) void sendSelected()
      return
    }
    if (action === "return") {
      if (working) return
      const current = view()
      if (current === "main") {
        if (renameID()) {
          void saveRename()
          return
        }
        if (mainFocus() === "message") {
          const input = messageTarget()
          if (input && !input.isDestroyed) input.newLine()
        } else {
          toggleHighlighted()
        }
        return
      }
      if (current === "create") {
        if (createFocus() === "title") void submitCreate()
        else if (createFocus() === "directory") openDirectoryPicker()
        else openModelPicker()
        return
      }
      if (current === "directory") {
        chooseHighlightedDirectory()
        return
      }
      chooseHighlightedModel()
      return
    }
    if (action === "up" || action === "down" || action === "home" || action === "end" || action === "pageup" || action === "pagedown") {
      const direction = action === "up" || action === "pageup" ? -1 : 1
      const step = action === "pageup" || action === "pagedown" ? PAGE_STEP : 1
      const current = view()
      if (current === "main") {
        if (mainFocus() !== "sessions" || renameID()) return
        if (action === "home") jumpHighlight("first")
        else if (action === "end") jumpHighlight("last")
        else moveHighlight(direction * step)
        return
      }
      if (current === "directory") {
        if (action === "home") setDirectoryHighlighted(directoryResults()[0]?.directory)
        else if (action === "end") setDirectoryHighlighted(directoryResults().at(-1)?.directory)
        else moveDirectory(direction * step)
        return
      }
      if (current === "model") {
        if (action === "home") setModelHighlighted(modelResults()[0]?.key)
        else if (action === "end") setModelHighlighted(modelResults().at(-1)?.key)
        else moveModel(direction * step)
      }
    }
  }

  context.keymap.layer(() => {
    // Read every reactive dependency so the layer updates when the active view/focus changes.
    view()
    mainFocus()
    createFocus()
    renameID()
    busy()
    deleteArmedID()
    const bind = (name: string, title: string) => ({
      bind: name,
      title,
      run: () => handleKeyAction(name),
    })
    const commands: any[] = [
      bind("escape", "Back or close"),
      bind("tab", "Next field"),
      bind("shift+tab", "Previous field"),
      bind("ctrl+n", "New session"),
      bind("ctrl+r", "Rename new session"),
      bind("ctrl+d", "Delete new session"),
      bind("ctrl+enter", "Send message"),
      bind("return", "Act"),
      bind("up", "Move up"),
      bind("down", "Move down"),
      bind("home", "First item"),
      bind("end", "Last item"),
      bind("pageup", "Page up"),
      bind("pagedown", "Page down"),
    ]
    return { mode: "modal", priority: 20, commands }
  })

  onMount(() => {
    dialog.set({ size: "xlarge", centered: true })
    void refreshSessions()
    void ensureOriginInfo()
    const initialDir = createDirectory() || originDirectory()
    if (initialDir) void syncModels(initialDir)
    stoppingEvents = context.data.listen(({ details }) => {
      if (disposed) return
      const type = (details as any)?.type
      if (typeof type !== "string" || !isSessionRefreshEvent(type)) return
      if (type === "session.deleted") {
        const id = (details as any)?.data?.sessionID
        if (id === originID) {
          context.ui.toast.show({ title: "Send message", message: "The source session was deleted.", variant: "warning" })
          dialog.clear()
          return
        }
        if (typeof id === "string" && newIDs().has(id)) {
          freshCreated.delete(id)
          setSessions((list) => list.filter((session) => session.id !== id))
          setNewWith((draft) => draft.delete(id))
          setSelectedWith((draft) => draft.delete(id))
          setRowError(id, undefined)
        }
      }
      scheduleRefresh()
    })
    clockTimer = setInterval(() => setNow(Date.now()), 30_000)
  })

  onCleanup(() => {
    disposed = true
    stoppingEvents?.()
    if (deleteTimer !== undefined) clearTimeout(deleteTimer)
    if (refreshTimer !== undefined) clearTimeout(refreshTimer)
    if (clockTimer !== undefined) clearInterval(clockTimer)
    if (scrollTimer !== undefined) clearTimeout(scrollTimer)
    if (directoryScrollTimer !== undefined) clearTimeout(directoryScrollTimer)
    if (modelScrollTimer !== undefined) clearTimeout(modelScrollTimer)
    if (focusTimer !== undefined) clearTimeout(focusTimer)
  })

  function noticeColor(tone: NoticeTone): string {
    if (tone === "error") return errorColor
    if (tone === "warning") return warningColor
    return successColor
  }

  function directoryTag(entry: DirectorySummary): string {
    const tags: string[] = []
    if (entry.directory === originDirectory()) tags.push("current")
    if (entry.directory === createDirectory() && entry.directory !== originDirectory()) tags.push("selected")
    else if (entry.directory === createDirectory()) tags.push("selected")
    return tags.length > 0 ? ` · ${tags.join(" · ")}` : ""
  }

  return (
    <box flexDirection="column" paddingLeft={2} paddingRight={2} gap={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text attributes={TextAttributes.BOLD} fg={textColor}>
          {view() === "main"
            ? "Send message to sessions"
            : view() === "create"
              ? "New session"
              : view() === "directory"
                ? "Choose working directory"
                : "Choose model"}
        </text>
        <text fg={mutedColor}>
          {view() === "main" ? `${selected().size} selected · esc close` : view() === "create" ? "esc back" : "esc back"}
        </text>
      </box>

      <Show when={view() === "main"}>
        <box flexDirection="column" gap={0}>
          <text fg={mutedColor}>Message</text>
          <box width="100%" backgroundColor={formBackground}>
            <textarea
              ref={(value: TextareaRenderable) => setMessageTarget(value)}
              width="100%"
              height={4}
              initialValue={messageText()}
              wrapMode="word"
              onContentChange={() => {
                const input = messageTarget()
                if (input && !input.isDestroyed) setMessageText(input.plainText)
              }}
              placeholder="Write a message for the selected sessions…"
              placeholderColor={mutedColor}
              backgroundColor={formBackground}
              focusedBackgroundColor={focusedBackground}
              textColor={theme.text?.formfield?.base ?? textColor}
              focusedTextColor={theme.text?.formfield?.focused ?? textColor}
              cursorColor={textColor}
            />
          </box>
        </box>

        <box flexDirection="row" gap={1} alignItems="center">
          <text fg={mutedColor}>Sessions</text>
          <input
            ref={(value: InputRenderable) => setFilterTarget(value)}
            flexGrow={1}
            value={filter()}
            onInput={(value) => {
              disarmDelete()
              setFilter(value)
            }}
            placeholder="Filter by title, directory, or session ID…"
            placeholderColor={mutedColor}
            backgroundColor={formBackground}
            focusedBackgroundColor={focusedBackground}
            textColor={theme.text?.formfield?.base ?? textColor}
            focusedTextColor={theme.text?.formfield?.focused ?? textColor}
            cursorColor={textColor}
          />
        </box>

        <scrollbox ref={(value: ScrollBoxRenderable) => setSessionScrollTarget(value)} maxHeight={11}>
          <Show
            when={!loadingSessions() || sessions().length > 0}
            fallback={<text fg={mutedColor}>Loading sessions…</text>}
          >
            <Show
              when={visibleSessions().length > 0}
              fallback={
                <box flexDirection="column" paddingLeft={1} gap={0}>
                  <Show when={!filter().trim()} fallback={<text fg={mutedColor}>No sessions match "{filter().trim()}".</text>}>
                    <text fg={mutedColor}>No other sessions yet. Press ctrl+n to create one.</text>
                  </Show>
                  <Show when={newIDs().size > 0}>
                    <text fg={warningColor}>New sessions hidden by this filter remain selected when it is cleared.</text>
                  </Show>
                </box>
              }
            >
              <Show when={pinnedSessions().length > 0}>
                <text attributes={TextAttributes.BOLD} fg={warningColor}>── NEW ──</text>
                <For each={pinnedSessions()}>
                  {(session) => renderSessionRow(session)}
                </For>
              </Show>
              <Show when={otherSessions().length > 0}>
                <Show when={pinnedSessions().length > 0}>
                  <text fg={mutedColor}>{" "}</text>
                </Show>
                <text attributes={TextAttributes.BOLD} fg={mutedColor}>── Other sessions · updated newest first ──</text>
                <For each={otherSessions()}>
                  {(session) => renderSessionRow(session)}
                </For>
              </Show>
            </Show>
          </Show>
        </scrollbox>
      </Show>

      <Show when={view() === "create"}>
        <box flexDirection="column" gap={0}>
          <box flexDirection="row" gap={1} paddingLeft={1} paddingRight={1} backgroundColor={createFocus() === "title" ? focusedBackground : formBackground}>
            <text fg={createFocus() === "title" ? textColor : mutedColor}>Title</text>
            <input
              ref={(value: InputRenderable) => setTitleTarget(value)}
              flexGrow={1}
              value={createTitle()}
              onInput={(value) => {
                setCreateTitle(value)
                if (notice()?.tone === "error") clearNotice()
              }}
              placeholder="Required session title"
              placeholderColor={mutedColor}
              backgroundColor={createFocus() === "title" ? focusedBackground : formBackground}
              focusedBackgroundColor={focusedBackground}
              textColor={theme.text?.formfield?.base ?? textColor}
              focusedTextColor={theme.text?.formfield?.focused ?? textColor}
              cursorColor={textColor}
            />
          </box>
          <box flexDirection="row" gap={1} paddingLeft={1} paddingRight={1} backgroundColor={createFocus() === "directory" ? focusedBackground : formBackground}>
            <text fg={createFocus() === "directory" ? textColor : mutedColor}>Directory</text>
            <text flexGrow={1} fg={textColor}>{formatDirectory(createDirectory(), HOME) || "Select a directory"}</text>
            <text fg={mutedColor}>enter to change</text>
          </box>
          <box flexDirection="row" gap={1} paddingLeft={1} paddingRight={1} backgroundColor={createFocus() === "model" ? focusedBackground : formBackground}>
            <text fg={createFocus() === "model" ? textColor : mutedColor}>Model</text>
            <text flexGrow={1} fg={textColor}>{modelDisplay(createModel())}</text>
            <text fg={mutedColor}>enter to change</text>
          </box>
          <Show when={modelsLoading()}>
            <text fg={warningColor}>Syncing models for this directory…</text>
          </Show>
          <Show when={modelError()}>
            <text fg={errorColor}>{modelError()}</text>
          </Show>
        </box>
      </Show>

      <Show when={view() === "directory"}>
        <box flexDirection="column" gap={0}>
          <input
            ref={(value: InputRenderable) => setDirectorySearchTarget(value)}
            width="100%"
            value={directoryQuery()}
            onInput={(value) => {
              setDirectoryQuery(value)
              setDirectoryHighlighted(undefined)
            }}
            placeholder="Search all directories and session titles…"
            placeholderColor={mutedColor}
            backgroundColor={focusedBackground}
            focusedBackgroundColor={focusedBackground}
            textColor={theme.text?.formfield?.focused ?? textColor}
            focusedTextColor={theme.text?.formfield?.focused ?? textColor}
            cursorColor={textColor}
          />
          <text fg={mutedColor}>
            {directoryQuery().trim()
              ? `${directoryResults().length} of ${directoryCatalog().length} directories · searching all sessions`
              : `Recent directories · ${directoryCatalog().length} total · type to search all`}
          </text>
          <scrollbox ref={(value: ScrollBoxRenderable) => setDirectoryScrollTarget(value)} maxHeight={10}>
            <Show when={directoryResults().length > 0} fallback={<text fg={mutedColor}>No directories match "{directoryQuery().trim()}".</text>}>
              <For each={directoryResults()}>
                {(entry) => (
                  <box
                    id={directoryROWID(entry.directory)}
                    flexDirection="column"
                    paddingLeft={1}
                    paddingRight={1}
                    backgroundColor={directoryHighlighted() === entry.directory ? highlightBackground : undefined}
                  >
                    <text fg={textColor} wrapMode="none" truncate>
                      {`${directoryHighlighted() === entry.directory ? "●" : "○"} ${formatDirectory(entry.directory, HOME)}${directoryTag(entry)}`}
                    </text>
                    <text fg={mutedColor} wrapMode="none" truncate>
                      {`  ${entry.sessionCount} ${entry.sessionCount === 1 ? "session" : "sessions"} · latest: ${singleLine(entry.latestTitle) || "no sessions yet"} · ${formatRelative(entry.latestUpdatedAt, now())}`}
                    </text>
                  </box>
                )}
              </For>
            </Show>
          </scrollbox>
        </box>
      </Show>

      <Show when={view() === "model"}>
        <box flexDirection="column" gap={0}>
          <input
            ref={(value: InputRenderable) => setModelSearchTarget(value)}
            width="100%"
            value={modelQuery()}
            onInput={(value) => {
              setModelQuery(value)
              setModelHighlighted(undefined)
            }}
            placeholder="Search models or providers…"
            placeholderColor={mutedColor}
            backgroundColor={focusedBackground}
            focusedBackgroundColor={focusedBackground}
            textColor={theme.text?.formfield?.focused ?? textColor}
            focusedTextColor={theme.text?.formfield?.focused ?? textColor}
            cursorColor={textColor}
          />
          <text fg={mutedColor}>
            {modelsLoading()
              ? "Loading models…"
              : `${modelResults().length} of ${modelOptions().length} available models${createDirectory() ? ` for ${formatDirectory(createDirectory(), HOME)}` : ""}`}
          </text>
          <Show when={modelError()}>
            <text fg={errorColor}>{modelError()}</text>
          </Show>
          <scrollbox ref={(value: ScrollBoxRenderable) => setModelScrollTarget(value)} maxHeight={11}>
            <Show
              when={modelResults().length > 0}
              fallback={<text fg={mutedColor}>{modelsLoading() ? "Syncing models for this directory…" : 'No models match this search.'}</text>}
            >
              <For each={modelResults()}>
                {(option) => {
                  const isSelected = () => {
                    const current = createModel()
                    return current !== undefined && modelKey(current.providerID, current.modelID) === option.key
                  }
                  return (
                    <box
                      id={modelROWID(option.key)}
                      flexDirection="row"
                      justifyContent="space-between"
                      gap={2}
                      paddingLeft={1}
                      paddingRight={1}
                      backgroundColor={modelHighlighted() === option.key ? highlightBackground : undefined}
                    >
                      <text fg={textColor} wrapMode="none" truncate>
                        {`${isSelected() ? "●" : "○"} ${option.name}${isSelected() ? " · selected" : ""}`}
                      </text>
                      <text fg={mutedColor} wrapMode="none" truncate>
                        {`${option.providerName}${option.free ? " · Free" : ""}`}
                      </text>
                    </box>
                  )
                }}
              </For>
            </Show>
          </scrollbox>
        </box>
      </Show>

      <Show when={notice()}>
        {(current) => (
          <text fg={noticeColor(current().tone)} wrapMode="word">
            {current().text}
          </text>
        )}
      </Show>
      <Show when={busy() === "" && loadError() && view() === "main" && sessions().length === 0 && !notice()}>
        <text fg={errorColor}>{loadError()}</text>
      </Show>

      <text fg={mutedColor} wrapMode="word">{footerHint()}</text>
    </box>
  )

  function renderSessionRow(session: DirectorySession) {
    const isHighlighted = () => highlightedID() === session.id
    const isChecked = () => selected().has(session.id)
    const isNew = () => newIDs().has(session.id)
    const isRenaming = () => renameID() === session.id
    const armed = () => deleteArmedID() === session.id
    const error = () => rowErrors().get(session.id)
    const title = () => titleOf(session)
    const meta = () => {
      const parts = [formatRelative(session.updatedAt, now())]
      const directory = session.directory ? formatDirectory(session.directory, HOME) : ""
      if (directory) parts.push(directory)
      return parts.join(" · ")
    }
    return (
      <box flexDirection="column">
        <box
          id={rowID(session.id)}
          flexDirection="row"
          gap={1}
          paddingLeft={1}
          paddingRight={1}
          backgroundColor={isHighlighted() ? highlightBackground : undefined}
        >
          <text fg={isChecked() ? successColor : mutedColor} flexShrink={0}>{isChecked() ? "[x]" : "[ ]"}</text>
          <text fg={session.status === "running" ? successColor : mutedColor} flexShrink={0}>{session.status === "running" ? "●" : "○"}</text>
          <Show
            when={isRenaming()}
            fallback={
              <text fg={armed() ? errorColor : error() ? errorColor : isHighlighted() ? textColor : textColor} wrapMode="none" truncate flexGrow={1}>
                {title()}
              </text>
            }
          >
            <input
              ref={(value: InputRenderable) => {
                setRenameTarget(value)
                // The footer advertises the rename editor as soon as it mounts. Focus in the same
                // commit so keys typed right after Ctrl+R cannot land on the list during load.
                if (value && renameID() === session.id && !value.isDestroyed) {
                  try {
                    value.focus()
                  } catch {}
                }
              }}
              flexGrow={1}
              value={renameValue()}
              onInput={(value) => {
                setRenameValue(value)
                if (notice()?.tone === "error") clearNotice()
              }}
              placeholder="Required session title"
              placeholderColor={mutedColor}
              backgroundColor={focusedBackground}
              focusedBackgroundColor={focusedBackground}
              textColor={theme.text?.formfield?.focused ?? textColor}
              focusedTextColor={theme.text?.formfield?.focused ?? textColor}
              cursorColor={textColor}
              onSubmit={() => void saveRename()}
            />
          </Show>
          <Show when={isNew()}>
            <text fg={warningColor} flexShrink={0}>new</text>
          </Show>
          <Show when={armed()}>
            <text fg={errorColor} flexShrink={0}>ctrl+d again to delete</text>
          </Show>
          <Show when={!isRenaming()}>
            <text fg={mutedColor} flexShrink={0}>{meta()}</text>
          </Show>
        </box>
        <Show when={error()}>
          <text fg={errorColor} wrapMode="none" truncate>{`  ! ${error()}`}</text>
        </Show>
      </box>
    )
  }
}
