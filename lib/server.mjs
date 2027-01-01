// lib/server.mjs — minimal MCP stdio transport (JSON-RPC 2.0, newline-delimited)
//
// Control-plane messages (initialize / ping / tools/list / notifications) are answered
// immediately and never queued behind long-running tools/call requests, so client
// health checks and heartbeats keep working while a video is downloading.
// IMPORTANT: process.stdout is reserved strictly for JSON-RPC messages.

import readline from "node:readline";

export function startMcpServer({ name, version, tools, callTool, onLog }) {
  const log = (...a) => { try { onLog?.(...a); } catch {} };

  function send(obj) {
    process.stdout.write(JSON.stringify(obj) + "\n");
  }
  function reply(id, result) {
    send({ jsonrpc: "2.0", id, result });
  }
  function replyError(id, code, message) {
    send({ jsonrpc: "2.0", id, error: { code, message } });
  }

  function handleControl(msg) {
    const m = msg.method || "";
    const id = msg.id;

    if (m === "initialize") {
      reply(id, {
        protocolVersion: msg.params?.protocolVersion || "2024-11-05",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name, version },
      });
      return true;
    }

    if (m === "ping") {
      reply(id, {});
      return true;
    }

    if (m === "tools/list") {
      reply(id, { tools });
      return true;
    }

    if (m.startsWith("notifications/")) {
      log("notification:", m);
      return true;
    }

    if (m === "resources/list") { reply(id, { resources: [] }); return true; }
    if (m === "prompts/list") { reply(id, { prompts: [] }); return true; }

    return false;
  }

  let queue = Promise.resolve();

  async function handleToolCall(msg) {
    const id = msg.id;
    const toolName = msg.params?.name;
    const args = msg.params?.arguments || {};
    try {
      const result = await callTool(toolName, args, {
        progress: (p) => {
          if (msg.params?._meta?.progressToken == null) return;
          send({
            jsonrpc: "2.0",
            method: "notifications/progress",
            params: {
              progressToken: msg.params._meta.progressToken,
              progress: p.done ?? 0,
              total: p.total ?? 100,
              message: p.message || "",
            },
          });
        },
      });
      send({ jsonrpc: "2.0", id, result });
    } catch (e) {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: e?.message || String(e) }],
          isError: true,
        },
      });
    }
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on("line", (line) => {
    const t = line.trim();
    if (!t) return;
    let msg;
    try { msg = JSON.parse(t); } catch { return; }

    const isRequest = Object.prototype.hasOwnProperty.call(msg, "id");
    const method = msg.method || "";

    if (handleControl(msg)) return;

    if (method === "tools/call") {
      queue = queue.then(() => handleToolCall(msg)).catch((e) => {
        log("queue error:", e?.message || e);
        if (isRequest) replyError(msg.id, -32603, String(e?.message || e));
      });
      return;
    }

    if (isRequest) replyError(msg.id, -32601, "Method not implemented: " + method);
  });

  rl.on("close", () => {
    queue.finally(() => process.exit(0));
  });

  log("MCP server started:", name, version);
}
