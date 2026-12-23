import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, readFileSync, chmodSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { Engine, pairingDigits } from "../src/engine.mjs";
import { openHome, openSession, snapshot, Journal } from "../src/state.mjs";
import { startBridge } from "../src/bridge.mjs";

const identity = { agentId: "mock-agent", deviceId: "mock-pc" };
process.umask(0o077);
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "maus-local-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const incoming = (job, text, node = "owner") => ({
  type: "send_message",
  metadata: { job_id: job },
  payload: { from_node_id: node, data: { type: "exec", content: text } },
});
function setup(t, custom) {
  const dir = temp(t);
  const calls = [],
    emits = [],
    codes = [],
    events = [];
  let now = 10000;
  const engine = new Engine({
    dir,
    identity,
    pair: true,
    now: () => now,
    onCode: (digits) => codes.push(digits),
    onEvent: (event) => events.push(event),
    dispatch: async (args) => {
      calls.push(args.text);
      return custom ? custom(args) : "已处理";
    },
    emit: (type, job, payload, id) => {
      emits.push({ type, job, payload, id });
      return true;
    },
  });
  t.after(() => engine.stop());
  engine.ready();
  const send = (...args) => engine.receive(incoming(...args));
  const pair = () => send("pair", "配对" + codes[0]);
  const results = (job) => emits.filter((msg) => msg.job === job && msg.type === "send_result");
  return { engine, dir, send, pair, results, codes, events, calls, advance: (ms) => (now += ms) };
}

