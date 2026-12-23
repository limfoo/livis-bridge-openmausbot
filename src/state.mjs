import { DatabaseSync } from "node:sqlite";
import { mkdirSync, lstatSync, realpathSync } from "node:fs";
import { resolve, join, isAbsolute } from "node:path";
import { randomUUID, createHash } from "node:crypto";

// 所有持久化状态都留在当前 Unix 用户的私有目录。进程崩溃时 SQLite 会释放独占锁。
export class LocalError extends Error {}
export const fingerprint = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function openHome(dir) {
  if (!isAbsolute(dir) || dir === "/") throw new LocalError("状态目录必须是独立的绝对路径。");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (
    !info.isDirectory() ||
    realpathSync(dir) !== resolve(dir) ||
    info.uid !== process.getuid() ||
    info.mode & 0o077
  )
    throw new LocalError("状态目录必须为当前用户所有的真实目录，权限 0700。");
  for (const name of ["instance.sqlite", "state.sqlite", "bridge.sqlite"]) {
    const file = lstatSync(join(dir, name), { throwIfNoEntry: false });
    if (file && (!file.isFile() || file.uid !== process.getuid() || file.nlink !== 1 || file.mode & 0o077))
      throw new LocalError("状态文件必须为当前用户的私有普通文件。");
  }
  const lock = new DatabaseSync(join(dir, "instance.sqlite"));
  try {
    lock.exec("BEGIN EXCLUSIVE");
  } catch {
    lock.close();
    throw new LocalError("这个目录已有进程在使用，请先停止原进程。");
  }
  return () => lock.close();
}

// 登录身份、会话和已选的固定配置一起提交。CLI 与长连接共用同一个进程锁。
export function openSession(dir) {
  const db = new DatabaseSync(join(dir, "state.sqlite"));
  db.exec(
    "PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS session(id INTEGER PRIMARY KEY, value TEXT NOT NULL)",
  );
  return {
    read() {
      const row = db.prepare("SELECT value FROM session WHERE id=1").get();
      return row ? JSON.parse(row.value) : null;
    },
    write(data) {
      db.prepare("INSERT OR REPLACE INTO session VALUES (1,?)").run(JSON.stringify(data));
    },
    close() {
      db.close();
    },
  };
}

const UNCERTAIN = "中继曾中断，执行结果未知。请在 MausBot 中核对，勿重复发送。";
export class Journal {
  constructor(dir, identity) {
    const db = (this.db = new DatabaseSync(join(dir, "bridge.sqlite")));
    try {
      db.exec(
        "PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS device(id INTEGER PRIMARY KEY, identity TEXT NOT NULL, node TEXT);" +
          "CREATE TABLE IF NOT EXISTS jobs(job TEXT PRIMARY KEY, digest TEXT, status TEXT NOT NULL, msg TEXT UNIQUE, reply TEXT, attempts INTEGER DEFAULT 0, due INTEGER DEFAULT 0);" +
          "CREATE INDEX IF NOT EXISTS ready ON jobs(status,due);",
      );
      const key = fingerprint([identity.agentId, identity.deviceId]);
      db.prepare("INSERT OR IGNORE INTO device VALUES(1,?,NULL)").run(key);
      const current = db.prepare("SELECT identity,node FROM device WHERE id=1").get();
      if (current.identity !== key)
        throw new LocalError("本地身份与已记录的配对不一致，请使用独立状态目录。");
      this.node = current.node;
      // 不能确认上次是否已发给 Bot。只返回状态提示，永不重新派工。
      for (const { job } of db.prepare("SELECT job FROM jobs WHERE status='running'").all())
        this.finish(job, UNCERTAIN);
    } catch (e) {
      db.close();
      throw e;
    }
  }
  inspect(job) {
    return this.db.prepare("SELECT digest,status FROM jobs WHERE job=?").get(job);
  }
  // 同一 job 在向上游确认收件之前即写入，重启后不会再交给 Bot。
  reserve(job, digest) {
    return (
      this.db.prepare("INSERT OR IGNORE INTO jobs(job,digest,status) VALUES(?,?,'running')").run(job, digest)
        .changes === 1
    );
  }
  finish(job, reply) {
    return (
      this.db
        .prepare("UPDATE jobs SET status='pending',msg=?,reply=?,due=0 WHERE job=? AND status='running'")
        .run(randomUUID(), reply, job).changes === 1
    );
  }
  pair(job, node, reply) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (
        !this.db.prepare("UPDATE device SET node=? WHERE id=1 AND node IS NULL").run(node).changes ||
        !this.finish(job, reply)
      )
        throw new LocalError("配对状态冲突。");
      this.db.exec("COMMIT");
      this.node = node;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  unpair() {
    // 不向下一台设备重发旧回复。保留 job ID 以阻止旧指令重放。
    this.db.exec(
      "BEGIN IMMEDIATE; DROP TABLE IF EXISTS voice_threads_v1; UPDATE device SET node=NULL WHERE id=1; UPDATE jobs SET status='cancelled',reply=NULL WHERE status IN ('pending','running'); COMMIT",
    );
    this.node = null;
  }
  cancel(job) {
    this.db
      .prepare(
        "INSERT INTO jobs(job,status) VALUES(?,'cancelled') ON CONFLICT(job) DO UPDATE SET status='cancelled',reply=NULL WHERE status IN ('running','pending')",
      )
      .run(job);
  }
  pending(now, force = false) {
    return this.db
      .prepare(
        "SELECT job,msg,reply,attempts FROM jobs WHERE status='pending' AND (due<=? OR ?=1) AND attempts<5 ORDER BY due ASC LIMIT 48",
      )
      .all(now, Number(force));
  }
  sent(job, now) {
    this.db
      .prepare("UPDATE jobs SET attempts=attempts+1,due=? WHERE job=? AND status='pending'")
      .run(now + 12000, job);
  }
  expire(now) {
    return this.db
      .prepare(
        "UPDATE jobs SET status='unconfirmed',reply=NULL WHERE status='pending' AND attempts>=5 AND due<=?",
      )
      .run(now).changes;
  }
  ack(ref, job) {
    // 优先校验上游明确返回的回执 ID。若只有 job_id，则仅接受已投递过的任务。
    const byRef = ref && this.db.prepare("SELECT job FROM jobs WHERE msg=? OR job=? LIMIT 2").all(ref, ref);
    if (ref && (byRef.length !== 1 || (job && byRef[0].job !== job))) return false;
    const key = ref ? byRef[0].job : job;
    return (
      !!key &&
      !!this.db
        .prepare(
          "UPDATE jobs SET status='acked',reply=NULL WHERE job=? AND status IN ('pending','unconfirmed') AND attempts>0",
        )
        .run(key).changes
    );
  }
  counts() {
    return this.db.prepare("SELECT status,count(*) AS n FROM jobs GROUP BY status").all();
  }
  close() {
    this.db.close();
  }
}

// status 不读取令牌或对话，不会重置正在执行的任务。
export function snapshot(dir) {
  if (!lstatSync(join(dir, "bridge.sqlite"), { throwIfNoEntry: false })) return { paired: false, counts: {} };
  const db = new DatabaseSync(join(dir, "bridge.sqlite"), { readOnly: true });
  try {
    const paired = Boolean(
      db.prepare("SELECT node IS NOT NULL AS paired FROM device WHERE id=1").get()?.paired,
    );
    const counts = Object.fromEntries(
      db
        .prepare("SELECT status,count(*) AS n FROM jobs GROUP BY status")
        .all()
        .map((r) => [r.status, r.n]),
    );
    return { paired, counts };
  } finally {
    db.close();
  }
}
