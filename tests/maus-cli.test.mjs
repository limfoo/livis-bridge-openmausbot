// CLI 全程只访问本地测试数据，绝不使用机器上已有的授权。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMaus, parseSettings, route } from "../src/maus.mjs";

const settings = (command) => ({
  command,
  mode: "cli",
  defaultBotId: "mockecho",
  timeoutMs: 5000,
  routes: [
    { botId: "mockecho", names: ["Echo", "回声"] },
    { botId: "mocknova", names: ["Nova", "诺瓦"] },
  ],
  acknowledgeBotPermissions: true,
});
const text = "支持中文测试 --bot someone $(echo mock)\n多行";
const job = { jobId: "mock-job-1", nodeId: "node", text };
const fakeToken = "fake-local-secret-only";

async function cleanEnv(t) {
  const dir = await mkdtemp(join(tmpdir(), "maus-cli-"));
  const vars = {
    HOME: dir,
    OMB_DATA_DIR: dir,
    OPENMAUSBOT_URL: "http://127.0.0.1:1",
    OPENMAUSBOT_TOKEN: fakeToken,
    LIVIS_PRIVATE_TEST: "never-pass-to-cli",
    XDG_CONFIG_HOME: dir,
    OMB_PORT: "1",
  };
  const prior = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  t.after(async () => {
    for (const [k, v] of Object.entries(prior))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    await rm(dir, { force: true, recursive: true });
  });
  return dir;
}

