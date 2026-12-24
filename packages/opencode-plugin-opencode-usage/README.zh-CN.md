# @max10240/opencode-plugin-opencode-usage

在页脚显示当前会话的 Go 套餐额度消耗与订阅覆盖模型按宿主目录价计的价值。

## 使用

官方页脚只显示正的实扣费用。OpenCode Go 在额度内上报的实扣为 0，ChatGPT/Codex OAuth 会在宿主侧把实时模型价格清零，因此这些会话需要额外的页脚信息。插件只在官方金额为 0 时显示，官方已有正费用时绝不重复显示。

| 数值 | 含义 | 页脚示例 |
| --- | --- | --- |
| Go 套餐额度 | 服务器回报的 `usage.opencode.allowance` 合计。它是计入套餐月限额的额度美元数，已体现不同模型的套餐倍率、峰谷与长上下文规则；**不是**按模型目录价折算的金额。 | `quota $0.036` |
| 缺失 allowance 的目录价兜底 | 只有某次 Go 响应确实没有 `allowance`、但有 `opencode.list_cost` 时才单独记录并标明它来自服务器目录价，绝不冒充额度或并入额度。 | `list $0.020` |
| 新会话订阅目录价 | 官方最终 step 用量事件给出协议归一化后的存储 tokens（互不重叠的 fresh 输入、含 reasoning 的输出、缓存读写），用宿主 raw 官方目录价和与官方 API 相同的公式计算。正常显示 `$`，不带 `≈`/`est`。 | `$0.048` |
| 仅历史回填的估算 | 插件未安装或缺少官方用量明细的持久历史行，用已存储归一化 tokens × 可用目录价估算，明确标 `est`。 | `≈$0.012 est` |
| 缺价待补 | 订阅覆盖的实时或历史 step 暂时拿不到目录价时，把模型、用量、来源持久化；已有金额继续显示并追加 `calculating`，价格就绪后只结算一次。 | `quota $0.036 · calculating` |

目录价只表示这些 token 按宿主模型目录价折算的价值，**不是 OpenAI/ChatGPT 实际扣款、账单或额外订阅收费**；套餐内实扣可能是 $0。Go 的 `opencode.list_cost` 也是服务器按标价计算的金额，不是余额实扣。官方正费用存在时插件整体隐藏。

### 本地目录兜底与可靠映射

- **宿主既有价优先**：宿主 provider/model 目录里已有价格始终优先（包括映射到的原目录 provider 模型）。免费模型、Console 余额、BYOK 以及没有显式清零实时价格的 API 模型不会被当作订阅用量。
- **只读官方本地 models.dev 来源，不联网**：订阅覆盖模型缺价时，插件可读取 OpenCode SQLite `kv` 表中的官方 models.dev 公共缓存（只查精确白名单 key：`models-dev:v10:catalog`，配置了 `OPENCODE_MODELS_URL` 时再加官方 SHA1 自定义 key；绝不遍历插件 KV 命名空间或私有数据），或 `OPENCODE_MODELS_PATH` 指定的官方原始 v2/v1 目录文件。缓存条目必须匹配当前宿主版本。解析支持规范化缓存 Snapshot、`dateCosts`、speeds/别名模型、上下文档位、cache-write TTL 价格、token 单位过滤和 v1 转换；限制大小并异步解压，损坏/缺失时回退或保持 pending，不影响 Go、已有宿主价或宿主。文件路径被监听以捕获稍后出现或更新；结算由事件驱动，不做定时轮询。
- **可靠映射**：Google AI Plan 将其模型 ID 直接映射到原始 `google` provider 模型（官方插件正是复制该模型并强制 `cost: []`）。Claude Agent 只映射官方 Anthropic 原目录（绝不拿其他厂商同名/同 ID 但价格可能不同的模型冒充 anthropic）：精确规范化 ID（去掉 `[1m]`、可选去 `anthropic.` 前缀、尝试 `@default`），或目录中唯一匹配的公开 `family` + 显示名/上下文档位。无法唯一确定的 Claude 别名只保留 pending，绝不猜价。只有已知订阅路径且宿主实时模型被显式清零（OpenAI/ChatGPT 清零、Claude Agent、Google AI Plan；其他 provider 必须有真实宿主/本地目录价）才进入订阅账本；最终 `model.list` 的元数据/清零状态具有权威性，即使宿主清零 transform 注册晚于本插件也能确认。宿主空目录启动会保留已知套餐候选；未知 OpenAI 候选等待宿主确认清零（绝不按付费 API 计价），若宿主最终显示非零价格则丢弃。无法识别的自定义/免费/API 模型不会长期停在 `calculating`。
- 缺价的实时与历史 step 都把最小明细（来源 live/history、step ID/seq、原模型、归一化用量、观测时间，不含正文）持久化在插件作用域 KV。只检查对应会话的 pending 记录，不重扫 SQLite 历史，pending 的目录检查也不查询会话数据库。宿主目录元数据/价格就绪、官方 `models-dev.refreshed`/`model.updated`/`provider.updated` 事件或本地目录文件稍后出现时，在串行 store 中逐条结算一次，把采用的单价/金额冻结进明细，并通过 RPC `changed` 通知 TUI。目录正常涨价不会改写已结算用量。
- 重启通过紧凑恢复索引与 pending key 恢复；重复官方事件幂等；删除会话彻底清理 totals、step marker、pending key、历史明细分块和恢复索引。结算按目录 generation/epoch 驱动：无变化的 RPC 不再扫描 pending key，旧目录加载完成不会覆盖新 generation；文件监听与定时器在插件清理或没有 pending 时关闭。

