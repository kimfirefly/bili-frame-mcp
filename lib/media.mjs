// lib/media.mjs — yt-dlp download + ffmpeg frame extraction + ffprobe local probe

import { spawn } from "node:child_process";
import { readdirSync, mkdirSync, existsSync, statSync, accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

function searchPath(names) {
  const pathEnv = process.env.PATH || "";
  const dirs = pathEnv.split(delimiter).map(d => d.trim().replace(/^"|"$/g, "")).filter(Boolean);
  const mode = process.platform === "win32" ? constants.F_OK : constants.X_OK;
  for (const dir of dirs) {
    for (const name of names) {
      const full = join(dir, name);
      try {
        accessSync(full, mode);
        if (statSync(full).isFile()) return full;
      } catch {}
    }
  }
  return null;
}

function binaryNames(base) {
  if (process.platform !== "win32") return [base];
  // Prefer .exe: Node cannot spawn .cmd/.bat directly without a shell.
  return [`${base}.exe`, base];
}

function resolveFromEnv(envNames, label, base, installHint) {
  for (const key of envNames) {
    const val = String(process.env[key] || "").trim();
    if (!val) continue;
    const candidate = existsSync(val) && statSync(val).isDirectory()
      ? join(val, binaryNames(base)[0])
      : val;
    if (!existsSync(candidate)) {
      throw new Error(`${key} points to a non-existent path: ${candidate}`);
    }
    return candidate;
  }
  const found = searchPath(binaryNames(base));
  if (found) return found;
  throw new Error(
    `${label} not found. Install ${label} and make sure it is on PATH, or set ${envNames[0]} to its full path. ${installHint}`
  );
}

export function resolveYtDlp() {
  return resolveFromEnv(
    ["YTDLP_BIN", "YTDLP"],
    "yt-dlp",
    "yt-dlp",
    "Install from https://github.com/yt-dlp/yt-dlp (for example: pip install -U yt-dlp)."
  );
}

export function resolveFfmpeg() {
  return resolveFromEnv(
    ["FFMPEG_BIN", "FFMPEG"],
    "ffmpeg",
    "ffmpeg",
    "Install from https://ffmpeg.org/download.html or your package manager (apt/brew/choco)."
  );
}

export function resolveFfprobe() {
  const envVal = String(process.env.FFPROBE_BIN || process.env.FFPROBE || "").trim();
  if (envVal) return resolveFromEnv(["FFPROBE_BIN", "FFPROBE"], "ffprobe", "ffprobe", "Usually ships alongside ffmpeg.");
  const ffmpegPath = (() => { try { return resolveFfmpeg(); } catch { return null; } })();
  if (ffmpegPath && isAbsolute(ffmpegPath)) {
    const sibling = ffmpegPath.replace(/ffmpeg(\.exe)?$/i, process.platform === "win32" ? "ffprobe.exe" : "ffprobe");
    if (sibling !== ffmpegPath && existsSync(sibling)) return sibling;
  }
  const onPath = searchPath(binaryNames("ffprobe"));
  if (onPath) return onPath;
  throw new Error(
    "ffprobe not found. It normally ships with ffmpeg; make sure it is on PATH or set FFPROBE_BIN."
  );
}

export function run(cmd, args, { timeoutMs = 300000, env = null } = {}) {
  return new Promise((resolve, reject) => {
    const childEnv = Object.assign({}, process.env, {
      PYTHONIOENCODING: "utf-8",
      PYTHONUTF8: "1",
    }, env || {});
    let p;
    try {
      p = spawn(cmd, args, { windowsHide: true, env: childEnv, shell: false });
    } catch (e) {
      reject(e);
      return;
    }
    let out = "", err = "", settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { p.kill(); } catch {}
      reject(new Error(`Process timed out after ${timeoutMs}ms: ${cmd}`));
    }, timeoutMs);
    p.stdout.setEncoding("utf8");
    p.stderr.setEncoding("utf8");
    p.stdout.on("data", d => { out += d; });
    p.stderr.on("data", d => { err += d; });
    p.on("error", e => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Failed to launch ${cmd}: ${e.message}`));
    });
    p.on("close", code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, out, err });
    });
  });
}

/** Normalize a BV id / av id / URL / local path into something yt-dlp understands. */
export function normalizeUrl(input) {
  const s = String(input || "").trim();
  if (/^BV[0-9A-Za-z]{10}$/.test(s)) return `https://www.bilibili.com/video/${s}`;
  if (/^av\d+$/i.test(s)) return `https://www.bilibili.com/video/${s}`;
  if (/^[a-zA-Z]:[\\/]/.test(s)) {
    return "file:///" + s.replace(/\\/g, "/").replace(/^\/+/, "");
  }
  if (s.startsWith("file://")) return s;
  if (s.startsWith("/") && !s.startsWith("//")) return "file://" + s;
  return s;
}

/** Parse ?p=N explicitly: yt-dlp otherwise silently downloads only page 1. */
export function partOf(url) {
  const m = String(url || "").match(/[?&]p=(\d+)(?:&|#|$)/i);
  if (!m) return null;
  const n = Number.parseInt(m[1], 10);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

function partArgs(url) {
  const n = partOf(url);
  return n && n > 1 ? ["--playlist-items", String(n)] : [];
}

/** Probe remote media metadata with yt-dlp (no download). */
export async function probeVideo(url) {
  const bin = resolveYtDlp();
  const r = await run(bin, [
    "--no-warnings", "--skip-download", "--enable-file-urls",
    ...partArgs(url),
    "--print", "%(title)s\u001f%(duration)s\u001f%(uploader)s\u001f%(resolution)s\u001f%(webpage_url)s",
    normalizeUrl(url),
  ], { timeoutMs: 60000 });
  if (r.code !== 0) {
    throw new Error(`Metadata probe failed: ${(r.err || r.out).split("\n").filter(Boolean).slice(-2).join(" / ")}`);
  }
  const [title, duration, uploader, resolution, page] = r.out.trim().split("\u001f");
  return {
    title: (title || "").trim(),
    duration: Number(duration) || 0,
    uploader: (uploader || "").trim(),
    resolution: (resolution || "").trim(),
    url: (page || "").trim(),
  };
}

/** Download video into dir and return the saved file path. */
export async function downloadVideo(url, dir, { maxHeight = 720 } = {}) {
  mkdirSync(dir, { recursive: true });
  const ytdlp = resolveYtDlp();
  const ffmpeg = resolveFfmpeg();
  const args = [
    "--no-warnings", "--no-playlist", "--newline",
    "--enable-file-urls",
    ...partArgs(url),
    "--ffmpeg-location", ffmpeg,
    "-f", `bv*[height<=${maxHeight}]+ba/b[height<=${maxHeight}]/bv*+ba/b`,
    "--merge-output-format", "mp4",
    "-o", join(dir, "v.%(ext)s"),
    "--no-part",
    normalizeUrl(url),
  ];
  const r = await run(ytdlp, args, { timeoutMs: 600000 });
  if (r.code !== 0) {
    throw new Error(`Download failed (code ${r.code}): ${(r.err || r.out).split("\n").filter(Boolean).slice(-3).join(" / ")}`);
  }
  const f = readdirSync(dir).find(n => n.startsWith("v.") && !/\.(m4a|webm|part)$/i.test(n));
  if (!f) throw new Error("Download finished but no output video file was found");
  return join(dir, f);
}

/**
 * Extract JPEG still frames with ffmpeg.
 * -ss before -i seeks quickly; fps and scale are applied in one filter pass.
 */
export async function extractFrames(video, dir, {
  fps = 1 / 6, maxFrames = 12, begin = 0, end = null, maxWidth = 640,
} = {}) {
  const ffmpeg = resolveFfmpeg();
  const outDir = join(dir, "frames");
  mkdirSync(outDir, { recursive: true });
  const args = ["-hide_banner", "-loglevel", "error", "-y"];
  if (begin > 0) args.push("-ss", String(begin));
  args.push("-i", video);
  if (end != null && end > 0) args.push("-t", String(Math.max(0.1, end - begin)));
  args.push("-vf", `fps=${fps},scale=${maxWidth}:-2`, "-frames:v", String(maxFrames), "-q:v", "4");
  args.push(join(outDir, "f_%03d.jpg"));

  const r = await run(ffmpeg, args, { timeoutMs: 180000 });
  if (r.code !== 0) {
    throw new Error(`Frame extraction failed: ${(r.err || "").split("\n").filter(Boolean).slice(-2).join(" / ")}`);
  }
  const frames = readdirSync(outDir)
    .filter(n => /^f_\d+\.jpg$/.test(n))
    .sort()
    .map(n => join(outDir, n));
  if (!frames.length) throw new Error("No frames extracted (the time range may exceed the video duration)");
  return frames;
}

export function fileSize(p) {
  try { return statSync(p).size; } catch { return 0; }
}

function parseRate(str) {
  const m = String(str || "").match(/^(\d+)\/(\d+)$/);
  if (!m) return Number(str) || 0;
  const den = Number(m[2]);
  return den ? Number(m[1]) / den : 0;
}

/** Local media metadata via ffprobe. Returns null if ffprobe is unavailable or fails. */
export async function probeLocal(video) {
  try {
    const ffprobe = resolveFfprobe();
    const r = await run(ffprobe, [
      "-v", "error", "-print_format", "json", "-show_format", "-show_streams", video,
    ], { timeoutMs: 30000 });
    if (r.code !== 0) return null;
    const j = JSON.parse(r.out);
    const v = (j.streams || []).find(s => s.codec_type === "video");
    const a = (j.streams || []).find(s => s.codec_type === "audio");
    return {
      title: (j.format?.tags?.title || "").trim() || null,
      duration: Number(j.format?.duration) || 0,
      width: v?.width || 0,
      height: v?.height || 0,
      fps: v?.r_frame_rate ? parseRate(v.r_frame_rate) : 0,
      hasAudio: !!a,
      size: Number(j.format?.size) || 0,
    };
  } catch {
    return null;
  }
}
