import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Engine } from "./engine.mjs";
import { route } from "./maus.mjs";

// 独立临时目录、内存收发，不读用户凭据，也不触发登录和联网。
export async function demo(settings) {
  const dir = mkdtempSync(join(tmpdir(), "livis-demo-"));
  let digits,
    seq = 0;
  const calls = [];
  const engine = new Engine({
    dir,
    identity: { agentId: "demo", deviceId: "demo" },
    pair: true,
    onCode: (code) => {
      digits = code;
    },
    dispatch: async ({ text }) => {
      const target = route(settings, text);
      calls.push(target.name);
      return "模拟派给 " + target.name + "，任务为「" + target.text + "」";
    },
    emit: (type, job, payload) => {
      if (type === "send_result") console.log(JSON.parse(payload.data).text);
      return true;
    },
  });
  try {
    engine.ready();
    const say = async (node, content) => {
      console.log("模拟输入  " + (content.startsWith("配对") ? "配对 ********" : content));
      engine.receive({
        type: "send_message",
        metadata: { job_id: String(++seq) },
        payload: { from_node_id: node, data: { type: "exec", content } },
      });
      await Promise.all([...engine.active.values()].map((e) => e.work));
    };
    await say("a", "查库存");
    await say("a", "配对 " + digits);
    await say("b", "来自未配对设备的任务");
    await say("a", "检查收货异常");
    await say("a", "让小明查库存");
    await say("a", "让诺瓦检查服务器");
    if (calls.join() !== "Echo,Echo,Nova") throw new Error("演示断言失败");
    console.log("离线演示通过，未登录、未联网、未真实派工。");
  } finally {
    await engine.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}
