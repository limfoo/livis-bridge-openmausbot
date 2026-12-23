// 只在本地固定名单中选择收件人。任何命令、地址、密钥、Bot ID 都不能由语音指定。
import { constants } from "node:fs";
import { access, open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { request as http } from "node:http";
import { request as https } from "node:https";
import { setTimeout as sleep } from "node:timers/promises";

import { parseVoice, conversations, validThread } from "./conversations.mjs";

const MAX_REPLY = 16000;
const CHECK_APP = "请到 MausBot App 核对，勿重复发送。";
const FAILED = "未能确认任务结果。" + CHECK_APP;
const TIMEOUT = "等待超时，任务可能仍在执行。" + CHECK_APP;
const CANCELLED = "已停止本地等待，任务可能仍在执行。" + CHECK_APP;
const NEEDS_INPUT = "需要你确认或补充信息。" + CHECK_APP;
const BAD_REPLY = "回复异常或过长。" + CHECK_APP;

function checkFields(obj, keys) {
  if (
    !obj ||
    typeof obj !== "object" ||
    Array.isArray(obj) ||
    Object.keys(obj).some((key) => !keys.includes(key))
  ) {
    throw new Error("OpenMausBot 配置类型错误或包含未知字段，请对照示例。");
  }
}

function absolute(path) {
  if (typeof path !== "string" || /[\x00-\x1f]/.test(path)) throw new Error("文件路径无效。");
  if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  if (!isAbsolute(path)) throw new Error("请设置绝对路径或 ~/ 开头的路径。");
  return resolve(path);
}

function originOnly(value) {
  try {
    const u = new URL(value);
    if (
      (u.protocol === "https:" || (u.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(u.hostname))) &&
      !u.username &&
      !u.password &&
      [u.origin, u.origin + "/"].includes(value)
    )
      return u.origin;
  } catch {}
  throw new Error("只允许 HTTPS 或回环 HTTP 服务地址，不接受用户信息、路径或查询参数。");
}

export function parseSettings(obj) {
  const mode = obj?.mode;
  if (!["cli", "api"].includes(mode)) throw new Error("请指定 cli 或 api 模式。");
  const cli = mode === "cli";
  checkFields(obj, [
    "mode",
    "defaultBotId",
    "timeoutMs",
    "routes",
    ...(cli ? ["command", "acknowledgeBotPermissions"] : ["origin"]),
  ]);
  const { defaultBotId, timeoutMs = 120000 } = obj;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 300000)
    throw new Error("timeoutMs 必须为 1000 到 300000 之间的整数。");
  if (!Array.isArray(obj.routes) || !obj.routes.length || obj.routes.length > 16)
    throw new Error("请配置 1 到 16 个机器人。");
  const aliases = [];
  const ids = new Set();
  const routes = obj.routes.map((r) => {
    checkFields(r, cli ? ["names", "botId"] : ["names", "botId", "keyFile"]);
    if (typeof r.botId !== "string" || !/^[\w][\w-]{0,127}$/.test(r.botId) || ids.has(r.botId))
      throw new Error("请提供唯一、有效的 botId。");
    ids.add(r.botId);
    if (!Array.isArray(r.names) || !r.names.length || r.names.length > 12)
      throw new Error("每个机器人需要 1 到 12 个名称。");
    const names = r.names.map((name) => {
      if (typeof name !== "string" || !/^[\p{Script=Han}a-zA-Z0-9]{2,24}$/u.test(name))
        throw new Error("名称限 2 到 24 个汉字、英文字母或数字。");
      const lower = name.toLowerCase();
      if (aliases.some((a) => lower.startsWith(a) || a.startsWith(lower)))
        throw new Error("名称不能重复或互为前缀。");
      aliases.push(lower);
      return name;
    });
    return { botId: r.botId, names, ...(cli ? {} : { keyFile: absolute(r.keyFile) }) };
  });
  if (!ids.has(defaultBotId)) throw new Error("默认机器人不在 routes 中。");
  const common = { mode, defaultBotId, timeoutMs, routes };
  if (!cli) return { ...common, origin: originOnly(obj.origin) };
  if (obj.acknowledgeBotPermissions !== undefined && typeof obj.acknowledgeBotPermissions !== "boolean")
    throw new Error("acknowledgeBotPermissions 只能是布尔值。");
  return {
    ...common,
    command: absolute(obj.command),
    acknowledgeBotPermissions: obj.acknowledgeBotPermissions === true,
  };
}

// 理想侧可能把唤醒短语一同转写。只在临时的匹配文本里去掉短语，
// 未点名或未识别的句子仍按原文转给默认机器人，包括普通请求里的「我的电脑」。
const WAKE =
  /^(?:请\s*)?让\s*(?:我的电脑|(?:我的\s*)?(?:个人\s*)?agent(?![a-z0-9_-]))[\s,，、。:：!！?？.；;]*/iu;
