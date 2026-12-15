# @max10240/opencode-plugin-ttft

[English](README.md) | **简体中文**

**看到最近一轮等第一个 token 等了多久。**

OpenCode 本来就为每个 assistant step 记录了派发时刻（`time.created`）和 provider 流式返回首个输出 token 的
时刻（`time.firstToken`），原生 footer 只用这段时间把等待排除在 tok/s 之外。这个插件用同一官方口径，在
prompt footer 状态区显示最近一轮的 TTFT，首 token 到达的瞬间就出现。

## 它能给你什么

- 在输入框旁以弱化样式显示 `ttft 500ms`，对应当前正在看的 session 的最近一轮。
- 数值是该轮首个产出 token 的 step 的 `firstToken - created`（不小于 0）；同一轮后续工具步不会覆盖它。
- 流式进行中就显示，并保持到下一轮产出 token 为止。
- `time.firstToken` 引入之前的旧 step、以及首 token 到达之前，不显示任何数值。
- 数值只从该 session 自己的消息计算：fork、revert、compaction、其他 session 和重启都以本 session 的记录为准。

## 安装

这是 TUI 插件，加到客户端配置：

```jsonc
// cli.json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": ["@max10240/opencode-plugin-ttft"]
}
```

包里也有一个空的 server 半区，所以写进 `opencode.jsonc` 不会出错，但功能只在 TUI 里生效。

使用 Unicorn 时，这个功能默认开启。可以用 `features.ttft: false` 单独关闭。

## 注意事项

- **官方口径，不是按下回车到首字。** 计时从 step 派发开始，排队、step 前的 compaction、更早 attempt 的
  重试都不计入；终点是首个输出事件，可能是推理或工具调用，而不是第一段可见文字。
- **只显示最近一轮。** 插件没有槽位能插进每条消息 tok/s 旁的 footer，旧轮次仍只有原生显示。
- **只作用于 TUI。** 连接远程 server 时，客户端自己的 `cli.json` 也要安装；只在 server 安装不会出现数值。
