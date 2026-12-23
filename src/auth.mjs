// 基于 livis-bridge-grok/login.js 和 lib.js 的 OAuth 设备授权流程。
// 只处理授权，令牌保管由调用方负责。不得把响应正文或网络异常写入日志。
import { setTimeout as pause } from "node:timers/promises";

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const MAX_LOGIN_MS = 600_000;
const MAX_RESPONSE_BYTES = 64 * 1024;

function fail(message, code = "AUTH_RESPONSE") {
  throw Object.assign(new Error(message), { code });
}

function checkAbort(signal) {
  if (signal?.aborted) fail("已取消理想授权请求。", "AUTH_ABORTED");
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clean(value, max = 16_384) {
  return (
    typeof value === "string" && value.length > 0 && value.length <= max && !/[\s\p{Cc}\p{Cf}]/u.test(value)
  );
}

function secureUrl(value) {
  const url = clean(value, 4096) ? URL.parse(value) : null;
  if (!url || url.protocol !== "https:" || url.username || url.password) {
    fail("理想授权地址格式不正确，已停止连接。", "AUTH_CONFIG");
  }
  return url;
}

function issuer(config) {
  const url = secureUrl(config?.endpoint);
  if (url.search || url.hash || !clean(config.clientId) || !clean(config.appAudience)) {
    fail("请检查理想登录服务配置。", "AUTH_CONFIG");
  }
  return url.href.replace(/\/+$/, "");
}

function seconds(value, fallback) {
  const n = value ?? fallback;
  if (
    !(typeof n === "number" || (typeof n === "string" && /^\d+$/.test(n))) ||
    !Number.isSafeInteger(Number(n)) ||
    Number(n) < 1 ||
    Number(n) > 31_536_000
  ) {
    fail("理想授权服务返回的时间参数无效。");
  }
  return Number(n);
}

// 即使返回 307/308，也不允许表单、设备码或刷新令牌被转交其他地址。
async function post(fetchImpl, url, params, signal, remainingMs = 15_000) {
  checkAbort(signal);
  const timeout = AbortSignal.timeout(Math.min(remainingMs, 15_000));
  const cancel = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params),
      redirect: "error",
      signal: cancel,
    });
    if (response.redirected || (response.status >= 300 && response.status < 400)) {
      throw new Error();
    }
    let size = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error();
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (cancel.aborted || !record(data)) throw new Error();
    return { ok: response.ok, data };
  } catch {
    checkAbort(signal);
    if (timeout.aborted) fail("理想授权请求超时。", "AUTH_TIMEOUT");
    fail("无法读取理想授权服务响应，请检查网络或稍后重试。", "AUTH_NETWORK");
  }
}

function rejectError(reason) {
  switch (reason) {
    case "expired_token":
      fail("设备码已过期，请重新登录。", "AUTH_EXPIRED");
      break;
    case "access_denied":
      fail("理想账号拒绝了此次授权。", "AUTH_DENIED");
      break;
    case "invalid_grant":
      fail("理想授权已失效，请重新登录。", "AUTH_INVALID_GRANT");
      break;
    default:
      fail("理想授权请求未获批准，请检查客户端配置与授权状态。");
  }
}

// 按 audience 选择令牌。兼容平铺响应及外层携带 refresh_token 的响应。
function tokensFrom(data, audience, previousRefresh) {
  const src = Object.hasOwn(data, audience) ? data[audience] : data;
  if (!record(src) || src.error || !clean(src.access_token)) fail("未收到有效的理想访问令牌。");
  const refreshToken = src.refresh_token ?? data.refresh_token ?? previousRefresh;
  if (!clean(refreshToken)) fail("缺少有效的理想离线授权，请重新登录。");
  const lifetime = seconds(src.expires_in ?? data.expires_in, 3600);
  return { accessToken: src.access_token, refreshToken, expiresAt: Date.now() + lifetime * 1000 };
}

function sleepDefault(ms, signal) {
  return pause(ms, undefined, { signal });
}

