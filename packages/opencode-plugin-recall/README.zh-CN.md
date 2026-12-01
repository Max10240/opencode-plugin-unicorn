# opencode-plugin-recall

恢复被压缩摘要掉的那部分会话上下文。插件只读 OpenCode 的 SQLite 数据库，渲染低 verbosity 摘要，并维护 Session Instruction `recall.messages`。所有内容仅本地处理，不上传。

## 注入策略

- 只注入**最新一次完成的压缩所保留的尾部之前**的回合（`metadata.keepID` 之前）。从保留尾部开始的内容在 agent 上下文中原样存在，因此不会进入 recall、也不会重复。
- 位于保留尾部中的图片只列出 ID，可通过 `recover_image_from_message_by_id` 恢复，不重复其消息文本。
- 压缩没有留下任何摘要前缀时，移除该指令，而不是注入空块或重复内容。
- 注入最近 **50 个被摘要的用户回合**；整块文本上限 **50,000 字符**（`maxChars`）。
- 只有在新一次压缩完成后的第一个 **primary** 请求写入：自动压缩后的继续步骤，或 `/compact` 后的下一次提示。同一回合的后续步骤若拿到的是旧指令快照，会用已持久化文本补回该块。
- 后台预压缩摘要、title/generate 请求和普通对话不会重写它。删除压缩点的 revert 会在下一次 primary 请求清空旧块；写入或状态持久化失败时，下一次 primary 请求重试。
- 不会因为与 Important memories 重复而丢弃任何历史；注入文本会明确说明重复出现的回合是同一批历史事件，不是新工作。
- `strategy: "important"` 是可选模式，只注入已收录到 Important memories 的回合；默认 `"recent"` 注入最新回合，不看是否收录。
- 本插件与 `opencode-plugin-memories` 完全独立：可通过 `enabled: false` 或 `features.recall` / `features.memories` 单独启停。

## 工具与命令

- `recover_image_from_message_by_id({ ids: string[] })`：把 `Image-U<seq>.<index>` 图片写到临时目录，返回 ID 到绝对路径的 JSON 映射。
- `recall_last_messages({ offset, limit })`：默认不暴露给模型；`exposeRecallTool: true` 可开启。
- `/recall status`：查看最近注入时间、回合数、字符/估算 token 数与图片引用数。

## 配置

```jsonc
{
  "plugins": [{
    "package": "@max10240/opencode-plugin-recall",
    "options": { "injectLimit": 50, "strategy": "recent", "exposeRecallTool": false }
  }]
}
```
