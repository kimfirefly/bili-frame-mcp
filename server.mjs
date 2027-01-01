#!/usr/bin/env node
// bili-frame-mcp — MCP server (stdio) that downloads Bilibili videos with yt-dlp,
// extracts still frames with ffmpeg, and returns the real JPEG frames directly as
// MCP `image` content blocks for the calling model to inspect itself, alongside
// Bilibili metadata and CC/AI subtitles when available. No external vision API is used.

import { mkdirSync, existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";

import { startMcpServer } from "./lib/server.mjs";
import { probeVideo, downloadVideo, extractFrames, fileSize, resolveFfmpeg, probeLocal } from "./lib/media.mjs";
import { fetchMeta, fetchSubtitles, subtitlesToText, pageUrl, parseBvid, partFromUrl } from "./lib/bili.mjs";

const SERVER_NAME = "bili-frame-mcp";
const SERVER_VERSION = "0.1.0";

function workRoot() {
  return process.env.BILI_MCP_WORKDIR || process.env.VIDEO_TMP || join(tmpdir(), "bili-frame-mcp");
}
function keepWork() {
  return process.env.BILI_MCP_KEEP === "1" || process.env.VIDEO_KEEP === "1";
}
function debugOn() {
  return process.env.BILI_MCP_DEBUG === "1" || process.env.VIDEO_DEBUG === "1";
}
function log(...a) {
  if (debugOn()) process.stderr.write(`[${SERVER_NAME}] ` + a.join(" ") + "\n");
}

export function isLocalInput(input) {
  const s = String(input || "").trim();
  return /^file:\/\//i.test(s) || /^[a-zA-Z]:[\\/]/.test(s) || s.startsWith("\\\\") ||
    (process.platform !== "win32" && s.startsWith("/"));
}

/** file:/// URL or filesystem path -> native absolute path for ffmpeg/ffprobe. */
export function normalizeLocalPath(input) {
  const s = String(input || "").trim();
  if (/^file:\/\//i.test(s)) {
    try { return fileURLToPath(s); } catch {}
    const decoded = decodeURIComponent(s.replace(/^file:\/\//i, ""));
    if (process.platform === "win32") {
      return decoded.replace(/^\//, "").replace(/\//g, "\\");
    }
    return decoded.startsWith("/") ? decoded : "/" + decoded;
  }
  return process.platform === "win32" ? s.replace(/\//g, "\\") : s;
}

export const TOOLS = [
  {
    name: "watch_bilibili",
    description:
      "Watch a Bilibili video and answer questions about it. Downloads with yt-dlp, extracts still frames with ffmpeg, " +
      "and returns the actual frames as MCP image blocks for you to look at yourself (no external vision model is called). " +
      "Also fetches Bilibili CC/AI subtitles and metadata when available. " +
      "Also supports local video files via absolute path or file:/// URL. " +
      "Note: you see sampled still frames, not continuous video, so brief or fast actions may be missed.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Bilibili video URL (supports ?p=N), BV id (e.g. BV14mez6VEG9), av id, or local video absolute path / file:/// URL",
        },
        question: {
          type: "string",
          description: "Question to answer about the video. Defaults to describing what happens in the frames.",
        },
        max_frames: { type: "integer", description: "Maximum number of frames to extract (default 12, range 1-40)" },
        fps: { type: "number", description: "Frame sampling rate in fps. Omit to auto-calculate from duration and max_frames" },
        begin: { type: "number", description: "Start time in seconds (default 0)" },
        end: { type: "number", description: "End time in seconds (default: video duration)" },
        max_width: { type: "integer", description: "Frame resize width in px (default 640, range 240-1920)" },
        subtitles: { type: "boolean", description: "Whether to fetch Bilibili CC/AI subtitles (default true)" },
      },
      required: ["url"],
    },
  },
  {
    name: "probe_bilibili",
    description:
      "Get Bilibili video metadata only (title, duration, uploader, pages, whether subtitles exist, view count, description) " +
      "without downloading or extracting frames. Also accepts a local video path.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Bilibili video URL, BV id, av id (or URL), or local video absolute path" },
      },
      required: ["url"],
    },
  },
];

function buildContext(meta, subs) {
  const parts = [];
  if (meta) {
    if (meta.title) parts.push(`Title: ${meta.title}`);
    if (meta.uploader) parts.push(`Uploader: ${meta.uploader}`);
    if (meta.desc && meta.desc !== "-") {
      const d = meta.desc.replace(/\s+/g, " ").slice(0, 400);
      if (d) parts.push(`Description: ${d}`);
    }
  }
  const subText = subtitlesToText(subs);
  if (subText) parts.push(`Bilibili subtitles (original text, may contain transcription errors):\n${subText}`);
  return parts.length ? `[Known context]\n${parts.join("\n")}\n\n` : "";
}

