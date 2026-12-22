# opencode-plugin-cmux-notify

在 OpenCode 的一轮任务真正完成、失败、被中断，或 Agent 向用户提问时，向对应的 cmux Workspace 推送通知。

通知会发送到显示该 Session 的 TUI 所在的 cmux Workspace 和 Surface，因此多个 Workspace、多个 Pane 可以共用同一个
OpenCode server，而通知不会串台。

## 为什么不用 cmux 自带的 OpenCode 集成？

cmux 自带的 OpenCode 集成在 OpenCode 进入 idle 状态时就报告完成。这个状态可能在后台 Shell、图片任务或子代理仍在运行时出现。
本插件会等待被监视的后台任务结束后再报告成功：

- 实验性的 `experimental.idle` 会话钩子用于记录 OpenCode 报告的后台任务；
- `session.execution.succeeded` 确认整个执行真正结束后才发送成功通知；官方 queue 和 Delayed Queue 的后续消息会让执行继续，因此不会提前报告完成；
- `session.inbox.enqueued` / `session.inbox.delivered` / `session.inbox.cancelled` 跟踪待处理输入，有排队输入时不发成功通知；
- 失败和中断使用 `session.execution.failed` / `session.execution.interrupted`，因为 OpenCode 在这两种情况下不会执行 idle 钩子；
- Agent 提问使用 `form.created`（仅 `metadata.kind === "question"` 的表单），在回合等待回答时立即通知。

## 使用

```jsonc
// opencode.jsonc —— 服务端：后台/idle 跟踪并调用 cmux notify
{
  "plugins": [{ "package": "@max10240/opencode-plugin-cmux-notify" }]
}
```

```jsonc
// cli.json —— TUI 端：注册当前 TUI 所在 pane 的 cmux 目标
{
  "plugins": [{ "package": "@max10240/opencode-plugin-cmux-notify" }]
}
```

要精确推送到 TUI 的 pane，两边都需要加载。只有 TUI 进程拥有正确的 `CMUX_WORKSPACE_ID` / `CMUX_SURFACE_ID`；
server 进程属于 service。通过 Unicorn 使用时，在服务端和 TUI 端都启用 `features.cmuxNotify`。不在 cmux 中运行时，
没有 TUI 注册目标，server 才会回退到 `cmux current` 或自己的环境。

## 发送内容

| 一轮的结果 | 触发事件 | 正文 |
| --- | --- | --- |
| 成功 | 后台任务清空且无待处理输入后的 `session.execution.succeeded` | `Task completed` |
| 失败 | `session.execution.failed` | `Execution failed: <错误信息>` |
| 中断 | `session.execution.interrupted` | `Interrupted (<原因>)` |
| Agent 提问 | `form.created`（`metadata.kind === "question"`） | `Waiting for your answer` |

标题默认是 `OpenCode`。副标题是会话标题；没有标题时使用工作目录名。默认发送到 TUI 的 surface，因此会显示在对应的
cmux tab/pane；设置 `target: "workspace"` 可以改为 Workspace 级通知。

通知成功发出后，服务端会检查目标 workspace 当前是否在任一 cmux 窗口中被选中展示（`cmux list-windows --json`）。如果正在展示——即使 macOS 焦点在其它 App 或同 workspace 的其它 pane——通知仍正常显示，但不会安排自动跳转。只有后台 workspace 才由服务端向 TUI 发送 `notified` RPC 事件；该 TUI 记住最新一条通知的 Session，并在下次获得焦点时自动切到对应 tab（禁用 tab 时回退到 Session 路由）。查询失败或无法确定时保守处理，不安排跳转。设 `jumpOnNotify: false` 可关闭。

OpenCode 官方 queue 或 Delayed Queue 自动续跑的消息不会在中间回合发送完成通知：只有最后一条排队消息也结束后才发送一次 `Task completed`。暂停的 Delayed Queue 不会自动续跑，因此仍会正常报告完成。每个提问表单只通知一次。回答或关闭提问不会撤回已发送的通知，本轮最终完成时仍会单独发送完成通知。子代理创建的子会话从不发送通知（包括它们自己的提问）；只有父会话在它们全部结束后才发送。

## 静默会话

会话 metadata 中 `cmuxNotify` 为 `"muted"` 时，该会话在成功、失败或中断时都从不发送通知。这是给不需要用户关注的后台会话的约定（例如 brain-body 插件创建的 Body 会话），可在创建会话时通过 metadata 设置。


## 选项

```jsonc
{
  "cmuxNotify": {
    "enabled": true,
    "notifyOnSuccess": true,
    "notifyOnFailure": true,
    "notifyOnInterrupt": true,
    "notifyOnQuestion": true,
    "jumpOnNotify": true,
    "interruptReasons": ["user", "superseded", "inactivity"],
    "waitForBackground": true,
    "waitKinds": ["shell", "subagent", "image", "video", "codemode"],
    "waitDescendants": true,
    "recheckMs": 5000,
    "title": "OpenCode",
    "target": "surface",
    "desktop": true,
    "includeError": true,
    "includeSessionTitle": true,
    "binary": "cmux",
    "timeoutMs": 5000
  },
  "features": { "cmuxNotify": false }
}
```

