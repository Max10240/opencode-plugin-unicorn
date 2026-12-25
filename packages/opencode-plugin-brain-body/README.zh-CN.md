# @max10240/opencode-plugin-brain-body

[English](README.md) | **简体中文**

新增一个只负责决策的 `brain` agent：它指挥自己专属的 Body 会话，并审阅 Body 的汇报。

Brain 只保留很小的上下文：它做决定、通过一个工具派发任务，并且只能读取 Body 放进共享审阅目录的文件。
Body 是同一个项目和工作目录下的普通默认 Agent 会话，在第一次派发任务时懒创建，负责所有感知、调研和执行。

## 提供什么

- **Brain agent**：新增 primary 类型的 `brain` agent，System Prompt 被替换为一段精简的决策模板。
- **只有两个工具**：Brain 只看到 `ask_body_to_do` 和 `read_shared_files_for_brain`；其他所有工具、Skill、MCP 和 Code Mode 工具都会从它的请求中隐藏。
- **固定配对**：第一次调用 `ask_body_to_do` 时，在 Brain 所在的项目位置创建一个 Body 会话（插件配置的默认 Agent、默认模型）并持久保存绑定；压缩、重启和后续轮次都保持同一对会话。
- **自包含回信路径**：已绑定的 Body 会得到 `reply_to_brain`，也可以调用 `send_message_across_sessions`，此时对外显示发送者为它的 Brain；跨会话列表和官方跨会话工具仍然隐藏，普通会话的工具保持不变。
- **共享审阅目录**：需要 Brain 审阅的文件放在项目目录下 `.opencode-plugin-brain/<不透明随机键>/`。Brain 只能读取该目录内的相对或绝对路径，拒绝路径穿越和符号链接逃逸。该目录写入仓库的 `.git/info/exclude`，不会修改受版本控制的 `.gitignore`。
- **Brain/Body 提示词和内部汇报不暴露 Session ID**：Brain 和 Body 不会收到对方的 Session ID，内部工具参数只需要消息内容（Brain 读取文件时只需路径）。当 Body 调用 `send_message_across_sessions` 时，标准发送者标记会显示其 Brain 的 Session ID，以便收件方回复路由到 Brain。

## 安装

独立安装（服务端写 `opencode.jsonc`，页脚选模型还需要 TUI 的 `cli.json`）：

```jsonc
// opencode.jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@max10240/opencode-plugin-brain-body"]
}
```

```jsonc
// cli.json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": ["@max10240/opencode-plugin-brain-body"]
}
```

通过 Unicorn 默认启用；可用 `features.brainBody: false` 单独关闭：

```jsonc
{
  "plugins": [{
    "package": "@max10240/opencode-plugin-unicorn",
    "options": { "features": { "brainBody": false } }
  }]
}
```

## 使用方式

在会话中选择 `brain` agent 后正常对话即可。它通过 `ask_body_to_do` 给 Body 派活；Body 的汇报会作为新消息到达并唤醒 Brain，由 Brain 决定下一步或回答用户。Brain 和 Body 可以分别选择模型，插件不写死任何模型或 provider。

## Body Agent

新建 Body 使用插件选项 `defaultAgent`，默认值为 `build`。独立安装时写在插件 options 中；通过 Unicorn 使用时写在 `brainBody` 下（例如 `brainBody: { defaultAgent: "plan" }`）。插件不提供页脚选择器，也不记录 Agent 切换。

## Body 模型