export async function watchBilibili(args, ctx) {
  const t0 = Date.now();
  const url = String(args.url || "").trim();
  if (!url) throw new Error("Missing required argument: url");

  const isLocal = isLocalInput(url);
  let meta = null;
  let subs = [];
  let localInfo = null;

  if (!isLocal) {
    try {
      meta = await fetchMeta(url);
      log("meta:", meta.title, meta.duration + "s");
      if (args.subtitles !== false) {
        subs = await fetchSubtitles(meta.bvid, meta.cid);
        log("subtitles:", subs.length);
      }
    } catch (e) {
      log("metadata API failed, falling back to yt-dlp:", e.message);
    }
  } else {
    const localPath = normalizeLocalPath(url);
    if (!existsSync(localPath)) throw new Error(`Local video file not found: ${localPath}`);
    localInfo = await probeLocal(localPath);
    log("local:", localInfo && `${localInfo.duration}s ${localInfo.width}x${localInfo.height}`);
  }

  if (!meta && (!isLocal || !localInfo)) {
    try {
      const p = await probeVideo(url);
      meta = { title: p.title, uploader: p.uploader, duration: p.duration, desc: "", bvid: parseBvid(url), cid: null, pages: [] };
    } catch (e) {
      log("metadata via yt-dlp failed:", e.message);
    }
  }

  if (localInfo && localInfo.duration > 0) {
    meta = {
      ...(meta || { uploader: "local file", desc: "", bvid: null, cid: null, pages: [] }),
      title: (localInfo.title || meta?.title || "Local video"),
      duration: localInfo.duration,
      uploader: meta?.uploader && meta.uploader !== "NA" ? meta.uploader : "local file",
    };
  }

  const dur = meta?.duration && meta.duration > 0 ? meta.duration : 60;
  const begin = Math.max(0, Number.isFinite(Number(args.begin)) ? Number(args.begin) : 0);
  const end = args.end != null && Number.isFinite(Number(args.end)) ? Number(args.end) : null;
  const span = end != null ? Math.max(0.1, end - begin) : Math.max(0.1, dur - begin);

  const explicitFrames = args.max_frames != null;
  const maxFrames = Math.max(1, Math.min(40, Number(args.max_frames) || 12));
  const targetGap = span <= 30 ? 2.5 : span <= 90 ? 4 : 6;
  let fps;
  if (args.fps != null && Number.isFinite(Number(args.fps)) && Number(args.fps) > 0) {
    fps = Number(args.fps);
  } else if (explicitFrames) {
    fps = maxFrames / span;
  } else {
    fps = Math.min(maxFrames / span, 1 / targetGap);
  }
  fps = Math.max(0.05, Math.min(10, fps));
  const maxWidth = Math.max(240, Math.min(1920, Number(args.max_width) || 640));

  const tag = createHash("sha1")
    .update(`${url}|${begin}|${end}|${maxFrames}|${fps}|${maxWidth}`)
    .digest("hex").slice(0, 12);
  const dir = join(workRoot(), tag);
  mkdirSync(dir, { recursive: true });

  try {
    ctx?.progress?.({ done: 10, total: 100, message: isLocal ? "Reading local video..." : "Downloading video..." });

    const cached = readdirSync(dir).find(n => /^v\.(mp4|mkv|webm|mov)$/i.test(n));
    let video;
    if (isLocal) {
      video = normalizeLocalPath(url);
    } else if (cached) {
      video = join(dir, cached);
    } else {
      video = await downloadVideo(url, dir, { maxHeight: 720 });
    }
    const tDownload = Date.now();

    ctx?.progress?.({ done: 60, total: 100, message: "Extracting frames..." });
    let frames = await extractFrames(video, dir, { fps, maxFrames, begin, end, maxWidth });
    let tFrames = Date.now();
    let usedWidth = maxWidth;

    // Keep base64 payload comfortably under common host request-size caps (~4 MB).
    const PAYLOAD_LIMIT = 3.2 * 1024 * 1024;
    let totalBytes = frames.reduce((a, f) => a + fileSize(f), 0);
    let b64Len = Math.ceil(totalBytes * 4 / 3);
    if (b64Len > PAYLOAD_LIMIT) {
      const shrinkTo = Math.max(240, Math.floor(maxWidth * Math.sqrt(PAYLOAD_LIMIT / b64Len) * 0.9));
      log(`payload ${(b64Len / 1048576).toFixed(1)}MB exceeds limit, re-extracting at width ${maxWidth} -> ${shrinkTo}`);
      frames = await extractFrames(video, dir, {
        fps, maxFrames, begin, end, maxWidth: shrinkTo,
      });
      usedWidth = shrinkTo;
      tFrames = Date.now();
      totalBytes = frames.reduce((a, f) => a + fileSize(f), 0);
      b64Len = Math.ceil(totalBytes * 4 / 3);
    }

    const head = meta?.title
      ? `[${meta.title}]${meta.pages?.length > 1 ? ` (P${meta.page})` : ""}\n` +
        (isLocal
          ? `Local file | duration ${meta.duration || "?"}s` +
            (localInfo?.width ? ` | ${localInfo.width}x${localInfo.height}` : "") +
            (localInfo?.hasAudio === false ? " | no audio track" : "") + "\n"
          : `Uploader ${meta.uploader || "?"} | duration ${meta.duration || "?"}s` +
            (meta.url ? ` | ${meta.url}` : "") + "\n")
      : "";

    const ask = (args.question && String(args.question).trim()) ||
      "Describe what happens in this clip in chronological order.";
    const gap = frames.length > 1 ? (span / (frames.length - 1)).toFixed(2) : "0";
    const body =
      buildContext(meta, subs) +
      `The following are ${frames.length} still frames extracted in chronological order, spaced about ${gap} seconds apart.\n` +
      `Answer the question by looking directly at these images. State uncertainty explicitly instead of guessing.\n\n` +
      `Question: ${ask}\n`;

    const stat =
      `\n--\nExtracted ${frames.length} frame(s) (spacing ~${gap}s, width ${usedWidth}px` +
      (begin || end ? `, range ${begin}~${end ?? dur}s` : "") + `)` +
      (subs.length ? ` | ${subs.length} subtitle lines` : " | no subtitles fetched (none exist or login required)") +
      `\nElapsed: download/read ${((tDownload - t0) / 1000).toFixed(1)}s, extract ${((tFrames - tDownload) / 1000).toFixed(1)}s` +
      `\nffmpeg: ${resolveFfmpeg()}`;

    return {
      content: [
        { type: "text", text: head + body + stat },
        ...frames.map(f => ({
          type: "image",
          data: readFileSync(f).toString("base64"),
          mimeType: "image/jpeg",
        })),
      ],
    };
  } finally {
    if (!keepWork()) {
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    } else {
      log("kept workdir:", dir);
    }
  }
}