async function fakeCli(t, override = "") {
  const dir = await cleanEnv(t);
  const command = join(dir, "fake.mjs");
  const record = join(dir, "log");
  await writeFile(
    command,
    `#!${process.execPath}
import { appendFile } from 'node:fs/promises';
let text='';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) text+=chunk;
const args=process.argv.slice(2);
const sendId=args[args.indexOf('--send-id')+1];
await appendFile(${JSON.stringify(record)},JSON.stringify({args,text,leaked:!!process.env.LIVIS_PRIVATE_TEST})+'\\n');
const threadId='task_m';
console.error(JSON.stringify({event:'started',threadId,sendId}));
const result={ok:true,exitCode:0,state:'completed',sendId,threadId,reply:{text:'  最终结果 '},messages:[{text:'中间结果'}]};
${override}
console.log(JSON.stringify(result));`,
    { mode: 0o700 },
  );
  return {
    command,
    calls: async () =>
      (await readFile(record, "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l)),
  };
}

test("CLI 未明确同意权限时可预览，但不启动", async () => {
  const input = { ...settings("/nonexistent"), acknowledgeBotPermissions: false };
  assert.equal(route(parseSettings(input), "诺瓦，查订单").botId, "mocknova");
  await assert.rejects(createMaus(input), /acknowledgeBotPermissions/);
});
test("CLI 单独创建任务，语音仅进入 stdin，屏蔽不相关环境变量", async (t) => {
  const { command, calls } = await fakeCli(t);
  const dispatch = await createMaus(settings(command));
  assert.equal(await dispatch({ ...job, text: "请让Nova，" + text }), "最终结果");
  const all = await calls();
  assert.equal(all.length, 1);
  const { args } = all[0];
  const sendId = args[args.indexOf("--send-id") + 1];
  assert.match(sendId, /^livis-[0-9a-f]{64}$/);
  assert.deepEqual(args, [
    "run",
    "--bot",
    "mocknova",
    "-",
    "--task",
    "new",
    "--title",
    "Livis",
    "--send-id",
    sendId,
    "--json",
    "--timeout",
    "5000ms",
    "--on-input",
    "exit",
    "--on-timeout",
    "leave",
  ]);
  assert.equal(all[0].text, text);
  assert.equal(all[0].leaked, false);
});
test("CLI 重启后相同节点与任务使用相同 send ID，不同任务或节点隔离", async (t) => {
  const { command, calls } = await fakeCli(t);
  for (const req of [job, job, { ...job, nodeId: "other" }, { ...job, jobId: "other" }])
    await (
      await createMaus(settings(command))
    )(req);
  const ids = (await calls()).map(({ args }) => args[args.indexOf("--send-id") + 1]);
  assert.equal(ids[0], ids[1]);
  assert.equal(new Set(ids).size, 3);
});
for (const [label, source, expected] of [
  ["等待确认", "result.state='needs-input';process.exitCode=3", /确认或补充信息/],
  ["错误状态", "result.ok=false;result.secret=process.env.OPENMAUSBOT_TOKEN", /未能确认/],
  ["回执串线", "result.threadId='other'", /未能确认/],
  ["发送编号不符", "result.sendId='wrong'", /未能确认/],
  ["回显密钥", "result.reply.text=process.env.OPENMAUSBOT_TOKEN", /回复异常/],
  ["停留超时", "await new Promise(resolve=>setTimeout(resolve,5000))", /超时/],
]) {
  test("CLI " + label + "不换机器人、不重发", async (t) => {
    const { command, calls } = await fakeCli(t, source);
    const dispatch = await createMaus({
      ...settings(command),
      timeoutMs: label === "停留超时" ? 1000 : 5000,
    });
    const reply = await dispatch({ ...job, text: "Nova，" + text });
    assert.match(reply, expected);
    assert.equal(reply.includes(fakeToken), false);
    const all = await calls();
    assert.equal(all.length, 1);
    assert.equal(all[0].args[2], "mocknova");
  });
}

// 可选。指定已安装的可信 CLI 的绝对路径时运行，服务端始终由本测试在回环地址提供。
if (process.env.MAUS_OFFLINE_CLI)
  test("本机 OpenMausBot CLI 对模拟服务完成、待批、失败和旧版去重保护", async (t) => {
    const tempHome = await cleanEnv(t);
    const threadId = "mockthread";
    let mode, posts, creates, key;
    const requests = [];
    const server = createServer(async (req, res) => {
      const path = new URL(req.url, "http://127.0.0.1").pathname;
      let data = "";
      for await (const chunk of req) data += chunk;
      const body = data ? JSON.parse(data) : undefined;
      requests.push({
        path,
        method: req.method,
        authorized: req.headers.authorization === "Bearer " + fakeToken,
        body,
      });
      const send = (value, status = 200) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (path === "/api/bots/mockecho/tasks") {
        creates++;
        key = body.sendId;
        return send({
          task: { threadId, title: body.title, ...(mode === "legacy" ? {} : { creationKey: key }) },
        });
      }
      if (path === "/api/bots")
        return send({
          bots: [
            {
              id: "mockecho",
              name: "local mock",
              threadId: "ignored",
              tasks: [{ threadId, title: "Livis" }],
            },
          ],
          groups: [],
        });
      if (path === "/api/bots/mockecho/messages") {
        posts++;
        return send({ messageId: "m1", at: 1001 }, 202);
      }
      if (path === "/api/threads/mockthread/job")
        return send({
          threadId,
          version: posts ? "v1" : "v0",
          state: posts ? mode : "idle",
          now: 1000,
          since: 1000,
          reason: "mock",
          counts: {},
          nodes: [],
          needsInput: [],
        });
      if (path === "/api/threads/mockthread/messages")
        return send({
          messages: [
            { role: "user", id: "m1", text, at: 1001, kind: "text" },
            { role: "bot", id: "m2", text: "本地闭环成功", at: 1002, kind: "text" },
          ],
        });
      return send({}, 404);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    process.env.OPENMAUSBOT_URL = "http://127.0.0.1:" + server.address().port;
    const dispatch = await createMaus({ ...settings(process.env.MAUS_OFFLINE_CLI), timeoutMs: 12000 });
    for (const [state, expect] of [
      ["completed", /^本地闭环成功$/],
      ["needs-input", /确认或补充信息/],
      ["failed", /未能确认/],
      ["legacy", /未能确认/],
    ]) {
      mode = state;
      posts = 0;
      creates = 0;
      requests.length = 0;
      const reply = await dispatch({ ...job, jobId: "mock-" + state });
      assert.equal(creates, 1);
      assert.equal(posts, state === "legacy" ? 0 : 1);
      assert.ok(requests.every((r) => r.authorized));
      assert.match(key, /^livis-[0-9a-f]{64}$/);
      assert.deepEqual(requests.find((r) => r.path.endsWith("/tasks")).body, { title: "Livis", sendId: key });
      if (posts)
        assert.deepEqual(requests.find((r) => r.method === "POST" && r.path.endsWith("/messages")).body, {
          text,
          threadId,
          sendId: key,
        });
      assert.match(reply, expect);
    }
    // 复用必须使用新线程的精确 ID，即使 App 当前选择的是 ignored。
    mode = "completed";
    posts = creates = 0;
    requests.length = 0;
    const live = await createMaus({ ...settings(process.env.MAUS_OFFLINE_CLI), timeoutMs: 12000 }, {dir: tempHome});
    assert.equal(await live({ ...job, jobId: "live1" }), "本地闭环成功");
    assert.equal(await live({ ...job, text: "那明天呢", jobId: "live2" }), "本地闭环成功");
    assert.equal(creates, 1);
    assert.equal(posts, 2);
    const sent = requests.filter(r => r.path.endsWith("/messages") && r.method === "POST");
    assert.equal(sent[1].body.threadId, threadId);
    assert.notEqual(sent[1].body.sendId, sent[0].body.sendId);
    assert.match(await live({ ...job, jobId: "live3", text: "开启新对话" }), /已重置/);
    assert.equal(posts, 2);
  });
