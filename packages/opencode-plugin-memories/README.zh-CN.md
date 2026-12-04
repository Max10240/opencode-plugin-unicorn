# opencode-plugin-memories

把当前会话中的重要消息收录到独立的 Session Instruction `Important memories`。记忆**仅按会话隔离**；
项目级与全局约定请写入 `AGENTS.md` 规则文件。所有数据仅本地保存。

用 `Ctrl+Shift+M`（或 `/memories`）打开面板。面板显示会话中所有用户消息（包括压缩之前）。一个回合包含
到下一个用户消息为止的**全部** Agent 回复，即使被后台任务拆成多个片段。

## 注入格式

- 用户消息保留原文。
- Agent 侧只显示 `AGENT: A<user-seq>`。
- 读取完整 Agent 回复：
  `read_agent_reply_for_important_memory_only({ ids: ["A12"] })`，返回 Agent 文本和工具调用摘要，
  不返回原始工具输出。
- 读取被截断的用户消息：
  `read_user_message_for_important_memory_only({ ids: ["U12"] })`。
- 恢复图片：
  `recover_image_for_important_memory_only({ ids: ["U12.0"] })`。

`U`/`A` ID 设计与 `opencode-plugin-recall` 一致；每个插件有自己的显式工具名，可独立启停。面板的 `Tab` 详情仍显示完整
Agent 文本；只有注入的 instruction 使用引用。ID、revert、fork 行为见
[共享设计说明](../../docs/agent-reply-references.md)。

## 面板快捷键

| 按键 | 功能 |
| --- | --- |
| `Ctrl+X` | 选中/取消当前用户消息 |
| `Ctrl+B` / `Ctrl+U` | 全选可见 / 清空选择 |
| `Ctrl+A` | 保存所选回合 |
| `Ctrl+E` / `Ctrl+T` | 应用备注 / 标签 |
| `Ctrl+D` | 删除（按两次确认） |
| `Ctrl+F` | 只看含图片的消息 |
| `Ctrl+G` | 查看实际注入的指令预览 |
| `Ctrl+Y` | 设置记忆 TTL 分钟数（按两次：聚焦、应用） |
| `Ctrl+R` | 刷新 |
| `Enter` / `Tab` | 完整详情 / 切换视图 |
| `F1` / `Esc` | 帮助 / 关闭或返回 |

## 生命周期

- instruction 上限 `maxChars`（默认 50,000）；单条用户消息 `maxUserChars`（默认 16,000）；超限先丢弃最旧记忆。
- TTL 到期后会移除记忆，并在下一次请求刷新 instruction。
- revert 会把收录的 seq 裁剪到仍存在的用户消息；没有存活回合的条目会被删除，instruction 重建或移除，
  并清理该会话的缓存图片。
- fork 会移除子会话的记忆状态和 instruction，不继承父会话；删除会话会清理状态、instruction 和缓存图片。
- 旧版本写下的 instruction 会在下一次 primary 请求发现格式过期时重建一次。
- 本插件与 `opencode-plugin-recall` 独立，可单独启用。

## 配置

```jsonc
{
  "plugins": [{
    "package": "@max10240/opencode-plugin-memories",
    "options": {
      "agentMode": "reference",   // "reference" | "digest" | "full"
      "maxChars": 50000,
      "maxUserChars": 16000,
      "keybind": "ctrl+shift+m"
    }
  }]
}
```
