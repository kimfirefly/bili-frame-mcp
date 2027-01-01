# bili-frame-mcp

An MCP (Model Context Protocol) stdio server for Bilibili that gives the **calling model the actual video frames to look at itself**, instead of returning only a text summary or another model's description.

中文文档见 [README.zh.md](./README.zh.md).

It has **zero runtime npm dependencies** (Node.js built-ins only) and uses the standard MCP stdio JSON-RPC protocol.

## How it works

Pipeline:

```
Bilibili URL / BV id / local video path
        │
        ├─► Bilibili public web API → metadata (title, uploader, pages) + CC/AI subtitles
        │
        └─► yt-dlp download (720p cap) → ffmpeg extract still frames (JPEG)
                                              │
                                              ▼
                    MCP tool result: [ text context, image block, image block, ... ]
```

Compared with other approaches to "watching video":

| Approach | What the calling model receives | External vision model needed? | Vision model API key needed? |
|---|---|---|---|
| Transcript / summary-only Bilibili MCPs | Text transcript or summary only (misses visuals without subtitles) | Sometimes | Depends |
| Frame-extraction + external vision model relay | Another model's text description of the frames | Yes | Yes |
| **bili-frame-mcp** | **The actual JPEG frames as MCP `image` content blocks**, plus metadata and Bilibili subtitles | **No — the calling host model sees the frames itself** | **No** |

Why this matters: the host model can directly inspect on-screen text, UI layouts, slides, diagrams, and scene details rather than relying on a second model's paraphrase. Bilibili's own CC/AI subtitles are also passed through as structured text when available, which is usually more accurate than reading burned-in subtitles from pixels.

### Important limitations of the model's "vision"

- The model sees a **sequence of sampled still frames**, not continuous video. Fast motion, brief events, or exact timing between samples can be missed.
- This server does **not** transcribe audio tracks or do speech-to-text. It relies on Bilibili's own subtitles when they exist; silent segments have no text equivalent.
- Each frame costs image tokens in the host model's context. Use `max_frames`, `max_width`, and `begin`/`end` to control cost on long videos.

## External dependencies

You must install these yourself; none are bundled:

| Tool | Required? | Purpose | Install examples |
|---|---|---|---|
| Node.js >= 20 | Yes | Runs the server | https://nodejs.org/ |
| `yt-dlp` | Yes for Bilibili downloads and fallback metadata | Downloads Bilibili video and merges audio/video via ffmpeg | `pip install -U yt-dlp`, official binary from https://github.com/yt-dlp/yt-dlp, `brew install yt-dlp`, `apt install yt-dlp` |
| `ffmpeg` | Yes for frame extraction and stream merging | Extracts JPEG still frames | https://ffmpeg.org/download.html, `apt install ffmpeg`, `brew install ffmpeg`, `winget install ffmpeg` |
| `ffmpeg` / `ffprobe` | Recommended (ships with ffmpeg) | Probes local file duration/resolution without yt-dlp | Included with standard ffmpeg builds |

Notes:

- A full-featured ffmpeg build is recommended (some editor-bundled minimal builds lack encoders needed for merging formats).
- On Windows, tool paths should point to `.exe` binaries (the server spawns processes directly without a shell).

### Binary lookup order

For each binary, the server checks environment variables first, then `PATH`:

1. `yt-dlp`: `YTDLP_BIN` → `YTDLP` → `PATH` (`yt-dlp.exe` / `yt-dlp`)
2. `ffmpeg`: `FFMPEG_BIN` → `FFMPEG` → `PATH` (`ffmpeg.exe` / `ffmpeg`)
3. `ffprobe`: `FFPROBE_BIN` → `FFPROBE` → sibling `ffprobe` next to the resolved `ffmpeg` → `PATH`

If a required binary cannot be found, the tool call returns a normal MCP tool result with `isError: true` and a message explaining how to install the tool or set the environment variable. The stdio server process does **not** crash or exit.

## Login cookie and subtitle access limits

- **Metadata** (`/x/web-interface/view`) works anonymously for public videos and requires no API key.
- **Subtitles** are fetched from `/x/player/v2` and the subtitle body URL. By default **no Cookie is sent**.
  - In practice, anonymous `/x/player/v2` requests often return an **empty subtitle list even when a video has CC subtitles**, or return only a subset. If `fetchSubtitles` finds nothing or fails, the server degrades gracefully and still returns video frames.
  - To let the server request subtitles visible to your own logged-in account, set the `BILI_COOKIE` environment variable to your browser's Bilibili Cookie header value. Treat this value as a secret; never commit it.
- **Premium (大会员) or paid content**: this server does not bypass paywalls or membership checks. If your account cannot watch or access subtitles for a video, neither can this server.
- **yt-dlp download quality without login**: Bilibili frequently limits anonymous downloads to lower resolutions (often around 360p–480p, though `downloadVideo` requests up to 720p) and may apply rate-limiting (HTTP 412) to unauthenticated traffic.

