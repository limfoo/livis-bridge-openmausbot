// 只使用临时数据库、模拟 CLI 和虚构语音，不发送真实任务。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMaus } from "../src/maus.mjs";
import { IDLE } from "../src/conversations.mjs";
import { DatabaseSync } from "node:sqlite";

async function setup(t, decide, timeoutMs = 5000) {
  const dir = mkdtempSync(join(tmpdir(), "livis-sessions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const command = join(dir, "cli.cjs"),
    record = join(dir, "sent");
  const db = join(dir, "bridge.sqlite");
  new DatabaseSync(db).close();
  const fixture = `#!${process.execPath}
 const fs=require('node:fs');
 const a=process.argv.slice(2), get=k=>a[a.indexOf(k)+1];
 const text=fs.readFileSync(0,'utf8'), bot=get('--bot'),task=get('--task');
 const sendId=get('--send-id'),threadId=task==='new'?'t'+sendId.slice(-16):task;
 const entry={text,bot,task,sendId,threadId,hasTitle:a.includes('--title')};
 fs.appendFileSync(${JSON.stringify(record)},JSON.stringify(entry)+'\\n');
 const r={ok:true,exitCode:0,state:'completed',sendId,targetId:bot,threadId,taskId:threadId,reply:{text:'已收到'}};
 if (text==='换错') r.threadId=r.taskId='wrong';
 if (text==='待批') {r.state='needs-input';process.exitCode=3}
 if (text==='错误收件人') r.targetId='other';
 if (text==='慢') setTimeout(()=>console.log(JSON.stringify(r)),200);
 else if (text==='挂起') setTimeout(()=>{},10000);
 else console.log(JSON.stringify(r));`;
  writeFileSync(command, fixture, { mode: 0o700 });
  const rows = () =>
    existsSync(record)
      ? readFileSync(record, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l))
      : [];
  let clock = 100000000,
    idx = 0;
  const open = () =>
    createMaus(
      {
        mode: "cli",
        command,
        timeoutMs,
        acknowledgeBotPermissions: true,
        defaultBotId: "mm",
        routes: [
          { botId: "mm", names: ["Echo", "回声"] },
          { botId: "sk", names: ["Nova", "诺瓦"] },
        ],
      },
      { dir, now: () => clock, decide },
    );
  let dispatch = await open();
  return {
    rows,
    db,
    reboot: async () => {
      dispatch = await open();
    },
    advance: (n) => {
      clock += n;
    },
    say: (text, nodeId = "mock-node", signal) => dispatch({ text, nodeId, jobId: "job" + ++idx, signal }),
  };
}
test("30 分钟滑动续期，边界、回拨和重启", async (t) => {
  const f = await setup(t);
  await f.say("广州天气");
  f.advance(IDLE - 1);
  await f.say("明天呢");
  await f.reboot();
  f.advance(IDLE - 1);
  await f.say("后天呢");
  f.advance(IDLE);
  await f.say("还会下雨吗");
  f.advance(-1);
  await f.say("现在呢");
  const a = f.rows();
  assert.deepEqual(
    a.map((x) => x.task),
    ["new", a[0].threadId, a[0].threadId, "new", "new"],
  );
  assert.deepEqual(
    a.map((x) => x.hasTitle),
    [true, false, false, true, true],
  );
  assert.equal(new Set(a.map((x) => x.sendId)).size, 5);
  assert(!readFileSync(f.db).includes(Buffer.from("广州天气")));
});
test("无名和未知名字走 Echo，切换机器人与设备互不影响", async (t) => {
  const f = await setup(t);
  for (const s of ["小红帮忙查天气", "让我的电脑，诺瓦查负载", "明天呢", "Nova，继续"]) await f.say(s);
  await f.say("明天呢", "other");
  const a = f.rows();
  assert.deepEqual(
    a.map((x) => x.bot),
    ["mm", "sk", "mm", "sk", "mm"],
  );
  assert.deepEqual(
    a.map((x) => x.task),
    ["new", "new", a[0].threadId, a[1].threadId, "new"],
  );
});
test("只重置指定机器人，不删除历史或发送空任务，支持重置附带问题", async (t) => {
  const f = await setup(t);
  await f.say("查天气");
  await f.say("诺瓦，查服务器");
  assert.match(await f.say("让我的电脑，开启新对话。"), /Echo 已重置/);
  assert.equal(f.rows().length, 2);
  await f.say("换个问题");
  await f.say("诺瓦，继续");
  await f.say("让我的电脑，诺瓦，开启新对话，查负载");
  await f.say("开启新对话，诺瓦，查时区");
  await f.say("重置上下文帮我写邮件");
  assert.match(await f.say("诺瓦，重置会话"), /Nova 已重置/);
  await f.say("Nova，内存如何");
  const a = f.rows();
  assert.deepEqual(
    a.map((x) => x.task),
    ["new", "new", "new", a[1].threadId, "new", "new", "new", "new"],
  );
  assert.deepEqual(
    a.slice(4).map((x) => [x.bot, x.text]),
    [
      ["sk", "查负载"],
      ["sk", "查时区"],
      ["mm", "帮我写邮件"],
      ["sk", "内存如何"],
    ],
  );
});
test("提及重置和询问用法不会误触发", async (t) => {
  const f = await setup(t);
  for (const s of ["天气", "什么叫开启新对话", "不要重置会话", "新对话是什么意思", "如何换个话题"])
    await f.say(s);
  const a = f.rows();
  assert.equal(a.length, 5);
  assert(a.slice(1).every((x) => x.task === a[0].threadId));
});
test("同一机器人串行、跨机器人并行，旧请求不覆盖后来的重置", async (t) => {
  const f = await setup(t);
  const p = f.say("慢"),
    q = f.say("继续"),
    r = f.say("开启新对话"),
    s = f.say("新指令");
  await f.say("诺瓦，另一件事");
  await Promise.all([p, q, r, s]);
  const a = f.rows().filter((x) => x.bot === "mm");
  assert.deepEqual(
    a.map((x) => x.task),
    ["new", a[0].threadId, "new"],
  );
});
test("错误回执、待审批、取消均不重发，不复用无法确认的任务", async (t) => {
  const f = await setup(t);
  await f.say("一");
  assert.match(await f.say("换错"), /未能确认/);
  assert.match(await f.say("待批"), /确认或补充/);
  assert.match(await f.say("错误收件人"), /未能确认/);
  const c = new AbortController();
  const p = f.say("慢"),
    q = f.say("不该发送", "mock-node", c.signal);
  c.abort();
  await Promise.all([p, q]);
  const a = f.rows();
  assert.deepEqual(
    a.map((x) => x.task),
    ["new", a[0].threadId, "new", "new", "new"],
  );
});
test("超时后不会自动重复派工", async (t) => {
  const f = await setup(t, null, 1000);
  assert.match(await f.say("挂起"), /超时/);
  await f.say("另一次");
  assert.deepEqual(
    f.rows().map((x) => x.task),
    ["new", "new"],
  );
});
test("可选判断器只见同一会话简短上文，重置、过期、异常处理", async (t) => {
  const pairs = [];
  const f = await setup(t, async (a, b) => {
    pairs.push([a, b]);
    if (b === "错误") throw Error();
    return b === "股市";
  });
  await f.say("天气");
  await f.say("诺瓦，CPU");
  await f.say("明天呢");
  await f.say("股市");
  await f.say("错误");
  await f.say("开启新对话，电影");
  f.advance(IDLE);
  await f.say("再查天气");
  assert.deepEqual(pairs, [
    ["天气", "明天呢"],
    ["明天呢", "股市"],
    ["股市", "错误"],
  ]);
  const a = f.rows();
  assert.deepEqual(
    a.map((x) => x.task),
    ["new", "new", a[0].threadId, "new", a[3].threadId, "new", "new"],
  );
});
