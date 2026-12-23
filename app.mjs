#!/usr/bin/env node
import { parseArgs } from "node:util";
import { join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { login, refresh } from "./src/auth.mjs";
import { community, configFor } from "./src/config.mjs";
import { createMaus, parseSettings, route } from "./src/maus.mjs";
import { LocalError, fingerprint, openHome, openSession, Journal, snapshot } from "./src/state.mjs";
import { startBridge } from "./src/bridge.mjs";
import { hasJev, newTopic, snippet } from "./src/jev.mjs";
import { demo } from "./src/demo.mjs";

process.umask(0o077);
const dir = process.env.LIVIS_MAUS_HOME || join(homedir(), ".livis-maus");
const help = [
  "Livis × OpenMausBot    Node.js 24    操作说明见 README.md",
  "  node app.mjs demo                         全程离线演示",
  '  node app.mjs preview "明天天气如何"         离线预览示例路由',
  "  node app.mjs check [配置选项]               检查本机 Bot 配置，不联网",
  "  node app.mjs setup --community [配置选项]   设备码登录、首次配对并运行",
  "  node app.mjs setup --client FILE [配置选项] 使用另行授权的客户端身份",
  "  node app.mjs pair                         已登录时重新开启首次配对窗口",
  "  node app.mjs agent-id                     在私密终端显示 App 绑定 ID",
  "  node app.mjs start                        使用已配对设备运行",
  "  node app.mjs status                       查看本地配对及投递统计",
  "  node app.mjs unpair --confirm              本地解除来源配对，保留登录",
  "  node app.mjs forget --confirm              清除本地身份、令牌和任务记录",
  "  配置选项  --settings config/api.json 或 --settings config/cli.json --allow-tools [--cli 绝对路径]",
  "  --community 仅限允许使用上游社区兼容参数的场景。不要把登录链接、验证码或令牌发给他人。",
].join("\n");
const events = {
  connected: "已连接理想中继。",
  reconnecting: "连接已断开或建立失败，等待重连。",
  paired: "配对成功，已保存唯一来源。现在可以直接下达指令。",
  "pair-closed": "配对窗口已关闭。请按 Ctrl+C 后执行 node app.mjs pair 重新获取口令。",
  "delivery-unknown": "有回复未收到送达确认，请在 App 中核对。",
  "duplicate-conflict": "已忽略内容或来源不一致的重复任务。",
  "storage-error": "本地状态异常，已停止接收。请核对磁盘、权限与任务状态。",
  "auth-network": "暂时无法刷新授权，将稍后重试。",
  "auth-failed": "授权已失效或被拒绝，已停止。请核对账号并参照说明重新授权。",
};
function readJSON(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new LocalError("无法读取配置，请核对文件路径和 JSON 语法。");
  }
}
function options(cmd, args) {
  const table = {
    settings: "string",
    cli: "string",
    "allow-tools": "boolean",
    community: "boolean",
    client: "string",
    confirm: "boolean",
  };
  const keys = ["setup", "check"].includes(cmd)
    ? ["settings", "cli", "allow-tools", ...(cmd === "setup" ? ["community", "client"] : [])]
    : ["forget", "unpair"].includes(cmd)
      ? ["confirm"]
      : [];
  try {
    return parseArgs({ args, options: Object.fromEntries(keys.map((k) => [k, { type: table[k] }])) }).values;
  } catch {
    throw new LocalError("参数不匹配，请使用 node app.mjs help 查询。");
  }
}
function requireTerminal() {
  if (!process.stdout.isTTY || !process.stdin.isTTY)
    throw new LocalError("请在私密交互终端运行，不能将授权信息或配对口令重定向至日志。");
}
async function bot(opts, saved) {
  const raw = saved || readJSON(opts.settings || new URL("./config/cli.json", import.meta.url));
  if (!saved && raw.mode === "cli") {
    if (!opts["allow-tools"])
      throw new LocalError("CLI 会以机器人已有权限执行任务，确认后需显式加 --allow-tools。");
    raw.acknowledgeBotPermissions = true;
    if (opts.cli) raw.command = opts.cli;
  } else if (opts["allow-tools"] || opts.cli) throw new LocalError("API 模式不接受 CLI 选项。");
  try {
    const settings = parseSettings(raw);
    if (settings.routes.some((r) => r.botId.startsWith("REPLACE_")))
      throw new LocalError("请在本地配置中替换示例机器人 ID。");
    const useJev = process.env.LIVIS_USE_JEV === "1" && settings.mode === "cli" && hasJev();
    return { settings, dispatch: await createMaus(settings, {dir, decide: useJev ? newTopic : undefined, preview: snippet}) };
  } catch (e) {
    throw new LocalError(e.message);
  }
}
function showAgent(identity) {
  console.log("请在理想同学 App 的「我的 → 连接与服务 → 我的 Agent」中绑定以下 Agent ID。");
  console.log(identity.agentId);
}
async function run(dir, store, sess, dispatch, pair) {
  const config = configFor(sess.fields);
  const abort = new AbortController();
  let done;
  const stopped = new Promise((resolve) => {
    done = resolve;
  });
  async function access(force) {
    if (force || sess.tokens.expiresAt < Date.now() + 60000) {
      const tokens = await refresh({ config, tokens: sess.tokens, signal: abort.signal });
      // 刷新时服务端可能轮换 refresh token，持久化成功后才使用新令牌。
      try {
        store.write({ ...sess, tokens });
      } catch {
        throw Object.assign(new Error(), { code: "AUTH_CONFIG" });
      }
      sess.tokens = tokens;
    }
    return sess.tokens.accessToken;
  }
  const bridge = startBridge({
    dir,
    config,
    identity: sess.identity,
    access,
    dispatch,
    pair,
    onCode: (digits) => {
      console.log(
        "请用本人眼镜调用个人 Agent，逐位念出「配对 " + digits.slice(0, 4) + " " + digits.slice(4) + "」。",
      );
      console.log("口令仅用一次，5 分钟内有效。普通消息不会触发配对。");
    },
    onEvent: (event) => {
      if (event === "stopped") done();
      if (events[event]) console.log(events[event]);
      if (["storage-error", "auth-failed"].includes(event)) process.exitCode = 1;
    },
  });
  const shutdown = () => {
    abort.abort();
    void bridge.stop();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  try {
    await stopped;
  } finally {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
    await bridge.stop();
  }
}
async function main() {
  const [cmd = "help", ...args] = process.argv.slice(2);
  if (["help", "-h", "--help"].includes(cmd)) {
    console.log(help);
    return;
  }
  if (["demo", "preview"].includes(cmd)) {
    const settings = parseSettings(readJSON(new URL("./config/cli.example.json", import.meta.url)));
    if (cmd === "demo") return demo(settings);
    for (const text of args.length
      ? args
      : ["查一下库存", "让小明查收货记录", "诺瓦，检查服务器", "帮我解释 Nova 这个词"]) {
      const r = route(settings, text);
      console.log(
        JSON.stringify(text) + " → " + (r.text ? r.name + "  " + JSON.stringify(r.text) : "请补充任务内容。"),
      );
    }
    console.log("仅预览，未联网。");
    return;
  }
  if (!["setup", "pair", "agent-id", "start", "status", "check", "unpair", "forget"].includes(cmd))
    throw new LocalError(help);
  const opts = options(cmd, args);
  if (cmd === "check") {
    const { settings } = await bot(opts);
    console.log("本地 " + settings.mode + " 配置检查通过。尚未验证服务器、配对或机器人授权。");
    return;
  }
  if (cmd === "status") {
    const { paired, counts } = snapshot(dir);
    console.log("本地来源配对  " + (paired ? "已配对" : "未配对"));
    console.log("本地任务统计  " + JSON.stringify(counts));
    console.log("仅本地记录，不代表中继在线。");
    return;
  }
  if (cmd !== "start") requireTerminal();
  const unlock = openHome(dir);
  let store;
  try {
    store = openSession(dir);
    let sess = store.read();
    let dispatch;
    if (cmd === "setup") {
      if (sess) throw new LocalError("本机已有登录。请运行 pair 或 start，不能覆盖原有账号。");
      if (!!opts.community === !!opts.client)
        throw new LocalError("请用 --client FILE 指定客户端，或在获准时显式选择 --community。");
      const fields = opts.community ? community : readJSON(opts.client);
      const config = configFor(fields);
      const backend = await bot(opts);
      dispatch = backend.dispatch;
      console.log("即将向理想申请设备授权。核对页面、应用身份和权限后再确认。");
      if (opts.community) console.log("当前使用第三方兼容模式，理想页面可能显示 OpenClaw。");
      const tokens = await login({
        config,
        show: ({ uri, userCode }) => {
          console.log("请在自己的浏览器打开 " + uri);
          if (userCode) console.log("登录用户码  " + userCode);
        },
      });
      const identity = {
        agentId: fields.agentPrefix + randomUUID(),
        deviceId: fields.devicePrefix + randomUUID(),
      };
      sess = { tokens, identity, fields, settings: backend.settings, mapping: fingerprint(backend.settings.routes) };
      store.write(sess);
    }
    if (!sess) throw new LocalError("尚未登录，请先完成 setup。");
    if (cmd === "agent-id") {
      showAgent(sess.identity);
      return;
    }
    if (["forget", "unpair"].includes(cmd)) {
      if (!opts.confirm)
        throw new LocalError("此操作会移除配对和未送达结果。请先核对远端任务，再用 --confirm 确认。");
      const journal = new Journal(dir, sess.identity);
      try {
        journal.unpair();
        if (cmd === "forget") {
          journal.db.exec("BEGIN IMMEDIATE; DELETE FROM jobs; DELETE FROM device; COMMIT");
          store.write(null);
        }
      } finally {
        journal.close();
      }
      console.log(
        cmd === "forget"
          ? "已清除本地记录。请在理想同学 App 核对解绑和撤销授权。"
          : "已解除本地配对，运行 pair 可获取新口令。",
      );
      return;
    }
    const pairing = cmd !== "start";
    if (pairing && snapshot(dir).paired)
      throw new LocalError("已经配对，请执行 start。更换设备需先执行 unpair。");
    if (pairing) showAgent(sess.identity);
    if (!dispatch) dispatch = (await bot(opts, sess.settings)).dispatch;
    await run(dir, store, sess, dispatch, pairing);
  } finally {
    store?.close();
    unlock();
  }
}
main().catch((err) => {
  const safe = err instanceof LocalError || /^AUTH_[A-Z_]+$/.test(err?.code || "");
  console.error(safe ? err.message : "启动失败，请核对 Node.js 版本、私有目录、配置和可用磁盘空间。");
  process.exitCode = 1;
});
