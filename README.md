# ST-ACP — SillyTavern 原生 Google Antigravity ACP 插件

为 **SillyTavern（酒馆）** 提供合规、零侵入、高兼容的 **Google Antigravity ACP** 原生接入方案（专为 Unraid / Docker 容器内置直跑官方 `agy` 设计）。

---

## 1.3.1 正文同步和隐藏摘要

「常规增量」现在按助手正文判断历史是否变化。发送历史或同步编辑时，优先取 `<content>`，过滤思考、推演、图片标签和 MVU 变量更新。酒馆当前回复保持原样，用户输入、世界书、工具调用和本轮预设照常发送。已在 agy 会话里的原文不会被改写。

在「控制中心」打开「每轮隐藏正文总结」，即可让同一次生成在最后输出 `<acp_summary>`。插件会从流式和非流式回复中分离该区块，等下轮需要这条历史时再发送。默认关闭，开启后的摘要上限默认为 300 字，独立于正文字数，仍消耗输出 Token。

隐藏总结不再强制重建会话。要优先保留缓存，请选择「常规增量」。若选择「每轮无状态」，仍会每轮新建会话。

- **关闭总结**　不生成或补发摘要。常规续聊只同步新增和变化的内容，需要重发历史助手消息时使用正文。
- **开启总结**　正常续聊时补发上轮摘要。需要重建会话时，使用已匹配的摘要替代对应正文。复用中的 agy 会话仍保留它生成的完整回复，摘要不能删除已有上下文。

每个聊天的最近 1000 条摘要及对应正文指纹存放在该用户的 `turn-summaries/` 目录中。旧消息、编辑后匹配不到的消息及模型未输出完整摘要的消息会回退到正文。关闭功能后不再读取摘要。自定义输出格式可能影响正文识别，建议通过「调用明细」查看实发提示词。

## 1.2.0 正文字数控制

在 ACP 控制台的「控制中心」中打开「正文字数控制」，填写每轮目标，默认值为 1500 个汉字。开关默认关闭。开启后，主对话每轮都会在尾注去重后追加提醒，继续生成时只约束本轮新增部分。测试消息、后台 quiet 请求和归档总结不受影响。

「用量统计」显示当前聊天上轮的正文字数，「调用明细」显示各轮实际字数和当时的目标。统计取自模型原始回复，优先计算 `<content>` 内的汉字。没有该标签时，插件会排除常见思考块、变量更新和图片标签后再统计。自定义标签和酒馆后处理可能导致统计与最终显示有差异。升级前的记录没有字数数据。

这是发送给模型的长度要求。模型仍可能超出目标，插件不会截断回复或自动重试。

## 1.1.0 更新

本版参考 RP-HUB 的 `8a6c27e`，保留酒馆的世界书、滑窗和 Swipe 处理。

- **会话**　修改或删除已记录的历史注记会重建会话。常规增量允许相同注记随深度移动和首次动态注入，「大改自动洗白」还校验注记位置。无状态会话在生成完成后释放。
- **尾注**　启用去重后，可单独为当前聊天预约下一轮完整重申。重申间隔填 1 表示每轮执行，填 0 关闭定期重申。带角色名或工具调用的回复不会当成预填。
- **归档**　每批按约 6 万字符选取完整楼层，剩余内容留待下批。可以撤销升级后最近一次归档，同时恢复此前的总结。撤销会覆盖归档后对总结的编辑。自动总结的楼层和 Token 阈值都可独立设为 0 关闭。
- **额度**　启动和打开面板时不主动查询额度。点击「刷新额度」可查看快照，未知额度与剩余 0% 分开显示。

## 核心特性与合规边界

1. **零 OpenAI 通用代理（严格对齐 Google Antigravity Section 6 ToS）**
   - 服务端插件仅挂载在 SillyTavern 自身认证与 CSRF 保护的内部路由 `/api/plugins/antigravity-acp/*`，绝不对外暴露 `/v1/chat/completions` 转发接口。
   - 容器内直接运行未修改的官方 `agy acp --stdio --agent acp-text-agent --disable-telemetry`。
   - 零 OAuth Token 提取/存储/转发，全部认证走官方 `authenticate` / `logout` / `agy acp --login` 无浏览器两步授权码流程。
   - 按 SillyTavern 用户 `handle` 严格隔离独立 `HOME` 目录（`data/_acp/users/<handle>/acp-home`），绝不共享订阅或池化账号。
   - 自动拒绝所有 `session/request_permission` 与文件/终端回调（返回 `cancelled`），杜绝本机工具逃逸。
   - 额度展示明确通过官方 CLI `agy usage --json` 实现（原生 ACP 协议不提供剩余额度字段），服务端启用 **60 秒 TTL 缓存**，无后台定时轮询。
   - 默认拦截后台 `quiet` 辅助任务（如自动总结等，避免消费级 OAuth 触发自动化循环风控，酒馆「Test Message」不受影响，可在面板按需放行）。

