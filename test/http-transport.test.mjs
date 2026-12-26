import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

const bin = fileURLToPath(new URL("../bin/dotnet-context-mcp.js", import.meta.url));
let server;
let url;

before(async () => {
  const probe = createServer().listen(0);
  await once(probe, "listening");
  const { port } = probe.address();
  probe.close();
  await once(probe, "close");

  url = `http://127.0.0.1:${port}/mcp`;
  const env = { ...process.env };
  delete env.DOTNET_CONTEXT_API_KEY;
  server = spawn(process.execPath, [bin, "--transport", "http", "--port", String(port)], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  await new Promise((resolve, reject) => {
    server.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (stderr.includes("server running on")) resolve();
    });
    server.once("exit", (code) => reject(new Error(`server exited with ${code}: ${stderr}`)));
  });
});

after(() => server?.kill());

const echo = (id, message) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name: "echo", arguments: { message } },
});

const post = (body) =>
  fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(3000),
  });

test("a call cancelled in its own batch is still answered", async () => {
  const cancel = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 5 } };
  const res = await post([echo(5, "batched"), cancel]);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /batched/);
});

test("the server keeps answering after a cancelled batch", async () => {
  const res = await post(echo(1, "still alive"));
  assert.equal(res.status, 200);
  assert.match(await res.text(), /still alive/);
});

test("concurrent requests are all answered", async () => {
  const bodies = await Promise.all(
    Array.from({ length: 20 }, async (_, i) => {
      const res = await post(echo(i, `message-${i}`));
      assert.equal(res.status, 200);
      return res.json();
    })
  );
  bodies.forEach((body, i) => {
    assert.equal(body.id, i);
    assert.match(body.result.content[0].text, new RegExp(`message-${i}$`));
  });
});
