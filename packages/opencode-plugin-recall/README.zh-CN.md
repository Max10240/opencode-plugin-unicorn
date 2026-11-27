# opencode-plugin-recall

压缩后恢复最近的会话上下文。插件只读 OpenCode 的 SQLite 数据库，渲染低 verbosity 摘要，并在 `session.compaction.ended` 后写入 Session Instruction `recall.messages`。所有内容仅本地处理，不上传。

## 注入策略

- 默认压缩后注入最近 **50 个用户回合**；整块文本上限 **50,000 字符**（`maxChars`）。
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
