# bili-frame-mcp

一个把 **B 站视频的真实抽帧画面直接交给调用方模型自己看** 的 MCP（Model Context Protocol）stdio 服务器，而不是只返回一段文字摘要或另一个视觉模型的二手描述。

English README: [README.md](./README.md)

**零第三方 npm 运行时依赖**（只用 Node 内置模块），通过标准 MCP stdio（JSON-RPC 2.0）通信。

## 工作原理

处理链路：

```
B站链接 / BV号 / 本地视频路径
        │
        ├─► B站公开 Web API → 元数据（标题/UP主/分P）+ CC/AI 字幕
        │
        └─► yt-dlp 下载（上限 720p）→ ffmpeg 抽静帧（JPEG）
                                              │
                                              ▼
                     MCP 工具结果：[ text 上下文, image 块, image 块, ... ]
```

和其他「让模型看视频」方式的对比：

| 方式 | 调用方模型拿到什么 | 需要外部视觉模型？ | 需要视觉模型 API Key？ |
|---|---|---|---|
| 只给文字转录/摘要的 B 站 MCP | 纯文本转录或摘要（没字幕的画面信息全丢） | 有时需要 | 视方案而定 |
| 抽帧 + 外部视觉模型转述 | 外部视觉模型看完图后写的一段文字结论 | 是 | 是 |
| **bili-frame-mcp** | **真实 JPEG 帧的 MCP `image` 内容块** + 元数据 + B 站自带字幕 | **不需要——调用方宿主模型自己看图** | **不需要** |

直接看图的好处：模型能亲眼核对画面里的文字、界面布局、课件、图表和场景细节，而不是依赖另一个模型的转述。B 站自带的 CC/AI 字幕若能取到，也会作为带时间戳的结构化原文一起返回（通常比从画面里 OCR 字幕更准）。

### 「看视频」的真实边界

- 模型看到的是 **每隔一段时间采样的静帧序列**，不是连续视频。快速动作、一闪而过的事件、精确到秒的时点可能漏掉。
- 本项目 **不做音轨转写 / 语音识别**。没有 B 站自带字幕的段落没有对应的文字稿。
- 每张图都会消耗宿主模型的图像 token。长视频请用 `max_frames`、`max_width` 和 `begin` / `end` 控制开销。

## 外部工具依赖

以下工具需要用户自行安装，仓库不打包二进制：

| 工具 | 是否必需 | 作用 | 安装示例 |
|---|---|---|---|
| Node.js >= 20 | 必需 | 运行服务器 | https://nodejs.org/ |
| `yt-dlp` | 下载 B 站视频及回退元数据探测时需要 | 下载视频并通过 ffmpeg 合并音视频 | `pip install -U yt-dlp`、https://github.com/yt-dlp/yt-dlp 官方二进制、`brew install yt-dlp` 等 |
| `ffmpeg` | 必需（抽帧与合并音视频） | 抽取 JPEG 静帧 | https://ffmpeg.org/download.html、`apt install ffmpeg`、`brew install ffmpeg`、`winget install ffmpeg` |
| `ffprobe` | 推荐（通常随 ffmpeg 一起安装） | 不经过 yt-dlp 直接探测本地视频时长/分辨率 | 标准 ffmpeg 发行包自带 |

注意：

- 建议使用**全功能版 ffmpeg**（某些剪辑软件自带的精简定制版缺少合并音视频所需的编码器）。
- Windows 下环境变量最好指向 `.exe` 可执行文件（本服务直接 spawn，不经过 shell，无法直接运行 `.cmd` / `.bat` 包装脚本）。

### 工具二进制定位顺序

每个工具都先查环境变量，再查系统 `PATH`：

1. `yt-dlp`：`YTDLP_BIN` → `YTDLP` → `PATH`（`yt-dlp.exe` / `yt-dlp`）
2. `ffmpeg`：`FFMPEG_BIN` → `FFMPEG` → `PATH`（`ffmpeg.exe` / `ffmpeg`）
3. `ffprobe`：`FFPROBE_BIN` → `FFPROBE` → 已定位到的 `ffmpeg` 同目录下的 `ffprobe` → `PATH`

