# 快速开始

[English](QUICKSTART.md) | 中文

将 `dsh-connect` 接入现有的 DSH 安装，并开始在飞书中与智能体聊天。它分为两部分——**DSH 侧**和**飞书侧**——请按顺序完成。

## 0. 前置条件

- 已安装并运行 DSH（`dsh` 命令可用，`dsh web` 能启动）。
- 已创建飞书自建应用，手头有它的 **App ID**（`cli_xxx`）和 **App Secret**。

## 1. 构建插件包

```powershell
cd C:\path\to\dsh-connect      # 你克隆本仓库的位置
pnpm install
pnpm build
```

构建输出位于该包的 `lib/`（`packages/connect/lib`）。

## 2. 将插件安装到 DSH profile

`dsh plugin` 会把参数转发给 profile 目录内的 pnpm，因此**本地路径必须是绝对路径**。安装**唯一的多合一插件**（一个插件、一份配置，拉进核心 + 全部通道适配器 + Web 设置栈）：

```powershell
dsh plugin --profile web add C:\path\to\dsh-connect\packages\connect
```

> npm 包会在每次创建 GitHub Release 时由 `.github/workflows/publish.yml` 自动发布，因此正式发布后可直接用包名安装：`dsh plugin --profile web add dsh-connect`。本地开发时请使用上面的绝对路径安装方式。

## 3. 配置 profile 的 cordis.patch.yml

编辑 `%DSH_HOME%\profiles\web\cordis.patch.yml`（通常是 `C:\Users\you\.dsh\profiles\web\cordis.patch.yml`），把空数组 `[]` 替换为：

> 该插件会通过其 bundle 清单自动注册，因此这里只需要**覆盖（override）**它的配置。**不要**再用 `insert` 重新插入它——重复的 `id` 会让 dsh 以 `duplicate loader entry id` 拒绝启动。

```yaml
- id: connect
  name: dsh-connect
  config:
    channels: [feishu]                     # 启用哪些通道（默认：全部内置）
    channelDefaults:
      language: zh                         # 所有渠道继承的公共键
    feishu:
      appId: cli_yourAppId
      appSecret: yourAppSecret
      transport: websocket      # long connection, no public network needed
      requireMention: true      # groups need @mention
      dmMode: open              # DMs open
      # language: en            # user-facing message language: zh (default) / en
```

> 也可以不把凭据写进文件，改用环境变量 `FEISHU_APP_ID` / `FEISHU_APP_SECRET`，并在配置中省略 `appId`/`appSecret`——或直接在 Web 设置页（设置 → dsh-connect）里配置全部内容（见 [config-reference.md](config-reference.md)）。面板把**非密钥**设置写进**当前 profile patch（`cordis.patch.yml`）中本插件的条目**，经 DSH 第一方 `settings` 服务写入，并保留你的注释。**渠道设置热重载，通用设置不会**——语言、工作目录、两个白名单、智能体预设这些在插件加载时就被读走了，改完要**重启 `dsh`** 才生效；**密钥只进 DSH 凭据库**，永远不写进 patch。你现有的配置块不会作废：取值顺序为 schema 默认值 → 插件被组合进来时的配置（继承条目）→ profile patch 中本插件的条目。在 DSH 0.2 上从 0.9.0 升级？`$DSH_HOME/settings.yaml` 里旧的 `dsh-connect` 段会被一次性导入到该条目——见[从 0.9.0 升级](../packages/connect/README.zh.md#从-090-升级)。飞书不想手抄凭据？面板打开就停在「机器人渠道」，飞书卡片正文顶端就是「一键创建并配置飞书机器人」（1.0.0 起），点一下走完官方授权即可。

## 4. 重启 dsh web

Host 插件只有在进程重启后才会加载：

1. 停止正在运行的 `dsh web`（在其终端按 `Ctrl+C`）。
2. 重新启动 `dsh web`。
3. 检查启动日志中是否有 `connect` 的输出（或确认没有报错）。

## 5. 飞书侧配置（如果还没完成）

1. 飞书开放平台 → 你的应用 → **添加应用能力** → 添加**机器人**。
2. **权限管理** → 开通：`im:message`、`im:message.p2p_msg`、`im:message.group_msg`（或 `im:message.group_at_msg`）、`im:message:send_as_bot`。
3. **事件与回调 → 订阅** → 选择**"使用长连接接收事件"**，添加事件 **`im.message.receive_v1`**（长连接模式下无需回调 URL）。
4. **版本管理与发布** → 创建版本（包含机器人 + 权限 + 事件）→ 申请发布。

## 6. 测试

1. 把机器人加入群聊（或直接私聊它）。
2. 在群里**@提及机器人**（因为 `requireMention: true`）；私聊直接发送即可。
3. 发送一个任务（例如"列出当前目录下的文件"）——你应该会看到机器人先回复"Thinking…"，然后流式输出结果。

哪一步不对，先在与机器人的聊天里发送 `/doctor`（或在 **设置 → dsh-connect** 点「运行体检」）：它会检查启用的渠道、连接状态、默认模型与工作目录/状态目录是否可写，失败项保留原始原因。

## 7. 故障排查

| 症状 | 修复方法 |
|---|---|
| 飞书完全不响应 | 确认版本已发布；群聊中 @提及机器人；确认已订阅 `im.message.receive_v1` |
| 启动报错 `connect-feishu: appId and appSecret are required` | 检查配置或环境变量 |
| "no adapter serves provider" | DSH 中未配置可用模型——先在 Web UI 的模型页面配置 DeepSeek 模型 |
| 希望群聊无需 @提及即可回复 | 设置 `requireMention: false`（注意：机器人随后会响应群里的每条消息） |
| 想快速确认哪里没配好 | 在聊天里发送 `/doctor`，或在设置面板点「运行体检」 |
