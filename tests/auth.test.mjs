import assert from "node:assert/strict";
import { test } from "node:test";
import { login, refresh } from "../src/auth.mjs";

// 所有输入均为合成数据，不需要账号或网络。若轮询次数异常，立即失败。
const config = {
  endpoint: "https://login.example.invalid/api/",
  clientId: "unit-client",
  appAudience: "unit-audience",
  scope: "super offline_access",
};
const uri = "https://login.example.invalid/verify?c=TEST";
const device = {
  verification_uri_complete: uri,
  user_code: "UNIT-TEST",
  device_code: "mock-device",
  interval: 1,
  expires_in: 120,
};
const tokens = { accessToken: "old-access", refreshToken: "old-refresh", expiresAt: 0 };
const response = (data, status = 200) => Response.json(data, { status });

function mock(...responses) {
  const calls = [],
    waits = [],
    links = [];
  return {
    config,
    tokens,
    calls,
    waits,
    links,
    show: (link) => links.push(link),
    sleep: async (ms) => {
      waits.push(ms);
    },
    fetchImpl: async (url, options) => {
      assert.equal(options.method, "POST");
      assert.equal(options.redirect, "error");
      assert.equal(options.headers["Content-Type"], "application/x-www-form-urlencoded");
      assert.ok(options.signal instanceof AbortSignal);
      calls.push({ url, form: Object.fromEntries(options.body) });
      const result = responses.shift();
      if (result instanceof Error) throw result;
      assert.ok(result instanceof Response);
      return result;
    },
  };
}

test("设备码登录区分 HTTP 428 等待与限速，并取出指定 audience 下的令牌", async () => {
  const ctx = mock(
    response(device),
    response({ error: "authorization_pending" }, 428),
    response({ error: "slow_down" }, 400),
    response({ result: "pending" }),
    response({
      [config.appAudience]: { access_token: "new-access", expires_in: "150" },
      refresh_token: "new-refresh",
      access_token: "ignored",
    }),
  );
  const before = Date.now();
  const result = await login(ctx);
  assert.deepEqual(ctx.links, [{ uri, userCode: "UNIT-TEST" }]);
  assert.deepEqual(ctx.waits, [1000, 1000, 6000, 6000]);
  assert.deepEqual(ctx.calls[0], {
    url: config.endpoint + "aux",
    form: {
      client_id: config.clientId,
      audience: config.appAudience,
      scope: config.scope,
      offline_access: "true",
    },
  });
  assert.equal(ctx.calls.length, 5);
  for (const call of ctx.calls.slice(1)) {
    assert.deepEqual(call, {
      url: config.endpoint + "token",
      form: {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: "mock-device",
        client_id: config.clientId,
      },
    });
  }
  assert.deepEqual(result, {
    accessToken: "new-access",
    refreshToken: "new-refresh",
    expiresAt: result.expiresAt,
  });
  assert.ok(result.expiresAt >= before + 150_000 && result.expiresAt <= Date.now() + 150_000);
});

test("设备码兼容驼峰字段、默认轮询周期及平铺响应", async () => {
  const ctx = mock(
    response({ verificationUri: uri, deviceCode: "mock-device", userCode: "TEST" }),
    response({ access_token: "new", refresh_token: "rotated" }),
  );
  assert.equal((await login(ctx)).refreshToken, "rotated");
  assert.deepEqual(ctx.links, [{ uri, userCode: "TEST" }]);
  assert.deepEqual(ctx.waits, [5000]);
});

test("已拒绝、过期和错误响应均不可当作成功，错误不泄露服务端附带的令牌", async () => {
  for (const [reason, status, code] of [
    ["access_denied", 200, "AUTH_DENIED"],
    ["expired_token", 400, "AUTH_EXPIRED"],
    ["invalid_grant", 400, "AUTH_INVALID_GRANT"],
    ["private", 401, "AUTH_RESPONSE"],
    [undefined, 500, "AUTH_RESPONSE"],
  ]) {
    const ctx = mock(
      response(device),
      response({ error: reason, access_token: "private", refresh_token: "private" }, status),
    );
    await assert.rejects(login(ctx), (e) => e.code === code && !String(e).includes("private"));
    assert.equal(ctx.calls.length, 2);
  }
});

test("设备码过期前无可用轮询窗口，停止发起请求", async () => {
  const ctx = mock(response({ ...device, expires_in: 3 }), response({ code: "slow_down" }, 428));
  await assert.rejects(login(ctx), { code: "AUTH_EXPIRED" });
  assert.deepEqual(ctx.waits, [1000]);
  assert.equal(ctx.calls.length, 2);
});

test("未获长期授权、无效时长或错误 audience 时拒绝持久化令牌", async () => {
  for (const body of [
    { access_token: "missing-refresh" },
    { refresh_token: "t", access_token: "a", expires_in: -1 },
    { refresh_token: "t", access_token: "a", [config.appAudience]: {} },
  ]) {
    await assert.rejects(login(mock(response(device), response(body))), { code: "AUTH_RESPONSE" });
  }
});

test("刷新仅调用授权服务一次，支持旧令牌续用和轮换", async () => {
  const ctx = mock(response({ access_token: "renewed" }));
  assert.equal((await refresh(ctx)).refreshToken, "old-refresh");
  assert.deepEqual(ctx.calls, [
    { url: config.endpoint + "token", form: { grant_type: "refresh_token", refresh_token: "old-refresh" } },
  ]);
  const next = await refresh(
    mock(
      response({
        [config.appAudience]: { access_token: "next", refresh_token: "rotated" },
      }),
    ),
  );
  assert.equal(next.refreshToken, "rotated");
  assert.equal(next.accessToken, "next");
  assert.equal(tokens.refreshToken, "old-refresh");
  await assert.rejects(refresh({ ...mock(), tokens: {} }), { code: "AUTH_INVALID_GRANT" });
});

test("拒绝明文授权端点、异常链接、终端控制符和设备码缺失", async () => {
  const ctx = mock();
  await assert.rejects(refresh({ ...ctx, config: { ...config, endpoint: "http://127.0.0.1/api" } }), {
    code: "AUTH_CONFIG",
  });
  assert.equal(ctx.calls.length, 0);
  for (const field of [
    { verification_uri_complete: "https://livis.com.untrusted.invalid/verify" },
    { verification_uri_complete: "https://user@lixiang.com/" },
    { verification_uri_complete: "javascript:alert(1)" },
    { user_code: "UNIT\x1b[31m" },
    { device_code: "" },
  ]) {
    const bad = mock(response({ ...device, ...field }));
    await assert.rejects(login(bad));
    assert.deepEqual(bad.links, []);
    assert.equal(bad.calls.length, 1);
  }
});

test("重定向、超长响应和网络中断均停止，不输出原始异常或响应", async () => {
  for (const item of [
    Response.redirect(uri, 307),
    new Error("private"),
    new Response("private"),
    response({ private: "x".repeat(65536) }),
  ]) {
    const ctx = mock(item);
    await assert.rejects(refresh(ctx), (e) => e.code === "AUTH_NETWORK" && !String(e).includes("private"));
    assert.equal(ctx.calls.length, 1);
  }
});

test("取消登录不继续轮询或泄露取消原因", async () => {
  const controller = new AbortController();
  const ctx = { ...mock(response(device)), signal: controller.signal };
  ctx.sleep = async () => controller.abort(new Error("private"));
  await assert.rejects(login(ctx), (e) => e.code === "AUTH_ABORTED" && !String(e).includes("private"));
  await assert.rejects(refresh(ctx), { code: "AUTH_ABORTED" });
  assert.equal(ctx.calls.length, 1);
});