### 刷新、传输与混合口径

- 订阅边界在第一个实时订阅 step 的官方 `session.step.started` 到达时按事件时间持久化；只有严格早于边界完成的持久历史行进入回填，边界之后的行由最终 step 用量记账，不再估算。重启、不开 TUI 或中途安装都按这个服务端持久边界，不按首次打开页脚时间。
- 实时订阅计价使用传输/认证无关的官方事件（`session.step.ended` 及带用量的 `session.step.failed`），绝不使用协议帧计价。HTTP JSON/SSE、WebSocket、多步复用一条 WS、WS 连接失败后同一请求回退 HTTP，最终都只在官方终态记一次；已计费的 assistant messageID 持久化去重。`http.response` 与 `experimental.ws.receive` 只用于 Go allowance 原始字段：入站 WebSocket 帧只读检查、不改写也不保留；每个完成的原始响应只在实际承载的传输上捕获一次，不用于订阅计价。主请求的原始捕获会先暂存到官方 `session.step.ended`/`session.step.failed`：hook 事件只有 session、agent、model、kind（没有 assistant message ID），因此只按可靠关联（如 OpenAI Responses `response.id` 与官方 native `responseId` 匹配，或 session + model + agent 唯一匹配的活跃 primary step）暂存；晚到的原始捕获立即补发。WebSocket 的 partial/completed usage 帧按一次交换合并，重复 response id 不会重复计数；待入账捕获会跨重启持久化，并通过持久终态行或后续匹配的终态事件恢复；无法唯一关联且无 response id 的并发步骤绝不按 session 猜测。title、generate、compaction 没有 primary step 事件或 native response-id 关联，因此在各自完成的原始响应上立即发布，时序不与 `session.usage.recorded` 强行对齐。
- 实时订阅计价覆盖正常/失败的模型 step。`session.usage.recorded` 虽有 `source`（title/generate/compaction）和归一化用量，但事件 schema 没有 model/provider/请求关联 ID，title 重试还会把多个调用累加成一个事件，无法可靠按模型目录价归属，因此不加入订阅账本，也不会把缺失值伪造为普通 `$`。Go allowance 仍由 HTTP 或 WebSocket 原始响应逐请求捕获。
- 历史回填与实时精确金额可并存：`$0.060 (+$0.012 est)` 中只有 $0.012 历史部分是估算；精确新请求部分不用 `≈`/`est`。仅历史回填时显示 `≈… est`。pending 的 `calculating` 与两者独立，不添加占位金额。
- 不同口径从不相加：Go 额度、订阅目录价和 list 兜底显示为独立分量，例如 `quota $0.036 · $0.048` 或 `quota $0.036 · list $0.020`。正常结算的新记录不会标 `est`。

### 估算覆盖与限制

