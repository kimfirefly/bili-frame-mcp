import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(ROOT, "server.mjs");

test("MCP stdio handshake, tools/list and error isolation keep stdout pure JSON-RPC", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "bfm-proto-"));
  const emptyPath = join(tmp, "empty-path");
  mkdirSync(emptyPath, { recursive: true });

  const env = { ...process.env, BILI_MCP_WORKDIR: join(tmp, "work"), PATH: emptyPath, Path: emptyPath };
  for (const k of ["YTDLP_BIN", "YTDLP", "FFMPEG_BIN", "FFMPEG", "FFPROBE_BIN", "FFPROBE", "BILI_MCP_DEBUG"]) {
    delete env[k];
  }

  const child = spawn(process.execPath, [SERVER], {
    cwd: tmp,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  t.after(() => {
    if (!child.killed) child.kill();
    rmSync(tmp, { recursive: true, force: true });
  });

  let rawStdout = "";
  let stderrText = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", d => { rawStdout += d; });
  child.stderr.on("data", d => { stderrText += d; });

  const pending = new Map();
  const seen = [];
  let lineBuf = "";
  child.stdout.on("data", chunk => {
    lineBuf += chunk;
    let idx;
    while ((idx = lineBuf.indexOf("\n")) !== -1) {
      const line = lineBuf.slice(0, idx).trim();
      lineBuf = lineBuf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      assert.equal(msg.jsonrpc, "2.0");
      seen.push(msg);
      if (msg.id != null && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  let nextId = 1;
  function request(method, params = {}) {
    const id = nextId++;
    const p = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 15000);
      pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return p;
  }
  function notify(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  try {
    const init = await request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "bili-frame-mcp-test", version: "1.0.0" },
    });
    assert.equal(init.error, undefined);
    assert.equal(init.result.serverInfo.name, "bili-frame-mcp");
    assert.equal(init.result.serverInfo.version, "0.1.0");
    assert.ok(typeof init.result.protocolVersion === "string" && init.result.protocolVersion.length > 0);
    assert.ok(init.result.capabilities.tools);

    notify("notifications/initialized");

    const ping = await request("ping");
    assert.deepEqual(ping.result, {});

    const list = await request("tools/list");
    assert.equal(list.error, undefined);
    assert.ok(Array.isArray(list.result.tools));
    assert.ok(list.result.tools.length >= 2);
    const names = list.result.tools.map(tl => tl.name).sort();
    assert.deepEqual(names, ["probe_bilibili", "watch_bilibili"]);
    for (const tool of list.result.tools) {
      assert.equal(typeof tool.name, "string");
      assert.ok(tool.name.length > 0);
      assert.equal(typeof tool.description, "string");
      assert.ok(tool.description.length > 0);
      assert.equal(tool.inputSchema?.type, "object");
      assert.ok(tool.inputSchema.properties);
    }

    // Invalid BV string fails locally without network and returns isError:true.
    const badProbe = await request("tools/call", {
      name: "probe_bilibili",
      arguments: { url: "definitely-not-a-bvid" },
    });
    assert.equal(badProbe.result?.isError, true);
    assert.equal(badProbe.result?.content?.[0]?.type, "text");

    // Local dummy video with no yt-dlp/ffmpeg on PATH: returns isError:true with guidance,
    // and the server process stays alive to answer the next request.
    const dummyVideo = join(tmp, "dummy.mp4");
    writeFileSync(dummyVideo, Buffer.from("00000000", "hex"));
    const missingBin = await request("tools/call", {
      name: "watch_bilibili",
      arguments: { url: dummyVideo, max_frames: 1 },
    });
    assert.equal(missingBin.result?.isError, true);
    const errText = missingBin.result?.content?.map(c => c.text || "").join("\n") || "";
    assert.match(errText, /FFMPEG_BIN|ffmpeg/i);

    const unknown = await request("unknown/method");
    assert.equal(unknown.error?.code, -32601);

    const afterPing = await request("ping");
    assert.deepEqual(afterPing.result, {});

    child.stdin.end();
    const exitCode = await new Promise(resolve => {
      const timer = setTimeout(() => { child.kill(); resolve(child.exitCode); }, 5000);
      child.on("close", code => { clearTimeout(timer); resolve(code); });
    });
    assert.equal(exitCode, 0);

    assert.ok(seen.length >= 7, `expected >=7 JSON-RPC replies, got ${seen.length}`);
    const trimmed = rawStdout.trim();
    assert.ok(trimmed.length > 0);
    for (const line of trimmed.split("\n")) {
      const parsed = JSON.parse(line);
      assert.equal(parsed.jsonrpc, "2.0");
      assert.ok("id" in parsed || typeof parsed.method === "string");
    }
  } finally {
    if (!child.killed) child.kill();
  }
  void stderrText;
});
