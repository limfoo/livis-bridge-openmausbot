# livis-bridge-openmausbot

[MIT + NO CLAUDE（MITNC-1.0）](LICENSE)

把理想 Livis 眼镜转给「我的 Agent」的文字指令交给 OpenMausBot，再把文字回复送回眼镜。桥接服务运行在装有 OpenMausBot 的 Linux 主机上，使用出站 WebSocket 连接。日常使用无需个人电脑常开，也无需部署 OpenClaw 或 Hermes。

这是社区项目，与理想汽车和 OpenMausBot 官方无隶属关系。请在获得授权的账号、客户端和设备上使用。兼容性取决于理想中继和 OpenMausBot 的接口版本。

## 语音用法

以下例子使用虚构的 Echo 和 Nova。实际名称、别名和默认机器人可在本机配置。

| 说给眼镜的话 | 执行结果 |
| --- | --- |
| 让我的电脑，查一下今天的天气 | 交给默认机器人 Echo |
| 让我的电脑，那明天呢 | 在有效期内继续 Echo 的会话 |
| 让我的电脑，诺瓦，整理本周待办 | 交给 Nova，单独维护上下文 |
| 让我的电脑，诺瓦，开启新对话 | 只重置 Nova 的会话，下次有问题时再建新对话 |
| 让我的电脑，开启新对话，推荐一本小说 | 由 Echo 新建对话并处理问题 |

眼镜是否转发由理想侧决定。桥接服务只处理已配对设备发来的文字任务，按句首称呼匹配机器人。句中提及其他机器人不会改派。未点名或未匹配时使用默认机器人，追问非默认机器人时需再次点名。

CLI 模式按设备和机器人分别记录会话。每次任务成功结束后重新计算 30 分钟，空闲达到 30 分钟后新建。语音重置保留 App 历史记录。同一机器人按顺序处理，每条请求的超时包括本地等待时间。中继断线会重连，已登记任务不会因重复投递而再次派工。

## 先离线体验

使用 Linux 和 Node.js 24 或更新版本，需要内置的 `node:sqlite`。已附带 WebSocket 依赖，无需执行 `npm install`。在仓库根目录运行以下命令即可体验示例，无需登录。

```bash
node app.mjs demo
node app.mjs preview '帮我查天气' '让我的电脑，诺瓦，查一下待办'
node --test tests/*.test.mjs
```

## 首次连接

### 1. 准备 OpenMausBot

使用将来运行服务的普通 Linux 用户，先确认 OpenMausBot CLI 已登录，能够列出目标机器人。CLI 需要支持 `run`、`--task`、`--send-id` 和 JSON 输出。

```bash
command -v node
command -v openmausbot
openmausbot bots --json
test -e config/cli.json || install -m 600 config/cli.example.json config/cli.json
```

最后一条命令只会在本地配置不存在时创建文件。用编辑器修改 `config/cli.json`，不要把命令输出或真实配置提交到仓库。

- `command` 填入 CLI 的绝对路径。安装服务时会重新从当前用户的 PATH 确认路径。
- 用实际机器人 ID 替换 `defaultBotId` 和各条 `botId`。只使用一只机器人时，删除多余的路由。
- `names` 第一个名称要与机器人名称一致，后面可以填写语音别名。名称为 2 至 24 个汉字、英文字母或数字。不同别名不能相同或互为前缀。
- `timeoutMs` 默认为 120000，即 120 秒。超时后远端任务可能仍在运行，重试前请在 App 中核对。
- CLI 模式会使用机器人的实际权限。核对操作审批规则后，将 `acknowledgeBotPermissions` 改为 `true`。建议对涉及付款、删改和外发的操作保留人工审批。

### 2. 登录并配对

检查配置后在私密交互终端运行首次授权。仅在获准使用上游社区客户端参数时选择 `--community`。

```bash
node app.mjs check --allow-tools
node app.mjs setup --community --allow-tools
```

1. 在自己的浏览器打开终端显示的理想授权页面，核对应用名称和权限。社区兼容模式下可能显示 OpenClaw。
2. 在理想同学 App 的「我的 → 连接与服务 → 我的 Agent」中绑定终端显示的 Agent ID。
3. 看到一次性口令后，在目标眼镜上说「让我的电脑，配对」，然后逐位读出终端上的八位数字。口令有效期五分钟，最多尝试五次。
4. 听到配对成功后即可发出语音指令。按 Ctrl+C 停止前台进程后再安装后台服务。

已有登录但口令过期时，用 `node app.mjs pair` 重新开启配对。已有配对时用 `node app.mjs start` 在前台运行。不要同时启动多个使用相同状态目录的实例。

