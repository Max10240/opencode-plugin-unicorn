# @max10240/opencode-plugin-show-img

[English](README.md) | **简体中文**

**Agent 提到的图片，直接看得到。**

Agent 生成了一张图表、指着一张截图，或者保存了一张示意图。在终端里，这通常只意味着一个文件名，然后你得记着稍后去打开它。
如果想让模型也看图，就得把图片附上，既消耗 token，又让对话里塞满图片数据。

这个插件把图片显示在对话里。模型传一个 server 端路径，你在工具输出下方看到预览，图片本身不会进入模型上下文。

## 什么时候需要它

- Agent 保存了截图、图表、示意图或生成的图片，你想马上确认效果。
- 你在调试视觉输出，不想切到文件管理器。
- 你连接远程 OpenCode server，想在本地直接看预览，不用先拷贝文件。
- 你想用图片预览，但不想打开 OpenCode 的全局图片设置。
- 你想让模型处理图片文件，又不想为来回传输像素付费。

## 它能给你什么

- **内联预览。** 图片显示在对应工具输出下方，跟随对话滚动。
- **键盘或鼠标放大。** 聚焦预览后按 `Enter` 或 `o`，也可以点击；按 `Esc` 关闭。
- **多图保持在一起。** 一次 `show_img_to_user` 调用或同一条 assistant 消息里的多次调用，会合并为一个预览，并可在画廊中浏览。
- **不占模型上下文。** 模型只会收到确认信息，看不到图片，图片字节留在 server 和 TUI 之间。
- **远程 server 也能用。** TUI 通过 OpenCode 的鉴权通道获取预览，client 和 server 不需要共享文件系统。
- **常见格式都支持。** PNG、JPEG、GIF、WebP，最大 20 MiB。终端不支持时自动退化为彩色字符块。
- **可以单独用，也能配合生图。** 图片生成插件可以自动准备预览，`show_img_to_user` 自己也能独立使用。

## 快速开始

在 server 配置中加载：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@max10240/opencode-plugin-show-img"]
}
```

连接远程 server 时，也要在 client 的 TUI 配置里加载同一个包，这样 client 才有预览 UI：

```jsonc
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": ["@max10240/opencode-plugin-show-img"]
}
```

通过 Unicorn 使用时，预览默认开启。可以用 `features.showImg: false` 单独关闭。

## 使用

让 Agent 展示一张图片：

> 把 `/srv/app/screenshots/checkout.png` 这张截图显示出来。

`show_img_to_user` 是给你看的显示通道，不是模型用来读图的工具。模型看不到图片；需要检查图片内容时，应该使用 `read`。

Agent 会调用：

```json
{ "abs_file_path": "/srv/app/screenshots/checkout.png" }
```

一次展示多张图片时，传入有序数组：

```json
{
  "abs_file_paths": [
    "/srv/app/screenshots/checkout.png",
    "/srv/app/screenshots/cart.png"
  ]
}
```

路径必须是 server 上的绝对路径。单张用 `abs_file_path`，多张用 `abs_file_paths`。内联预览会显示 `1 of N`；
按 `Enter`/`o` 或点击打开，然后在画廊中用 `←`/`→` 切换。同时启用图片生成时，保存后的图片会自动预览，不需要模型额外调用。

| 按键 | 操作 |
| --- | --- |
| `Enter` / `o` | 放大当前预览，或打开多图画廊 |
| `←` / `→` | 在画廊中切换图片 |
| `Esc` | 关闭画廊 |

加载中和加载失败都会显示在原位，每个预览会显示文件名和大小。

## 注意事项

- **预览是引用，不是副本。** 删除或修改源文件，预览也会随之变化。
- **源文件必须还在。** 插件不会永久保存图片快照。
- **这是 UI 与模型的数据边界，不是安全沙箱。** 它防止图片进入模型上下文，但不会阻止 Agent 用其他工具读取同一个文件。
- **权限仍然生效。** Server 以自己的操作系统权限读取文件。不要对不可信的 Agent 开启这个功能。
- **预览跟随消息。** 折叠或尚未挂载的消息，可能要在重新可见后才显示预览。
- **low verbosity 下仍会显示预览。** OpenCode 会把工具调用汇总进 activity 组，组内工具没有独立锚点，因此预览会挂到
  该 assistant 消息的首行，而不是工具行下方。
- **已在 OpenCode `v2.0.21` 和 `v2.1.0` 验证。** 其他版本尚未确认。
