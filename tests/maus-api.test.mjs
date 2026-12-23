import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, chmod, symlink } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMaus, parseSettings, route } from "../src/maus.mjs";

function sample(dir) {
  return {
    mode: "api",
    origin: "http://127.0.0.1:1",
    defaultBotId: "m",
    timeoutMs: 4000,
    routes: [
      { botId: "s", names: ["Nova", "诺瓦"], keyFile: join(dir, "s.key") },
      { botId: "m", names: ["Echo", "回声"], keyFile: join(dir, "m.key") },
    ],
  };
}
const job = { text: "让 Nova，查一下库存", nodeId: "node", jobId: "job" };
const cfg = parseSettings(sample("/tmp"));
const fakeKey = (id) => "local-key-" + id;

test("未匹配的称呼原样交给 Echo，只有开头点名才改派，只有名称时保留空任务", () => {
  for (const [phrase, name, content] of [
    ["整理今天的邮件", "Echo"],
    ["让小明查一下订单", "Echo"],
    ["NovaX，查任务", "Echo"],
    ["Nova-2 有问题", "Echo"],
    ["帮我查一下 Nova 这个单词", "Echo"],
    ["回声，查一下", "Echo", "查一下"],
    ["Echo，检查订单", "Echo", "检查订单"],
    ["让 nOvA 帮忙", "Nova", "帮忙"],
    ["请让诺瓦查进度", "Nova", "查进度"],
    ["请 让 Nova：给我讲个笑话", "Nova", "给我讲个笑话"],
    ["Nova，", "Nova", ""],
    ["   ", "Echo", ""],
  ])
    assert.deepEqual(route(cfg, phrase), {
      name,
      botId: name === "Nova" ? "s" : "m",
      text: content ?? phrase,
    });
});
test("拒绝危险地址、内联凭据、重复别名或 ID、无效默认目标", () => {
  for (const extra of [
    { origin: "http://remote.invalid" },
    { origin: "https://user@example.invalid" },
    { origin: "https://example.invalid/path" },
    { origin: "https://example.invalid?key=x" },
    { origin: "http://127.0.0.1:1#" },
    { token: "x" },
    { defaultBotId: "not-configured" },
    { timeoutMs: 0 },
    { routes: [cfg.routes[0]] },
    { routes: [...cfg.routes, { ...cfg.routes[0], names: ["other"] }] },
    { routes: [...cfg.routes, { ...cfg.routes[0], botId: "third", names: ["novax"] }] },
    { routes: [cfg.routes[1], { ...cfg.routes[0], botId: "bad/id" }] },
  ])
    assert.throws(() => parseSettings({ ...cfg, ...extra }));
});

async function setup(t, responder) {
  const dir = await mkdtemp(join(tmpdir(), "local-maus-"));
  const calls = [];
  const server = createServer(async (req, res) => {
    let data = "";
    req.setEncoding("utf8");
    for await (const chunk of req) data += chunk;
    calls.push({
      method: req.method,
      path: req.url,
      auth: req.headers.authorization,
      body: data ? JSON.parse(data) : null,
    });
    const [status, value, headers] = responder(calls);
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
    res.end(JSON.stringify(value));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await rm(dir, { force: true, recursive: true });
  });
  const input = sample(dir);
  input.origin = "http://127.0.0.1:" + server.address().port;
  for (const { botId, keyFile } of input.routes) await writeFile(keyFile, fakeKey(botId), { mode: 0o600 });
  return { input, calls, dispatch: await createMaus(input) };
}
test("拒绝公开密钥文件、密钥软链接、不同机器人的重复密钥", async (t) => {
  const { input } = await setup(t, () => [403, {}]);
  const [a, b] = input.routes.map((r) => r.keyFile);
  await chmod(a, 0o644);
  await assert.rejects(createMaus(input), /0600/);
  await rm(a);
  await symlink(b, a);
  await assert.rejects(createMaus(input), /0600/);
  await rm(a);
  await writeFile(a, fakeKey("m"), { mode: 0o600 });
  await assert.rejects(createMaus(input), /各自/);
});
test("独立请求使用正确目标和密钥，无称呼时发往 Echo", async (t) => {
  const { calls, dispatch } = await setup(t, () => [200, { thread: "tid", reply: "  收到  " }]);
  assert.equal(await dispatch({ ...job, text: "让小明查订单" }), "收到");
  assert.deepEqual(calls, [
    {
      method: "POST",
      path: "/hooks/api/bots/m/messages",
      auth: "Bearer " + fakeKey("m"),
      body: { message: "让小明查订单", wait: 0 },
    },
  ]);
});
test("只 POST 一次，202 工作中仅以 GET 查询同一线程", async (t) => {
  const { calls, dispatch } = await setup(t, (calls) =>
    calls.length === 1
      ? [202, { thread: "t1", status: "working" }]
      : [200, { thread: "t1", reply: "已处理" }],
  );
  assert.equal(await dispatch(job), "已处理");
  const auth = "Bearer " + fakeKey("s");
  assert.deepEqual(calls, [
    { method: "POST", path: "/hooks/api/bots/s/messages", auth, body: { message: "查一下库存", wait: 0 } },
    { method: "GET", path: "/hooks/api/bots/s/messages?thread=t1", auth, body: null },
  ]);
});
test("拒绝轮询串线", async (t) => {
  const { calls, dispatch } = await setup(t, (calls) =>
    calls.length === 1
      ? [202, { thread: "t1", status: "working" }]
      : [200, { thread: "t2", reply: "错误答案" }],
  );
  assert.match(await dispatch(job), /未能确认/);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["POST", "GET"],
  );
});
test("审批、重定向、限流、权限失败、错误回复绝不改派或泄露密钥", async (t) => {
  const cases = [
    [202, { thread: "test", status: "needs_approval", reason: fakeKey("s") }],
    [307, {}, { Location: "/redirect" }],
    [401, { error: fakeKey("s") }],
    [429, {}],
    [500, {}],
    [200, { thread: "bad/id", reply: "bad" }],
    [200, { thread: "test", reply: fakeKey("s") }],
    [200, { thread: "test", reply: fakeKey("m") }],
    [200, { thread: "test", reply: "x".repeat(120000) }],
  ];
  const { calls, dispatch } = await setup(t, (calls) => cases[calls.length - 1]);
  for (let i = 0; i < cases.length; i++) {
    const reply = await dispatch({ ...job, jobId: "id" + i });
    if (i === 0) assert.match(reply, /审批/);
    assert.doesNotMatch(reply, /local-key|bad|xxx/);
    assert.equal(calls.length, i + 1);
    assert.equal(calls[i].path, "/hooks/api/bots/s/messages");
  }
});
test("空任务、无节点、超长文字和已取消请求不出站", async (t) => {
  const { calls, dispatch } = await setup(t, () => [500, {}]);
  for (const override of [
    { text: "" },
    { text: "Nova，" },
    { text: "a".repeat(20001) },
    { nodeId: "" },
    { jobId: "" },
    { signal: AbortSignal.abort() },
  ]) {
    assert.match(await dispatch({ ...job, ...override }), /补充|以内|未派工/);
  }
  assert.equal(calls.length, 0);
});
test("等待取消后不再轮询且隐藏取消细节", async (t) => {
  const controller = new AbortController();
  const { calls, dispatch } = await setup(t, () => {
    setTimeout(() => controller.abort(new Error(fakeKey("s"))), 30);
    return [202, { thread: "x", status: "working" }];
  });
  const msg = await dispatch({ ...job, signal: controller.signal });
  assert.match(msg, /已停止/);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(msg, /local-key/);
});