找不到必需工具时，工具调用会返回普通的 MCP 错误结果（`isError: true`，文本里写清安装方式或该设置哪个环境变量），**stdio 服务器进程本身不会崩溃退出**。

## 登录 Cookie、字幕权限与清晰度限制

- **元数据接口**（`/x/web-interface/view`）：公开视频匿名即可访问，不需要任何 API Key。
- **字幕接口**（`/x/player/v2` 及字幕 JSON 地址）：默认 **不携带 Cookie**。
  - 实测经验上，匿名请求 `/x/player/v2` 经常即使视频有 CC 字幕也返回**空的字幕列表**，或只返回部分字幕（如 AI 字幕）。取不到字幕时 `fetchSubtitles` 会降级返回空数组，不影响继续抽帧看图。
  - 如果希望获取你本人账号登录后可见的字幕，可以把浏览器里的 B 站 Cookie 字符串通过环境变量 `BILI_COOKIE` 传给服务器。**Cookie 属于敏感凭证，切勿写进仓库或提交到公开配置里。**
- **大会员专享 / 付费内容**：本工具不绕过任何付费墙或会员校验。你的账号本身看不了或没有权限看的字幕，本服务同样拿不到。
- **yt-dlp 匿名下载清晰度**：B 站对未登录下载常限制在较低清晰度（常见 360p–480p，尽管代码请求的是最高 720p 的流），未登录请求也可能遇到 412 风控。

## MCP 客户端配置示例

服务器在 stdio 上跑标准换行分隔的 JSON-RPC 2.0：只有 `stdout` 输出协议消息，调试日志只写 `stderr`。

通用 `mcpServers` 配置（把 `/path/to/bili-frame-mcp/server.mjs` 换成你机器上的真实绝对路径；Windows 路径如 `C:/tools/bili-frame-mcp/server.mjs` 或 `C:\\tools\\bili-frame-mcp\\server.mjs` 均可）：

```json
{
  "mcpServers": {
    "bili-frame-mcp": {
      "command": "node",
      "args": ["/path/to/bili-frame-mcp/server.mjs"],
      "env": {
        "YTDLP_BIN": "yt-dlp",
        "FFMPEG_BIN": "ffmpeg"
      }
    }
  }
}
```

如果客户端的 `PATH` 里找不到 `node`，把 `"command"` 写成 `node`（或 `node.exe`）的完整路径。如果 `yt-dlp` 和 `ffmpeg` 已经在 `PATH` 里，可以省略 `env` 里的 `YTDLP_BIN` / `FFMPEG_BIN`。

### 宿主图片透传兼容性（重点）

**这一点决定了模型到底看不看得见图**：服务器发出的是符合 MCP 标准的 `{ "type": "image", "data": "<base64>", "mimeType": "image/jpeg" }` 内容块，但**宿主客户端是否把这些图片块真正塞进发给模型的请求里，完全取决于宿主自己的实现**。

| MCP 宿主 | 验证状态 | 说明 |
|---|---|---|
| Cherry Studio | 已实测（2.1.10） | 其内部工具结果媒体路由（`routeToolResultMedia`）会把 MCP `image` 块转换成 user 消息里的图片 part 发给多模态模型（在 Anthropic messages 格式线路上实测透传成功）。新增服务器后需**重启 Cherry Studio**（它的 MCP 列表在启动时枚举）。前提是你选用的模型与线路本身支持图像输入。 |
| Kimi Code | 未针对本项目实测 | 取决于该宿主是否把工具结果里的 `image` 块透传给所选多模态模型。 |
| Claude Code | 未针对本项目实测 | 取决于客户端版本与模型配置。 |
| Codex CLI / 其他命令行 Agent | 未针对本项目实测 | 不少面向命令行的 MCP 客户端只序列化 `text` 块，会把 `image` 块丢弃或替换成占位文本（如 `[Image: image/jpeg]`）。 |

在一个新客户端里使用前，请先确认三件事：

1. 该客户端会把 MCP 工具结果中的 `image` 块转成真正的图片输入，而不是替换成占位字符串。
2. 所选模型本身支持图像输入。
3. 如果客户端支持配置工具超时，建议设为 300–600 秒：下载合并视频可能要几十秒，且多个 `tools/call` 调用之间是串行排队的。