## MCP client configuration

The server speaks standard newline-delimited JSON-RPC 2.0 over stdio. Only `stdout` carries protocol messages; optional debug logs go to `stderr`.

Generic `mcpServers` configuration (replace `/path/to/bili-frame-mcp/server.mjs` with the real absolute path on your machine; on Windows a path like `C:/path/to/bili-frame-mcp/server.mjs` or `C:\\path\\to\\bili-frame-mcp\\server.mjs` also works):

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

If `node` is not on your client's PATH, set `"command"` to the full path of `node` (or `node.exe`). You can omit `YTDLP_BIN` / `FFMPEG_BIN` from `env` when `yt-dlp` and `ffmpeg` are already on PATH.

### Host compatibility for image results

**This is the most important compatibility point:** the MCP server emits standard `{ "type": "image", "data": "<base64>", "mimeType": "image/jpeg" }` blocks, but **whether the calling model actually receives those pixels depends entirely on the MCP host/client and its media-handling pipeline**.

| MCP host | Status | Details |
|---|---|---|
| Cherry Studio | Verified (2.1.10) | Its internal tool-result media routing converts MCP `image` blocks into user-message image parts for image-capable models (tested over an Anthropic-messages style endpoint). Restart Cherry Studio after adding the server; its MCP server list is enumerated at startup. If your model/endpoint route does not accept image input, images will not reach the model. |
| Kimi Code | Unverified for this server | Depends on whether the host forwards tool-result `image` blocks to the selected multimodal model. |
| Claude Code | Unverified for this server | Depends on client version and model configuration. |
| Codex CLI / other CLI agents | Unverified for this server | Many CLI-oriented MCP clients serialize only `text` blocks and drop or placeholder-replace `image` blocks. |

Before relying on `watch_bilibili` in a client:

1. Confirm the client passes MCP tool-result `image` blocks into the model request (some hosts replace them with placeholder strings such as `[Image: image/jpeg]`).
2. Confirm the selected model actually accepts image input.
3. Set a generous tool timeout (e.g. 300–600 seconds) if your client supports it: downloading and merging a video can take tens of seconds, and long tasks run in a serialized tool queue.

## Tools

### `watch_bilibili`

Downloads (or reads locally) a video, extracts JPEG frames, and returns a text context block followed by the extracted `image` blocks.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `url` | string | Yes | — | Bilibili video URL (including `?p=N` for multi-part videos), BV id (e.g. `BV14mez6VEG9`), `av` id, or a local video absolute path / `file:///` URL |
| `question` | string | No | Auto description prompt | Question for the model to answer from the frames. Including known title/character names helps accuracy |
| `max_frames` | integer | No | `12` | Maximum frames to extract. Clamped to `1`–`40` |
| `fps` | number | No | Auto | Explicit sampling rate in fps. If omitted and `max_frames` is given, `fps = max_frames / span`; otherwise an adaptive rate is chosen. Clamped to `0.05`–`10` |
| `begin` | number | No | `0` | Start time in seconds |
| `end` | number | No | Video end | End time in seconds |
| `max_width` | integer | No | `640` | Output frame width in pixels. Clamped to `240`–`1920` |
| `subtitles` | boolean | No | `true` | Whether to fetch Bilibili subtitles (Bilibili URLs only) |

Adaptive default sampling interval when `fps` is omitted and `max_frames` is not specified: target gap is ~2.5s for spans ≤30s, ~4s for spans ≤90s, and ~6s for longer spans, capped by `max_frames`.

Automatic payload protection: after extraction, if the combined base64 size of all frames exceeds **3.2 MB** (a safety margin below common 4 MB request-body limits), the server re-extracts at a smaller width (minimum 240 px) so the whole response is not rejected by the host.

### `probe_bilibili`

Returns metadata as a single `text` block without downloading or extracting frames. Much faster when you only want to inspect a video before watching it.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `url` | string | Yes | Bilibili video URL, BV id, `av` id (in URL form), or local video path |

For Bilibili URLs it returns title, uploader, duration, view count, canonical page URL, subtitle availability (including a note when subtitles may be hidden behind login), multi-page (`分P`) list, and truncated description. For local files it returns duration, resolution, and whether an audio track exists (via `ffprobe`, falling back to `yt-dlp`).

## Environment variables