const ADDRESS = /^(?:请\s*让|让|请)\s*/u;

export function route(settings, text) {
  const original = text.trim();
  const addressed = original.replace(WAKE, "").replace(ADDRESS, "");
  for (const bot of settings.routes) {
    for (const name of bot.names) {
      if (!addressed.toLowerCase().startsWith(name.toLowerCase())) continue;
      const rest = addressed.slice(name.length);
      if (/[a-z0-9]$/i.test(name) && /^[a-z0-9_-]/i.test(rest)) continue;
      return { name: bot.names[0], botId: bot.botId, text: rest.replace(/^[\s,，、。:：!！?？.；;]+/u, "") };
    }
  }
  const fallback = settings.routes.find((bot) => bot.botId === settings.defaultBotId);
  return { name: fallback.names[0], botId: fallback.botId, text: original };
}

// 在同一文件描述符上检查和读取私有密钥。密钥不出现在配置、命令行、日志或诊断信息里。
async function readKey(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await file.stat();
    if (
      !st.isFile() ||
      st.nlink !== 1 ||
      st.size > 4098 ||
      st.uid !== process.getuid() ||
      ![0o600, 0o400].includes(st.mode & 0o777)
    )
      throw new Error();
    const key = (await file.readFile("utf8")).trim();
    if (!/^[\x21-\x7e]{8,4096}$/.test(key)) throw new Error();
    return key;
  } finally {
    await file.close();
  }
}

function requestOnce(url, key, message, signal) {
  // 使用独立 HTTP 连接。不跟随跳转，不自动重发，也不经过环境中的 HTTP 代理。
  const send = url.protocol === "https:" ? https : http;
  const body = message === undefined ? undefined : JSON.stringify({ message, wait: 0 });
  return new Promise((resolve, reject) => {
    const req = send(
      url,
      {
        method: body ? "POST" : "GET",
        agent: false,
        signal,
        headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      },
      resolve,
    );
    req.on("error", reject);
    req.end(body);
  });
}

async function runApi(origin, { botId, text }, keys, signal) {
  const key = keys.get(botId);
  const url = new URL("/hooks/api/bots/" + botId + "/messages", origin);
  let thread;
  let interval = 500;
  for (;;) {
    signal.throwIfAborted();
    const res = await requestOnce(url, key, thread ? undefined : text, signal);
    const status = res.statusCode;
    if (![200, 202].includes(status)) {
      res.destroy();
      if (status === 401 || status === 403) return "MausBot 拒绝访问，请检查 Bot API 权限和密钥。";
      if (status === 429 || status === 409) return "MausBot 正忙或已限流。" + CHECK_APP;
      return FAILED;
    }
    let bytes = 0;
    const chunks = [];
    for await (const chunk of res) {
      bytes += chunk.length;
      if (bytes > 8192 + 6 * MAX_REPLY) return BAD_REPLY;
      chunks.push(chunk);
    }
    const result = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    signal.throwIfAborted();
    const id = result?.thread;
    if (typeof id !== "string" || !/^[\w-]{1,128}$/.test(id) || id.includes(key) || (thread && id !== thread))
      return FAILED;
    if (status === 200) return result.reply;
    if (result.status === "needs_approval") return "任务等待审批。" + CHECK_APP;
    if (result.status !== "working") return FAILED;
    // 202 表示已经受理。之后只查询原会话，不再提交问题。
    thread = id;
    url.searchParams.set("thread", id);
    await sleep(interval, undefined, { signal });
    interval = Math.min(3000, interval * 2);
  }
}

export function cliEnvironment() {
  // 不把 Livis 令牌、代理凭据或 Node 注入参数传递给子进程。
  const allowed = [
    "PATH",
    "HOME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "XDG_CONFIG_HOME",
    "OMB_PORT",
    "OMB_DATA_DIR",
    "OPENMAUSBOT_URL",
    "OPENMAUSBOT_TOKEN",
  ];
  const env = Object.fromEntries(
    allowed.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]),
  );
  if (env.OPENMAUSBOT_URL) env.OPENMAUSBOT_URL = originOnly(env.OPENMAUSBOT_URL);
  return env;
}