### 3. 安装用户级 systemd 服务

在支持 systemd 的主机上，使用刚完成配对的账号执行。脚本会检查现有授权、启用用户级自启和断线恢复。开启用户 linger 可能需要管理员授权。服务使用社区兼容客户端和 CLI 模式。

```bash
bash install.sh
systemctl --user is-enabled livis-maus.service
systemctl --user is-active livis-maus.service
node service.mjs status
```

`online: true` 表示中继和机器人检查均通过。`WAITING` 表示进程已启动，仍在等待连接。更改路由后，已授权的映射必须与配置相符。安装器会拒绝覆盖其他程序的同名服务。

| 操作 | 命令 |
| --- | --- |
| 查看本地配对和任务统计 | `node app.mjs status` |
| 查看后台服务最近日志 | `journalctl --user -u livis-maus.service -n 30 --no-pager` |
| 停止后台服务 | `systemctl --user stop livis-maus.service` |
| 停用并移除本项目服务，保留数据 | `bash uninstall.sh` |
| 解除本地配对 | `node app.mjs unpair --confirm` |
| 清除本地身份和任务状态 | `node app.mjs forget --confirm` |

解除配对或清除身份前先确认没有进行中的任务并停止服务。本地清除不会撤销理想侧授权或删除机器人历史记录，必要时请在相应 App 中处理。

## 可选的 Jev 话题判断

默认关闭。若同一用户已在 OpenMausBot 配置并启用了直连 TypeSafe 的 Jev，可在安装时选择启用。下面的命令会重新安装或更新服务配置。

```bash
LIVIS_USE_JEV=1 bash install.sh
```

- 需要当前用户的私有文件 `~/.openmausbot/config.json`。只用配置中的 Jev 凭据向 TypeSafe 官方接口请求分类，不会回退到其他模型。请求可能产生费用。
- 符合条件时，上一条和当前指令各至多 160 个字符会发给 Jev。录音、机器人回复、会话 ID 和设备 ID 不参与分类。部分敏感格式会被跳过，但文本过滤可能漏检。涉及机密内容时请保持关闭。
- 只有明确判为新话题且概率达到 90% 才自动新建。服务异常、结果不确定或判断超时会继续当前有效会话。判定只影响同一个机器人的会话选择。
- 上一句用于分类的文字仅暂存在内存中，重启后仍可复用未过期的会话 ID。要关闭分类，用 `LIVIS_USE_JEV=0 bash install.sh` 重新安装。

## 数据与权限

语音识别和中继由理想侧提供，派发后的文字由 OpenMausBot 及其配置的服务处理。桥接服务在 `~/.livis-maus/` 保存登录、配对、会话标识、去重记录和等待送达的回复。用户级安装目录 `~/.local/share/livis-maus/` 含本机路由配置及历史版本。不得公开这些目录、登录链接、授权码、配对码、终端截图或真实 Bot ID。

提交代码前请检查 `git diff --cached`。仓库只包含 `config/*.example.json` 示例。不要使用强制添加将本地配置纳入版本控制。

## 开发和测试

- `node --test tests/*.test.mjs` 使用临时目录、模拟数据和本机回环服务。
- `MAUS_OFFLINE_CLI="$(command -v openmausbot)" node --test tests/maus-cli.test.mjs` 使用实际 CLI 与模拟服务测试精确的会话选择。
- `python3 tests/installer.py` 使用临时用户目录和模拟 systemd 测试安装、重复安装、失败回滚与停用，需要 Linux、Python 3 和 `systemd-analyze`。
- 自有注册客户端可在前台使用 `--client` 配合本地配置，字段见 `config/client.example.json`。备用 Bot API 模式见 `config/api.example.json`，密钥需单独保存为仅当前用户可读的文件。会话复用、语音重置和 Jev 仅用于 CLI 模式。

## 来源与许可

本项目的原创代码、文档及新增修改采用 [MIT + NO CLAUDE（MITNC-1.0）](LICENSE)。此许可允许查看源码，并对 Anthropic 及许可第 2 条定义的其他排除方设有限制。具体适用范围见[许可全文](LICENSE)。

本项目基于 [livis-bridge-grok](https://github.com/zhengyuhe123/livis-bridge-grok) 改造。`src/config.mjs` 中的客户端标识来自上游公开配置。上游原有材料及随附的 [ws](https://github.com/websockets/ws) 分别保留各自的 MIT 许可，详见[第三方声明](THIRD_PARTY_NOTICES.md)和 [ws 许可](vendor/ws/LICENSE)。