2. **和原先 API 几乎完全一致的使用体验（100% 生态兼容）**
   - 零修改 SillyTavern 核心源码，升级官方镜像后插件、扩展、`agy` 二进制与登录凭据全部自动保留。
   - 复用酒馆原生 **Chat Completion → Custom (OpenAI-compatible)** 界面与模型下拉框（接入点填 `https://antigravity-acp.local`，API Key 留空，面板支持一键切换）。
   - 原生支持并完全兼容：
     - 全部酒馆 **预设 / Prompt Manager / 世界书 / 正则 / 宏 / 角色卡 / 多模态图片**
     - 原生 **流式输出** 与 **思考过程折叠（Reasoning / CoT）**
     - 原生 **模型下拉列表**、**Test Message**、**停止生成（`session/cancel`）**
     - **Swipe / 重生成 / 编辑 / 继续生成 / 切分支**（确定性前缀指纹自动判断复用 ACP 会话命中缓存，还是重建干净会话）
     - **Connection Profiles（连接配置文件）**：可像普通 API 一样保存为独立配置，一键在 DeepSeek / Claude / OpenRouter 与 Antigravity ACP 间切换
     - 兼容 `JS-Slash-Runner`（酒馆助手）、`ST-Prompt-Template` 等第三方扩展

---

## 目录结构

```text
ST-ACP/
├── server-plugin/          # 复制到 SillyTavern 的 plugins/antigravity-acp/
│   ├── package.json
│   ├── index.mjs
│   ├── acp-runtime.mjs
│   ├── acp-turn-summary.mjs
│   └── acp-message-adapter.mjs
├── client-extension/       # 复制到 SillyTavern 的 public/scripts/extensions/third-party/antigravity-acp/
│   ├── manifest.json
│   ├── index.js
│   ├── acp-bridge-core.js
│   └── style.css
├── scripts/
│   └── install-docker.sh   # Docker 一键安装/升级脚本
└── test/
    └── test-st-acp.mjs     # 零外部依赖端到端自动化测试
```

---

## Docker 安装与使用

### 1. 一键安装（Docker 宿主机）

```bash
git clone https://github.com/WLGH01/ST-ACP.git /tmp/ST-ACP
bash /tmp/ST-ACP/scripts/install-docker.sh /mnt/user/appdata/STConfig SillyTavern
```

脚本会自动完成：
1. 下载官方 `agy` 到持久化目录 `/mnt/user/appdata/STConfig/Data/_acp/bin/agy`（容器内映射为 `/home/node/app/data/_acp/bin/agy`，升级酒馆镜像不丢失）；
2. 复制 `server-plugin/` 到 `Plugins/antigravity-acp/`、`client-extension/` 到 `Extensions/antigravity-acp/`；
3. 开启 `Config/config.yaml` 的 `enableServerPlugins: true`（自动备份原文件）；
4. 重启 `SillyTavern` 容器。

如需同时升级已安装的官方 `agy` CLI（例如升级到最新版本），加上 `--upgrade-agy` 参数即可：

```bash
bash /tmp/ST-ACP/scripts/install-docker.sh --upgrade-agy /mnt/user/appdata/STConfig SillyTavern
```

### 2. 日常使用（和原先 API 一样）

1. 刷新 SillyTavern 网页；
2. 打开顶部 **API 连接** → 选择 **Chat Completion** → **Custom (OpenAI-compatible)**，点击下方 **「一键切换为 Antigravity ACP」**（或在 **扩展 → Google Antigravity ACP** 中点击 **「一键启用 ACP」**）；
3. 首次使用点击 **「授权码方式登录（Unraid / Docker）」**：
   - 步骤 1：点击「打开 Google 官方授权页」在电脑/手机浏览器登录 Google；
   - 步骤 2：将页面返回的授权码或完整回调 URL 粘贴回输入框并点击「提交完成授权」；
4. 登录成功后，酒馆原生 **Available Models** 下拉框会自动拉取你当前订阅可用的模型，状态绿灯亮起，直接像原先的 API 一样选择模型、套用预设并聊天即可！

---

## 自动化测试

```bash
node test/test-st-acp.mjs
```
