// Livis 用户服务。登录、配对和去重留在原目录，不复制任何令牌。
import { homedir } from "node:os";
import { join, isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, renameSync, writeFileSync, lstatSync, realpathSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { hasJev, newTopic, threshold, snippet } from "./src/jev.mjs";
import { startBridge } from "./src/bridge.mjs";
import { configFor, community } from "./src/config.mjs";
import { refresh } from "./src/auth.mjs";
import { LocalError, openHome, openSession, fingerprint } from "./src/state.mjs";
import { validID } from "./src/engine.mjs";
import { parseSettings, createMaus, cliEnvironment } from "./src/maus.mjs";

process.umask(0o077);
const dir = join(homedir(), ".livis-maus");
const statusFile = join(dir, "service-status.json");
const exec = promisify(execFile);
const config = configFor(community);
const [operation, arg, ...extra] = process.argv.slice(2);
const allowJev = process.env.LIVIS_USE_JEV === "1";
const settingsFile = new URL("./config/cli.json", import.meta.url);
const err = (message) => {
  throw new LocalError(message);
};

function checkedConfig(command) {
  if (!command || !isAbsolute(command)) err("未取得 OpenMausBot 的绝对路径。");
  let settings;
  try {
    settings = parseSettings({ ...JSON.parse(readFileSync(settingsFile, "utf8")), command });
  } catch {
    err("请检查 config/cli.json 中的路由与配置格式。");
  }
  if (settings.mode !== "cli" || !settings.acknowledgeBotPermissions)
    err("用户服务需要 CLI 模式并明确确认使用机器人的权限。");
  return settings;
}

function checkFiles() {
  const root = lstatSync(dir, { throwIfNoEntry: false });
  if (!root?.isDirectory() || root.uid !== process.getuid() || realpathSync(dir) !== dir || root.mode & 0o077)
    err("找不到安全的 ~/.livis-maus 私有目录。请使用已配对的账号。");
  for (const name of ["state.sqlite", "bridge.sqlite", "instance.sqlite"]) {
    const st = lstatSync(join(dir, name), { throwIfNoEntry: false });
    if (!st?.isFile() || st.uid !== process.getuid() || st.nlink !== 1 || st.mode & 0o077)
      err("本地存储缺失、文件类型或权限不符，未修改原数据。");
  }
}
function query(file, sql) {
  const db = new DatabaseSync(join(dir, file), { readOnly: true });
  try {
    return db.prepare(sql).get();
  } finally {
    db.close();
  }
}
function inspect(settings) {
  // 不自动创建新身份。错误目录、换账号、白名单被替换均中止。
  const raw = query("state.sqlite", "SELECT value FROM session WHERE id=1");
  const sess = raw?.value ? JSON.parse(raw.value) : null;
  const id = sess?.identity,
    tokens = sess?.tokens;
  const usable = (v) => typeof v === "string" && v.trim() && v.length <= 16384;
  if (
    !validID(id?.agentId) ||
    !validID(id?.deviceId) ||
    !usable(tokens?.accessToken) ||
    !usable(tokens?.refreshToken) ||
    !Number.isSafeInteger(tokens.expiresAt)
  )
    err("未读到完整的登录身份。没有请求新登录。");
  // 只使用 setup 时已经授权的 CLI 路由。切换服务器路径或超时时间不改变此授权。
  if (!sess.fields || Object.keys(community).some((key) => sess.fields[key] !== community[key]))
    err("此服务使用社区客户端。请核对首次授权所用的客户端。");
  const saved = sess.settings;
  if (
    saved?.mode !== "cli" ||
    saved.acknowledgeBotPermissions !== true ||
    saved.defaultBotId !== settings.defaultBotId ||
    !Array.isArray(saved.routes) ||
    fingerprint(saved.routes) !== fingerprint(settings.routes)
  )
    err("机器人路由与首次授权不一致。请核对 config/cli.json 或重新配置。");
  const paired = query("bridge.sqlite", "SELECT identity, node FROM device WHERE id=1");
  if (!validID(paired?.node) || paired.identity !== fingerprint([id.agentId, id.deviceId]))
    err("配对来源不完整，或登录身份与配对记录不一致。");
  return sess;
}
async function checkMaus(settings, signal) {
  // 只引用标识核对目标。不读取对话，既不创建任务也不发送消息。
  try {
    const { stdout } = await exec(settings.command, ["bots", "--json"], {
      shell: false,
      timeout: 10000,
      killSignal: "SIGKILL",
      env: cliEnvironment(),
      encoding: "utf8",
      signal,
      maxBuffer: 8 * 1024 * 1024,
    });
    const data = JSON.parse(stdout);
    const bots = Array.isArray(data) ? data : data?.bots;
    if (!Array.isArray(bots)) return "waiting";
    return settings.routes.every((r) => bots.some((b) => b.id === r.botId && b.name === r.names[0]))
      ? "ready"
      : "mismatch";
  } catch {
    return "waiting";
  }
}

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
function loadHealth() {
  try {
    const st = lstatSync(statusFile);
    if (!st.isFile() || st.uid !== process.getuid() || st.mode & 0o077 || st.size > 2048) return null;
    const s = JSON.parse(readFileSync(statusFile, "utf8"));
    if (!alive(s.pid) || !Number.isFinite(s.at) || Math.abs(Date.now() - s.at) > 45000) return null;
    return s;
  } catch {
    return null;
  }
}
function status() {
  const s = loadHealth();
  const ok = s?.relay === "connected" && s?.bots === "ready";
  if (operation === "online") {
    if (!ok || s.pid !== Number(arg)) process.exitCode = 1;
    return;
  }
  console.log(
    "[LIVIS] " +
      JSON.stringify({
        online: ok,
        relay: s?.relay === "connected" ? "connected" : s ? "connecting" : "offline",
        bots: s?.bots === "ready" ? "ready" : s?.bots === "mismatch" ? "mismatch" : "waiting",
        default: typeof s?.default === "string" ? s.default : null,
        timeoutSeconds: Number.isFinite(s?.timeoutSeconds) ? s.timeoutSeconds : null,
        idleMinutes: 30,
        voiceReset: true,
        jevEnabled: s?.allowJev === true,
        jevConfigured: s?.jev === true,
        topicThreshold: threshold,
      }),
  );
}
async function serve(sess, settings, dispatch, jev) {
  const store = openSession(dir);
  const control = new AbortController();
  let bridge,
    done,
    probing = false,
    stopping = false,
    probe;
  const finished = new Promise((resolve) => {
    done = resolve;
  });
  const health = {
    pid: process.pid,
    relay: "connecting",
    bots: "waiting",
    default: settings.routes.find((route) => route.botId === settings.defaultBotId).names[0],
    timeoutSeconds: settings.timeoutMs / 1000,
    allowJev,
    jev,
  };
  let lastEvent = "";
  function mark() {
    const tmp = statusFile + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(tmp, JSON.stringify({ ...health, at: Date.now() }), { flag: "wx", mode: 0o600 });
      renameSync(tmp, statusFile);
    } catch {
      try {
        unlinkSync(tmp);
      } catch {}
      console.error("[LIVIS] 无法写入本地健康记录。");
      process.exitCode = 1;
      queueMicrotask(stop);
    }
  }
  function stop() {
    if (stopping) return;
    stopping = true;
    control.abort();
    if (bridge) void bridge.stop();
    else done();
  }
  function event(key) {
    if (key === "connected") health.relay = "connected";
    if (["reconnecting", "auth-network", "auth-failed", "stopped"].includes(key)) health.relay = "offline";
    if (key === "auth-failed") process.exitCode = 78;
    if (key === "storage-error") process.exitCode = 1;
    if (key === "stopped") {
      done();
      return;
    }
    if (key !== lastEvent) {
      const info = {
        connected: "理想中继已连接",
        reconnecting: "连接中断，等待自动重连",
        "auth-network": "等待授权服务恢复",
        "auth-failed": "授权失效或被拒绝，停止自动重试",
        "storage-error": "本地存储失败",
        "delivery-unknown": "结果送达未确认",
        "duplicate-conflict": "已忽略内容不一致的重复任务",
      };
      if (info[key]) console.log("[LIVIS] " + info[key]);
      lastEvent = key;
    }
    mark();
  }
  // 续期时保存轮换后的授权信息，保留登录时的配置。不会把长期令牌发到消息中继。
  async function access(force) {
    if (force || Date.now() + 60000 >= sess.tokens.expiresAt) {
      const t = await refresh({ config, tokens: sess.tokens, signal: control.signal });
      try {
        store.write({ ...sess, tokens: t });
      } catch {
        throw Object.assign(new Error(), { code: "AUTH_CONFIG" });
      }
      sess.tokens = t;
    }
    return sess.tokens.accessToken;
  }
  let nextProbe = 0,
    checking;
  function heartbeat() {
    if (stopping) return;
    mark();
    if (probing || Date.now() < nextProbe) return;
    probing = true;
    checking = checkMaus(settings, control.signal)
      .then((state) => {
        if (stopping) return;
        if (state !== health.bots) console.log("[LIVIS] Bot 检查 " + state);
        health.bots = state;
        nextProbe = Date.now() + (state === "ready" ? 300000 : 12000);
        mark();
      })
      .finally(() => {
        probing = false;
      });
  }
  try {
    // 已保存的单一节点是唯一入口。绝不打开配对窗口或接受任意首条消息。
    bridge = startBridge({
      dir,
      config,
      identity: sess.identity,
      pair: false,
      access,
      dispatch: async (job) => {
        if (health.bots !== "ready" && checking) await checking;
        if (job.signal.aborted) return "已取消，未派工。";
        if (health.bots === "mismatch") return "当前账号的机器人配置不一致，未派工。";
        if (health.bots !== "ready") return "尚未连接到机器人，本条未派工。";
        return dispatch(job);
      },
      onEvent: event,
    });
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    process.once("SIGHUP", stop);
    heartbeat();
    probe = setInterval(heartbeat, 10000);
    await finished;
  } finally {
    clearInterval(probe);
    stop();
    await bridge?.stop();
    await checking;
    store.close();
    try {
      unlinkSync(statusFile);
    } catch {}
  }
}

