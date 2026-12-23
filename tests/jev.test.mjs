import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strongChange, classify, hasJev } from "../src/jev.mjs";
const question = (different, choice = "different") => ({
  choice,
  type: "choice",
  probabilities: { different, same: 1 - different, unclear: 0 },
});
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "jev-offline-"));
  const file = join(dir, "config.json");
  const put = (fields = {}) =>
    writeFileSync(
      file,
      JSON.stringify({
        decider: { enabled: true, provider: "jev", key: "only-a-fictional-fixture", ...fields },
      }),
      { mode: 0o600 },
    );
  put();
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return { file, put };
}
test("仅明确换题且概率至少 90% 才分流，禁止畸形返回", () => {
  assert.equal(strongChange(question(0.9)), true);
  for (const a of [
    question(0.89999),
    question(0.98, "same"),
    question(2),
    question(0.2, "unclear"),
    question(NaN),
    { choice: "different", probabilities: { different: 0.94, same: 0.5, unclear: 0 } },
    { choice: "different", probabilities: { different: 0.99 } },
    null,
  ])
    assert.equal(strongChange(a), false);
});
test("未配置、关闭、非官方地址、软链接和宽权限时不会调外部接口", async (t) => {
  const { file, put } = setup(t);
  let calls = 0;
  const request = () => {
    calls++;
    throw Error();
  };
  assert(hasJev(file));
  for (const fields of [
    { enabled: false },
    { provider: "off" },
    { provider: "custom" },
    { key: "" },
    { baseUrl: "https://bad.example" },
  ]) {
    put(fields);
    assert(!hasJev(file));
    await classify("广州天气", "查个股", null, { file, request });
  }
  put();
  const sym = file + ".link";
  symlinkSync(file, sym);
  assert(!hasJev(sym));
  chmodSync(file, 0o644);
  assert(!hasJev(file));
  assert.equal(calls, 0);
});
test("短文本边界、隐私过滤和官方 Jev 响应处理，无真实网络", async (t) => {
  const { file } = setup(t);
  let calls = 0,
    req,
    url;
  const request = async (u, r) => {
    calls++;
    url = u;
    req = r;
    return Response.json({ answers: { topic: question(0.93) } });
  };
  for (const secret of [
    "验证码是 123456",
    "password=hello",
    "我的地址 a@example.org",
    "https://example.com",
    "配对码是什么",
    "token 是什么",
  ]) {
    await classify("旧", secret, null, { file, request });
    await classify(secret, "新", null, { file, request });
  }
  assert.equal(calls, 0);
  const r = await classify("广".repeat(300), "查一下服务器状态", null, { file, request });
  assert(r.change);
  assert.equal(calls, 1);
  assert.equal(url, "https://api.typesafe.ai/v1/systemone");
  assert.equal(req.redirect, "error");
  assert(!req.body.includes("fictional-fixture"));
  const state = JSON.parse(JSON.parse(req.body).state);
  assert.equal(state.previous.length, 160);
  assert.deepEqual(Object.keys(state), ["previous", "current"]);
});
test("Jev 超时、限流、响应无效和取消时不切换", async (t) => {
  const { file } = setup(t);
  for (const request of [
    async () => Response.json({}, { status: 429 }),
    async () => Response.json({}),
    async () => {
      throw Error();
    },
    async () => new Response("x".repeat(69000)),
  ]) {
    const r = await classify("广州天气", "读书推荐", null, { file, request });
    assert(!r.change);
  }
  const keeper = setTimeout(() => {}, 200);
  try {
    const r = await classify("广州天气", "读书推荐", null, {
      file,
      ms: 10,
      request: (_, o) => new Promise((resolve, reject) => o.signal.addEventListener("abort", reject)),
    });
    assert.equal(r.state, "unavailable");
  } finally {
    clearTimeout(keeper);
  }
});
