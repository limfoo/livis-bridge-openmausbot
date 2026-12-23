import { randomInt } from "node:crypto";
import { fingerprint, Journal, LocalError } from "./state.mjs";

const han = "零一二三四五六七八九";
const compact = (text) =>
  text
    .normalize("NFKC")
    .replace(/[\s，,。.!！?？、:：-]/gu, "")
    .replace(/[〇○]/gu, "0")
    .replace(/幺/gu, "1")
    .replace(/两/gu, "2")
    .replace(/[零一二三四五六七八九]/gu, (c) => String(han.indexOf(c)));

// 只接受独立的配对指令。多余任务、近似码和仅有数字都不能绑定。
export function pairingDigits(text) {
  return /^(?:请)?(?:让(?:我的电脑|(?:我的)?(?:个人)?agent))?(?:请|我要|开始)?配对(?:码|口令)?(?:是)?([0-9]{8})$/iu.exec(
    compact(text),
  )?.[1];
}
export function validID(id) {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id.length <= 256 &&
    !/[\s\x00-\x1f\x7f]/u.test(id) &&
    !/^(?:unknown|null|undefined|\*)$/i.test(id)
  );
}

export class Engine {
  constructor({ dir, identity, dispatch, pair = false, onCode, onEvent = () => {}, now = Date.now, emit }) {
    this.journal = new Journal(dir, identity);
    if (!this.journal.node && (!pair || typeof onCode !== "function")) {
      this.journal.close();
      throw new LocalError("请先在终端执行 pair 配对。");
    }
    this.now = now;
    this.dispatch = dispatch;
    this.onCode = onCode;
    this.event = onEvent;
    this.emit = emit;
    this.active = new Map();
    this.started = false;
    this.stopping = false;
  }
  ready() {
    if (!this.journal.node && !this.started) {
      this.started = true;
      this.expires = this.now() + 300000;
      this.attempts = 0;
      this.code = String(randomInt(100000000)).padStart(8, "0");
      this.onCode(this.code);
    }
    this.flush(true);
  }
  checkExpiry() {
    if (this.code && (this.now() >= this.expires || this.attempts >= 5)) {
      this.code = undefined;
      this.event("pair-closed");
    }
  }
  flush(force = false) {
    if (this.stopping) return;
    const now = this.now();
    this.checkExpiry();
    if (this.journal.expire(now)) this.event("delivery-unknown");
    for (const row of this.journal.pending(now, force)) {
      if (!this.emit("send_result", row.job, { data: JSON.stringify({ text: row.reply }) }, row.msg)) break;
      this.journal.sent(row.job, now);
    }
  }
  // 成功、超时、取消和远端未确认彼此分离。重连仅可补发已有回复。
  receive(msg) {
    if (this.stopping || !msg || typeof msg !== "object") return;
    const job = msg.metadata?.job_id;
    const payload = msg.payload;
    if (msg.type === "ack_send_result") {
      const ref = payload?.ref_msg_id;
      if (ref != null && !validID(ref)) return;
      this.journal.ack(
        ref || (!validID(job) && validID(msg.metadata?.msg_id) ? msg.metadata.msg_id : null),
        validID(job) ? job : null,
      );
      return;
    }
    if (!validID(job)) return;
    if (msg.type === "cancel_chat") {
      if (payload?.from_node_id != null && this.journal.node !== payload.from_node_id) return;
      this.journal.cancel(job);
      this.active.get(job)?.control.abort();
      this.emit("ack_cancel_chat", job, {});
      return;
    }
    if (msg.type !== "send_message") return;
    const node = payload?.from_node_id;
    let data = payload?.data;
    if (typeof data === "string") {
      try {
        data = JSON.parse(data);
      } catch {
        return;
      }
    }
    if (
      !validID(node) ||
      data?.type !== "exec" ||
      typeof data.content !== "string" ||
      data.content.length > 12000 ||
      !data.content.trim()
    )
      return;
    const text = data.content.trim();
    const journal = this.journal;
    const paired = journal.node;
    // 拒绝其他来源时既不存消息摘要，也不占用已配对设备的 job ID。
    if (paired && paired !== node) {
      if (!journal.inspect(job)) {
        this.emit("ack_send_message", job, {});
        this.emit("send_result", job, { data: JSON.stringify({ text: "未授权的消息来源。" }) });
      }
      return;
    }
    const containsCode = /配对(?:码|口令)?(?:是)?(?:\d|$)/u.test(compact(text));
    const digest = fingerprint([node, paired && !containsCode ? text : null]);
    if (!journal.reserve(job, digest)) {
      // 不能仅靠复用 job ID 让其他来源收到缓存的结果。
      const cached = journal.inspect(job);
      if (cached.digest === digest || cached.status === "cancelled") this.emit("ack_send_message", job, {});
      else this.event("duplicate-conflict");
      return;
    }
    const accept = () => {
      this.emit("ack_send_message", job, {});
      this.flush();
    };
    if (!paired) {
      this.checkExpiry();
      const attempt = pairingDigits(text);
      if (this.code && attempt === this.code) {
        journal.pair(job, node, "配对成功。现在可以下达指令。");
        this.code = undefined;
        this.event("paired");
      } else {
        if (this.code && attempt) {
          this.attempts++;
          this.checkExpiry();
        }
        journal.finish(job, "尚未配对，请查看中继终端。");
      }
      accept();
      return;
    }
    if (containsCode) {
      journal.finish(job, "设备已配对，未转发配对指令。");
      accept();
      return;
    }
    if (this.active.size >= 4) {
      journal.finish(job, "正在处理其他任务，本条未派发。");
      accept();
      return;
    }
    const control = new AbortController();
    const { signal } = control;
    const entry = { control };
    this.active.set(job, entry);
    this.emit("ack_send_message", job, {});
    entry.work = Promise.resolve()
      .then(async () => {
        if (signal.aborted) return;
        let reply;
        try {
          reply = await this.dispatch({ jobId: job, nodeId: node, text, signal });
        } catch {}
        if (signal.aborted || this.stopping) return;
        if (typeof reply !== "string" || !reply.trim() || reply.length > 16000)
          reply = "未能确认结果，请到 MausBot 查看，勿重复发送。";
        if (journal.finish(job, reply)) this.flush();
      })
      .catch(() => this.event("storage-error"))
      .finally(() => this.active.delete(job));
  }
  async stop() {
    this.stopping = true;
    this.code = undefined;
    const entries = [...this.active.values()];
    for (const { control } of entries) control.abort();
    await Promise.allSettled(entries.map((a) => a.work));
    this.journal.close();
  }
}
