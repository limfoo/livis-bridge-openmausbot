import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { WebSocketServer } from "../vendor/ws/wrapper.mjs";
import { startBridge } from "../src/bridge.mjs";
import { parseSettings, createMaus } from "../src/maus.mjs";

// 两个服务都只监听本机随机端口。所有身份、口令、请求均为测试数据。
const host = "127.0.0.1";
const owner = "test-glasses";
const identity = { agentId: "agent1", deviceId: "dev1" };

async function until(check, label, timeout = 9000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await wait(10);
  }
  assert.fail("超时，未观察到" + label);
}

test("本地全链路：首次配对、节点隔离、断线补回、重启与重复消息", { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "livis-local-"));
  const calls = [];
  const api = createServer(async (req, res) => {
    let body = "";
    req.setEncoding("utf8");
    for await (const part of req) body += part;
    const message = body ? JSON.parse(body).message : "";
    calls.push([req.method, req.url, req.headers.authorization, message]);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ thread: "local-" + calls.length, reply: "已收到" + message }));
  });
  const relay = new WebSocketServer({ host, port: 0 });
  let bridge;
  t.after(async () => {
    try {
      await bridge?.stop();
    } finally {
      for (const socket of relay.clients) socket.terminate();
      await Promise.all([
        new Promise((done) => relay.close(done)),
        new Promise((done) => {
          api.close(done);
          api.closeAllConnections();
        }),
      ]);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const listening = Promise.all([once(api, "listening"), once(relay, "listening")]);
  api.listen(0, host);
  await listening;

  // 使用真实 HTTP 适配器和两份临时密钥，验证机器人选择与身份一致。
  function bot(botId, names) {
    const keyFile = join(dir, botId + ".key");
    writeFileSync(keyFile, "mock-only-" + botId, { mode: 0o600 });
    return { botId, names, keyFile };
  }
  const dispatch = await createMaus(
    parseSettings({
      mode: "api",
      origin: "http://" + host + ":" + api.address().port,
      defaultBotId: "test-m",
      timeoutMs: 3000,
      routes: [bot("test-m", ["Echo", "回声"]), bot("test-s", ["Nova", "诺瓦"])],
    }),
  );

  const connections = [];
  const frames = [];
  const codes = [];
  let ignoreOnce = true;
  relay.on("connection", (socket) => {
    socket.on("error", () => {}); // 此测试中途会主动中断连接。
    socket.on("message", (buf) => {
      const msg = JSON.parse(String(buf));
      const job_id = msg.metadata?.job_id;
      frames.push({ socket, msg });
      if (msg.type === "connect") {
        connections.push(socket);
        socket.send(JSON.stringify({ type: "connected", metadata: { job_id }, payload: {} }));
      }
      if (msg.type === "send_result") {
        // 模拟眼镜收到结果但回执丢失。下次连接只能重传结果，不能重发派工。
        if (job_id === "fallback" && ignoreOnce) {
          ignoreOnce = false;
          socket.terminate();
          return;
        }
        socket.send(
          JSON.stringify({
            type: "ack_send_result",
            metadata: { job_id },
            payload: { ref_msg_id: msg.metadata.msg_id },
          }),
        );
      }
    });
  });

  function start(pair) {
    return startBridge({
      dir,
      identity,
      dispatch,
      pair,
      config: {
        wsUrl: "ws://" + host + ":" + relay.address().port + "/relay",
        client: "test",
        nodeName: "测试",
        nodeType: "personal-device",
      },
      access: async () => "mock-access",
      onCode: (code) => codes.push(code),
      onEvent: () => {},
    });
  }
  let sequence = 0;
  function send(socket, job_id, content, node = owner, stringify = false) {
    const data = { type: "exec", content };
    socket.send(
      JSON.stringify({
        type: "send_message",
        metadata: { job_id, msg_id: "f-" + ++sequence, agent_id: identity.agentId, timestamp: Date.now() },
        payload: { from_node_id: node, data: stringify ? JSON.stringify(data) : data },
      }),
    );
  }
  const find = (ws, id, type) =>
    frames.filter(({ socket, msg }) => socket === ws && msg.metadata?.job_id === id && msg.type === type);
  const result = async (ws, id) => {
    const frame = await until(() => find(ws, id, "send_result")[0], "回传 " + id);
    return JSON.parse(frame.msg.payload.data).text;
  };
  const ack = (ws, id, count = 1) =>
    until(() => find(ws, id, "ack_send_message").length >= count, "收件确认 " + id);

  bridge = start(true);
  const first = await until(() => connections[0], "首次连接");
  const code = await until(() => codes[0], "配对口令");
  assert.match(code, /^\d{8}$/);
  assert.equal(frames[0].msg.payload.token, "mock-access");
  assert.equal(frames[0].msg.metadata.agent_id, identity.agentId);
  send(first, "before", "查询之前的记录");
  send(first, "pair", "配对" + code, owner, true);
  await ack(first, "pair");
  assert.match(await result(first, "pair"), /配对成功/);
  assert.deepEqual(calls, [], "未绑定时的普通文字和配对口令不得交给机器人");

  send(first, "intruder", "Nova，拒绝这条消息", "other-phone");
  send(first, "fallback", "让小明查一下库存");
  send(first, "fallback", "让小明查一下库存");
  await ack(first, "fallback", 2);
  assert.equal(await result(first, "fallback"), "已收到让小明查一下库存");
  const second = await until(() => connections[1], "断线后重新握手");
  assert.equal(await result(second, "fallback"), "已收到让小明查一下库存");
  assert.deepEqual(calls, [
    ["POST", "/hooks/api/bots/test-m/messages", "Bearer mock-only-test-m", "让小明查一下库存"],
  ]);
  send(second, "named", "让诺瓦，检查服务器", owner, true);
  assert.equal(await result(second, "named"), "已收到检查服务器");
  assert.deepEqual(calls[1], [
    "POST",
    "/hooks/api/bots/test-s/messages",
    "Bearer mock-only-test-s",
    "检查服务器",
  ]);

  // 进程重启后沿用本机配对记录。旧任务再次送达也只能确认收件。
  await bridge.stop();
  bridge = undefined;
  bridge = start(false);
  const third = await until(() => connections[2], "读取已有配对并重新连接");
  send(third, "named", "让诺瓦，检查服务器", owner, true);
  await ack(third, "named");
  send(third, "intruder2", "帮我处理", "other-phone");
  send(third, "ordinary", "查看今天的收货量");
  assert.equal(await result(third, "ordinary"), "已收到查看今天的收货量");
  assert.equal(codes.length, 1, "重启及重连不应重新开放配对");
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2], [
    "POST",
    "/hooks/api/bots/test-m/messages",
    "Bearer mock-only-test-m",
    "查看今天的收货量",
  ]);
  assert.ok(!JSON.stringify(calls).includes(code), "配对口令不能进入派工内容");
  assert.ok(
    !JSON.stringify(frames.map(({ msg }) => msg)).includes("mock-only-test-"),
    "机器人密钥不能出现在眼镜端消息中",
  );
});
