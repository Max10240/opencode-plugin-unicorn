# recall 与 Important memories 的上下文格式

## 决策

- **使用回合级 ID。** 一条 user message 拥有它之后、下一条 user message 之前的全部 assistant 片段。
  `U<user-seq>` 标识用户回合，`A<user-seq>` 标识该回合的完整 Agent 回复。ID 来源是
  `session_message.seq`，在行存在期间稳定，不增加额外存储。
- **Recall 只注入用户原文。** 每个回合输出用户原文加 `AGENT: A<seq>`；Agent 文案、工具调用、工具名、
  参数和输出都不注入。模型需要时用详情工具按 A ID 读取。从最近到更早放完整的用户回合；最新回合即使
  单独超过 `maxChars` 也完整保留，更老的回合整条省略。用户原文不截断。
- **Recall 使用中性标题。** 注入块叫 `Earlier conversation`，不写“压缩”“摘要”“回忆”等让 Agent
  感知上下文管理的词；ID 和工具语义放在工具描述和一行说明里。
- **一条 Important memory 就是一个用户回合。** 面板里选中几个回合，就保存成几条记忆；不存在“条目里再
  包含多个回合”的概念。用户原文、Agent 文案和 `[N tool calls]` 都注入；正常模式不提示详情工具。
- **Important memories 的目标是整个 instruction 64K 字符（65,536 字符）。** 超过目标时，
  **所有** Agent 回复都替换为 `AGENT: A<seq>`，并在该模式提示用详情工具读取；用户原文永远不截断、不丢。
  单条记忆不会因为太大而被丢弃。如果用户原文本身就超过 64K 字符，instruction 会超过目标，Footer
  显示实际字符数。
- **详情工具返回完整 JSON。** `read_agent_reply_for_recall_message_only` /
  `read_agent_reply_for_important_memory_only` 返回 Agent 文本事件和原始工具 input/output/status；
  `read_user_message_*` 返回完整用户文本和文件元数据。插件不截断、不聚合。结果超过 OpenCode 自己的
  tool-output 上限时，由 OpenCode 保存到文件，插件不额外写文件，也不提示读取时机。
- **工具名按 instruction 分开。** recall 和 memories 的 U/A ID 相同，但工具名不同；两个插件各自拥有工具，
  同时启用不会重复注册，模型也能判断 ID 来自哪份 instruction。
- **Footer 与面板显示占用。** 每个已启用的 TUI 插件只在有内容时贡献自己的 Footer 区域；为空时省略
  Footer。面板顶部显示本插件统计，空面板显示 `none`。
- **升级迁移。** Recall 的 instruction 格式升到 4，旧版本写下的 instruction 在升级后的第一个 primary
  请求重建一次；Memories 在 context hook 中检测旧格式并重建一次。

## 生命周期

| 事件 | Recall | Important memories |
| --- | --- | --- |
| 新压缩 | 只用 `keepID` 之前的回合重写块；ID 不变 | 无需操作；已收录回合的 ID 不变 |
| 多次压缩 | 每轮使用最新边界；旧 ID 在 DB 中仍然有效 | instruction 保留；ID 仍然有效 |
| revert 删除回合 | recall instruction 清空/重建，缓存图片清理；被删除的 `A`/`U` ID 返回 `null` | 删除 user seq 已不存在的记忆；instruction 重建或移除，缓存图片清理 |
| fork | 子会话不继承 instruction；首次 primary 请求按子会话 DB 重建。复制行保留 seq | 子会话状态和 instruction 移除，缓存图片清理；不继承父会话记忆 |
| 删除会话 | instruction、status 和临时图片清理 | 状态、instruction 和临时图片清理 |
| 旧格式升级 | 首次 primary 请求重建一次；status 的 `format` 前进 | 下一次 context 请求发现旧条目时重建一次 |

## 查询方式

明细工具不读取整份 transcript。对于 `A<seq>`：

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

详情工具优先于手工 SQL：它校验会话、解析存储的 JSON/parts，并返回完整明细。

## 预算策略

- Recall：`maxChars` 默认 64K 字符（65,536），按完整用户回合从新到旧填充；最新回合无条件保留；更老的整条省略。
  用户原文不截断。
- Important memories：整个 instruction 目标 64K 字符。正常模式包含完整 Agent 文案；超限时所有 Agent 文案
  替换为 A ID；用户原文不裁。
- TUI Footer：每个插件仅在不为空时贡献自己的可点击区域，`memories <条数> · <chars> chars` 与
  `recall <回合> turns · <chars> chars`；为空时省略该区域，点击打开对应面板。
- 被省略的更早 recall 回合仍在 DB 中。已知 `U` ID 时用用户消息工具读取。

## 工具名

- Recall：`read_agent_reply_for_recall_message_only`、`read_user_message_for_recall_message_only`、
  `recover_image_for_recall_message_only`。
- Important memories：`read_agent_reply_for_important_memory_only`、
  `read_user_message_for_important_memory_only`、`recover_image_for_important_memory_only`。

所有工具都只作用于当前会话，接受当前会话中有效的 `A` / `U` / 图片 ID；不会跨会话读取。旧的通用
`recover_image_from_message_by_id` 名称已移除。
