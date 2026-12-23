import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync, writeFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "../vendor/ws/wrapper.mjs";
import { configFor, community } from "../src/config.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const exe = join(root, "app.mjs");
const baseEnv = { PATH: process.env.PATH, LANG: "C.UTF-8" };
test("非交互终端不能在后台开启配对或打印授权信息", () => {
  for (const action of ["setup", "pair", "agent-id", "forget", "unpair"]) {
    const r = spawnSync(process.execPath, [exe, action], { encoding: "utf8", env: baseEnv });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /交互终端/);
  }
});
test("客户端文件不能覆盖令牌目的地址", () => {
  for (const bad of [
    { ...community, endpoint: "https://bad.invalid" },
    { ...community, scope: "a\nx" },
    { ...community, clientId: "" },
  ]) {
    assert.throws(() => configFor(bad));
  }
});

test("启动命令走完模拟授权、自动配对、续期、运行、恢复、解绑与本地清理", { timeout: 24000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "maus-wizard-"));
  const ws = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  let child;
  const posts = [],
    messages = [],
    sockets = [];
  const api = createServer(async (req, res) => {
    let text = "";
    for await (const c of req) text += c;
    posts.push({ url: req.url, text: JSON.parse(text).message });
    res.end(JSON.stringify({ thread: "task1", reply: "模拟业务回复" }));
  });
  t.after(async () => {
    if (child && child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    for (const s of ws.clients) s.terminate();
    ws.close();
    api.close();
    api.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });
  const listening = Promise.all([once(ws, "listening"), once(api, "listening")]);
  api.listen(0, "127.0.0.1");
  await listening;
  ws.on("connection", (s) => {
    s.on("error", () => {});
    s.on("message", (body) => {
      const m = JSON.parse(body.toString());
      messages.push(m);
      if (m.type === "connect") {
        sockets.push(s);
        s.send(JSON.stringify({ type: "connected" }));
      }
      if (m.type === "send_result")
        s.send(
          JSON.stringify({
            type: "ack_send_result",
            metadata: { job_id: m.metadata.job_id },
            payload: { ref_msg_id: m.metadata.msg_id },
          }),
        );
      if (m.type === "token_refresh") s.send(JSON.stringify({ type: "token_refreshed" }));
    });
  });
  // 仅测试子进程加载此临时文件。HTTP 授权响应在内存产生，WS 和 API 均指向本机。
  const fixture = join(dir, "offline.mjs"),
    settings = join(dir, "settings.json");
  writeFileSync(
    fixture,
    [
      "import {IDAAS} from " + JSON.stringify(new URL("../src/config.mjs", import.meta.url).href),
      'IDAAS.wsUrl="ws://127.0.0.1:' + ws.address().port + '/test";',
      'Object.defineProperty(process.stdout,"isTTY",{value:true});',
      'Object.defineProperty(process.stdin,"isTTY",{value:true});',
      "globalThis.fetch=async (url,init)=>{",
      ' if(url.endsWith("/aux"))return Response.json({verification_uri:"https://id.lixiang.com/mock",device_code:"only-mock",interval:1});',
      ' return Response.json({access_token:init.body.has("refresh_token")?"second-access":"first-access",refresh_token:"private-demo-refresh",expires_in:3600});',
      "};",
    ].join("\n"),
  );
  const env = { ...baseEnv, HOME: dir, LIVIS_MAUS_HOME: join(dir, "data") };
  const keyFile = join(dir, "local.key");
  writeFileSync(keyFile, "private-demo-botkey", { mode: 0o600 });
  writeFileSync(
    settings,
    JSON.stringify({
      mode: "api",
      origin: "http://127.0.0.1:" + api.address().port,
      defaultBotId: "m",
      routes: [{ botId: "m", names: ["Echo"], keyFile }],
    }),
  );
  const args = ["--import", fixture, exe];
  const sync = (...cmd) =>
    spawnSync(process.execPath, [...args, ...cmd], { encoding: "utf8", env, timeout: 3000 });
  let out = "";
  const start = (...cmd) => {
    child = spawn(process.execPath, [...args, ...cmd], { env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (v) => (out += String(v)));
    child.stderr.on("data", (v) => (out += String(v)));
  };
  const until = async (fn) => {
    for (let i = 0; i < 300; i++) {
      const v = fn();
      if (v) return v;
      await delay(15);
    }
    assert.fail("没有到达预期的本地状态");
  };
  function send(socket, id, content) {
    socket.send(
      JSON.stringify({
        type: "send_message",
        metadata: { job_id: id },
        payload: { from_node_id: "glasses-id", data: { type: "exec", content } },
      }),
    );
  }
  const stop = async () => {
    const closed = once(child, "exit");
    child.kill("SIGINT");
    assert.equal((await closed)[0], 0);
  };
  assert.equal(sync("check", "--settings", settings).status, 0);
  start("setup", "--community", "--settings", settings);
  const code = (await until(() => out.match(/配对 (\d{4}) (\d{4})/))).slice(1).join("");
  assert.match(out, /openclaw-[a-f0-9-]{36}/);
  assert.equal(messages[0].payload.token, "first-access");
  const socket = sockets[0];
  send(socket, "pair", "配对" + code);
  await until(() => out.includes("配对成功"));
  assert.match(sync("status").stdout, /已配对/);
  assert.notEqual(sync("start").status, 0);
  socket.send(JSON.stringify({ type: "token_expiring" }));
  socket.send(JSON.stringify({ type: "token_expiring" }));
  await until(() => messages.some((m) => m.type === "token_refresh"));
  assert.equal(messages.filter((m) => m.type === "token_refresh").length, 1);
  assert.equal(messages.find((m) => m.type === "token_refresh").payload.token, "second-access");
  send(socket, "test-command", "帮我查收货记录");
  await until(() => messages.some((m) => m.type === "send_result" && m.metadata.job_id === "test-command"));
  await stop();
  assert.deepEqual(posts, [{ url: "/hooks/api/bots/m/messages", text: "帮我查收货记录" }]);
  assert.equal(statSync(join(dir, "data", "state.sqlite")).mode & 0o077, 0);
  assert.equal(sync("pair").status, 1);
  start("start");
  await until(() => sockets.length === 2);
  assert.equal(messages.filter((m) => m.type === "connect")[1].payload.token, "second-access");
  await stop();
  assert.equal(sync("unpair", "--confirm").status, 0);
  assert.match(sync("status").stdout, /未配对/);
  assert.equal(sync("start").status, 1);
  assert.equal(sync("forget", "--confirm").status, 0);
  assert.equal(sync("agent-id").status, 1);
  assert.doesNotMatch(out + JSON.stringify(messages), /private-demo-refresh|private-demo-botkey/);
  assert.doesNotMatch(out, /帮我查收货记录|模拟业务回复|glasses-id/);
});