## 工具列表与参数

### `watch_bilibili`

下载（或读取本地）视频、抽取 JPEG 静帧，返回「一段文字上下文 + 若干 `image` 图片块」。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `url` | string | 是 | — | B 站视频链接（支持 `?p=N` 指定分 P）、BV 号（如 `BV14mez6VEG9`）、`av` 号、本地视频绝对路径或 `file:///` URL |
| `question` | string | 否 | 自动整体描述提示词 | 想让模型根据画面回答的问题。带上已知的作品名/角色名通常更准 |
| `max_frames` | integer | 否 | `12` | 最多抽多少帧，范围限制在 `1`–`40` |
| `fps` | number | 否 | 自动 | 显式抽帧频率。不给且给了 `max_frames` 时按 `max_frames / 区间秒数` 反推；都不给则自适应。最终限制在 `0.05`–`10` |
| `begin` | number | 否 | `0` | 从第几秒开始抽 |
| `end` | number | 否 | 视频结尾 | 抽到第几秒为止 |
| `max_width` | integer | 否 | `640` | 帧缩放宽度（像素），限制在 `240`–`1920` |
| `subtitles` | boolean | 否 | `true` | 是否尝试获取 B 站自带字幕（仅对 B 站链接有效） |

未显式指定 `fps` 和 `max_frames` 时的默认目标间隔：区间 ≤30 秒约 2.5 秒/张，≤90 秒约 4 秒/张，更长约 6 秒/张，并受 `max_frames` 上限约束。

**载荷自动保护**：抽完帧后先计算总 base64 体积，若超过 **3.2 MB**（给常见 4 MB 请求体上限留余量），会自动降低帧宽度（最低 240px）重新抽帧，避免整条请求因超限被宿主拒绝。

### `probe_bilibili`

只返回文本元数据，不下载视频、不抽帧。适合先看清楚视频信息再决定是否细看。

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `url` | string | 是 | B 站视频链接、BV 号、`av` 号（URL 形式亦可）或本地视频路径 |

B 站链接返回：标题、UP 主、时长、播放量、页面链接、字幕可见性（无字幕时会提示可能是登录限制）、分 P 列表与截断简介。本地文件返回：时长、分辨率、是否有音轨（优先走 `ffprobe`，失败再回退 `yt-dlp`）。

## 环境变量一览

| 变量 | 兼容别名 | 默认值 | 说明 |
|---|---|---|---|
| `YTDLP_BIN` | `YTDLP` | 在 `PATH` 中查找 `yt-dlp` | `yt-dlp` 可执行文件路径（或其所在目录） |
| `FFMPEG_BIN` | `FFMPEG` | 在 `PATH` 中查找 `ffmpeg` | `ffmpeg` 可执行文件路径（或其所在目录） |
| `FFPROBE_BIN` | `FFPROBE` | `ffmpeg` 同目录 → `PATH` | `ffprobe` 可执行文件路径 |
| `BILI_COOKIE` | `BILIBILI_COOKIE` | 空（匿名请求） | 可选：请求 B 站 Web API 时携带的 Cookie，用于获取你账号可见的字幕。请妥善保密 |
| `BILI_MCP_WORKDIR` | `VIDEO_TMP` | `os.tmpdir()/bili-frame-mcp`（即系统临时目录下的 `bili-frame-mcp`） | 每次调用临时工作目录的根目录 |
| `BILI_MCP_KEEP` | `VIDEO_KEEP` | 未设置（自动清理） | 设为 `"1"` 时保留每次调用的子目录（便于调试或查看下载的视频） |
| `BILI_MCP_DEBUG` | `VIDEO_DEBUG` | 未设置 | 设为 `"1"` 时输出诊断日志，**只写 `stderr`** |

## 缓存位置、清理方式与磁盘占用

