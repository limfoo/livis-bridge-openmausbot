// 每个已配对的设备和机器人有独立的会话。SQLite 仅存索引、任务 ID、完成时间。
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { fingerprint } from "./state.mjs";

export const IDLE = 30 * 60 * 1000;
export function validThread(id) {
  return (
    typeof id === "string" &&
    /^[a-zA-Z0-9_][\w-]{0,127}$/.test(id) &&
    !/^(new|current|default|selected|undefined|null)$/i.test(id)
  );
}

// 仅识别句首命令，避免把“怎样开启新对话”或引用的内容误判为重置。
const reset =
  /^(?:请\s*)?(?:(?:开启|打开|开始|新建|另开|开)(?:一个|个|一段)?新(?:的)?(?:对话|会话)|新(?:对话|会话)|重置(?:当前)?(?:对话|会话|上下文)|换(?:一个|个)?(?:新)?话题)(?=$|[\s，,。.!！?？:：、；;]|(?:请|帮我|查一下|告诉我|说说|聊聊|看一下))/u;
const strip = (s) => s.replace(/^[\s，,。.!！?？:：、；;]+/u, "");
export function parseVoice(settings, original, route, wake) {
  const clean = original.trim().replace(wake, "");
  // 可说“开启新对话，诺瓦，查负载”，也可说“诺瓦，开启新对话，查负载”。
  const before = reset.exec(clean);
  if (before) return { ...route(settings, strip(clean.slice(before[0].length))), reset: true };
  const target = route(settings, original);
  const after = reset.exec(target.text);
  if (after) return { ...target, text: strip(target.text.slice(after[0].length)), reset: true };
  return target;
}

// 主进程已持有实例锁。绝不按标题寻找旧对话或借用 App 当前选中的任务。
export function conversations({ dir, now = Date.now, decide, preview = (s) => s.slice(0, 160) }) {
  const queue = new Map(),
    hints = new Map();
  function access(fn) {
    const db = new DatabaseSync(join(dir, "bridge.sqlite"));
    try {
      db.exec(
        "PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS voice_threads_v1 (scope TEXT PRIMARY KEY, thread TEXT NOT NULL, at INTEGER NOT NULL)",
      );
      return fn(db);
    } finally {
      db.close();
    }
  }
  return async function turn(node, target, signal, send) {
    const key = fingerprint([node, target.botId]);
    const previous = queue.get(key) || Promise.resolve();
    // 同一机器人按到达顺序处理。取消的排队任务不会启动 CLI。
    const work = previous.then(async () => {
      signal.throwIfAborted();
      const row = access((db) => db.prepare("SELECT thread,at FROM voice_threads_v1 WHERE scope=?").get(key));
      const fresh = () =>
        row &&
        validThread(row.thread) &&
        Number.isSafeInteger(row.at) &&
        now() >= row.at &&
        now() - row.at < IDLE;
      let reuse = !target.reset && fresh();
      const hint = hints.get(key);
      if (reuse && decide && hint?.thread === row.thread) {
        // 判断超时、低置信度或服务异常时沿用时限内的会话。
        try {
          if ((await decide(hint.text, target.text, signal)) === true) reuse = false;
        } catch {}
      }
      signal.throwIfAborted();
      const thread = reuse && fresh() ? row.thread : undefined;
      // 不把旧的在途或未确认任务带入下一轮。重置本身不发送空问题。
      access((db) => db.prepare("DELETE FROM voice_threads_v1 WHERE scope=?").run(key));
      if (hint) clearTimeout(hint.timer);
      hints.delete(key);
      if (target.reset && !target.text) return target.name + " 已重置，下一条将开启新对话。";
      const result = await send(thread);
      signal.throwIfAborted();
      if (typeof result === "string") return result;
      if (!validThread(result.threadId) || (thread && result.threadId !== thread))
        throw new Error("task mismatch");
      access((db) =>
        db
          .prepare("INSERT OR REPLACE INTO voice_threads_v1(scope,thread,at) VALUES (?,?,?)")
          .run(key, result.threadId, now()),
      );
      const short = decide && preview(target.text);
      if (short) {
        const timer = setTimeout(() => hints.delete(key), IDLE);
        timer.unref();
        hints.set(key, { thread: result.threadId, text: short, timer });
      }
      return result.reply;
    });
    const tail = work.catch(() => {});
    queue.set(key, tail);
    try {
      return await work;
    } finally {
      if (queue.get(key) === tail) queue.delete(key);
    }
  };
}
