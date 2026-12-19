# @max10240/opencode-plugin-opencode-usage

在页脚显示当前会话的消耗金额。

## 使用

当官方会话金额为 $0（订阅制上报 0、界面本来不显示）时，页脚改为显示当前会话的消耗：

- Console 网关请求（Go/Zen）逐请求捕获服务器回报的 `usage.opencode.allowance` 并按会话落盘，页脚展示其精确合计（倍率、峰谷与长上下文价均已包含在该字段里）；
- 没有回报字段的请求（插件安装前的历史、ChatGPT/Claude/Google 订阅登录）按存储 tokens × 模型价格重算并标 `est`，估算不含峰谷倍率。两者并存时先给约等于总数、再拆分，如 `≈ $0.048（$0.036 exact + $0.012 est）`。

切换模型不清空、逐条累计；压缩调用同样计入；revert 不退还已捕获的 allowance；fork 子会话从零开始。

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
| `enabled` | `true` | 总开关。设为 `false` 关闭插件。 |
| `sessionCost` | `true` | 是否显示页脚会话花费。设为 `false` 或 `features.sessionCost: false` 关闭。 |

通过 Unicorn 使用时，同一开关是 `features.sessionCost`（默认开启）。

## 隐私与范围

捕获金额存在插件作用域存储中、以 sessionID 为键；删除会话会清除其记录。本插件不读取任何凭据。凡是重算部分都明确标 `est`，且不会覆盖官方记录：官方已显示金额的会话不额外显示。
