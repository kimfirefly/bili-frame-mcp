import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { run, extractFrames, probeLocal, resolveFfmpeg, resolveFfprobe } from "../lib/media.mjs";
import { watchBilibili, probeBilibili } from "../server.mjs";

function tryResolve(fn) {
  try { return fn(); } catch { return null; }
}

test("local ffmpeg frame extraction produces real JPEG MCP image blocks", async (t) => {
  const ffmpeg = tryResolve(resolveFfmpeg);
  if (!ffmpeg) {
    t.skip("ffmpeg not available");
    return;
  }

  const tmp = mkdtempSync(join(tmpdir(), "bfm-extract-"));
  const prevWorkdir = process.env.BILI_MCP_WORKDIR;
  process.env.BILI_MCP_WORKDIR = join(tmp, "cache");
  t.after(() => {
    if (prevWorkdir === undefined) delete process.env.BILI_MCP_WORKDIR;
    else process.env.BILI_MCP_WORKDIR = prevWorkdir;
    rmSync(tmp, { recursive: true, force: true });
  });

  const video = join(tmp, "test.mp4");
  const gen = await run(ffmpeg, [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "color=c=blue:s=320x180:d=1",
    "-pix_fmt", "yuv420p", video,
  ], { timeoutMs: 60000 });
  if (gen.code !== 0) {
    t.skip(`ffmpeg failed to generate test clip: ${gen.err.slice(-200)}`);
    return;
  }
  assert.ok(existsSync(video));

  const frameDir = join(tmp, "frames-out");
  const frames = await extractFrames(video, frameDir, { fps: 2, maxFrames: 2, maxWidth: 320 });
  assert.ok(frames.length >= 1, "expected at least one extracted frame");
  for (const f of frames) {
    const buf = readFileSync(f);
    assert.ok(buf.length > 100, "frame file should be non-trivial in size");
    assert.equal(buf[0], 0xff);
    assert.equal(buf[1], 0xd8);
    assert.equal(buf[2], 0xff);
  }

  const ffprobe = tryResolve(resolveFfprobe);
  if (ffprobe) {
    const info = await probeLocal(video);
    assert.ok(info);
    assert.ok(info.duration > 0);
    assert.equal(info.width, 320);
  }

  const probeResult = await probeBilibili({ url: video });
  assert.match(probeResult.content[0].text, /Local file/);

  const result = await watchBilibili({ url: video, max_frames: 2, max_width: 320, question: "What color is the frame?" });
  assert.ok(Array.isArray(result.content));
  assert.equal(result.content[0].type, "text");
  const images = result.content.slice(1).filter(b => b.type === "image");
  assert.ok(images.length >= 1, "expected at least one MCP image block");
  assert.ok(images.length <= 2);
  for (const img of images) {
    assert.equal(img.mimeType, "image/jpeg");
    assert.ok(typeof img.data === "string" && img.data.length > 0);
    const decoded = Buffer.from(img.data, "base64");
    assert.equal(decoded[0], 0xff);
    assert.equal(decoded[1], 0xd8);
    assert.equal(decoded[2], 0xff);
  }

  // Temporary per-request workdir is cleaned up automatically (unless BILI_MCP_KEEP=1).
  const cacheRoot = process.env.BILI_MCP_WORKDIR;
  const leftovers = existsSync(cacheRoot) ? readdirSync(cacheRoot) : [];
  assert.equal(leftovers.length, 0, `cache subdirectories should be cleaned, found: ${leftovers}`);
});