async function runCli({ command, timeoutMs }, { botId, text }, env, sendId, signal, thread) {
  signal.throwIfAborted();
  const args = [
    "run",
    "--bot",
    botId,
    "-",
    "--task",
    ...(thread ? [thread] : ["new", "--title", "Livis"]),
    "--send-id",
    sendId,
    "--json",
    "--timeout",
    timeoutMs + "ms",
    "--on-input",
    "exit",
    "--on-timeout",
    "leave",
  ];
  // 语音数据只走 stdin。禁用 shell，取消仅终止本地等待，不承诺远端停止。
  const { code, stdout, stderr } = await new Promise((resolve, reject) => {
    const proc = execFile(
      command,
      args,
      { env, signal, killSignal: "SIGKILL", shell: false, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (err && !Number.isInteger(err.code)) return reject(err);
        resolve({ code: err?.code ?? 0, stdout, stderr });
      },
    );
    proc.stdin?.on("error", () => {
      proc.kill("SIGKILL");
    });
    proc.stdin?.end(text);
  });
  signal.throwIfAborted();
  const result = JSON.parse(stdout);
  if (result?.sendId !== undefined && result.sendId !== sendId) return FAILED;
  for (const line of stderr.split("\n")) {
    let progress;
    try {
      progress = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      progress?.event === "started" &&
      (progress.sendId !== sendId ||
        progress.threadId !== result.threadId ||
        (progress.target?.id != null && progress.target.id !== botId))
    )
      return FAILED;
  }
  if (result?.state === "needs-input" || code === 3) return NEEDS_INPUT;
  if (result?.state === "timed-out") return TIMEOUT;
  if (
    code !== 0 ||
    result?.ok !== true ||
    result.exitCode !== 0 ||
    result.state !== "completed" ||
    result.sendId !== sendId ||
    !validThread(result.threadId) ||
    (thread && thread !== result.threadId) ||
    (result.targetId != null && result.targetId !== botId) ||
    (result.taskId != null && result.taskId !== result.threadId)
  )
    return FAILED;
  return { threadId: result.threadId, reply: result.reply?.text };
}

// 主进程负责配对校验和持久去重。CLI 额外使用稳定 send-id，服务端可据此防止重复创建。
export async function createMaus(raw, options = {}) {
  const settings = parseSettings(raw);
  const keys = new Map();
  let env;
  if (settings.mode === "api") {
    for (const bot of settings.routes) {
      const key = await readKey(bot.keyFile).catch(() => {
        throw new Error("请为 " + bot.names[0] + " 配置当前用户持有的 0600 单行 Bot API 密钥文件。");
      });
      if ([...keys.values()].includes(key)) throw new Error("各机器人须使用各自的 Bot API 密钥。");
      keys.set(bot.botId, key);
    }
  } else {
    if (!settings.acknowledgeBotPermissions)
      throw new Error("CLI 使用机器人实际权限，确认后再将 acknowledgeBotPermissions 设为 true。");
    env = cliEnvironment();
    try {
      const st = await stat(settings.command);
      if (!st.isFile() || st.mode & 0o022) throw new Error();
      await access(settings.command, constants.X_OK);
    } catch {
      throw new Error("请核对 OpenMausBot CLI 路径、执行权限和文件权限，禁止组及其他人写入。");
    }
  }
  const turn = settings.mode === "cli" && options.dir ? conversations(options) : null;
  const secrets = [...keys.values(), env?.OPENMAUSBOT_TOKEN?.trim()].filter(Boolean);
  return async function dispatch({ jobId, nodeId, text, signal }) {
    if (![jobId, nodeId].every((v) => typeof v === "string" && v.trim()))
      return "缺少任务或设备标识，未派工。";
    if (signal?.aborted) return "已取消，未派工。";
    if (typeof text !== "string" || text.length > 20000) return "请发送两万字以内的文字。";
    const target = turn ? parseVoice(settings, text, route, WAKE) : route(settings, text);
    if (!target.text && !target.reset) return "请补充任务内容。";
    const sendId =
      "livis-" +
      createHash("sha256")
        .update(JSON.stringify([nodeId, jobId]))
        .digest("hex");
    const timeout = AbortSignal.timeout(settings.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const clean = (value) =>
        typeof value === "string" &&
        value.trim() &&
        value.length <= MAX_REPLY &&
        !secrets.some((key) => value.includes(key))
          ? value.trim()
          : null;
      if (settings.mode === "api") {
        const reply = await runApi(settings.origin, target, keys, combined);
        combined.throwIfAborted();
        return clean(reply) ?? BAD_REPLY;
      }
      const send = async (thread) => {
        const result = await runCli(settings, target, env, sendId, combined, thread);
        combined.throwIfAborted();
        if (typeof result === "string") return result;
        const reply = clean(result.reply);
        return reply ? { ...result, reply } : BAD_REPLY;
      };
      if (turn) return await turn(nodeId, target, combined, send);
      const result = await send();
      return typeof result === "string" ? result : result.reply;
    } catch {
      // 失败只回传固定提示。绝不将同一次请求改派给另一机器人或另一路径。
      return signal?.aborted ? CANCELLED : timeout.aborted ? TIMEOUT : FAILED;
    }
  };
}