- 免费模型、`opencode`/`opencode-go` 目录行、官方正费用以及没有订阅清零路径的 API 不会被回填；`session.usage.recorded` 辅助调用如上排除。
- Claude Agent 的公开元数据不暴露别名背后隐藏的 resolvedModel 版本；历史别名行只有当前公开目录提供唯一映射（精确 ID 或唯一 family/name）时才结算。别名随版本改变时旧历史会保持 pending 而不是误价。Claude Agent 自定义 base URL 在公开模型元数据上可能与套餐不可区分；只有唯一目录映射才会估算，自定义网关可能本来另有计费方式。
- **tokens 口径**：官方 step 事件携带 `SessionUsage.record` 的归一化存储 tokens，不保证是任意 provider 原始 billed。OpenAI Chat/Responses 不设置 `contextTokens`，所以其事件 tokens 就是原始 billed 归一化值；Anthropic Messages、Google Interactions 等会按 `contextTokens` 缩放存储 tokens，本实时目录价路径未把它们当作 OpenAI 账本。inclusive input/output 归一化为非重叠 fresh 输入、含 reasoning 输出、缓存读写；上下文档位由全部输入 token 决定，reasoning 不重复加价。目录价不是实扣，插件不读凭据、不调用模型、不做网络价格请求。
- **版本化惰性重算与冻结明细（KV v4）**：旧版 v1 的错误估算/水位以及含旧已关闭漏价历史的 v2/v3 记录，会在首次有可靠数据时从官方 SQLite 模型/用量行惰性重建；空会话库或没有任何可用订阅证据的行会保留旧 v1 证据，不会直接替换为 0。旧推导值被替换而非累加；Go allowance/list/cost/count、已确认的 live totals、`liveSince`、旧 live marker 及 v2 `liveSteps` 被保留或迁移为 marker，且不重复计费。缺库或仍缺价时不会静默删除旧证据：v1/v2/v3 旧值继续保留（并带 pending/rebuild 状态），直到可靠价格到达。每个已结算 live/history step 保留最小可重算明细（来源、step ID/seq、模型、用量、采用单价/档位、金额），不存正文，未来迁移不会用新目录价改写已结算金额。合法 v4 会话启动时不会全量重建；二次重启只做空增量水位查询或 pending 工作。
- 无法恢复范围：已提交 revert 删除且从未捕获的行无法回填；缺少已存模型/用量或旧版只有聚合 marker 而无逐 step 金额的历史行无法拆分重建。v1/v2/v3 未保存采用单价明细，因此它们的一次性重建使用当前可靠目录价。

### Revert、fork 与子代理

- 官方 `session.cost` 是累计口径：暂存/清除/提交 revert 都不退还官方成本或 tokens。因此本插件同样不退还已捕获 Go allowance、实时目录价成本或历史估算；已提交 revert 删除且从未捕获的历史行无法事后回填。
- fork 子会话从零开始：官方按 fork 创建时间排除复制父历史；插件只计入 fork 创建完成后的子行与新捕获，不重新估算继承的零价格历史。
- 顶层会话（包括 `parent_id` 为空的 fork）汇总自己 family 中的子代理；subagent 子会话只显示自身，与官方 `data.session.cost` 一致。
- 插件作用域 KV 以 sessionID 隔离；删除会话清除 totals、step marker、pending 记录、历史明细分块、暂存原始捕获与恢复索引条目。

### 更新时机

页脚只在精准事件后重拉：官方 `session.step.ended`、官方 `session.usage.updated`，以及服务端在官方订阅 step 终态入账、pending 创建/结算或对齐后的 Go 原始 HTTP/WebSocket allowance 入账后广播的 RPC `changed`。pending 结算还会被官方 models.dev/model/provider 刷新事件与监听的本地目录文件触发。不监听 token/text 流、不轮询。刷新为 single-flight：在途期间的新事件只合并为一次待重拉，已过期旧响应被丢弃，不覆盖较新 totals。

## 配置

```jsonc
{
  "plugins": [{
    "package": "@max10240/opencode-plugin-opencode-usage",
    "options": {
      "enabled": true,
      "sessionCost": true
    }
  }]
}
```

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关。`false` 关闭插件。 |
| `sessionCost` | `true` | 是否显示会话费用页脚。`false` 或 `features.sessionCost: false` 关闭。 |

通过 Unicorn 使用时同一开关是 `features.sessionCost`（默认开启），server/TUI 两侧均受控。

## 隐私与范围

捕获及服务端回填总计、pending/step 明细与不可变历史分块存于插件 KV（按 sessionID 隔离）。本地历史回填与迁移只读官方 SQLite 会话消息表。本地目录兜底只读 `OPENCODE_MODELS_PATH` 与 SQLite `kv` 表中精确白名单的官方 models.dev 公共缓存 key，不遍历其他 KV key、不读凭据/日志、不访问网络。绝不覆盖官方输出。