- **确定性默认**：新建 Body 始终显式传入模型——优先用你为该 Brain 保存的选择，其次用最近一次在任意 Brain 选定的 Body 模型及思考等级，最后回退到全局配置的默认模型；不会继承 Brain 会话的模型。
- **无默认时阻断**：两者都没有时，只在第一次需要创建 Body 的派活那一刻阻断创建并把失败发回 Brain；单纯打开或切到 Brain Agent 不触发。用页脚选一个模型后即可恢复。
- **页脚选择器与状态**：页脚只显示对方。Brain 会话显示 `⠋ Body · <模型> (<variant>)` 一类紧凑内容，模型区域是独立左键热区，打开原模型选择面板；未创建时选会在创建时生效，创建后选会立即切换已有 Body，下一次派活即用新模型。选择按 Brain 会话持久保存（重启、压缩不丢），Body 删除重建仍沿用，随 Brain 删除而清理。
- **页脚跳转与窄屏**：Brain 中点击 `Body` 状态区跳到对应 Body，Body 会话只显示 `<状态> Brain` 并可点击回 Brain；同一 TUI 优先复用已有 session tab，tabs 关闭时回退 session 路由。状态符号覆盖错误、权限、待答、重试、运行 spinner、排队、闲置 `○`、未知 `?`、未创建 `–`；未创建只展示不触发创建，普通会话隐藏。窄屏保留角色名和思考等级，仅按终端列宽截断模型名。
- **标题同步**：Body 会话标题跟随 Brain 标题，格式为 `Body For <Brain 标题>`；Brain 标题自动生成或手动修改时同步更新（包括覆盖自定义 Body 标题），空标题或占位标题回退为 `Body For <Brain Session ID>`。插件启动时只迁移旧自动 ID 标题（`Body for <Brain Session ID>` / `Body For <Brain Session ID>`），不会用旧 Brain 标题覆盖自定义 Body 标题。

## Brain 模型记忆

- 提交创建 Brain 会话、切换 Agent 或切换模型时，插件把该 Brain 的模型和 variant 存入插件存储；之后新建 Brain 会话默认使用该 `brain` Agent 模型。
- 显式配置的 `agents.brain.model` 仍然优先，已有会话保留其已保存模型；插件不会改动请求或其他 Agent。
- 记忆缺失、模型被禁用/非聊天/未知或 variant 无效时安全跳过，按 OpenCode 正常回退。
- 同一 OpenCode Server 的多个 location 共享插件存储，各 location 以 1 秒轻量轮询刷新 `brain` 默认并通知已连接 TUI；无需新增配置项。

## 工具

| 工具 | 可见对象 | 作用 |
| --- | --- | --- |
| `ask_body_to_do` | 仅 Brain | 把任务或问题发给绑定的 Body；回复稍后作为新消息到达 |
| `read_shared_files_for_brain` | 仅 Brain | 读取本 Brain 共享审阅目录内的文件 |
| `reply_to_brain` | 仅已绑定的 Body | 向自己的 Brain 汇报结果、发现、问题或审阅文件路径 |

## 行为说明

- Body 使用配置的默认 Agent（默认 `build`）和默认模型，不写自定义 System Prompt；每条任务消息会说明 Brain/Body 关系并附共享目录提示。
- 删除 Brain 会清理绑定和共享审阅目录；删除 Body 会清理绑定和目录，下次任务时懒创建新的 Body。
- fork 出来的 Brain 拥有新的 Session ID，不继承父会话的 Body，第一次派发任务时会创建自己的 Body。
- Body 保留正常的工作工具，并可调用 `send_message_across_sessions`（发送者标识为它的 Brain，收件方回复会回到 Brain）；跨会话列表及官方创建/提示工具仍然隐藏。其会话带有 `cmuxNotify: "muted"` 标记，cmux 的完成/失败通知只会落在 Brain 会话上，且禁用 `question` 工具，需要向用户确认时由它先问 Brain。
- 回合结束看门狗复用 cmux-notify 控制器：只有 Body 的执行真正结束、没有待处理输入且被监视的后台任务已清空后才提醒 Body 汇报，排队后的后续回合不会触发提前提醒。
- Brain 和 Body 需要连接到同一个 OpenCode server 才能互相传递消息。

## 开发

```bash
bun test
bun run typecheck
bun run build
```
