# opencode-plugin-recall

恢复被压缩摘要掉的会话上下文。插件只读 OpenCode 的 SQLite transcript，维护 Session Instruction
`recall.messages`，并用稳定 ID 引用 Agent 回复，而不是把工具列表复制进 prompt。所有内容仅本地处理。

## 注入策略

- 只注入**最新一次 completed compaction 的保留尾部之前**的回合（`metadata.keepID` 之前）。
- **用户消息保留原文**；Agent 回复只显示 `AGENT: A<user-seq>` 引用。
- Agent 明细：`read_agent_reply_for_recall_message_only({ ids: ["A12"] })`。

  用户原文：`read_user_message_for_recall_message_only({ ids: ["U12"] })`。

  图片：`recover_image_for_recall_message_only({ ids: ["U12.0"] })`。
- 注入由**体积**驱动，不再固定 50 回合：`maxChars` 默认 50,000，`maxInjectTurns` 默认 500 作为安全上限，
  `maxUserChars` 默认 16,000。能放下的情况下超过 100 个用户回合也会注入。
- `recall.messages` 只在新一次 completed compaction 后的第一个 primary 请求写入；同一回合后续步骤只补同一份
  文本。普通对话、后台预压缩、title/generate 不写。revert 删除压缩点时清空；entry 未变化时不会重复写。
- `strategy: "important"` 只注入被 Important memories 收录的回合；默认 `"recent"` 注入最新摘要回合。
- 本插件与 `opencode-plugin-memories` 独立；两者共享同一套 `U`/`A` ID 和显式工具名，可单独启停。

## ID 与生命周期

`U<seq>` / `A<seq>` 直接使用 `session_message.seq`：

- 多次压缩后，仍存在的行 ID 不变；
- revert 删除行，删除的 ID 查询返回 `null`；
- fork 复制行时保留 seq，子会话复制回合的 ID 不变；子会话不继承父会话的 recall instruction，首次 primary
  请求会按子会话 DB 重建；
- 删除会话会清理 instruction、status 和临时图片；revert 和 fork 也会清理该会话的缓存图片文件。

明细工具按单个回合做有界查询（`session_message(session_id, seq)`、`session_part(message_id, ordinal)`），
不会读取整份 transcript。设计说明见
[`docs/agent-reply-references.md`](../../docs/agent-reply-references.md)。

## 工具与命令

- `read_agent_reply_for_recall_message_only({ ids })`：读取当前会话 recall message 或分页结果中
  `A<seq>` 对应的 Agent 文本和工具调用摘要，不返回原始工具输出。
- `read_user_message_for_recall_message_only({ ids })`：读取 recall message 或分页结果中 `U<seq>`
  的完整用户原文和图片 ID。
- `recover_image_for_recall_message_only({ ids })`：把 `Image-U<seq>.<index>` 图片写到临时文件。
- `recall_last_messages({ offset, limit })`：分页读取更早的摘要回合；默认暴露，可用 `exposeRecallTool: false` 关闭。
- `/recall status`：查看最近注入时间、回合数、字符/token 估算和图片引用数。

## 配置

```jsonc
{
  "plugins": [{
    "package": "@max10240/opencode-plugin-recall",
    "options": {
      "agentMode": "reference",   // "reference" | "digest" | "full"
      "maxInjectTurns": 500,
      "maxChars": 50000,
      "maxUserChars": 16000,
      "strategy": "recent",
      "exposeRecallTool": true
    }
  }]
}
```

`injectLimit` 仍接受旧配置，但不再限制注入；请使用 `maxInjectTurns` 和 `maxChars`。

旧版本写下的 instruction（完整 Agent 文本/旧图片工具名）会在升级后的第一个 primary 请求迁移一次，status 中记录新格式版本。
