# @max10240/opencode-plugin-session-record

[English](README.md) | **简体中文**

**记录一个会话发出的每一次模型请求，并查看精确的 transcript 变化。**

OpenCode 每个模型 step 都会构造一条新的 provider 请求。这个插件按顺序记录这些请求：第一条和每次上下文重置后的第一条保存全量，其余保存逐字节精确的增量和一份便于阅读的 canonical JSON diff。

## 功能

- 每次录制一个文件夹，按开始时间命名，位于 `$TMPDIR/opencode-session-record/<sessionID>/`。
- 按真实用户 prompt 分组，而不是按 OpenCode 的 idle turn 分组。
- 第一条 primary 请求、以及压缩/重写后的第一条 primary 请求保存全量。
- 其余 primary 请求保存相对上一条 primary 的字节前后缀增量。
- 每条增量同时保存 canonical JSON 的 unified diff，便于人查看。
- compaction、`title`、`generate` 请求单独记录，不会污染 primary 的 diff 链。
- 不录 response，不录子代理 session。
- WebSocket 传输的模型（原生 OpenAI/xAI 默认）会从出站帧录制，索引里标记为 `transport: "websocket"`；HTTP 记录标记为 `transport: "http"`。
- header 中的凭据统一写成 `[REDACTED]`。

## 安装

服务端：

```jsonc
// opencode.jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@max10240/opencode-plugin-session-record"]
}
```

TUI：

```jsonc
// cli.json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": ["@max10240/opencode-plugin-session-record"]
}
```

使用 Unicorn 时默认开启；可用 `features.sessionRecord: false` 单独关闭。

## 使用

- 命令面板选择 **Record Session Transcript**，输入 `/record-session-transcript`，或按 `Ctrl+Shift+G`。
- `Ctrl+S` 打开可选输出目录；`Enter` 开始录制，留空使用默认临时目录。
- `Ctrl+A` 在当前会话和当前项目（location）里所有正在录制的会话之间切换。
- `Tab` 在录制视图和录制文件视图之间切换。
- `Ctrl+D` 是唯一动作键：录制视图里停止选中的录制，文件视图里删除已停止的录制。所有操作都要在 3 秒内按第二次确认。
- 当前会话录制中，Footer 显示 `● REC`；用命令或快捷键打开面板。
- 同样的操作也可以通过 RPC/HTTP 调用。

## 录制目录

```text
$TMPDIR/opencode-session-record/
  ses_abc123/
    2026-12-09t14-25-30-123z/
      manifest.json
      requests.jsonl
      exchanges/
        0001-fix-login/
          exchange.json
          000001-body-full.json
          000002-body-machine-delta.json
          000002-body-human.diff
        0002-add-tests/
          exchange.json
          000003-body-machine-delta.json
          000003-body-human.diff
      auxiliary/
        000004-body-full.json
```

`requests.jsonl` 每行一条请求：

```json
{"seq":2,"kind":"primary","chain":"primary","mode":"delta","base":1,
 "exchange":1,"exchangeID":"0001-fix-login",
 "machine":"exchanges/0001-fix-login/000002-body-machine-delta.json",
 "human":"exchanges/0001-fix-login/000002-body-human.diff",
 "sha256":"…","bytes":20358,"headers":{"authorization":"[REDACTED]"}}
```

## Diff 格式

机器格式是原始 HTTP body 的字节前后缀增量；offset 全部是字节，insert 用 base64，二进制 body 也能精确回放。

```json
{
  "format": "opencode-session-record/byte-delta",
  "version": 1,
  "seq": 2,
  "base": 1,
  "baseBytes": 20480,
  "baseSha256": "…",
  "prefixBytes": 18342,
  "suffixBytes": 1204,
  "removeBytes": 934,
  "insertBase64": "CiAg…",
  "insertBytes": 812,
  "resultBytes": 20358,
  "resultSha256": "…"
}
```

回放：

```text
result = base[0 .. prefixBytes]
       + base64decode(insertBase64)
       + base[baseBytes - suffixBytes ..]
```

再校验 `result.length === resultBytes` 和 `sha256(result) === resultSha256`。

人看格式是把两边 JSON 递归排序 key、格式化后生成的 unified diff，只用于阅读；机器格式才是精确来源。

## 思考内容

插件记录的是线上请求，所以只有 OpenCode 真的把思考发回去时，diff 里才会出现。同一模型、同一协议下，OpenCode 会回放带签名或加密的 reasoning；切换模型会丢弃 native 状态，最多保留可读的 reasoning 文本。压缩后的 checkpoint 只保留摘要和可见文本，不保留旧的 thinking 块。

## 压缩识别

压缩可能在前台执行、后台预计算后换入，或由 provider native 完成。插件不依赖 compaction 请求或异步事件来判断链是否重置，而是比较每条 primary 请求的 canonical messages 与上一条 primary：

- 是前缀扩展：正常 step，记增量；
- 否则：上下文被重写，记全量。

这样能覆盖摘要压缩、native 压缩、历史裁剪和 revert；后台摘要被丢弃时不会误判；对话中途压缩也不会新开 exchange。

## HTTP RPC

插件注册 `max10240.session-record`，OpenCode server 暴露为
`POST /api/rpc/max10240.session-record/<method>`，body 为 `{ "input": … }`。

| 方法 | 输入 | 结果 |
| --- | --- | --- |
| `start` | `{ sessionID, directory? }` | `{ recording }` |
| `stop` | `{ recordingID?, sessionID? }` | `{ recording }` |
| `list` | `{ sessionID?, active? }` | `{ recordings }` |
| `get` | `{ recordingID }` | `{ recording }` |
| `remove` | `{ recordingID }` | `{ removed }` |
| `status` | `{ sessionID }` | `{ active, interrupted }` |

```sh
curl -sS -X POST 'http://127.0.0.1:4096/api/rpc/max10240.session-record/start' \
  -H 'content-type: application/json' \
  -d '{"input":{"sessionID":"ses_abc123"}}'
```

如果 session 位于另一个已加载项目，加上 `?location[directory]=/path/to/project`。

## 说明

- 每个 session 同时只允许一个 active 录制；历史录制不限。
- 如果面板提示 server 插件未加载，说明当前运行的 OpenCode server 早于该插件（或该 location 在插件加入前已激活）。更新 Unicorn 后重启 OpenCode 让 server 重新加载。
- 重启时未完成的录制会显示为 `interrupted`，不会自动续录。
- 不允许删除 active 录制，先停止再删。
- 录制默认保存在临时目录；可用 `directory` 或开始面板指定其他根目录。自定义根目录会按项目记住，重启后仍能列出。
- 录制包含完整的模型输入，包括用户和工具内容。请把输出根目录视为私有目录；插件创建的目录权限为 `0700`，文件权限为 `0600`。
- 已在 OpenCode `v2.4.5` 上验证。
