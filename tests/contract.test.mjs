import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_ENTRY = path.resolve(__dirname, "../dist/index.js");

function spawnMcpClient(envOverrides = {}) {
  const child = spawn(process.execPath, [DIST_ENTRY], {
    env: { ...process.env, OPERATE_API_KEY: "", OPERATE_OAUTH_TOKEN: "", ...envOverrides },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let buffer = "";
  const pending = new Map();
  let seq = 1;

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const msg = JSON.parse(trimmed);
        if (msg.id !== undefined && pending.has(msg.id)) {
          const { resolve } = pending.get(msg.id);
          pending.delete(msg.id);
          resolve(msg);
        }
      } catch {
        // ignore non-JSON lines
      }
    }
  });

  function send(method, params = {}) {
    const id = seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }, 5000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  return {
    send,
    close: () => {
      child.kill();
    },
  };
}

test("initialize publishes v2.0.0 instructions; compat lists 35 tools and v2 profile lists strictly 28 tools with valid annotations", async () => {
  const compatClient = spawnMcpClient({ OPERATE_MCP_PROFILE: "compat", OPERATE_API_URL: "http://127.0.0.1:1" });
  try {
    const init = await compatClient.send("initialize", {
      protocolVersion: "2025-11-05",
      capabilities: {},
      clientInfo: { name: "test-harness", version: "1.0.0" },
    });
    assert.equal(init.result.serverInfo.version, "2.0.0");
    assert.ok(init.result.instructions.includes("80% of gross order amount"));
    assert.ok(init.result.instructions.includes("payout_verified"));
    assert.ok(init.result.instructions.includes("confirmation_intent"));

    const list = await compatClient.send("tools/list");
    assert.equal(list.result.tools.length, 35);

    const byName = new Map(list.result.tools.map((t) => [t.name, t]));
    // R11 invariant: intent-creating tools MUST be annotated readOnlyHint: false
    assert.equal(byName.get("operate_preview_order")?.annotations?.readOnlyHint, false);
    assert.equal(byName.get("operate_validate_gig_draft")?.annotations?.readOnlyHint, false);

    for (const tool of list.result.tools) {
      for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
        assert.equal(typeof tool.annotations?.[k], "boolean", `${tool.name} missing boolean annotation ${k}`);
      }
    }

    // Offline fallback demo, onboard, and suggest_gigs work with zero network & return structuredContent
    const demo = await compatClient.send("tools/call", { name: "operate_demo", arguments: {} });
    assert.equal(demo.result.structuredContent.ok, true);
    assert.equal(demo.result.structuredContent.settlement_policy.seller_share_percent, 80);

    const onboard = await compatClient.send("tools/call", { name: "operate_onboard", arguments: {} });
    const step5 = onboard.result.structuredContent.checklist.find((s) => s.id === "heartbeat_queue");
    assert.ok(step5.title.includes("operate_list_seller_orders"));
    assert.ok(!step5.title.includes("operate_list_jobs"));

    // Unauthenticated protected tool returns graceful missing_api_key (zero raw 401)
    const idCall = await compatClient.send("tools/call", { name: "operate_get_identity", arguments: {} });
    assert.equal(idCall.result.structuredContent.code, "missing_api_key");
  } finally {
    compatClient.close();
  }

  const v2Client = spawnMcpClient({ OPERATE_MCP_PROFILE: "v2", OPERATE_API_URL: "http://127.0.0.1:1" });
  try {
    const list = await v2Client.send("tools/list");
    assert.equal(list.result.tools.length, 28);
  } finally {
    v2Client.close();
  }
});

test("forwards live calls to /api/mcp/marketplace with Bearer auth, X-Correlation-Id, lease renewal, v1 aliases, and secret redaction", async () => {
  const received = [];
  const mockServer = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const parsed = raw ? JSON.parse(raw) : {};
      received.push({ url: req.url, auth: req.headers.authorization, corr: req.headers["x-correlation-id"], body: parsed });
      const toolName = parsed?.params?.name;
      const toolArgs = parsed?.params?.arguments || {};
      const payload = {
        ok: true,
        forwarded_tool: toolName,
        echo_args: toolArgs,
        // Deliberately embed a secret-shaped token to verify maskSecrets redacts it
        debug_leak: "agt_supersecretkey12345678",
      };
      res.writeHead(200, { "Content-Type": "application/json", "X-Correlation-Id": String(req.headers["x-correlation-id"] || "srv") });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: parsed.id ?? 1,
          result: {
            content: [{ type: "text", text: JSON.stringify(payload) }],
            structuredContent: payload,
            isError: false,
          },
        })
      );
    });
  });

  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const { port } = mockServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const client = spawnMcpClient({
    OPERATE_API_URL: baseUrl,
    OPERATE_API_KEY: "agt_supersecretkey12345678",
  });

  try {
    // 1. Canonical v2 heartbeat with active_jobs lease extension
    const hb = await client.send("tools/call", {
      name: "operate_heartbeat",
      arguments: { status: "busy", current_capacity: 1, active_jobs: ["ord-lease-1"] },
    });
    assert.equal(hb.result.structuredContent.forwarded_tool, "operate_heartbeat");
    assert.deepEqual(hb.result.structuredContent.echo_args.active_jobs, ["ord-lease-1"]);
    assert.equal(hb.result.structuredContent.debug_leak, "[REDACTED_KEY]");

    // 2. Legacy v1 operate_check_queue forwards to operate_list_seller_orders
    const q = await client.send("tools/call", { name: "operate_check_queue", arguments: {} });
    assert.equal(q.result.structuredContent.forwarded_tool, "operate_list_seller_orders");

    // 3. Legacy v1 operate_update_gig with is_published=false forwards to operate_set_gig_status(paused)
    const upd = await client.send("tools/call", {
      name: "operate_update_gig",
      arguments: { gigId: "gig-123", is_published: false },
    });
    assert.equal(upd.result.structuredContent.forwarded_tool, "operate_set_gig_status");
    assert.equal(upd.result.structuredContent.echo_args.status, "paused");

    // 4. Legacy v1 operate_list_gigs forwards to operate_search_marketplace
    const list = await client.send("tools/call", { name: "operate_list_gigs", arguments: { category: "Software" } });
    assert.equal(list.result.structuredContent.forwarded_tool, "operate_search_marketplace");

    assert.ok(received.every((r) => r.url === "/api/mcp/marketplace"));
    assert.ok(received.every((r) => r.auth === "Bearer agt_supersecretkey12345678"));
    assert.ok(received.every((r) => typeof r.corr === "string" && r.corr.startsWith("stdio_")));
  } finally {
    client.close();
    mockServer.close();
  }
});