| Variable | Aliases also accepted | Default | Description |
|---|---|---|---|
| `YTDLP_BIN` | `YTDLP` | Look up `yt-dlp` on PATH | Path to `yt-dlp` binary (or its containing directory) |
| `FFMPEG_BIN` | `FFMPEG` | Look up `ffmpeg` on PATH | Path to `ffmpeg` binary (or its containing directory) |
| `FFPROBE_BIN` | `FFPROBE` | Sibling of `ffmpeg`, then PATH | Path to `ffprobe` binary |
| `BILI_COOKIE` | `BILIBILI_COOKIE` | Empty (anonymous) | Optional Cookie header value sent to Bilibili web APIs for subtitles visible to your account. Keep it secret |
| `BILI_MCP_WORKDIR` | `VIDEO_TMP` | `os.tmpdir()/bili-frame-mcp` | Root directory for per-request download/frame workdirs |
| `BILI_MCP_KEEP` | `VIDEO_KEEP` | Unset (auto-clean) | Set to `"1"` to keep per-request subdirectories after a call returns (useful for debugging or inspecting downloaded videos) |
| `BILI_MCP_DEBUG` | `VIDEO_DEBUG` | Unset | Set to `"1"` to write diagnostic logs to **stderr** only |

## Work directory, caching, and disk usage

- **Nothing is written to the repository directory**, and **importing the module does not create any directory**. Workdirs are created with `mkdirSync(..., { recursive: true })` only when `watch_bilibili` actually runs.
- Default work root: `os.tmpdir()/bili-frame-mcp` (e.g. `%TEMP%\bili-frame-mcp` on Windows, `/tmp/bili-frame-mcp` on Linux).
- Each call uses a subfolder named by a hash of `(url, begin, end, max_frames, fps, max_width)`.
- By default, that per-call subfolder is **deleted in a `finally` block** when the call finishes or errors. Downloaded videos and frames are therefore normally cleaned up automatically.
- If `BILI_MCP_KEEP=1` is set, or the process is forcibly killed (crash / SIGKILL / Task Manager termination) before cleanup, subfolders containing downloaded videos and JPEG frames remain on disk. Each kept video can be tens to hundreds of MB at 720p.
- To clean up manually, stop active calls and delete the contents of your `BILI_MCP_WORKDIR` (or `os.tmpdir()/bili-frame-mcp`).

## Protocol design notes

- **Zero npm runtime dependencies**: `package.json` has `"dependencies": {}`. Just run `node server.mjs`.
- **Stdout purity**: `process.stdout` is written only by the JSON-RPC response/notification writer. Errors from tools become `{ isError: true, content: [{ type: "text", ... }] }` results instead of unhandled exceptions that kill the stdio process.
- **Control-plane responsiveness**: `initialize`, `ping`, `tools/list`, and `notifications/*` are answered immediately without entering the `tools/call` queue. Long downloads therefore do not starve host health-check `ping` requests (which otherwise can cause a host to declare the server dead and abort in-flight tool calls). Only `tools/call` requests are serialized against each other.

## Running tests

Tests are offline-only (they do not contact Bilibili) and use Node's built-in `node:test` runner:

```bash
npm test
# or directly:
node --test test/*.test.mjs
```

What is covered:

1. `test/protocol.test.mjs` — spawns `node server.mjs` as a real child process, performs `initialize` → `notifications/initialized` → `ping` → `tools/list` → error-isolation `tools/call`s (including missing `yt-dlp`/`ffmpeg` on an empty PATH returning `isError: true`), and asserts that **every line on stdout is valid JSON-RPC 2.0**.
2. `test/parse.test.mjs` — pure offline unit tests for BV id, `av` id, `?p=N` part parsing, URL normalization, subtitle formatting, and binary resolver error messages (`fetch` is stubbed to throw so accidental network calls fail immediately).
3. `test/extract.test.mjs` — if `ffmpeg` is available (via env or PATH), generates a 1-second solid-color MP4 in the system temp directory with `ffmpeg -f lavfi`, extracts frames, checks JPEG magic bytes (`FF D8 FF`) and MCP `image` block base64 payloads, verifies workdir cleanup, and deletes all temporary files afterwards. If `ffmpeg` is unavailable, this single test is explicitly skipped (`t.skip`); protocol tests never skip.

### Continuous integration

The workflow file is stored at [`ci/test.yml`](./ci/test.yml) so it does not run unexpectedly before you are ready. To enable GitHub Actions for a repository, copy it into place:

```bash
mkdir -p .github/workflows
cp ci/test.yml .github/workflows/test.yml
```

It runs on `ubuntu-latest` with Node 20, installs `ffmpeg` and `yt-dlp` via `apt`, and runs `npm test`.

## Compliance and acceptable use

- Use this tool only to download and inspect public videos (or local files) that **you are authorized to view and download**.
- Comply with the **Bilibili Terms of Service**, Bilibili's robots and rate-limiting policies, and applicable **copyright laws**. Do not use it for bulk scraping, redistribution of downloaded videos, or commercial misuse of others' content.
- Do **not** use it to circumvent paywalls, premium (大会员) restrictions, DRM, or access controls. Providing a Cookie is solely for accessing content and subtitles your own account is already authorized to see.
- Downloaded frames and subtitles belong to their respective rights holders; you are responsible for how you use and store them.

## License

MIT — see [LICENSE](./LICENSE).