- `target`：`surface`（默认）挂到 TUI 的 surface/pane；`workspace` 改为只发送 Workspace 级通知。
- `notifyOnQuestion`：设为 `false` 时，Agent 提问不通知；其它通知不受影响。
- `jumpOnNotify`：默认 `true`。只有通知发出时目标 workspace 是后台 workspace（未在任何 cmux 窗口中被选中展示），才会在下次切到该 Workspace/获得焦点时自动跳到最新一条通知对应的 Session tab，覆盖任务完成、失败、中断和 Agent 提问。已在展示的 Workspace（包括切到其它 App 或焦点在同 workspace 其它 pane 时）不会安排跳转；离开期间多条后台通知以最新一条为准。设为 `false` 可关闭自动跳转；服务端和 TUI 入口都会读取该选项。
- `interruptReasons`：默认不包含 `shutdown`，因为重启会继续这一轮。需要时加入 `shutdown`。
- `waitForBackground`：设为 `false` 时不再等待被监视的后台任务；成功通知仍要等执行真正结束且没有待处理的排队输入。
- `waitKinds`：会延迟成功通知的后台任务类型。
- `waitDescendants`：同时等待子会话拥有的后台任务。
- `includeError`：失败通知是否包含错误文本。
- `binary` / `timeoutMs`：cmux CLI 路径，以及单次 `cmux notify` 的超时时间。

`features.cmuxNotify: false` 可以关闭插件（包括通过 Unicorn 加载时）。

## Workspace 归属解析

每条通知按以下顺序确定目标：

1. TUI 注册的目标（TUI 自己的 `CMUX_WORKSPACE_ID` / `CMUX_SURFACE_ID`）；
2. 同项目其它 Session 的 cmux tab：当前正在显示该 Session 的 TUI 优先于只是访问过它的 TUI，其次优先同 worktree，
   最后取最近登记；
3. 从 `cmux current --json` 读取该 Session 的位置（`agents[].session_id` -> `projections[].workspace_id` /
   `panel_id`）；
4. OpenCode 服务进程的 `CMUX_WORKSPACE_ID` / `CMUX_SURFACE_ID` 环境。

TUI 入口在每个 TUI 进程内运行，登记该进程展示过的所有 Session：启动时的那个、之后切换到的每一个，以及 server
重连或 server 插件重载后的重新登记。切换 Session 不会清除上一个目标，因此后台 tab 完成的任务仍然通知到这个 pane，
而不是回退到 service。Session tab 在项目内跨 TUI 共享，因此登记跟随每个 TUI 自己的路由，而不是 tab 列表。当前正在
显示某个 Session 的 TUI 优先于只是访问过它的 TUI。Session 被删除、移出目录或 TUI 关闭时清除对应目标。它只注册，
不发通知，server 统一发送，因此不会重复。目标会一直保留，直到 TUI 清除、Session 被删除或移出目录，或 TUI 进程
退出。登记失败会退避重试，没有定时刷新。清除注册后回退到 `cmux current`，再回退到 server 环境；headless 运行直接
使用这些兜底。

没有 cmux 环境且没有显式配置时，server 插件不安装 hook、不订阅事件，只注册 RPC；首次收到 TUI 注册后才激活。

默认 `binary: "cmux"` 在服务 PATH 中没有桌面版 `bin` 时，也会回退到 `CMUX_BUNDLED_CLI_PATH`。

## 避免重复通知

cmux 自带的 OpenCode 钩子仍可能发送它自己的完成通知。若希望只保留本插件，可以在 `~/.config/cmux/cmux.json` 中关闭 cmux 的代理完成通知：

```jsonc
{
  "notifications": {
    "agentTurnComplete": "never"
  }
}
```

该设置对 cmux 全局生效。若只想静音 OpenCode 的完成通知，可以配置 cmux 通知钩子，检查
`CMUX_NOTIFICATION_AGENT_KIND=opencode` 和 `CMUX_NOTIFICATION_AGENT_CATEGORY=turn-complete`。插件不会自动修改 cmux 配置。

## 说明

- 使用实验性的 `experimental.idle` 会话钩子。运行环境不提供该钩子时，插件会自动禁用。
- 插件不会一直占用 idle 钩子；它先返回，再通过 `experimental.job.updated` 重新检查。
- 永不结束的后台任务会让成功通知一直等待。可以调整 `waitKinds`，或设置 `waitForBackground: false`。
- 通知是尽力而为。`cmux notify` 失败时每分钟最多记录一次日志，不会让会话失败。
- 服务重启会丢弃内存中尚未发送的通知；已经发送过的通知不会重放。