- **绝不会写进仓库目录**，也**不会在 import 模块时创建目录**。只有 `watch_bilibili` 真正执行时才会 `mkdirSync(..., { recursive: true })`。
- 默认工作根目录是 `os.tmpdir()/bili-frame-mcp`（Windows 通常是 `%TEMP%\bili-frame-mcp`，Linux 通常是 `/tmp/bili-frame-mcp`）。
- 每次调用按 `(url, begin, end, max_frames, fps, max_width)` 的哈希建一个子目录。
- 默认在 `finally` 块里**自动删除本次调用的子目录**（无论成功还是报错），下载的视频和抽出的帧一般不留存。
- 如果设置了 `BILI_MCP_KEEP=1`，或者进程被强杀（崩溃 / SIGKILL / 任务管理器结束进程）来不及清理，包含视频和帧图片的子目录会留在磁盘上；720p 视频单个可能几十到几百 MB。
- 手动清理方法：在没有正在运行的工具调用时，直接删除 `BILI_MCP_WORKDIR`（或系统临时目录下 `bili-frame-mcp`）里面的内容即可。

## 协议层实现要点

- **零 npm 运行时依赖**：`package.json` 里 `"dependencies": {}`，克隆下来 `node server.mjs` 直接跑。
- **stdout 纯净**：`process.stdout` 只由 JSON-RPC 消息写出函数调用。工具内部错误统一包装为 `{ isError: true, content: [{ type: "text", ... }] }` 返回，不会抛未捕获异常把 stdio 进程搞挂。
- **控制面消息不被长任务饿死**：`initialize`、`ping`、`tools/list`、`notifications/*` 立即响应，不进 `tools/call` 串行队列。这样下载几十秒时宿主的 `ping` 健康检查仍能秒回（否则宿主可能误判连接死亡并连带 abort 正在跑的工具调用）。只有 `tools/call` 彼此串行。

## 运行测试

测试全部离线可跑（不访问 B 站外网接口），使用 Node 内置 `node:test`：

```bash
npm test
# 或直接：
node --test test/*.test.mjs
```

覆盖内容：

1. `test/protocol.test.mjs` — 真实拉起 `node server.mjs` 子进程，完成 `initialize` → `notifications/initialized` → `ping` → `tools/list` → 错误场景 `tools/call`（包括把 `PATH` 置为空目录模拟没有 `yt-dlp` / `ffmpeg` 时返回 `isError: true` 且服务不退出），并断言 **stdout 每一行都是合法的 JSON-RPC 2.0**。
2. `test/parse.test.mjs` — BV 号、`av` 号、`?p=N` 分 P、URL 规范化、字幕格式化与二进制查找报错的纯函数测试（测试期间把全局 `fetch` 替换为抛错函数，杜绝意外发起网络请求）。
3. `test/extract.test.mjs` — 如果环境里找得到 `ffmpeg`（环境变量或 `PATH`），用 `ffmpeg -f lavfi` 在系统临时目录生成 1 秒纯色 MP4，抽帧后检查 JPEG 魔数（`FF D8 FF`）、MCP `image` 块 base64 解码结果以及工作目录自动清理，测完删除全部临时文件。找不到 `ffmpeg` 时仅这一项显式 `t.skip`，协议测试绝不跳过。

### 持续集成（CI）

工作流文件放在 [`ci/test.yml`](./ci/test.yml)，不会在你准备好之前被 GitHub 自动执行。要启用 GitHub Actions，把它复制到标准位置即可：

```bash
mkdir -p .github/workflows
cp ci/test.yml .github/workflows/test.yml
```

该 workflow 在 `ubuntu-latest` 上使用 Node 20，通过 `apt` 安装 `ffmpeg` 和 `yt-dlp` 后运行 `npm test`。

## 合规声明

- 请仅使用本工具下载和查看 **你有权观看和下载** 的公开视频（或你自己的本地文件）。
- 请遵守 **哔哩哔哩服务条款（用户协议）**、B 站反爬与频率限制规则以及适用的 **著作权法律法规**。禁止用于批量爬取、二次分发下载的视频，或未经授权的商用。
- **不得**用于绕过付费墙、大会员限制、DRM 或其他访问控制。设置 `BILI_COOKIE` 仅用于访问你自己的账号本身就有权查看的内容与字幕。
- 抽出的画面和字幕的版权归原权利人所有，使用与保存方式由使用者自行负责。

## 许可证

MIT，见 [LICENSE](./LICENSE)。
