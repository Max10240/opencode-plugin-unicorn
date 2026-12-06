# opencode-plugin-recall

恢复被压缩摘要掉的会话上下文。插件只读 OpenCode 的 SQLite transcript，维护 Session Instruction
`recall.messages`，保留用户原文，用稳定 ID 引用 Agent 回复。所有内容仅本地处理。

## 注入策略

- 只注入**最新一次 completed compaction 的保留尾部之前**的回合（`metadata.keepID` 之前）。
- **用户消息保留原文**；每个回合渲染成用户原文加 `AGENT: A<seq>`。Agent 文案、工具调用、工具名、参数和
  输出都不注入。
- Agent 完整明细：`read_agent_reply_for_recall_message_only({ ids: ["A12"] })`，返回 JSON（Agent 文本和
  原始工具 input/output/status）。用户完整原文：`read_user_message_for_recall_message_only({ ids: ["U12"] })`，
  返回 JSON（完整文本和文件元数据）。图片：`recover_image_for_recall_message_only({ ids: ["U12.0"] })`。
- 注入由**体积**驱动：`maxChars` 默认 64K 字符（65,536）。从最近到更早放**完整回合**；最新回合即使单独超过预算也
  完整保留，更老的回合整条省略。用户原文不截断。
- `recall.messages` 只在新一次 completed compaction 后的第一个 primary 请求写入；同一回合后续步骤只补同一份
  文本。普通对话、后台预压缩、title/generate 不写。revert 删除压缩点时清空；entry 未变化时不会重复写。
- 本插件与 `opencode-plugin-memories` 独立；两者共享同一套 `U`/`A` ID 和显式工具名，可单独启停。

## ID 与生命周期

`U<seq>` / `A<seq>` 直接使用 `session_message.seq`：

- 多次压缩后，仍存在的行 ID 不变；
- revert 删除行，删除的 ID 查询返回 `null`；
- fork 复制行时保留 seq，子会话复制回合的 ID 不变；子会话不继承父会话的 recall instruction，首次 primary
  请求会按子会话 DB 重建；
- 删除会话会清理 instruction、status 和临时图片；revert 和 fork 也会清理该会话的缓存图片文件。

明细工具按单个回合做有界查询（`session_message(session_id, seq)`、`session_part(message_id, ordinal)`），
不会读取整份 transcript。工具返回完整 JSON；如果结果超过 OpenCode 自己的 tool-output 上限，由 OpenCode
保存到文件，插件不额外截断。设计说明见
[`docs/agent-reply-references.md`](../../docs/agent-reply-references.md)。

## 工具

- `read_agent_reply_for_recall_message_only({ ids })`：按 `A<seq>` 读取当前会话的 Agent 回复，返回完整
  JSON：Agent 文本事件和原始工具 input/output/status。
- `read_user_message_for_recall_message_only({ ids })`：按 `U<seq>` 读取当前会话的用户消息，返回完整 JSON
  文本和文件元数据。
- `recover_image_for_recall_message_only({ ids })`：把 `Image-U<seq>.<index>` 图片写到临时文件。

## 面板与 Footer

插件启用时会贡献自己的 Footer 区域：
`recall 11 turns · 1104 chars`，没有注入内容时显示 `recall none`。点击该区域打开面板。

- `/recall` 也可以打开面板。
- 列表只读，展示**当前实际注入**的回合：`U<seq>`、用户原文和日期；不显示 Agent 文案或工具。
- `Ctrl+G` 在列表和保存的 `recall.messages` 完整 instruction 之间切换，包含标题和工具说明；
  instruction 视图上方只显示本插件的回合数和字符数，不包含 `<context>` 外层包装。
- 本插件不渲染 Memories 的 Footer 或面板；只启用一个插件时只显示该插件的 Footer。

## 配置

```jsonc
{
  "plugins": [{
    "package": "@max10240/opencode-plugin-recall",
    "options": {
      "maxChars": 65536
    }
  }]
}
```

旧版本写下的 instruction（旧图片工具名/旧格式）会在升级后的第一个 primary 请求迁移一次，status 中记录新格式版本。
