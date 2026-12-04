# recall 与 Important memories 中的 Agent 回复引用

## 决策

- **使用回合级 ID，而不是 assistant 消息 ID。** 一条 user message 拥有它之后、下一条 user message 之前的
  全部 assistant 片段。`U<user-seq>` 标识用户回合，`A<user-seq>` 标识该回合的完整 Agent 回复。ID 短、
  与现有回合分组一致，也避免每个片段/工具轮次一个 ID。
- **ID 来源是数据库 seq。** `session_message.seq` 在行存在期间稳定。不用 hash、不用顺序计数器、不增加存储。
  revert 删除行后，被删除的 ID 返回 `null`；fork 复制行时保留 seq，因此子会话中复制回合的 ID 不变。
- **用户原文是权威内容，必须保留。** recall 块按 `maxUserChars`（默认 16,000）渲染用户消息原文；Agent
  文本和工具列表替换为 `AGENT: A<seq>`。
- **Agent 内容按需读取。** `read_agent_reply_for_recall_message_only`（recall）或
  `read_agent_reply_for_important_memory_only`（Important memories）用有界查询读取一个回合，返回 assistant
  文本和工具调用摘要，不返回原始工具输出。
- **被截断或省略的用户原文也按需读取。** `read_user_message_for_recall_message_only` 按 `U<seq>` 读取完整
  用户文本和图片 ID。
- **工具名刻意写得非常明确。** 名称直接说明 ID 属于哪个 instruction，并且只适用于当前会话。名字可以丑陋，
  但要尽可能避免误调。
- **注入由体积驱动，不再固定 50 回合。** `maxChars`（默认 50,000）是真正的预算；`maxInjectTurns`
  （默认 500）只是安全上限。能放下时允许超过 100 个用户回合。`injectLimit` 仅为兼容旧配置保留，不再限制注入。
- **Agent 模式可配置。** `agentMode: "reference"`（默认）、`"digest"`（短摘要）或 `"full"`（旧行为）。
  recall 和 Important memories 使用相同的 ID 设计，但各自有独立的工具名。
- **每个 instruction 使用独立工具名。** recall 与 Important memories 的 U/A ID 相同，但显式工具名不同；
  两个插件各自拥有工具，同时启用也不会重复注册，模型也能判断 ID 来自哪份 instruction。
- **升级迁移。** 旧版本写下的 instruction（完整 Agent 文本/旧图片工具名）会在升级后的第一个 primary 请求
  重建一次；recall status 中记录 `format` 版本。

## 生命周期

| 事件 | Recall | Important memories |
| --- | --- | --- |
| 新压缩 | 只用 `keepID` 之前的回合重写块；ID 不变 | 无需操作；已收录回合的 ID 不变 |
| 多次压缩 | 每轮使用最新边界；旧 ID 在 DB 中仍然有效 | instruction 保留；ID 仍然有效 |
| revert 删除回合 | recall instruction 清空/重建，缓存图片清理；被删除的 `A`/`U` ID 返回 `null` | 条目裁剪到仍存在的 user seq；instruction 重建或移除，缓存图片清理 |
| fork | 子会话不继承 instruction；首次 primary 请求按子会话 DB 重建。复制行保留 seq，因此 ID 与子会话副本一致 | 子会话状态和 instruction 移除，缓存图片清理；不继承父会话记忆 |
| 删除会话 | instruction、status 和临时图片清理 | 状态、instruction 和临时图片清理 |
| 旧格式升级 | 首次 primary 请求重建一次；status 的 `format` 前进 | 下一次 context 请求发现旧条目时重建一次 |

## 查询方式

明细工具不会读取整份 transcript。对于 `A<seq>`：

1. 找到 `seq` 处的 user 行（`session_id`、`seq`、`type = 'user'`）。
2. 找到下一条 user 的 seq（`ORDER BY seq LIMIT 1`）。
3. 读取 `(seq, nextUserSeq)` 范围内的消息，并按 `message_id IN (...)` 读取 parts。

`session_message(session_id, seq)` 和 `session_part(message_id, ordinal)` 索引把查询限制在一个回合。
等价 SQL：

```sql
SELECT m.id, m.seq, m.type, m.data, m.time_created,
       p.ordinal, p.type AS part_type, p.call_id, p.data AS part_data
FROM session_message m
LEFT JOIN session_part p ON p.message_id = m.id
WHERE m.session_id = :sessionID
  AND m.seq > :userSeq
  AND m.seq < :nextUserSeq
ORDER BY m.seq, p.ordinal;
```

优先使用工具，而不是把 SQL 写进注入块：工具会校验会话、统一解析存储的 JSON/parts、限制输出，并避免在
每个请求里暴露 DB 路径和 schema。

## 预算策略

- 用户原文优先，Agent 引用只占很小空间。
- `maxUserChars` 限制单条用户消息；被截断时提示用 `read_user_message_for_recall_message_only` 读取。
- 渲染器按从新到旧填满 `maxChars`。`maxInjectTurns` 是安全上限，不是产品限制。
- 被省略的更早回合仍在 DB 中。已知 `U` ID 时用用户消息工具读取；`recall_last_messages` 默认暴露，
  用于分页读取摘要前缀。

## 工具名

- Recall：`read_agent_reply_for_recall_message_only`、`read_user_message_for_recall_message_only`、
  `recover_image_for_recall_message_only`。
- Important memories：`read_agent_reply_for_important_memory_only`、
  `read_user_message_for_important_memory_only`、`recover_image_for_important_memory_only`。

所有工具都只作用于当前会话，只接受当前 recall / Important memories instruction 或
`recall_last_messages` 分页结果中出现的 ID。旧的通用 `recover_image_from_message_by_id` 名称已移除。
