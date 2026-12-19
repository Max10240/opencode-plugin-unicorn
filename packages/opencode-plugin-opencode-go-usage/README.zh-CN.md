# @max10240/opencode-plugin-opencode-go-usage

展示当前 server 上**所有已登录 OpenCode Console 账号**的 OpenCode Go 用量。

## 使用

安装插件后，在 TUI 输入：

```text
/usage-opencode-go
```

弹窗会为每个账号显示：

- 5 小时额度（`rolling`）
- 每周额度
- 每月总额度

每个窗口显示已用和剩余百分比、进度条，以及本地时间的重置时间。当前 active 账号会标记并排在最前。任意窗口达到 90%
但尚未触顶时，会显示一行提醒。按 `?` 查看快捷键帮助，按 `r` 刷新。

默认只有在当前 OpenCode server 存在 `opencode` credential 时才启用命令。通过 `/connect` 添加账号后无需重启
即可出现；删除最后一个账号后命令会自动隐藏。

## 页脚会话花费

与是否登录 Go 无关：当官方会话金额为 $0（订阅制上报 0、界面本来不显示）时，页脚会显示当前会话的消耗：

- Console 网关请求（Go/Zen）逐请求捕获服务器回报的 `usage.opencode.allowance` 并按会话落盘，页脚展示其精确合计；
- 没有回报字段的请求（插件安装前的历史、ChatGPT/Claude/Google 订阅登录）按存储 tokens × 模型价格重算并标 `est`，估算不含峰谷倍率。两者并存时先给约等于总数、再拆分，如 `≈ $0.048（准确 $0.036 + 估算 $0.012）`。

捕获账本存在插件作用域存储中、以 sessionID 为键；删除会话会清除其记录。

## 配置

```jsonc
{
  "plugins": [{
    "package": "@max10240/opencode-plugin-opencode-go-usage",
    "options": {
      "enabled": "auto",
      "sessionCost": true,
      "keybind": false
    }
  }]
}
```

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `"auto"` | `"auto"` 表示有 OpenCode Console credential 时启用；`true` 始终启用；`false` 完全关闭。 |
| `keybind` | `false` | 可选快捷键。默认不绑定快捷键。 |
| `sessionCost` | `true` | 是否显示页脚会话花费。设为 `false` 或 `features.sessionCost: false` 关闭。 |

独立插件也支持 `features.opencodeGoUsage: false`。通过 Unicorn 使用时它默认关闭——官方内置 `/usage` 已显示当前
active 账号的 Go 额度——如需全部账号一屏视图，请设置 `features.opencodeGoUsage: true` 开启。

## 账号与隐私

OpenCode 将凭据保存在 server 的 SQLite 数据库中。同一个 server 可以同时保存多个 OpenCode Console 账号，
只有一个是 active。本插件会读取全部账号，并分别查询每个账号的 Go 额度。

- token 只保留在 server 插件中；TUI 只接收账号名、workspace、百分比和重置时间。
- 过期的 OAuth 凭据会通过 OpenCode 的 credential API 自动刷新。
- `auth.json` 只是旧版导入来源，插件不会直接读取。请在同一个 server 中通过 `/connect` 添加账号。
- 单个账号不可用不会影响其他账号的展示。

## 范围

本插件展示 Go 额度窗口与上述页脚会话花费，不展示 OpenCode Console 的美元预算或模型预算；这些请使用内置 `/usage`。
内置 `/usage` 也能显示当前 active 账号的三个 Go 窗口；本插件的差异在于一次性展示全部已登录账号。
Go 用量接口是 OpenCode 的内部接口，未来可能变化。