export async function probeBilibili(args) {
  const url = String(args.url || "").trim();
  if (!url) throw new Error("Missing required argument: url");

  if (isLocalInput(url)) {
    const localPath = normalizeLocalPath(url);
    if (!existsSync(localPath)) throw new Error(`Local video file not found: ${localPath}`);
    const info = await probeLocal(localPath);
    if (info) {
      return {
        content: [{
          type: "text",
          text: `Local file: ${localPath}\nDuration: ${info.duration}s\nResolution: ${info.width}x${info.height}\nAudio track: ${info.hasAudio ? "yes" : "no"}`,
        }],
      };
    }
    const p = await probeVideo(url);
    return {
      content: [{ type: "text", text: `Local file: ${url}\nDuration: ${p.duration}s\nResolution: ${p.resolution}` }],
    };
  }

  const meta = await fetchMeta(url);
  const subs = await fetchSubtitles(meta.bvid, meta.cid);
  const lines = [
    `[${meta.title}]`,
    `Uploader: ${meta.uploader}`,
    `Duration: ${meta.duration}s`,
    `Views: ${meta.view}`,
    `URL: ${pageUrl(meta.bvid, partFromUrl(url) || meta.page)}`,
    `Subtitles: ${subs.length ? `yes (${subs.length} lines)` : "none visible anonymously (none exist, or a logged-in BILI_COOKIE is required)"}`,
  ];
  if (meta.pages?.length > 1) {
    lines.push(`Pages (${meta.pages.length}):`);
    for (const p of meta.pages) lines.push(`  P${p.page} ${p.part} (${p.duration}s)`);
  }
  if (meta.desc && meta.desc !== "-") lines.push(`Description: ${meta.desc.slice(0, 300)}`);
  return { content: [{ type: "text", text: lines.join("\n") }] };
}

export function startServer() {
  startMcpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
    tools: TOOLS,
    onLog: debugOn() ? (...a) => log(...a) : undefined,
    callTool: async (name, args, ctx) => {
      if (name === "watch_bilibili") return watchBilibili(args, ctx);
      if (name === "probe_bilibili") return probeBilibili(args);
      throw new Error("Unknown tool: " + name);
    },
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) startServer();
