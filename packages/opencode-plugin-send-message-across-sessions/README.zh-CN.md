# @max10240/opencode-plugin-send-message-across-sessions

[English](README.md) | **简体中文**

**让你的 OpenCode session 互相说话。**

真实工作很少能塞进一个目录。你可能一个 session 做前端、一个做后端，或者给不同功能各开一个 worktree。每个 session 都有自己的
上下文，于是你成了传话人：从这边复制发现，贴到那边，反复来回。

这个插件给 Agent 两个和别的 session 通信的工具。它可以列出在线的 session，并按合适的时机发送消息，让并行的工作自己保持同步。

## 什么时候需要它

- 前端和后端 session 需要对齐 API 契约。
- 两个 worktree 在改相关代码，需要共享发现。
- 一个调研 session 发现了另一个实现 session 需要的信息。
- 你想把任务交接给另一个项目，又不想复制一大段总结。
- 你同时跑多个 Agent，希望它们能互相提问。

## 它能给你什么

- **发现 session。** Agent 能看到其他在线 session 的标题、工作目录和状态。
- **像用户一样发消息。** 目标 session 收到一条普通消息，带发送方标记，并在自己的上下文里回应。
- **投递时机可控。** 忙着的 session 可以在下一次工具调用后被打断，也可以等当前回合结束。
- **不用再复制粘贴。** 发现、约束和交接直接在 session 之间流动。
- **几乎不用配置。** 加载插件即可。

## 快速开始

在 server 配置中加载：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@max10240/opencode-plugin-send-message-across-sessions"]
}
```

使用 Unicorn 时默认开启：

```jsonc
{
  "plugins": [{
    "package": "@max10240/opencode-plugin-unicorn",
    "options": { "features": { "sendMessageAcrossSessions": true } }
  }]
}
```

### 工具可见性

本插件启用期间会移除功能重叠的官方跨会话工具 `opencode_session_create` 和
`opencode_session_prompt`，让 Agent 使用本插件提供的替代工具。其他官方 `opencode.session.*` 工具（search、read、rename、move、interrupt）保持可用。

```jsonc
// 独立使用
{ "plugins": [{ "package": "@max10240/opencode-plugin-send-message-across-sessions", "options": {
  "disableOfficialCrossSessionTools": false,
  "disabledTools": ["another_tool_id"]
} }] }

// 使用 Unicorn
{ "plugins": [{ "package": "@max10240/opencode-plugin-unicorn", "options": {
  "features": { "sendMessageAcrossSessions": true },
  "sendMessageAcrossSessions": {
    "disableOfficialCrossSessionTools": false,
    "disabledTools": ["another_tool_id"]
  }
} }] }
```

`disableOfficialCrossSessionTools` 默认为 `true`。`disabledTools` 可追加要关闭的内置、其他插件或 MCP 工具的最终工具 ID；点号会规范化为下划线，不存在的 ID 会忽略，本插件自己的两个工具永远不会被移除。本插件加载之后才由其他插件注册的同名工具不受这次 transform 的顺序约束。

## 使用

直接用自然语言告诉 Agent：

> 问一下后端 session，`/users` 接口的响应结构会是什么样，然后把我们的 client 类型改好。

Agent 会用 `list_online_sessions` 找到目标，再用 `send_message_across_sessions` 发送。如果它不知道你指哪个 session，会先把
列表返回给你选择。当已绑定的 Brain-body Body 调用发送工具时，发送者标记使用其 Brain 的 session ID，因此回复会路由到 Brain；普通 session 仍使用自己的 ID。

`list_online_sessions` 每页最多返回 20 个根 peer session，不包含子 agent 会话；列表更大时传 `offset` 翻页，结果 metadata 包含 `total` 和下一页 offset。列表由事件维护的内存目录提供，工具执行期间不会查询会话数据库。

### TUI 目标会话选择器

在会话里按 `Ctrl+Shift+S` 或输入 `/send-msg-across-to-session` 打开目标会话选择器。TUI 入口属于本插件；接入 Unicorn 时与 `features.sendMessageAcrossSessions` 同开关。选择器本身不编辑或发送消息，只把目标 ID 插入当前 Agent 输入框，由你继续补充请求内容。

- 可按标题、目录或会话 ID 筛选跨目录根会话；每次筛选词变化都会选中并滚动到当前第一条可见结果。`↑/↓` 移动高亮；鼠标点击某一行只把高亮移到该行，不会直接勾选/反选；`Enter` 勾选/反选高亮目标；已被筛选项隐藏的已选 ID 仍保留选中。
- `Ctrl+Enter` 关闭选择器，并在当前输入框光标处插入 `Target Session ID(s): <id1>, <id2>\n---\n`，保留已有草稿，插入后光标位于最后的换行之后。至少选择一个会话；ID 按列表显示顺序输出：NEW 区优先，其后按最后更新时间倒序。在提交当前输入框之前不会发送任何消息。
- `Ctrl+N` 新建真实会话：标题必填；工作目录和模型是可搜索单选，默认当前目录与当前模型。目录优先展示最近 10 个不同目录，输入时搜索全部历史目录路径和会话标题；模型列表、排序与模糊搜索对齐官方 `/models`。
- 本次创建的新会话置顶在 `NEW` 区、标记 `new` 并自动勾选。`Ctrl+R` 行内重命名高亮的 NEW 会话，`Ctrl+D` 连续两次确认后真实删除。NEW 状态、改名和删除权仅保留到本次选择器关闭。
- 所有视图都在同一个弹层内切换：`Tab` 在新建表单中移动焦点，`Enter` 确认或勾选，`Esc` 逐级返回。不绑定可打印字符快捷键。
- `keybind` 默认为 `"ctrl+shift+s"`，可在独立插件顶层选项或 Unicorn 的 `sendMessageAcrossSessions` 选项里修改；设为 `false` 可关闭快捷键，仅保留斜杠命令和命令面板入口。

### 投递方式

| 模式 | 行为 | 适合 |
| --- | --- | --- |
| `steer`（默认） | 立即送达 | 需要及时协调 |
| `queue` | 等到对方完全空闲；可能很慢，送达时消息可能已过时 | 不要求时效性的消息 |

每次发送都要传 `need_reply`。需要对方回复时设为 `true`，消息末尾会带上回复请求，并说明应使用的工具和参数。

## 注意事项

- **两个 session 必须在同一个 OpenCode server。** 插件只能看到它所在 server 上的 session。
- **“在线”指 server 还知道这个 session。** 关闭 TUI/client 不会删除 session，所以它仍可能出现；删除 session 才会移除。
  如果删除发生在插件没运行时，storage 里可能留下旧条目，直到被清理或该 session 再次出现。
- **列表以 server 为准。** 直接读取 `session.list`，所以插件启动前已存在的 session 也会出现；归档 session 会被排除。
  running 状态来自 session 的 busy/idle 时间。
- **短期 storage 缓存会自动清理。** 读取权威列表时会删除失效的 `online-sessions/` 记录，已删除的 session 不会长期残留。
- **这是给对等 session 用的，不是给主 Agent 和子 Agent 用的。** `list_online_sessions` 只列出根会话；父子任务请用 OpenCode 内置的 subagent。
- **目标收到的是普通用户消息。** 没有隐藏通道；这条消息会成为对方对话的一部分。
- **无需配置即可使用。** 选择器快捷键与工具策略均有默认值；只有需要时才调整可选的 `keybind` 和 `disabledTools`。
