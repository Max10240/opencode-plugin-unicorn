# @max10240/opencode-plugin-collapse-transcript

[English](README.md) | **简体中文**

**把展开得很长的对话，一键收回到摘要。**

思考、探索、指令和活动分组在展开后会占很多行。一次深入排查之后，整个对话可能有好几屏都是展开的细节。
这个插件在对话下方提供一个提示：显示你打开的分组数量，点一下就把它们全部收起。

## 它能给你什么

- 在 session 对话右下角显示 `Collapse all (N)` 提示。
- 统计你手动展开的分组，也统计 `session.verbosity: "high"` 下 OpenCode 默认展开的分组。
- 一次点击收起所有已记录的分组，包括已经滚出视野但仍挂载的标题。
- 没有展开的分组时，提示自动消失。
- 状态按 session 和 TUI 进程隔离。切换 session、fork 或重启后，只从新对话当前已挂载的状态重新统计，不会带上
  其他 session 的计数。

## 安装

这是 TUI 插件，加到客户端配置：

```jsonc
// cli.json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": ["@max10240/opencode-plugin-collapse-transcript"]
}
```

包里也有一个空的 server 半区，所以写进 `opencode.jsonc` 不会出错，但功能只在 TUI 里生效。

使用 Unicorn 时，这个功能默认开启。可以用 `features.collapseTranscript: false` 单独关闭。

## 使用方式

1. 点击思考或工具分组的标题展开它，提示显示 `Collapse all (1)`。
2. 再展开一个分组，提示显示 `Collapse all (2)`。
3. 点击提示，所有分组收起，提示消失。
4. 点击其他区域不会改变对话。

提示位于 `Jump to latest ↓` 下方，两者不会重叠。

## 注意事项

- **只作用于 TUI。** 连接远程 server 时，客户端自己的 `cli.json` 也要安装；只在 server 安装不会出现提示。
- **依赖渲染树。** OpenCode 目前没有向插件暴露分组展开状态。插件通过渲染出来的分组行和它的 mouse-up 处理器
  识别标题，未来 TUI 重构可能需要同步更新。
- **只统计挂载中的行。** 标题离开 TUI 的挂载窗口后会从计数中移除；重新进入 session 时会重新统计已挂载的展开分组。
- **分组状态来自行本身。** 探索和指令分组在展开时图标不变，因此用分组内容高度判断。同一层级如果有展开的
  内联图片，收起的分组也可能被算作展开，点击提示可能会切换该分组。
- **已在 OpenCode `v2.4.5` 验证。** 其他版本尚未验证。
