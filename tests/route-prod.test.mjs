import test from "node:test";
import assert from "node:assert/strict";
import { parseSettings, route } from "../src/maus.mjs";
import { fingerprint } from "../src/state.mjs";

// 仅使用虚构的 Bot ID，与实测包采用相同字段、顺序和别名。
const routes = [
  { botId: "m", names: ["Echo", "回声"] },
  { botId: "s", names: ["Nova", "诺瓦"] },
];
const config = { mode: "cli", command: "/dummy/bin/openmausbot", defaultBotId: "m", routes };
const settings = parseSettings(config);

test("默认等待 120 秒，修改等待时间、CLI 路径或授权确认不改变路由指纹", () => {
  assert.equal(settings.timeoutMs, 120000);
  const saved = parseSettings({
    ...config,
    command: "/other/bin/openmausbot",
    timeoutMs: 45000,
    acknowledgeBotPermissions: true,
  });
  assert.equal(saved.timeoutMs, 45000);
  assert.equal(fingerprint(settings.routes), fingerprint(routes));
  assert.equal(fingerprint(saved.routes), fingerprint(settings.routes));
});

test("保留唤醒前缀的语音也能按句首称呼派工，正文只去掉唤醒词与称呼", () => {
  for (const phrase of [
    "让我的电脑，诺瓦检查收货量",
    "让我的电脑Nova，检查收货量",
    "让我的电脑， 请让诺瓦：检查收货量",
    "让个人Agent，诺瓦检查收货量",
    "让个人 Agent  Nova 检查收货量",
    "请让我的个人 Agent，nOvA：检查收货量",
    "请 让 我的 Agent，请让 诺瓦，检查收货量",
    "请让个人agent诺瓦检查收货量",
    "Nova，检查收货量",
  ]) {
    assert.deepEqual(route(settings, phrase), { name: "Nova", botId: "s", text: "检查收货量" }, phrase);
  }
  assert.deepEqual(route(settings, "让我的电脑，回声。安排会议"), {
    name: "Echo",
    botId: "m",
    text: "安排会议",
  });
  assert.equal(route(settings, "让个人Agent，诺瓦！").text, "");
});

test("未识别名字、句中提及、相似名称都保留完整原文交给 Echo", () => {
  for (const phrase of [
    "让我的电脑，查一下今日计划",
    "让我的电脑，叫小明找 Nova",
    "让我的电脑，Sky 查库存",
    "让个人Agent，Nova_1 讲个故事",
    "请让我的个人 Agent，Novas 介绍一下",
    "让个人AgentNova 回答问题",
    "我的电脑上安装了 Nova 吗",
    "让我的电脑重启后检查 Nova 的服务",
    "告诉我如何让我的电脑，诺瓦响应",
    "帮我找诺瓦的报告",
    "明天上午查库存",
  ]) {
    assert.deepEqual(route(settings, phrase), { name: "Echo", botId: "m", text: phrase }, phrase);
  }
});
