# dsh-connect

[English](README.md) | 中文

将 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（**DSH**）智能体接入聊天平台——一个插件同时支持**飞书 / Lark**、**Telegram** 与**钉钉**。从你的聊天应用发送任务，观看智能体实时流式执行，保持多轮上下文，任务结束时自动把结果摘要推送回来。

## 界面长什么样

这个插件的重点是**对话本身**，所以先展示它。

**在聊天里回答一个提问。** 当智能体需要你决策时，它会发一张卡片，把选项做成按钮。点按钮，或者直接回复编号/内容，回答的是**同一个问题**；上面的问题会保持已答状态：

![飞书对话中的两张提问卡片，各带可点击的选项按钮，旁边还有一张报告「已进行 5 分钟 / 已完成 37 步」的进度卡片](packages/connect/docs/images/chat-questions-zh.png)

**长任务持续汇报进度。** 同一段对话往后：提醒已经从 5 分钟推进到 15 分钟，第一个问题回答后接着出现第二个问题。这正是长任务最关键的表现——**卡片会持续汇报，而不是冻结在第一条消息上**：

![飞书对话中显示 15 分钟时的进度提醒、一张带三个选项按钮的提问卡片，以及「已收到你的回答」的确认](packages/connect/docs/images/chat-progress-zh.png)

**不用改配置文件就能调设置。** `/settings` 打开一个按钮菜单——模型、推理强度、通知级别、进度提醒间隔、语言、配置总览，**按聊天**生效，一段对话可以单独调整而不影响整个 profile：

![飞书对话中 /settings 打开的按钮菜单，含切换模型、推理强度、通知设置、进度提醒、语言、配置总览](packages/connect/docs/images/chat-settings-menu-zh.png)

> 界面文案同样提供英文（`language: en`）。

## 功能特性