/** 仅通过 show 在私密终端展示用户登录链接和用户码，设备码不离开本模块。 */
export async function login({ config, show, signal, fetchImpl = fetch, sleep = sleepDefault }) {
  const base = issuer(config);
  if (
    typeof show !== "function" ||
    typeof config.scope !== "string" ||
    !/^[\x21-\x7e]+(?: [\x21-\x7e]+)*$/.test(config.scope)
  ) {
    fail("理想授权范围或终端显示配置无效。", "AUTH_CONFIG");
  }
  const { ok, data: dc } = await post(
    fetchImpl,
    base + "/aux",
    {
      client_id: config.clientId,
      scope: config.scope,
      audience: config.appAudience,
      offline_access: "true",
    },
    signal,
  );
  if (!ok || dc.error) rejectError(dc.error ?? dc.code);

  const deviceCode = dc.device_code ?? dc.deviceCode;
  const userCode = dc.user_code ?? dc.userCode ?? "";
  const url = secureUrl(
    dc.verification_uri_complete || dc.verificationUriComplete || dc.verification_uri || dc.verificationUri,
  );
  if (
    url.origin !== new URL(base).origin &&
    (url.port || !/(^|\.)(lixiang|livis)\.com$/i.test(url.hostname))
  ) {
    fail("理想授权页面域名与当前服务不符。", "AUTH_CONFIG");
  }
  if (!clean(deviceCode) || (userCode !== "" && !clean(userCode, 128))) {
    fail("理想授权服务未返回有效的设备码。");
  }
  let intervalMs = seconds(dc.interval, 5) * 1000;
  let budget = Math.min(MAX_LOGIN_MS, seconds(dc.expires_in ?? dc.expiresIn, 600) * 1000);
  const deadline = Date.now() + budget;
  show({ uri: url.href, userCode });

  // OAuth 设备授权以响应的 error 判别等待状态，兼容 400、428 等状态码。
  // 双重预算避免系统时间回拨、测试时钟或自定义 sleep 导致无期限轮询。
  while (Math.min(budget, deadline - Date.now()) > intervalMs) {
    checkAbort(signal);
    try {
      await sleep(intervalMs, signal);
    } catch {
      checkAbort(signal);
      fail("设备码轮询已中断。", "AUTH_ABORTED");
    }
    checkAbort(signal);
    budget = Math.min(budget - intervalMs, deadline - Date.now());
    if (budget <= 0) break;
    const { ok, data } = await post(
      fetchImpl,
      base + "/token",
      {
        grant_type: DEVICE_GRANT,
        device_code: deviceCode,
        client_id: config.clientId,
      },
      signal,
      budget,
    );
    if (Date.now() >= deadline) break;
    const reason = data.error || data.code;
    if (reason === "access_denied" || reason === "expired_token" || reason === "invalid_grant") {
      rejectError(reason);
    }
    if (reason === "slow_down") {
      intervalMs += 5000;
      continue;
    }
    if (
      reason === "authorization_pending" ||
      (!data.error && (data.status === "pending" || data.result === "pending"))
    )
      continue;
    if (!ok || data.error) rejectError(reason);
    return tokensFrom(data, config.appAudience);
  }
  fail("设备码已过期，请重新登录。", "AUTH_EXPIRED");
}

/** 仅刷新一次。若服务端轮换了 refresh_token，调用方须立即保存整组新令牌。 */
export async function refresh({ config, tokens, signal, fetchImpl = fetch }) {
  const base = issuer(config);
  if (!clean(tokens?.refreshToken)) fail("缺少理想离线授权，请重新登录。", "AUTH_INVALID_GRANT");
  const { ok, data } = await post(
    fetchImpl,
    base + "/token",
    {
      grant_type: "refresh_token",
      refresh_token: tokens.refreshToken,
    },
    signal,
  );
  if (!ok || data.error) rejectError(data.error ?? data.code);
  return tokensFrom(data, config.appAudience, tokens.refreshToken);
}