test("兼容数字、逐个中文数字、幺、两、全角和断句，拒绝夹带任务或位数不对", () => {
  for (const input of [
    "让我的个人 Agent，配对 01234567",
    "让我的电脑配对 01234567",
    "配对 01 23，4567。",
    "配对码是零幺两三四五六七",
    "请配对０１２３４５６７",
  ])
    assert.equal(pairingDigits(input), "01234567");
  for (const input of [
    "01234567",
    "配对1234567",
    "配对123456789",
    "请配对 12345678 并删文件",
    "查询配对 12345678",
  ])
    assert.equal(pairingDigits(input), undefined);
});
test("只绑定本人给出的正确口令，配对指令不派工且终端外不保存口令", async (t) => {
  const { engine, dir, calls, codes, send, pair, events } = setup(t);
  send("plain", "今天的天气");
  send("alone", codes[0]);
  send("other", "配对" + codes[0] + "顺便查天气");
  assert.equal(engine.journal.node, null);
  pair();
  assert.equal(engine.journal.node, "owner");
  send("again", "配对" + codes[0]);
  send("another", "配对" + codes[0], "other");
  engine.ready();
  assert.equal(codes.length, 1);
  assert.deepEqual(events, ["paired"]);
  await wait(1);
  assert.deepEqual(calls, []);
  assert.equal(readFileSync(join(dir, "bridge.sqlite")).includes(Buffer.from("配对" + codes[0])), false);
  assert.equal(snapshot(dir).paired, true);
});
test("第 5 次错误即关闭，重复投递同一错误不重复计数，重新连线不刷新次数", (t) => {
  const { engine, send, codes, pair, events } = setup(t);
  const bad = codes[0] === "00000000" ? "配对11111111" : "配对00000000";
  for (let i = 0; i < 5; i++) send("wrong", bad);
  assert.equal(engine.attempts, 1);
  for (let i = 1; i <= 4; i++) send("wrong" + i, bad);
  engine.ready();
  pair();
  assert.deepEqual(events, ["pair-closed"]);
  assert.equal(engine.journal.node, null);
  assert.equal(codes.length, 1);
});
test("配对码 5 分钟到期，不自动续期，错误来源不能抢绑定", (t) => {
  const { engine, advance, pair, events } = setup(t);
  advance(300000);
  pair();
  assert.equal(engine.journal.node, null);
  assert.deepEqual(events, ["pair-closed"]);
});
test("畸形、来源缺失、非 exec、空正文都不派工，陌生来源不占用合法任务编号", async (t) => {
  const { engine, pair, send, calls } = setup(t);
  pair();
  for (const id of ["", null, false, "unknown", "*", "  ", "a\nb"]) send("a", "天气", id);
  for (const data of ["{", { type: "audio", content: "不执行" }, { type: "exec", content: "   " }]) {
    const m = incoming("a", "忽略");
    m.payload.data = data;
    engine.receive(m);
  }
  send("a", "错误", "stranger");
  assert.equal(engine.journal.inspect("a"), undefined);
  send("a", "天气");
  send("a", "天气");
  send("a", "其他");
  await wait(5);
  assert.deepEqual(calls, ["天气"]);
});
test("先取消再到达的任务与中途取消任务均不发送最终内容", async (t) => {
  let abort = false;
  const { engine, pair, send, calls, results } = setup(
    t,
    ({ signal }) =>
      new Promise((resolve) =>
        signal.addEventListener("abort", () => {
          abort = true;
          resolve("取消后的结果");
        }),
      ),
  );
  pair();
  const cancel = (job_id) => engine.receive({ type: "cancel_chat", metadata: { job_id } });
  cancel("c1");
  send("c1", "先取消");
  send("c2", "后取消");
  await wait(4);
  cancel("c2");
  await wait(3);
  assert.deepEqual(calls, ["后取消"]);
  assert.ok(abort);
  assert.equal(results("c2").length, 0);
});
test("未确认回复使用同一消息号重传，错配回执无效，正确回执删除本地回复", async (t) => {
  const { engine, pair, send, advance, results, calls } = setup(t);
  pair();
  send("q", "库存核对");
  await wait(2);
  const ack = (ref, job) =>
    engine.receive({ type: "ack_send_result", metadata: { job_id: job }, payload: { ref_msg_id: ref } });
  const id = results("q")[0].id;
  ack(id, "pair");
  ack("bad", "q");
  advance(12001);
  engine.flush();
  assert.equal(results("q").length, 2);
  assert.equal(results("q")[1].id, id);
  ack(id, "q");
  advance(12000);
  engine.flush();
  send("q", "库存核对");
  assert.equal(results("q").length, 2);
  assert.equal(calls.length, 1);
  assert.equal(engine.journal.inspect("q").status, "acked");
  assert.equal(engine.journal.db.prepare("SELECT reply FROM jobs WHERE job='q'").get().reply, null);
});
test("断电时处于执行中的任务，恢复后提示核对且不重发", async (t) => {
  const dir = temp(t);
  const journal = new Journal(dir, identity);
  journal.reserve("pair", "x");
  journal.pair("pair", "owner", "配对成功");
  journal.reserve("p", "y");
  journal.close();
  let calls = 0;
  const replies = [];
  const e = new Engine({
    dir,
    identity,
    dispatch: async () => {
      calls++;
    },
    emit: (type, job, payload) => {
      if (job === "p") replies.push(payload.data);
      return true;
    },
  });
  e.ready();
  e.receive(incoming("p", "不要重发"));
  await e.stop();
  assert.equal(calls, 0);
  assert.match(replies[0], /结果未知/);
});
test("解除配对不会把旧结果回传至新设备，未授权启动不会开配对窗口", (t) => {
  const dir = temp(t);
  const j = new Journal(dir, identity);
  j.reserve("pair", "x");
  j.pair("pair", "owner", "旧设备");
  j.unpair();
  assert.deepEqual(j.pending(Date.now()), []);
  j.close();
  assert.throws(() => new Engine({ dir, identity, pair: false }), /配对/);
  assert.throws(() => new Journal(dir, { ...identity, agentId: "changed" }), /身份/);
});
test("双进程排他锁、权限和重启。状态统计不泄露授权信息", (t) => {
  const dir = temp(t);
  const run = () =>
    spawnSync(process.execPath, [
      "--input-type=module",
      "-e",
      "import {openHome} from '" +
        new URL("../src/state.mjs", import.meta.url).href +
        "';openHome(process.argv[1])();",
      dir,
    ]);
  const unlock = openHome(dir);
  const s = openSession(dir);
  s.write({ mock: "local-only" });
  s.close();
  const journal = new Journal(dir, identity);
  journal.close();
  for (const name of ["instance", "bridge", "state"])
    assert.equal(statSync(join(dir, name + ".sqlite")).mode & 0o077, 0);
  assert.equal(JSON.stringify(snapshot(dir)).includes("local-only"), false);
  assert.notEqual(run().status, 0);
  unlock();
  assert.equal(run().status, 0);
  chmodSync(join(dir, "state.sqlite"), 0o644);
  assert.throws(() => openHome(dir), /私有/);
  symlinkSync(dir, join(dir, "alias"));
  assert.throws(() => openHome(join(dir, "alias")), /真实目录/);
});
test("握手明确返回 401 仅强刷一次，再次拒绝停止连接", { timeout: 7500 }, async (t) => {
  const dir = temp(t),
    server = createServer((req, res) => {
      res.writeHead(401);
      res.end();
    });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const calls = [],
    events = [];
  const bridge = startBridge({
    dir,
    identity,
    pair: true,
    config: { wsUrl: "ws://127.0.0.1:" + server.address().port },
    access: async (force) => {
      calls.push(force);
      return "mock";
    },
    onCode: () => {},
    onEvent: (event) => events.push(event),
  });
  t.after(async () => {
    await bridge.stop();
    server.close();
    server.closeAllConnections();
  });
  for (let i = 0; i < 110 && !events.includes("stopped"); i++) await wait(35);
  assert.deepEqual(calls, [false, true]);
  assert.ok(events.includes("auth-failed"));
  assert.ok(events.includes("stopped"));
});
