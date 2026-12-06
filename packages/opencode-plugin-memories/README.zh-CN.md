# opencode-plugin-memories

把当前会话中的重要用户回合收录到独立的 Session Instruction `Important memories`。记忆**仅按会话隔离**；
项目级与全局约定请写入 `AGENTS.md` 规则文件。所有数据仅本地保存。

用 `Ctrl+Shift+M`（或 `/memories`）打开面板。面板显示会话中所有用户消息（包括压缩之前）。**一条记忆就是
一个用户回合**，包含到下一个用户消息为止的全部 Agent 回复，即使被后台任务拆成多个片段。

## 注入格式

- 用户消息保留原文；Agent 文本保留，相邻工具调用折叠成 `[N tool calls]`。注入的 instruction 不包含
  工具参数或输出。
- `memories.important` instruction 的目标是 **64K 字符（65,536 字符）**。完整 Agent 文本放不下时，
  **所有** Agent 回复都替换为稳定的 `AGENT: A<seq>` 引用；用户原文永远不截断、不丢。引用模式会说明
  如何读取完整回复；正常模式不提示详情工具。
- 单条记忆不会因为自己太大而被丢弃。如果用户原文本身就超过 64K 字符，instruction 会超过目标，
  面板和 Footer 显示实际字符数。
- 按 `A<seq>` 读取完整明细：
  `read_agent_reply_for_important_memory_only({ ids: ["A12"] })`，返回完整 JSON：Agent 文本事件和原始
  工具 input/output/status。超过 OpenCode 自己的 tool-output 上限时由 OpenCode 保存到文件，插件不额外截断。
- 按 `U<seq>` 读取用户消息：
  `read_user_message_for_important_memory_only({ ids: ["U12"] })`，返回完整 JSON 文本和文件元数据。
- 按 `U<seq>.<index>` 恢复图片：
  `recover_image_for_important_memory_only({ ids: ["U12.0"] })`。

`U`/`A` ID 设计与 `opencode-plugin-recall` 一致；每个插件有自己的显式工具名，可独立启停。
ID、revert、fork 行为见[共享设计说明](../../docs/agent-reply-references.md)。

## 面板与 Footer

- 一条记忆就是一个用户回合，所以记忆条数也就是选中的回合数。
- 面板只显示本插件的记忆条数和 instruction 字符数。
- TUI Footer 对活动会话显示本插件的独立区域：
  `memories 3 · 12000 chars`，为空时显示 `memories none`。
  点击该区域会打开面板并默认进入 Saved；Recall 启用时由 Recall 自己贡献另一段 Footer。
- `Ctrl+Shift+M` 或 `/memories` 默认进入 Messages，点击 Footer 默认进入 Saved。
- 搜索框只过滤当前视图：Messages 按用户文本，Saved 按 `U<seq>`。
- 只显示精确整数，不显示小数，也不显示 token 估算。
- `Ctrl+G` 在列表和实际注入的 `memories.important` instruction 之间切换；从 instruction 返回时固定回 Saved。

## 面板快捷键

| 按键 | 功能 |
| --- | --- |
| `Ctrl+X` | 选中/取消当前用户消息 |
| `Ctrl+B` / `Ctrl+U` | 全选可见 / 清空选择 |
| `Ctrl+A` | 保存所选回合 |
| `Ctrl+D` | 删除（按两次确认） |
| `Ctrl+G` | 在列表和实际注入的 instruction 之间切换 |
| `Ctrl+R` | 刷新 |
| `Tab` | 在消息与已保存记忆之间切换 |
| `F1` / `Esc` | 帮助 / 关闭 |

## 生命周期

- 整个 instruction 目标 64K 字符；超出时只把 Agent 文本换成 `A<seq>` 引用，记忆和用户原文不丢。
- revert 会删除用户回合已不存在的记忆，并重建 instruction；同时清理该会话的缓存图片。
- fork 会移除子会话的记忆状态和 instruction，不继承父会话；删除会话会清理状态、instruction 和缓存图片。
- 旧版本写下的 instruction 会在下一次请求发现格式过期时重建一次。
- 本插件与 `opencode-plugin-recall` 独立，可单独启用。

## 配置

```jsonc
{
  "plugins": [{
    "package": "@max10240/opencode-plugin-memories",
    "options": {
      "maxChars": 65536,
      "keybind": "ctrl+shift+m"
    }
  }]
}
```
