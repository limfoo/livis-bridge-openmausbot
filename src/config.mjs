// 上游 MIT 项目 config.js 的公开 OAuth 客户端标识，不能凭这些标识登录用户账户。
// 仅当运营方允许此兼容模式时显式选择。注册客户端可以单独指定身份。
import { LocalError } from "./state.mjs";
export const IDAAS = {
  clientId: "6qxd1MLZhAtdWipnmXe1dd",
  appAudience: "rZgT0SETDNueMVAhfRN10",
  appScope: "super",
  endpoint: "https://id.lixiang.com/api",
  wsUrl: "wss://livis-pc-kit-gateway.livis.com/api/v1/ws",
  httpUrl: "https://livis-pc-kit-gateway.livis.com",
};

export const CLIENT_NAME = "openclaw";
export const PERSONL_DEVICE = "personl-device";
export const NODE_NAME = "我的电脑";
export const community = {
  clientId: IDAAS.clientId,
  appAudience: IDAAS.appAudience,
  scope: IDAAS.appScope + " offline_access",
  client: CLIENT_NAME,
  agentPrefix: CLIENT_NAME + "-",
  devicePrefix: "pc_",
  nodeType: PERSONL_DEVICE,
};

export function configFor(fields) {
  const keys = Object.keys(community);
  if (
    !fields ||
    Object.keys(fields).length !== keys.length ||
    keys.some(
      (k) =>
        typeof fields[k] !== "string" ||
        !fields[k].length ||
        fields[k].length > 256 ||
        !(k === "scope" ? /^[\w.:/-]+(?: [\w.:/-]+)*$/ : /^[\w.:/-]+$/).test(fields[k]),
    )
  )
    throw new LocalError("客户端参数无效，请核对授权范围与各项身份字段。");
  // 接收令牌的服务地址不接受语音、命令行或外部配置覆盖。
  return { ...fields, endpoint: IDAAS.endpoint, wsUrl: IDAAS.wsUrl, nodeName: NODE_NAME };
}
