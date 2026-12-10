# opencode-plugin-cmux-notify

在 OpenCode 的一轮任务真正完成、失败或被中断时，向对应的 cmux Workspace 推送通知。

通知会发送到启动该 OpenCode 服务的 cmux Workspace，因此可以同时运行多个 Workspace，互不串台。

## 为什么不用 cmux 自带的 OpenCode 集成？

cmux 自带的 OpenCode 集成在 OpenCode 进入 idle 状态时就报告完成。这个状态可能在后台 Shell、图片任务或子代理仍在运行时出现。
本插件会等待被监视的后台任务结束后再报告成功：

- 成功使用实验性的 `experimental.idle` 会话钩子，并读取它提供的后台任务列表；
- 失败和中断使用 `session.execution.failed` / `session.execution.interrupted`，因为 OpenCode 在这两种情况下不会执行 idle 钩子。

## 使用

```jsonc
// opencode.jsonc —— 服务端功能
{
  "plugins": [
    {
      "package": "@max10240/opencode-plugin-cmux-notify",
      "options": {
        "workspace": "4A09C9B6-72C9-40FF-9A67-13DF849437A3"
      }
    }
  ]
}
```

在 cmux 终端里运行时可以省略 `workspace` 和 `surface`：插件会从 OpenCode 服务进程读取 `CMUX_WORKSPACE_ID`，并在
`target: "surface"` 时读取 `CMUX_SURFACE_ID`。不在 cmux 中运行时插件不做任何事。

## 发送内容

| 一轮的结果 | 触发事件 | 正文 |
| --- | --- | --- |
| 成功 | 后台任务清空后的 idle 钩子 | `Task completed` |
| 失败 | `session.execution.failed` | `Execution failed: <错误信息>` |
| 中断 | `session.execution.interrupted` | `Interrupted (<原因>)` |

标题默认是 `OpenCode`。副标题是会话标题；没有标题时使用工作目录名。默认发送 Workspace 级通知，因此会显示在 cmux
左侧的 Workspace 行，而不是某一个标签页。

子代理创建的子会话默认不发送通知。

## 选项

```jsonc
{
  "cmuxNotify": {
    "enabled": true,
    "notifyOnSuccess": true,
    "notifyOnFailure": true,
    "notifyOnInterrupt": true,
    "interruptReasons": ["user", "superseded", "inactivity"],
    "waitForBackground": true,
    "waitKinds": ["shell", "subagent", "image", "video", "codemode"],
    "waitDescendants": true,
    "recheckMs": 5000,
    "title": "OpenCode",
    "target": "workspace",
    "desktop": true,
    "notifySubagents": false,
    "includeError": true,
    "includeSessionTitle": true,
    "workspace": "4A09C9B6-72C9-40FF-9A67-13DF849437A3",
    "surface": "DCDA6E5E-18DA-4984-A8A5-B8EEDC4FD247",
    "binary": "cmux",
    "timeoutMs": 5000
  },
  "features": { "cmuxNotify": false }
}
```

- `workspace` / `surface`：显式指定 cmux 目标，优先级最高。省略时先通过 `cmux current --json` 解析每个 Session
  的真实位置，再退回 OpenCode 服务进程的 `CMUX_*` 环境。
- `target`：`workspace`（默认）发送 Workspace 级通知；`surface` 同时挂到面板上。
- `interruptReasons`：默认不包含 `shutdown`，因为重启会继续这一轮。需要时加入 `shutdown`。
- `waitForBackground`：设为 `false` 时，idle 边界立即发送成功通知，不等待后台任务。
- `waitKinds`：会延迟成功通知的后台任务类型。
- `waitDescendants`：同时等待子会话拥有的后台任务。
- `notifySubagents`：也为子会话本身发送通知。默认关闭，避免每个子代理都发一条。
- `includeError`：失败通知是否包含错误文本。
- `binary` / `timeoutMs`：cmux CLI 路径，以及单次 `cmux notify` 的超时时间。

`features.cmuxNotify: false` 可以关闭插件（包括通过 Unicorn 加载时）。

## Workspace 归属解析

每条通知按以下顺序确定目标：

1. 显式配置的 `workspace` / `surface`；
2. 从 `cmux current --json` 读取该 Session 的真实位置（`agents[].session_id` -> `projections[].workspace_id` /
   `panel_id`）；
3. OpenCode 服务进程的 `CMUX_WORKSPACE_ID` / `CMUX_SURFACE_ID` 环境。

第 2 步保证共享 OpenCode 服务时仍然正确。一个 server 进程服务多个 cmux Workspace，或同一 Workspace 的多个 pane
时，每个 Session 都会按自己的 pane/Workspace 发送，而不是沿用“最先启动 server 的那个环境”。

如果某个 Session 不在 `cmux current` 里（例如 headless 运行），会退回服务环境。此时如果环境没有意义，请显式设置
`workspace`。默认 `binary: "cmux"` 在服务 PATH 中没有桌面版 `bin` 时，也会回退到 `CMUX_BUNDLED_CLI_PATH`。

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