- **双向消息**：飞书消息 → DSH 智能体（`agent.followup`）；智能体的回复以打字机风格的卡片流式回传到飞书。
- **多轮上下文**：每个飞书会话（私聊或群聊）都绑定一个 DSH `Session`，进程重启后自动 `resume`。
- **工作安排**：任务结束时推送结果摘要卡片；`ctx.connect.notify()` 让 goals/jobs 钩子可以主动推送进度。
- **任务结束统计**：任务完成时，卡片报告所用模型、输入/输出/缓存 token 数、步数、耗时与上下文占用率；当上下文占用 ≥ 75% 时给出 `/compact` 建议。
- **通知级别**：`full`（全量流式）/ `important`（关键里程碑）/ `result`（仅答案，默认——卡片保持简短）——每个会话可通过设置菜单或 `/notify` 切换，重启后保持。
- **即时反馈 + 主动进度**：每条任务收到后立即确认（“✅ 已收到，开始处理”，繁忙时附带排队消息数）；关键里程碑（思考、带步数计数的工具调用、提问、权限）实时响应；可配置的看门狗在一轮对话静默过久时（默认 5 分钟，可通过 `/progress` 或 `/settings` 按会话调整）推送一张独立的状态卡片。
- **首次欢迎**：每个会话的第一条消息触发一次性欢迎卡片，介绍机器人的能力与常用命令。
- **可操作的错误提示**：失败的任务显示与错误匹配的建议——权限 / 网络 / 模型配额问题各有对应的修复提示，而不是一行裸的错误字符串。
- **安全的破坏性操作**：`/clear`、`/new` 和菜单中的“新建对话”都会先请求确认，历史记录绝不会被误清。
- **聊天中的用户选择与权限审批**：当智能体提问（`ask_user_question`）或请求权限审批（沙箱升级等）时，飞书里会直接出现带按钮的交互卡片——点按或回复文字（数字或选项标签）即可作答，无需打开 Web GUI。
- **安全**：群聊默认要求 @提及；用户/会话允许列表；各通道凭据可通过环境变量、配置文件或 DSH 凭据库提供（由设置面板写入，且回显永不返回明文）。
- **团队模式（可选）**：打开 `teamMode` 后，`allowUsers` 中的用户成为所有者，可以用 `/invite` 生成一次性、限时的邀请码，同事在聊天里发 `/join <邀请码>` 即可加入，无需改文件或重启。`/members`、`/role`、`/kick`、`/usage`、`/quota` 管理成员、角色、用量与每日 token 上限。详见[团队模式](#团队模式)。
- **群聊按用户隔离（可选）**：`groupSessionMode: per-user` 让同一个群里每位成员各自拥有一个 DSH 会话与上下文，回复仍发到同一个群；默认 `shared` 保持原行为。
- **连接体检**：在聊天里发送 `/doctor`，或在设置面板点「运行体检」，查看启用的渠道、渠道运行/连接状态（没有传输探针的渠道标为“未验证”，不会假装已连接）、默认模型、工作目录与状态目录是否可用；失败项保留原始原因，体检本身不发送测试消息。
- **交互式菜单**：`/menu` 提供层级化点按导航（workdir / chats / settings / plugins / compact 等）——同一张卡片就地更新，支持返回/退出，连续操作中持续可用。
- **智能图片与文件处理**：发送给机器人的图片自动下载；主模型若支持视觉则直接查看，否则由视觉模型子任务生成描述并注入——纯文本主模型不会在图片上卡住。附件/音频/视频也会下载到 workdir。
- **Web 镜像**：每个会话可将其 DSH 会话镜像到 DSH Web GUI（`/mirror`，或通过 `autoMirror` 自动开启）。镜像锁只在飞书侧强制（`lockOwner`）：Web GUI 直接读写 DSH 会话、从不查询锁，因此互斥是单侧的（仓库层面无法修复，已如实记录）。`/new`、`/clear` 或切换会话会重置镜像指向；`autoMirror` 会为新会话重建镜像。
- **定时提醒**：`/remind 10分钟 喝水`（或 `2h` / `14:30`）持久化一条会话级提醒，到点自动触发——不唤醒智能体、不消耗模型 token，进程重启后依然生效。`/schedule` 会与智能体自身的会话内提醒一并列出。
- **向会话回传文件**：`/send <路径>` 把工作区文件发给会话——图片内联展示，其他文件作为附件（飞书 / Telegram）。
- **自动交付 Agent 声明的文件（DSH 0.4）**：当智能体用 `present` 工具声明本轮交付文件时（例如生成的报告、图片或表格），插件会把它们自动发回当前聊天并附上可选描述；文件已删除或超过 20MB 时会发失败提示，不支持文件的渠道则列出路径。旧版 DSH 没有该事件时不影响原有 `/send`。
- **DSH 0.4 操作卡片（聊天端）**：回答末尾的 `action-card` 原始 JSON 不再刷屏；聊天会显示卡片标题、说明和一个安全的主按钮（启用/创建/重试/撤销/恢复/取消）以及“暂不”。点击后由宿主 `actionCards` 服务校验并执行；未知类型或聊天端无法完成的步骤会提示去 DSH Web 操作。完整能力（例如自定义创建位置）仍以 Web 端为准。
- **管理员广播**：`/broadcast <内容>` 向所有通道的全部已绑定会话推送消息（仅 `allowUsers` 中配置的管理员可用）。
- **线程隔离（飞书，可选）**：开启 `threadIsolation: true` 后，群里的每个话题线程各自绑定一个独立的 DSH 会话。
- **本地命令**（不消耗模型 token）：`/status` `/task` `/chat` `/dir` `/workspace` `/workspaces` `/plugins` `/compact` `/history` `/export` `/goals` `/schedule` `/remind` `/send` `/broadcast` `/model` `/notify` `/progress` `/mirror` `/unlock` `/renew` `/new` `/clear` `/stop` `/settings` `/doctor` `/invite` `/join` `/members` `/role` `/kick` `/usage` `/quota` `/help`。
- **多合一、多平台**：`dsh-connect` 是唯一的插件——核心 `connect` 服务 + 全部通道适配器（飞书/Lark、Telegram、钉钉）+ Web 设置栈，全部通过一个 `channels` 选择器启用。按需启用你要用的通道。

## 仓库结构

```
packages/
  connect/           dsh-connect 多合一插件：核心 connect 服务 + 通道适配器 + Web 设置栈
    src/             核心：agent runner、适配器注册表与路由、绑定存储、命令
    src/channels/    各通道适配器：feishu（飞书长连接、归一化、流式回复）、telegram（Bot API 长轮询、流式编辑）、dingtalk（stream 双向 + webhook 推送）、web（镜像监视器）
    src/settings/    Web 设置栈：宿主 RPC、凭据库、脱敏策略
    client/          Web 设置前端插件，及其零依赖模块（locale.mjs、panel-state.mjs）
    docs/images/     README 引用的设置面板截图
    test/            node:test 套件
docs/
  QUICKSTART.md          step-by-step run guide (DSH side + platform side)
  config-reference.md    every plugin option, annotated
  feishu-setup.md        Feishu Open Platform configuration manual
  telegram-setup.md      Telegram BotFather setup manual
  dingtalk-setup.md      DingTalk group custom-robot setup manual
  PUBLISHING.md          naming + GitHub/npm discoverability guide
  all-in-one-and-web-settings.md
                         合并与设置栈的设计说明
  archive/               已被取代的拆分包文档，保留作历史
examples/
  profile-cordis.patch.yml
```

用户需要的每一份 `docs/*.md` 都有对应的 `.zh.md`。

## 通道矩阵

| 通道 | 适配器（`dsh-connect` 内） | 方向 | 传输方式 | 说明 |
|---|---|---|---|---|
| 飞书 / Lark | `feishu` 通道 | 双向 | WebSocket 长连接 | 功能完整（流式、菜单、图片） |
| Telegram | `telegram` 通道 | 双向 | Bot API 长轮询 | 功能完整（流式编辑、内联键盘） |
| 钉钉 | `dingtalk` 通道 | 双向（stream）/ 单向推送 | stream 网关（STOMP over WebSocket）/ 群机器人 webhook | stream 模式：@提及触发智能体、回复与编号文本菜单；webhook 模式：推送服务（sendMarkdown / sendText / @提及） |
| Web 镜像 | `web` 通道 | 出站空操作 | 监视器 | 跟踪 DSH Web GUI 的镜像会话（不合成消息） |

所有通道共享同一个 `dsh-connect` 核心：命令、`/menu`、通知级别、主动进度看门狗、交互式选择与审批以及按会话设置，在每个通道上行为完全一致。通过 `channels` 选择器启用你要的通道；各通道密钥可存进 DSH 凭据库。

## 设置面板

`dsh-connect` 在 **设置 → dsh-connect** 下有自己的页面，顶部是**两级导航**：主导航（**通用设置**在前、**机器人渠道**在后），
下面才是渠道视图自己的页签条 + 若干可折叠卡片。每张卡片由一个按钮做标题行，低频字段收在第二级的**高级选项**折叠里，
保存/状态固定在滚动区底部。两层导航条都**钉在滚动区顶部**（`position: sticky`），内容从它们下面滚过去，而不是把它们带走。
设置项**一行一个**：字段网格是单列，面板变宽时标签/控件对不会再回流成两三列。

面板**打开就停在「机器人渠道」**，这样飞书的一键创建按钮零点击可达；它就排在飞书卡片正文的**最顶端**，App ID / App Secret 在它下面。
**通用设置**是原先只能靠聊天命令改的那十项——回复语言、通知级别、进度看门狗、工作目录与额外工作区、访问白名单、智能体预设、镜像与心跳。
它们在这里可改，但与渠道设置不同：这些值是插件加载时一次性读走的，所以每一项都写着「修改后需重启 dsh 才生效」。
真被 `dsh.shared.config.json` 压过的键会多一行来源提示，说明面板改它不生效；当前模型是**只读**一行，因为那是 DSH 的东西，要换请去 DSH 里换。

![dsh-connect 设置面板：主导航在渠道页签条之上，展开的飞书卡片及其凭据字段，以及收起后仍显示凭据徽标的渠道卡片](packages/connect/docs/images/settings-overview-zh.png)

<sub>英文截图见 [overview](packages/connect/docs/images/settings-overview-en.png)。每个字段都在 [`docs/config-reference.md`](docs/config-reference.md) 里有说明；完整的面板走查——高级折叠、飞书一键创建流程、通用设置——在 [`packages/connect/README.md`](packages/connect/README.md#设置面板)，细节属于那里。这里只放一张总览，好让仓库首页保持可读。</sub>

> 截图取自一个凭据全是占位符的一次性 profile。上面没有任何真实密钥——也不可能有：宿主会在
> 值到达浏览器之前完成打码（见下文[面板回显与脱敏](#面板回显与脱敏)）。

卡片默认展开你已启用的渠道（一个都没启用时展开第一个）。点击页签会展开对应卡片并滚进视野，
**不会**收起其他卡片——多张同时展开是合法状态。收起是**卸载**卡片主体而不是隐藏它，这之所
以安全，是因为你刚输入但尚未保存的密钥存在面板自身的 state 里，而不在卡片里。勾选某渠道的
启用框同样会展开它。

飞书卡片上有一个「**一键创建并配置飞书机器人**」按钮（1.0.0）。它由宿主执行飞书官方的
OAuth 2.0 设备授权流：按钮先给你一条在浏览器里打开的链接，应用在那里建好并预设好权限与
接收消息的事件，凭据存进 DSH 凭据库，`feishu` 被写进 `channels` 且 `transport` 定为
`websocket`——不需要公网地址就能跑起来。**Telegram 与钉钉没有对应的官方 API**，所以它们的
卡片里只放一个官方创建入口的链接（[@BotFather](https://t.me/BotFather) /
[open-dev.dingtalk.com](https://open-dev.dingtalk.com/)）和一句「把拿到的凭据粘到下面的字段
里」——这两个渠道没有任何自动化，面板也不会假装有。

结果是一份**逐条列出的事实**，不会合并成一句「完成」：应用已创建（带 `appId`）/ 凭据已入库 /
渠道已启用 / **运行中**的渠道是否就地重载 / 事件订阅的结果 / 还剩什么要你去开放平台收尾。
「凭据已写入凭据库」与「运行中的渠道没有重新加载」**永远是两行**——凭据存下了但活着的适配器
还没采用，这是一个你需要知道的真实状态，重启 `dsh` 即可生效。事件订阅这一步按设计就是尽力
而为：SDK 注明它可能只适用于开发者后台创建的应用，而那里多数配置改动要提交发布后才生效。
`dsh-connect` 不代你发布，也绝不声称订阅已经生效。

### 设置存放位置

面板编辑的是**当前 profile patch 中属于本插件的条目**——也就是你手工编辑的那个
`~/.dsh/profiles/<profile>/cordis.patch.yml`——走 DSH 自带的（第一方）`settings` 服务。该服务
在文件锁下原子写入并保留你的注释，loader 会热重载结果。**因此渠道设置改完即生效，通用设置不
会**——`workDir`、`language`、`notifyLevel`、`progressTimeoutMs`、`workspaces`、两个白名单、
`agentPreset`、`streamHeartbeatMs` 这些在插件加载时就被读走，要**重启 `dsh`**；面板上每一项
都写明了这一点。取值分三层
解析，越靠后越具体：

1. 插件内置的 schema 默认值；
2. 插件被组合进来时的配置（其继承条目）；
3. 当前 profile patch 中属于本插件的条目——你手写的值和面板保存的值都在这里。

保存只会投影到面板声明拥有的字段上，因此未声明的键——凭据、`settingsStatePath`、你自己加的
任何东西——即使调用方发过来也到不了文档里；而你在该条目里手写的未声明键会在面板保存时原样
保留。反过来同样关键：宿主会把一次更新中**被省略**的已声明字段重置回其继承值，所以每次保存
写入的都是完整的已声明段。

**密钥永远不会写入 profile patch。** 那是一份普通的、鼓励用户贴进 issue 的文档；凭据一律
保存在 DSH 凭据库（`ctx.credentials`）——一键开通流程与 `FEISHU_*` 这类环境变量也正是写在
那里。

旧版 `/dsh-connect` HTTP RPC 为面板兼容而保留；它现在读写同一个 namespace，并把非密钥配置
镜像到 `settingsStatePath`，以兼容旧面板。

> **从 0.9.0 或 0.9.1 升级？** DSH 0.2 把每个插件的设置保存在 profile patch 里，并且不认识旧文档
> `$DSH_HOME/settings.yaml` 里的 `dsh-connect:` 段，所以宿主自己的迁移会把它丢下并记一条警告。
> **0.9.2** 会在升级后的第一次启动时把该段（或 `settings.yaml.imported`，或兜底的
> `dsh-connect-settings.json`）导入一次，投影到面板拥有的字段上并**合并**到当前值之上——并且
> 从不删除、不重命名任何东西。如果你从来没用过面板，不会有任何损失。完整说明见插件
> [README](packages/connect/README.zh.md#从-090-升级) 与 [0.9.2 变更记录](CHANGELOG.md)。

### 面板回显与脱敏

每个已保存的密钥字段下方都有一行**只读**的「当前值：…」（没有值时显示「未配置」），这样你
不用重新输入就能确认自己填了什么。**打码在宿主侧完成**，只有一张共用的策略表
（`src/settings/secret-disclosure.ts`）——宿主按它打码，面板按它决定输入框渲染成
`password` 还是 `text`，两边因此不可能各说各话。

| 字段 | 显示方式 |
|---|---|
| `appId`、`clientId` | **完整显示**。它们是标识符而不是口令：每次出站 API 调用都会带上，厂家控制台也明文可见，遮住并不能保护什么。 |
| `appSecret`、`clientSecret`、`botToken`、`secret` | 只留头尾，例如 `a1b2…z9y8`。太短、露头露尾就等于全露的值，改为固定长度的 `••••••`。 |
| `webhookUrl`（钉钉） | **URL 感知**。保留协议、域名、路径与参数名，只对令牌的中段打码——钉钉把令牌放在查询串里，整串打码（`https…bcde`）等于什么也确认不了。 |
| 其他 / 未列出的键 | 一律按最保守的方式打码。 |

有两条性质无论如何都成立：

- **可用密钥不会跨线。** 值在离开宿主前就已打码，所以浏览器标签页（以及它的截图）永远拿不到
  一个可用的密钥。
- **掩码不可能被写回。** 预览是输入框**旁边**的文本，不是输入框的 `value`。输入框始终为空，
  而「空」的含义是「不动已保存的值」——因此只保存配置时，一个凭据都不会被写入。

面板自身的全部文案都来自 `client/locale.mjs`，其中同时提供 `zh` 与 `en`；有测试断言两种语言的
键集合完全一致——宿主在缺键时会静默回退到另一种语言。

### 凭据分组

当某通道的**任意一组**凭据被完整满足时，该通道即视为「已配置」；而单组内必须**全部**满足
——组内是 all-of，组间是 any-of。没有任何分组的通道（`web`）按定义就是已配置，永远不显示
告警徽标。

之所以要分组，是因为一个通道可能有不止一种互斥的认证方式；若要求全部满足，就会把明明能用的
机器人误报成未配置：

| 通道 | 分组 |
|---|---|
| `feishu` | app id + app secret |
| `telegram` | bot token |
| `dingtalk` | webhook URL + 签名密钥 —— *或* —— Stream 模式的 client id + client secret |
| `web` | 无 |

因此，只用 webhook 推送（没有 Stream 凭据）的钉钉机器人会被正确判定为已配置，只用 Stream
模式的同样如此。

## 快速开始

### 安装

该包会在每次 GitHub Release 时自动发布到 npm——[`.github/workflows/publish.yml`](.github/workflows/publish.yml) 会先运行 `pnpm build` + typecheck，再发布 `dsh-connect`。**安装一次即可**——一个插件、一份配置，按需启用你用的渠道：

```sh
dsh plugin --profile web add dsh-connect
```

（安装这一个包会拉进核心 `connect` 服务、所有通道适配器以及 Web 设置栈。通过 `channels` 选择器启用你要的通道。）

本地开发（包尚未发布时）请按 [快速开始](docs/QUICKSTART.zh.md) 中的绝对路径方式加载本地构建的包。

#### 安装落到旧版本怎么办

pnpm 12 的两个行为会咬住全新安装，而且看起来都像在骗人：桌面端插件列表给出的是最新版，落到磁盘上的却是上一版；或者安装以 `ERR_PNPM_IGNORED_BUILDS` 结束，但依赖仍然写进了 `package.json`。

1. **pnpm 内置的 24 小时发布冷静期。** `minimumReleaseAge` 默认 1440 分钟，且是**非严格**的：裸写 `add dsh-connect` 会解析到**发布满 24 小时的最后一版**。桌面端显示版本号用的是一次查询而非安装，不受该策略约束——所以每次发布后的一天里，两者确实会不一致。
2. **构建脚本未决。** 经 `@larksuiteoapi/node-sdk` 带进来的 `protobufjs` 带有一个构建脚本，pnpm 12 在你做出决定前拒绝执行它；而它是在**写完依赖之后**才报错的，所以失败看起来像「装了一半」。

在 profile 的 `pnpm-workspace.yaml`（`$DSH_HOME/profiles/web/pnpm-workspace.yaml`；Windows 上桌面端的 profile 是 `%USERPROFILE%\.dsh\profiles\desktop\pnpm-workspace.yaml`）末尾追加以下内容，然后重新安装：

```yaml
minimumReleaseAgeExclude:
  - dsh-connect
allowBuilds:
  protobufjs: false
```

`minimumReleaseAgeExclude` **只豁免这一个包**；请不要用 `minimumReleaseAge: 0`，那会把整个 profile 里所有依赖的 24 小时供应链保护一起关掉。`allowBuilds` 是 pnpm 12 认可的新写法——`onlyBuiltDependencies` 与 `ignoredBuiltDependencies` 已不再生效，写了照样报同样的错。

这个豁免无法随包发布：一个包**不能**在自己的清单里为自己的传递依赖声明构建许可，所以它只能写在消费方的 profile 里。

两条对策并不等价。显式指定版本——`dsh plugin --profile web add dsh-connect@<版本>`——**确实**能单独绕过冷静期，但对构建脚本**毫无作用**：这条命令仍会以 `ERR_PNPM_IGNORED_BUILDS` 结束，因为 `protobufjs` 只有 `allowBuilds` 能拍板。如果你完全不想改 profile，版本号能让你装到**正确的版本**，但拿不到一次干净的退出。

另外两件值得知道的事：

- **重装前先卸载。** DSH 对已安装的插件会以 `already-installed` 拒绝第二次 `add`，请先卸载。
- **之后重启 `dsh`**（或桌面端）：宿主插件在进程启动时加载。

### 配置

在 profile 的 `cordis.patch.yml`（`$DSH_HOME/profiles/web/cordis.patch.yml`）末尾追加配置。该插件会通过其 bundle 清单自动注册，因此这里只需要**覆盖（override）**它的配置——**不要**再用 `insert` 重新插入它（重复的 `id` 会让 dsh 以 `duplicate loader entry id` 拒绝启动）：

```yaml
- id: connect
  name: dsh-connect
  config:
    channels: [feishu, telegram, dingtalk]   # 启用哪些通道（默认：全部内置）
    channelDefaults:
      language: zh                           # 所有渠道继承的公共键
    feishu:
      appId: cli_xxxx
      appSecret: cli_secret_xxxx
      transport: websocket
      requireMention: true
      dmMode: open
    telegram:
      botToken: "123456:ABC-YourBotToken"    # 来自 @BotFather
      requireMention: true
    dingtalk:
      webhookUrl: "https://oapi.dingtalk.com/robot/send?access_token=xxx"
      # stream: { clientId: xxx, clientSecret: xxx }   # 启用双向 stream 模式
```

> 密钥类字段（`appSecret`/`botToken`/`clientSecret`）也可以只存进 DSH 凭据库，由 Web 设置面板写入——见 [配置参考](docs/config-reference.md)。

### 团队模式

`teamMode` 默认关闭，原有行为不变。开启后，`allowUsers` 中的用户成为**所有者**，可以在聊天里拉人：

```yaml
    teamMode: true
    allowUsers: [ou_你的open_id]    # 每个启用的渠道都需要有所有者（渠道自己的 allowUsers 优先）
    groupSessionMode: per-user      # 可选：群里每人一个独立会话；默认 shared
```

1. 保存配置并**重启 dsh**（这两项是通用设置，加载时读取）。
2. 所有者在与机器人的聊天中发送 `/invite`，把一次性邀请码发给同事。默认 30 分钟有效；`/invite 60` 可调分钟数。`/invite-admin` 创建管理员邀请，只能由所有者使用。
3. 新成员在机器人会话里发送 `/join <邀请码>`。邀请码按渠道隔离、只能使用一次，过期或使用后失效。
4. 用 `/members` 看成员与角色（用量只对管理员显示）；`/usage [天数]` 看用量（管理员看全部，成员只看自己）；`/quota <用户> <tokens|off>` 设每日 token 上限（管理员；只对通过邀请加入的成员生效，配置中的所有者不受限）；`/role <用户> admin|member` 与 `/kick <用户>` 仅所有者可用。

群里需要按平台要求 @机器人；Telegram 同时接受 `@机器人 /invite` 与 `/invite@机器人用户名` 两种写法（普通聊天里的 @ 不会被吃掉）。

注意：团队模式打开后，`allowUsers` 为空**不再表示“允许所有人”**——没有所有者，只有被邀请的成员能用。第一次启用前请先把至少一个自己的用户 ID 填进 `allowUsers`（或对应渠道的 `allowUsers`）。没配置所有者的渠道会在 `/doctor` 和设置页的「运行体检」里直接报出来。

团队状态保存在 `<stateDir>/team.json`。`groupSessionMode: per-user` 只影响群聊：同一群里的每位成员各自绑定一个会话与上下文，回复仍发到同一个群；单聊本来就是一个会话。

> “每日额度”按本地自然日计算，累计输入 + 输出 token；额度是在一轮结束时记账，所以**跨过上限的那一轮会完成，下一轮才会被拒绝**。管理员可以用 `/quota <用户> off` 取消上限。额度只对通过 `/invite` 加入的成员生效；配置在 `allowUsers` 中的所有者不受限。

### 运行

重启 `dsh web`（Host 插件需要进程重启才能加载），按 [飞书配置](docs/feishu-setup.zh.md)、[Telegram 配置](docs/telegram-setup.zh.md) 或 [钉钉配置](docs/dingtalk-setup.zh.md) 完成平台侧的订阅，然后与机器人聊天。

> 详细的分步指南（包括飞书侧配置与验证）见 [快速开始](docs/QUICKSTART.zh.md)。

## 命令列表

| 命令 | 说明 |
|---|---|
| `/menu` | 打开主菜单（层级化点按；同一张卡片就地更新；支持返回/退出） |
| `/settings`（`/set`） | 设置：切换模型 / 推理力度 / 通知级别 / 配置概览 |
| `/model` | 显示当前模型，点按切换 |
| `/notify`（`/notice`） | 选择通知级别：`full` / `important` / `result`（立即生效） |
| `/progress` | 选择静默任务在收到主动进度卡片前可运行多久（默认 5 分钟；`关闭` 可禁用） |
| `/mirror [--timeout N]` | 为本会话创建（或显示）Web 镜像会话；可选锁超时分钟数 |
| `/unlock` | 手动释放会话锁（仅飞书/Web 镜像场景） |
| `/renew`（`/renew-lock`） | 续期当前会话锁超时 |
| `/status` | 会话状态、模型、workdir、队列长度、**上下文 token**、会话 ID |
| `/task`（`/tasks` `/todo`） | 显示当前任务列表 |
| `/schedule`（`/reminders`） | 显示本会话的定时提醒 |
| `/chat`（`/session` `/sessions`） | 列出会话；点按切换或新建 |
| `/dir`（`/cd` `/pwd`） | 切换 workdir（点按选择，或 `/dir <绝对路径>`） |
| `/workspace <绝对路径>` | 创建新的工作区 |
| `/workspaces` | 列出所有工作区 |
| `/plugins` | 列出已安装插件 |
| `/compact` | 压缩当前会话上下文 |
| `/history [count]` | 显示最近的会话消息 |
| `/export [markdown]` | 导出对话历史为 Markdown |
| `/goals` | 显示当前目标 |
| `/new`（`/reset`） | 开始新对话（请求确认） |
| `/clear` | 清空当前对话（请求确认） |
| `/stop`（`/cancel`） | 停止当前任务 |
| `/doctor` | 运行连接体检（渠道、模型、工作目录、状态目录） |
| `/invite [分钟]` | 生成一次性成员邀请码（管理员，默认 30 分钟） |
| `/invite-admin [分钟]` | 生成管理员邀请码（仅所有者） |
| `/join <邀请码>` | 用邀请码加入团队（新成员） |
| `/members` | 查看团队成员、角色与今日用量 |
| `/role <用户> <admin\|member>` | 修改成员角色（仅所有者） |
| `/kick <用户>` | 移除已加入的成员（仅所有者） |
| `/usage [天数]` | 查看团队或个人用量（管理员看全部，成员只看自己） |
| `/quota [用户] [tokens\|off]` | 查看或设置每日 token 上限（管理员可设置） |
| `/help` | 列出所有命令 |

> 所有 `/` 命令都由插件在本地执行，不消耗模型 token；其他任何文本都会作为任务发送给 DSH 智能体。

## 配置

### dsh-connect（核心）

| 键 | 默认值 | 说明 |
|---|---|---|
| `agentPreset` | 未设置 = roster 默认 | 每个绑定会话使用的智能体预设（如 `standard`）。解析是尽力而为的：先试配置的 id，再试 `standard`（或 roster 中第一个可挂载项），两者都组合不出来时，智能体不带预设构建、回合照常运行。因此一个过期的 id 只会留下日志，不会让每条消息都失败。 |
| `workDir` | 第一个 DSH 工作区 | 智能体工作目录（绝对路径，可显式设置） |
| `workspaces` | `[]` | `/dir` 交互选择器中列出的工作目录 |
| `visionModel` | 自动检测 | 图片子任务的视觉模型 `{provider, model}`；未设置时自动检测第一个支持图片的模型 |
| `language` | `zh` | 面向用户的消息语言：`zh`（默认）或 `en` |
| `allowUsers` | `[]` | 发送者允许列表（空 = 允许所有人） |
| `allowChats` | `[]` | 会话允许列表（空 = 允许所有人） |
| `teamMode` | `false` | 团队模式：`allowUsers` 成为所有者，邀请的成员保存在 `stateDir/team.json`；开启后空 `allowUsers` 不再表示允许所有人。需重启 |
| `groupSessionMode` | `shared` | 群聊会话粒度：`shared`（整群一个会话）或 `per-user`（每位群成员独立会话与上下文，回复仍回群）。需重启 |
| `stateDir` | `./.dsh-connect` | 绑定路由 `bindings.json` 的存放目录 |
| `autoMirror` | `true` | 为每个新会话自动创建 Web 镜像会话 |
| `streamHeartbeatMs` | `60000` | 流式卡片存活心跳间隔（毫秒）；`0` 禁用 |
| `notifyLevel` | `result` | 默认通知级别：`full`（全量流式）/ `important`（关键里程碑）/ `result`（仅答案，默认）；可通过 `/settings` 或 `/notify` 按会话覆盖 |
| `progressTimeoutMs` | `300000` | 主动进度通知间隔（毫秒）：一轮对话在此时间内未发送任何内容时，推送一张独立状态卡片；`0` 禁用；可通过 `/settings` 或 `/progress` 按会话覆盖 |

### 飞书通道（`feishu`）

| 键 | 默认值 | 说明 |
|---|---|---|
| `appId` / `appSecret` | 环境变量 `FEISHU_APP_ID` / `FEISHU_APP_SECRET`，或**一键开通** | 应用凭据（未设置时进入开通模式，通过扫码创建应用） |
| `transport` | `websocket` | `websocket`（默认，长连接）；`webhook` 需要公网 HTTPS 回调地址，适配器自带 HTTP 服务并自动应答 `url_verification` 挑战 |
| `webhookPort` | `9000` | webhook 传输模式的 HTTP 监听端口 |
| `webhookPath` | `/` | 飞书事件回调路径 |
| `verificationToken` / `encryptKey` | 空 | 仅 webhook 模式需要 |
| `requireMention` | `true` | 群聊仅在 @提及机器人时响应 |
| `dmMode` | `open` | 私聊策略：`open` / `allowlist` / `pair` / `disabled`（`disabled` = 忽略私聊） |
| `language` | `zh` | 面向用户的消息语言：`zh`（默认）或 `en` |

> **一键开通**，两个入口。**Web 设置面板**（1.0.0）：按「一键创建并配置飞书机器人」，见[设置面板](#设置面板)。**CLI**：不带 `appId`/`appSecret` 启动插件，它会打印一个开通链接（约 10 分钟有效）。两种方式都是你打开链接、在飞书里确认，机器人应用即自动创建，权限与事件订阅均已预设；**凭据保存到 DSH 凭据库**。（0.9.0 之前它们写进 `$DSH_HOME/.dsh-connect/feishu-credentials.json`，而没有任何代码读回该文件——已有安装会在启动时从这个文件回填一次，此后它不再被使用。）CLI 那条路径只在确实能完成时才启动：`onboarding: false` 或 stdout 不是终端时会被跳过，因此一个无人应答的服务进程不会开始扫码。这道 TTY 闸门是有意保留的——面板按钮之所以能作为新入口，正是因为面板前面确实坐着人。

## 工作原理

- **智能体创建/恢复**：复用标准 DSH 驱动模式（见 `dsh-headless`）——`ctx.agents.create({ meta:{cwd, agentPreset}, agentOptions:{provider,model}, setup })`；恢复走 `ctx.agents.resume`。每个会话的模型选择由 DSH api-proxy 负责（`selectionFor`），因此在 Web GUI 中切换模型会应用到绑定会话。
- **预设挂载**：`setup` 挂载配置的智能体预设（`ctx.agentPresets.mount`），为绑定会话提供标准工具集（bash/fs/…）。挂载是尽力而为的——先试配置的 id，再试 `standard`（或 roster 中第一个可挂载项），最后是不带预设——因为预设解析发生在智能体存在**之前**，在那里抛错会让每个绑定会话的每一轮都以一条宿主原始错误告终，而不是一条回复。
- **流式**：两路数据通过 `createAsyncQueue` 桥接到渠道的流式卡片。持久的 `session/event` 流承载回合、工具调用与结算；瞬时的 `agent/assistant-stream` 帧承载推理/文本增量。它们是两路独立订阅，因为 DSH `0.1.5-rc.2` 删除了过去同时承载两者的 `assistant/chunk` 会话事件。块之间以空行分隔，推理实时流式输出，工具调用显示状态行，可配置的心跳在长静默阶段保持卡片存活。`turn/end` 决定回合结果并发布任务统计卡片。
- **主动进度**：每条消息立即确认；若在 `progressTimeoutMs` 内未发送任何独立卡片/文本，则推送状态卡片报告最新里程碑（思考 / 最近一次工具调用），长回合看起来不会卡死。
- **交互式选择与审批**：插件监听宿主自己的两路瀑布事件（`user-questions/request`、`approval/request`）并从聊天里作答。注册必须带 `{ prepend: true }`：宿主的 Web GUI 转发器**也是**这两个事件的监听器，且在没有浏览器标签页连接时会把瀑布停在一个永不落定的 promise 上——注册在它之后的监听器根本不会被调用。会话已绑定到某个 connect 聊天时，请求渲染为一张卡片（一个选项一个按钮；审批则是 `允许一次` / `拒绝`），点按结果作为瀑布的返回值交还宿主；此后该会话归聊天处理，其余会话的 Web GUI 不受影响。桥接没有认领的请求（会话不属于本插件、通道没有入站面、请求已被取消、卡片投递失败）一律调用 `next()` 交给宿主正常路径，Web GUI 因此始终可用。
- **串行化**：每个 chatKey 对应一个 `AgentRunner`——消息排队串行执行；`agent.followup` 天然排队。

## 测试

所有套件均使用 `node:test`，经统一 runner 运行（需先构建 `lib/`）：

```sh
pnpm build        # build first (generates lib/)
pnpm test         # 经 packages/connect/test/run-all.mjs 运行全部套件
```

- `packages/connect/test/run-all.mjs`：进程内导入每个套件（见下方各套件）。
- `packages/connect/test/unit.test.mjs` + `packages/connect/test/smoke.mjs`（connect 核心套件）：命令解析、绑定持久化、异步队列、回合结果推导；以及把插件加载进真实 Cordis 上下文验证插件契约，含 `isChatAllowed` 允许列表预过滤断言。
- `packages/connect/test/feishu.test.mjs`：按钮网格、标签对齐、文件名清洗、错误提取。
- `packages/connect/test/telegram.test.mjs`：HTML 转义、@提及判断、offset 确认语义。
- `packages/connect/test/dingtalk.test.mjs`：签名校验、重试/限流、20000 字符截断。
- `packages/connect/test/web.test.mjs`：镜像记录、无合成消息回归测试。
- `packages/connect/test/settings-*.test.mjs`、`rpc-client.test.mjs`、`credential-store.test.mjs`、`apply.test.mjs`、`web-settings-*.test.mjs`、`channels.test.mjs`、`channel-runtime.test.mjs`、`settings-namespace.test.mjs`：多合一配置 + Web 设置栈（通道激活、宿主 RPC、设置持久化、凭据库、namespace 注册、round-trip）。
- `packages/connect/test/runner.test.mjs` + `agent-scope.test.mjs`：桥接的核心回合路径——会话日志与流式事件处理，以及智能体预设解析（含降级路径：过期 id 会恢复；健康解析仍然只挂载配置的那个预设且不产生日志）。
- 0.9.0 新增的三道设置面板防线：
  - `secret-disclosure.test.mjs` 钉住脱敏策略（完整显示 / 头尾 / URL 感知、超短值、未列出的键）。
  - `locale.test.mjs` 断言 `zh` 与 `en` 覆盖**完全一致**的键集合——宿主在缺键时会静默回退到 `en`，这正是中文页面一半变英文却不报任何错的原因。
  - `client-bundle.test.mjs` 通过 stub 的 `window.__ModuleLoader__` 加载**构建产物** `client/client.js`，在 Node 里真实渲染面板，并断言输入框的 `type` 与共享的脱敏表一致、每个字段的标签与说明都进了 DOM、且掩码（以及已保存密钥）永远不会被放进输入框。源码改动后不重建产物同样会失败。卡片的折叠规则另由纯模块 `panel-state.test.mjs` 单独钉住。
- `packages/connect/test/e2e-bridge.mjs`：入站消息 → 智能体回合 → 出站回复，既对脚本化的智能体离线断言，也对活跃的 `dsh` 宿主断言。真机那一部分会自我闸门，没有启动器时打印 `E2E SKIP`，因此它不可能靠「什么都没做」通过。

## 文档

- [飞书开放平台配置](docs/feishu-setup.zh.md)
- [Telegram 配置](docs/telegram-setup.zh.md) · [钉钉配置](docs/dingtalk-setup.zh.md)
- [分步运行指南](docs/QUICKSTART.zh.md)
- [完整选项参考](docs/config-reference.md)
- [命名与 GitHub/npm 可发现性](docs/PUBLISHING.zh.md)
- [配置示例](examples/profile-cordis.patch.yml)

## 许可证

MIT
