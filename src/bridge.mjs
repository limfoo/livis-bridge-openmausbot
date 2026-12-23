// 基于 livis-bridge-grok 的 relay v1 客户端，移除 Grok、文件信箱和 Webhook。
import { randomUUID } from "node:crypto";
import WebSocket from "../vendor/ws/wrapper.mjs";
import { Engine } from "./engine.mjs";
import { LocalError } from "./state.mjs";

export function startBridge({
  dir,
  config,
  identity,
  access,
  dispatch,
  onCode,
  onEvent = () => {},
  pair = false,
}) {
  const url = new URL(config.wsUrl);
  if (
    (url.protocol !== "wss:" && !(url.protocol === "ws:" && url.hostname === "127.0.0.1")) ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new LocalError("无效的理想中继地址。");
  url.searchParams.set("protocol_version", "1");
  const { agentId, deviceId } = identity;
  const { client, nodeName, nodeType } = config;
  let socket, connecting, reconnect, beat, handshake, refreshAck, refreshing;
  let retries = 0,
    ready = false,
    stopped = false,
    stopping;
  let renew = false,
    renewedOnce = false;
  const engine = new Engine({ dir, identity, dispatch, pair, onCode, onEvent: notify, emit });
  function notify(event) {
    onEvent(event);
    if (event === "storage-error" || event === "auth-failed") void stop();
  }
  function emit(type, job, payload, id = randomUUID()) {
    const ws = socket;
    if (!ready || !ws || ws.readyState !== WebSocket.OPEN) return false;
    if (ws.bufferedAmount > 1024 * 1024) {
      ws.terminate();
      return false;
    }
    const metadata = {
      msg_id: id,
      job_id: job,
      agent_id: agentId,
      device_id: deviceId,
      timestamp: Date.now(),
      client,
    };
    try {
      ws.send(JSON.stringify({ type, metadata, payload: { ...payload, nodeType } }));
      return true;
    } catch {
      ws.terminate();
      return false;
    }
  }
  function reset() {
    ready = false;
    clearTimeout(handshake);
    clearInterval(beat);
    clearTimeout(refreshAck);
    refreshAck = null;
  }
  function schedule() {
    if (stopped || reconnect) return;
    const ms = Math.min(60000, 1000 * 2 ** Math.min(6, retries++)) + Math.floor(Math.random() * 300);
    notify("reconnecting");
    reconnect = setTimeout(() => {
      reconnect = undefined;
      dial();
    }, ms);
  }
  function authError(error) {
    if (stopped) return;
    if (["AUTH_INVALID_GRANT", "AUTH_DENIED", "AUTH_CONFIG", "AUTH_EXPIRED"].includes(error?.code)) {
      notify("auth-failed");
    } else {
      notify("auth-network");
    }
  }
  function rekey(ws) {
    // 长期刷新令牌只用于本机向授权端续期。Relay 始终仅收到短期访问令牌。
    if (refreshing || refreshAck) return;
    refreshing = Promise.resolve()
      .then(() => access(true))
      .then((token) => {
        if (socket !== ws || stopped || !ready) return;
        if (!emit("token_refresh", "", { token })) return ws.terminate();
        refreshAck = setTimeout(() => ws.terminate(), 15000);
      })
      .catch((err) => {
        authError(err);
        ws.terminate();
      })
      .finally(() => {
        refreshing = null;
      });
  }
  async function connect() {
    let token;
    try {
      if (refreshing) await refreshing;
      if (stopped) return;
      token = await access(renew);
      renew = false;
    } catch (e) {
      authError(e);
      schedule();
      return;
    }
    if (stopped) return;
    const ws = (socket = new WebSocket(url, {
      perMessageDeflate: false,
      maxPayload: 256 * 1024,
      handshakeTimeout: 15000,
      followRedirects: false,
    }));
    let lastPong = Date.now();
    handshake = setTimeout(() => ws.terminate(), 22000);
    // 一次握手拒绝仅触发一次强制续期。反复拒绝或无权访问时停止，避免无限重试。
    ws.on("unexpected-response", (_request, response) => {
      response.destroy();
      if (socket !== ws || stopped) return;
      if (response.statusCode === 401 && !renewedOnce) {
        renew = true;
        renewedOnce = true;
      } else if ([401, 403].includes(response.statusCode)) {
        notify("auth-failed");
        return;
      }
      ws.terminate();
    });
    ws.on("error", () => {
      if (socket === ws) ws.terminate();
    });
    ws.on("close", () => {
      if (socket !== ws) return;
      reset();
      socket = undefined;
      schedule();
    });
    ws.on("open", () => {
      if (stopped || socket !== ws) return;
      ws.send(
        JSON.stringify({
          type: "connect",
          metadata: { msg_id: randomUUID(), job_id: randomUUID(), agent_id: agentId, timestamp: Date.now() },
          payload: {
            device_id: deviceId,
            node_name: nodeName,
            node_desc: nodeType + " " + nodeName,
            client,
            token,
          },
        }),
      );
      token = undefined;
    });
    ws.on("pong", () => {
      lastPong = Date.now();
    });
    ws.on("message", (buf) => {
      if (socket !== ws || stopped) return;
      let msg;
      try {
        msg = JSON.parse(buf.toString("utf8"));
      } catch {
        return;
      }
      if (
        !msg ||
        typeof msg.type !== "string" ||
        (msg.metadata?.agent_id && msg.metadata.agent_id !== agentId)
      )
        return;
      try {
        if (!ready) {
          if (msg.type !== "connected") return;
          ready = true;
          retries = 0;
          renewedOnce = false;
          lastPong = Date.now();
          clearTimeout(handshake);
          beat = setInterval(() => {
            if (ws.readyState !== WebSocket.OPEN || Date.now() - lastPong > 65000) {
              ws.terminate();
              return;
            }
            ws.ping();
            emit("heartbeat", randomUUID(), {});
          }, 30000);
          notify("connected");
          engine.ready();
          return;
        }
        if (msg.type === "token_expiring") rekey(ws);
        else if (msg.type === "token_refreshed") {
          clearTimeout(refreshAck);
          refreshAck = null;
        } else if (msg.type !== "connected") engine.receive(msg);
      } catch {
        notify("storage-error");
      }
    });
  }
  function dial() {
    connecting = connect().catch(() => {
      if (!stopped) schedule();
    });
  }
  const tick = setInterval(() => {
    try {
      if (ready) engine.flush();
      else engine.checkExpiry();
    } catch {
      notify("storage-error");
    }
  }, 1000);
  function stop() {
    if (stopping) return stopping;
    stopped = true;
    reset();
    clearInterval(tick);
    clearTimeout(reconnect);
    const ws = socket;
    socket = undefined;
    ws?.terminate();
    stopping = Promise.allSettled([engine.stop(), connecting, refreshing]).then(() => {
      notify("stopped");
    });
    return stopping;
  }
  dial();
  return { stop };
}
