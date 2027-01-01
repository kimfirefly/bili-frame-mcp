import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";

import { parseBvid, parseAid, partFromUrl, pageUrl, subtitlesToText } from "../lib/bili.mjs";
import { normalizeUrl, partOf, resolveYtDlp, resolveFfmpeg } from "../lib/media.mjs";
import { isLocalInput, normalizeLocalPath } from "../server.mjs";

test("parseBvid accepts valid BV ids and rejects invalid strings without network", () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("network access forbidden in parse tests"); };
  try {
    assert.equal(parseBvid("BV1xx411c7mD"), "BV1xx411c7mD");
    assert.equal(parseBvid("BV14mez6VEG9"), "BV14mez6VEG9");
    assert.equal(parseBvid("  https://www.bilibili.com/video/BV14mez6VEG9/?p=2 "), "BV14mez6VEG9");
    assert.equal(parseBvid("BV1xx411c7"), null);
    assert.equal(parseBvid("bv14mez6veg9"), null);
    assert.equal(parseBvid("av170001"), null);
    assert.equal(parseBvid(""), null);
    assert.equal(parseBvid(null), null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("parseAid handles bare av ids and video URLs, rejecting malformed inputs", () => {
  assert.equal(parseAid("av170001"), "170001");
  assert.equal(parseAid("AV170001"), "170001");
  assert.equal(parseAid("https://www.bilibili.com/video/av170001?p=2"), "170001");
  assert.equal(parseAid("avabc"), null);
  assert.equal(parseAid("av123abc"), null);
  assert.equal(parseAid("av"), null);
  assert.equal(parseAid(""), null);
  assert.equal(parseAid("170001"), null);
});

test("partFromUrl / partOf parse multi-page ?p=N parameters", () => {
  assert.equal(partFromUrl("https://www.bilibili.com/video/BV1xx411c7mD?p=2"), 2);
  assert.equal(partFromUrl("https://www.bilibili.com/video/BV1xx411c7mD?spm_id=x&p=12#t=1"), 12);
  assert.equal(partOf("https://www.bilibili.com/video/BV1xx411c7mD?p=1"), 1);
  assert.equal(partFromUrl("https://www.bilibili.com/video/BV1xx411c7mD"), null);
  assert.equal(partFromUrl("https://www.bilibili.com/video/BV1xx411c7mD?p=0"), null);
  assert.equal(partFromUrl("https://www.bilibili.com/video/BV1xx411c7mD?p=abc"), null);
  assert.equal(partFromUrl("?notp=3"), null);
});

test("normalizeUrl and pageUrl produce canonical Bilibili URLs", () => {
  assert.equal(normalizeUrl("BV1xx411c7mD"), "https://www.bilibili.com/video/BV1xx411c7mD");
  assert.equal(normalizeUrl("av170001"), "https://www.bilibili.com/video/av170001");
  const url = "https://www.bilibili.com/video/BV1xx411c7mD?p=2";
  assert.equal(normalizeUrl(url), url);
  assert.equal(pageUrl("BV1xx411c7mD", 1), "https://www.bilibili.com/video/BV1xx411c7mD");
  assert.equal(pageUrl("BV1xx411c7mD", 3), "https://www.bilibili.com/video/BV1xx411c7mD?p=3");
});

test("subtitlesToText formats timestamps and respects limits", () => {
  const subs = [
    { start: 0, end: 1.2, text: "hello" },
    { start: 65.4, end: 67, text: "world" },
    { start: 3661, end: 3662, text: "third" },
  ];
  assert.equal(subtitlesToText(subs.slice(0, 2)), "[00:00] hello\n[01:05] world");
  const limited = subtitlesToText(subs, 2);
  assert.match(limited, /1 more lines omitted/);
  assert.equal(subtitlesToText([]), "");
});

test("local path helpers handle POSIX and Windows paths cleanly", () => {
  assert.equal(isLocalInput("file:///tmp/a.mp4"), true);
  assert.equal(isLocalInput("C:\\videos\\a.mp4"), true);
  assert.equal(isLocalInput("/tmp/a.mp4"), process.platform !== "win32");
  assert.equal(isLocalInput("BV1xx411c7mD"), false);
  if (process.platform !== "win32") {
    assert.equal(normalizeLocalPath("file:///tmp/hello%20world.mp4"), "/tmp/hello world.mp4");
    assert.equal(normalizeLocalPath("/tmp/a.mp4"), "/tmp/a.mp4");
  }
  assert.ok(tmpdir().length > 0);
});

test("binary resolvers honor env overrides and throw actionable errors when missing", () => {
  const saved = {};
  const keys = ["YTDLP_BIN", "YTDLP", "FFMPEG_BIN", "FFMPEG", "PATH", "Path"];
  for (const k of keys) saved[k] = process.env[k];
  try {
    process.env.PATH = "";
    process.env.Path = "";
    delete process.env.YTDLP_BIN;
    delete process.env.YTDLP;
    delete process.env.FFMPEG_BIN;
    delete process.env.FFMPEG;
    assert.throws(() => resolveYtDlp(), /YTDLP_BIN/);
    assert.throws(() => resolveFfmpeg(), /FFMPEG_BIN/);

    process.env.FFMPEG_BIN = "/nonexistent/definitely-missing-ffmpeg";
    assert.throws(() => resolveFfmpeg(), /FFMPEG_BIN|non-existent/i);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});