async function main() {
  if (operation === "online" || operation === "status") return status();
  if (!["preflight", "start"].includes(operation) || extra.length) err("请通过安装脚本或 systemd 运行。");
  checkFiles();
  const settings = checkedConfig(arg);
  const jev = operation === "start" && allowJev && hasJev();
  let dispatch;
  try {
    dispatch = await createMaus(settings, { dir, decide: jev ? newTopic : undefined, preview: snippet });
  } catch {
    err("请核对当前用户、OpenMausBot CLI 路径和权限。");
  }
  // 检查与启动时共用前台程序的独占锁，避免两个进程同时收发消息。
  let unlock;
  try {
    unlock = openHome(dir);
  } catch {
    throw new Error("busy", { cause: "lock" });
  }
  try {
    const sess = inspect(settings);
    if (operation === "preflight") {
      console.log("[DEPLOY] 登录、配对及机器人映射核对通过。");
      return;
    }
    await serve(sess, settings, dispatch, jev);
  } finally {
    unlock();
  }
}
main().catch((e) => {
  if (e?.cause === "lock") console.error("[LIVIS] 状态目录已占用。请先结束前台进程，或核对正在运行的服务。");
  else
    console.error(
      e instanceof LocalError ? "[LIVIS] " + e.message : "[LIVIS] 运行失败，请检查本地状态与用户权限。",
    );
  process.exitCode = e instanceof LocalError ? 78 : 1;
});
