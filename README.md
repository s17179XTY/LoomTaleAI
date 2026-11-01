# AI 角色扮演（本地优先 PWA）

一个手机优先、**本地优先、可选加密云同步**的 AI 角色扮演 Web 应用。卡片自带 HTML 互动页，玩家选好设定后复制初始化信息、粘贴到聊天框发送；平台装配多层提示词，AI 输出会被解析成折叠状态栏、正文与可点选项。未登录时不依赖同步后端，接入真实模型仍需要能连接用户配置的服务商。

设计文档：[docs/superpowers/specs/2026-10-13-fengyue-like-roleplay-app-design.md](docs/superpowers/specs/2026-10-13-fengyue-like-roleplay-app-design.md)
实施计划：[docs/superpowers/plans/2026-10-13-m0-core-playable-loop.md](docs/superpowers/plans/2026-10-13-m0-core-playable-loop.md)

以上是早期设计记录；当前规则、回归要求与已知限制以 [AGENTS.md](AGENTS.md) 为准。

## 快速开始

    npm install
    npm run dev        # 打开手机视口访问 http://localhost:5173
    npm run test       # 完整回归；2026-11-01 基线：65 个测试文件 / 551 个用例
    npm run build      # 类型检查 + 生产构建（产物在 dist/）

首次打开会自动种下一张演示卡，直接就能玩（默认用 mock 模拟模型，不花钱）。
完整测试与本轮本机验证使用 Node.js 24，GitHub Actions 也固定为 24；现有 `.nvmrc` 为 22，使用版本管理器时请留意所选版本。

## 部署到 Cloudflare Pages

**线上地址**：[air-roleplay.pages.dev](https://air-roleplay.pages.dev)（Cloudflare 帐号与资源 id 见本机 `wrangler whoami` 与 `worker/wrangler.jsonc`；Pages 项目 `air-roleplay`，Direct Upload 方式）

纯静态站点，没有 Functions、没有服务端依赖，构建产物就是 `dist/`。仓库里已经放好 Pages 需要的三个文件：

| 文件 | 作用 |
|---|---|
| `public/_redirects` | SPA 回退：未命中静态资源的路径一律 `200` 返回 `index.html`，刷新 / 直达任意路径不会 404 白屏 |
| `public/_headers` | 带 hash 的静态资源永久缓存，入口 HTML 每次校验；附加 `nosniff`、`no-referrer`。宿主 CSP 写在 `index.html`，限制 frame 与图片来源，不限制用户自定义模型接口的连接地址 |
| `.nvmrc` | 当前前端构建版本设定为 Node 22；完整测试与 CI 使用 Node 24 |

### 方式一：Dashboard 连接 Git（另建 Git 集成项目时）

1. Cloudflare Dashboard → **Workers & Pages** → Create application → **Pages** → **Import an existing Git repository**
2. 授权 GitHub，选中仓库 `<你的 GitHub 账号>/AIRoleplay`；**Production branch** 填 `main`
3. **Build command**：`npm run build`；**Build output directory**：`dist`（框架预设选 “React (Vite)” 就是这两个值）
4. 环境变量：`NODE_VERSION` = `24`；要启用同步时，另设 `VITE_SYNC_API` 为正式 Worker 地址
5. Save and Deploy → 线上地址形如 `https://<项目名>.pages.dev`。Git 集成配置生效后，push 到 `main` 才会触发生产发布

**推送、CI 成功与部署成功是三件事。** `.github/workflows/ci.yml` 只执行安装、测试和构建；Worker 与 Pages 的自动部署须分别配置。每次发布都应检查 Cloudflare 部署记录和线上资源，不能只凭 GitHub push 成功判断已上线。2026-11-01 本轮未观察到自动部署触发，已按下面的方式补齐发布。

### 方式二：本地 wrangler 直接上传（不接 Git，手动发布）—— **本项目当前用的就是这条**

线上地址：[air-roleplay.pages.dev](https://air-roleplay.pages.dev)（Pages 项目 `air-roleplay`，Direct Upload；`wrangler pages project list` 可见）

    npm install
    npm run build
    npm i -g wrangler@4                                           # 见下方注①，本机 npx 走不通
    wrangler login                                                # 浏览器里点一次 Allow
    wrangler pages project create air-roleplay --production-branch=main
    wrangler pages deploy dist --project-name=air-roleplay --branch=main

改完代码重新发布前，先运行测试。前端包含同步功能时，构建必须使用正式 `VITE_SYNC_API`。PowerShell 可以临时设置环境变量，保留本机 `.env.local`：

```powershell
$previousSyncApi = $env:VITE_SYNC_API
try {
    $env:VITE_SYNC_API = 'https://dsh-sync-api.s17179xty.workers.dev'
    npm.cmd run build
    if ($LASTEXITCODE -ne 0) { throw '构建失败，禁止发布' }
    wrangler pages deploy dist --project-name=air-roleplay --branch=main
} finally {
    $env:VITE_SYNC_API = $previousSyncApi
}
```

> 注①：`npx wrangler ...` 在本机会报 `Unknown arguments: ...\wrangler-dist\cli.js, login`（npm 11.12 的 npx 把脚本路径当成了多余参数）。装成全局命令 `wrangler` 就正常。
> 注②：账号里若挂了多个 Cloudflare 帐号，先 `set CLOUDFLARE_ACCOUNT_ID=<account id>` 再执行，避免 wrangler 让你选。
> 注③：**Direct Upload 项目不能事后改成 Git 集成**。想两种都要，就分别建两个 Pages 项目。

### 方式三：部署同步后端（可选；只有「登录 + 跨装置同步」需要）

静态站本身不需要任何后端。要用账号功能时，后端是 `worker/` 里的**独立 Worker**（与 Pages 各自发布，互不绑定）：

    wrangler login                                   # 浏览器里点一次 Allow
    wrangler d1 create dsh-sync                      # 建库，把印出的 database_id 填进 worker/wrangler.jsonc
    wrangler kv namespace create dsh-blobs           # 建 blob 存储，把印出的 id 填进 worker/wrangler.jsonc
    npm run d1:migrate:remote                        # 建表
    wrangler secret put ADMIN_SECRET --config worker/wrangler.jsonc  # 邀请码管理端的口令
    npm run worker:deploy                            # 印出的 workers.dev 网址就是 VITE_SYNC_API
    node worker/scripts/mint-invite.mjs "给 alice"    # 产生一次性邀请码

前端要指向这个网址：在本机建 `.env.local`（已被 gitignore）写 `VITE_SYNC_API=https://<你的 worker>.workers.dev`，再 `npm run build` 并部署 Pages。

**blob 存储用 Workers KV 而不是 R2**：R2 免费额度虽有 10 GB，但启用必须绑付款方式（`code 10042`）；
KV 含在 Workers 免费方案内（1 GB/账号、单值 25 MiB、写入 1000 次/日）。

本机开发**不需要部署**：`npm run d1:migrate:local` + `npm run worker:dev` 就能跑，KV 由 Miniflare 模拟。
别忘了把 Pages 域名写进 `worker/wrangler.jsonc` 的 `vars.ALLOWED_ORIGINS`（CORS 白名单，本机开发来源已一并列入）。

> Windows 提示：若 `npm run worker:*` 报 `Unknown arguments`，那是 npm 的 `.cmd` shim 传参问题
> （本机 `node` 若是包装脚本就会踩到，脚本本身没错）。改从 PowerShell 直接执行 `wrangler ...` 即可。

#### 怎么发邀请码

邀请码是**一次性**的：注册成功立刻作废；明文只在产生的那一刻出现一次（数据库只存 sha256，之后连站长也拿不回来）。

**线上最快**（后端已部署好时）：

    $secret = ((Get-Content .env.local | Where-Object { $_ -match '^ADMIN_SECRET=' }) -replace '^ADMIN_SECRET=','').Trim()
    Invoke-RestMethod -Method Post -Uri 'https://<你的 worker>.workers.dev/api/admin/invites' `
      -Headers @{ 'x-admin-secret' = $secret } -ContentType 'application/json' `
      -Body '{"note":"friend","ttlDays":30}'      # ttlDays 省略 = 永不过期

> 注：PowerShell 用 `-Body` 传中文备注会变成 `????`（编码问题，不影响码本身）；要中文备注就用下面的脚本。

**本机或线上用脚本**（会印出可直接执行的 SQL，适合不想把 secret 打进命令历史）：

    node worker/scripts/mint-invite.mjs "friend" 30
    # 再执行它印出的 wrangler d1 execute 指令；本机不要加 --remote

**看还有哪些没用 / 谁用了**：

    wrangler d1 execute dsh-sync --remote --config worker/wrangler.jsonc --command "SELECT substr(code_hash,1,6) AS hash, note, CASE WHEN used_by IS NULL THEN '未使用' ELSE '已使用' END AS status, datetime(created_at/1000,'unixepoch','localtime') AS created FROM invites ORDER BY created_at DESC LIMIT 20;"

> 这台机器上 `wrangler d1 execute` **加 `--json` 会报 `code: 7403 未授权`**，不加就正常。

**收回设备访问权**：在设置页「已登录的设备」撤销对应会话。用户要彻底删除自己的账号时，使用「删除账号与云端数据」流程；不要把手工删除 D1 行当作完整清理，云端素材还涉及 KV。

## 账号与同步（核心已就绪）

账号、邀请码、零知识加密与同步引擎在 `src/core/sync/`，后端是独立的 Cloudflare Worker（`worker/`）。

- 设计文档：[账号与云同步（零知识加密）设计](docs/superpowers/specs/2026-10-14-account-sync-design.md)
- 实施计划：[核心（M1–M3）](docs/superpowers/plans/2026-10-14-account-sync-core.md) · [界面与 blob（M4–M7）](docs/superpowers/plans/2026-10-14-account-sync-ui-and-blobs.md)

    npm run test -- src/core/sync                    # 只跑同步核心（含两装置整合测试）
    npm run worker:dev                               # 本机起 Worker（需先 npm run d1:migrate:local）
    node worker/scripts/mint-invite.mjs "给 alice"   # 产生一次性邀请码
    node worker/smoke.mjs                            # 对 wrangler dev 打一轮端到端冒烟

服务器全程看不到明文：云端只有 `ciphertext` 与 `kind / id / rev / 时间 / 大小`。
`providers.apiKey` 与 `extraHeaders` 永远不会上传（有测试守着）。
没登录时行为与纯本地版完全一致——同步是可选的加值，不是前提。

**目前进度**：M1（加密层、账号分库、outbox）+ M2（Worker、认证、D1 端点）+ M3（HTTP 客户端、同步引擎、两装置整合）+
M4（blob/KV 传输、素材与超过内联阈值的卡片互动页）+ M5（设置页账号 UI：注册/登录/解锁/同步状态/冲突/配额/装置管理）+
M6（改密码、恢复码救援）+ M7（线上部署与验证）**全部完成**。

- 后端已部署：Cloudflare Worker `dsh-sync-api`（D1 `dsh-sync` + KV `dsh-blobs`），2026-11-01 的 29 项冒烟对**正式环境**全过（含删除测试账号）。
- 前端已部署：`https://air-roleplay.pages.dev`，注册 → 恢复码 → 同步已在真实浏览器实测通过。
- 端到端测试：`src/core/sync/integration.test.ts`（两装置一致、秘密不外流、离线补推）、
  `src/core/sync/recovery.test.ts`（改密码、忘密码用恢复码救回）、`worker/test/account.test.ts`（删除账号）。
- 浏览器验收探针：`node scripts/cdp-ui-check.mjs <port> <url>`，真实点按 + 截图 + 检查 console 无警告。

## 已实现

**卡片体系**
- zip 卡片包（card.json + ui/index.html + prompt.template.md + worldbook.json + regex.json + assets/）
- 导入/导出酒馆（SillyTavern）PNG 角色卡：解析 tEXt 块里的 base64 JSON，V2/V3 都吃
- 卡片编辑器：基本 / 提示词（前置词·提示词·后置词）/ 世界书 / 正则 / 交互界面 + 模板
- 卡片列表：新建、导入、导出、删除、开始游玩

**卡片交互界面（沙箱）—— 这是玩法的起点**

卡片打开后，**聊天框里直接内嵌这张卡自带的 HTML 互动页**（不是聊天记录，而是卡片的操作台）：

1. 在页面里勾选 XP（搜索 / 随机抽 12 种 / 分类展开）、分配全局XP·主人公自身XP·展现XP·NPC XP、填主人公设定与初始剧情、选叙事视角
2. 页面底部实时生成【初始信息设定】
3. 点页面里的「复制内容并开始游戏」→ 平台接管复制写入剪贴板并提示
4. 把这段文本**粘贴到下方输入框发送** → AI 用卡片提示词 + 你贴的初始化信息生成第一轮

**主人公设定 / 前情提要 / 初始剧情 / 开场白全部由互动页决定**，卡片本身不再存这些静态字段。

平台侧实现：
- `sandbox="allow-scripts"` 的 iframe，不授予 same-origin；宿主 CSP 与先于卡片内容生效的沙箱 CSP 限制网络，卡片不能直接访问宿主 API Key 或数据库。浏览器隔离仍有已知网络缺口，见下方「已知限制」
- 内嵌在聊天页顶部（可收起），高度自适应
- 声明式字段：data-dsh-field / data-dsh-type / data-dsh-group / data-dsh-value / data-dsh-label，零 JS 也能做卡
- 提示词模板引擎：{{f:字段}}、{{f:字段|sep=,}}、{{f:字段|raw}}、{{?字段}}…{{/字段}}、{{char}} {{scenario}} 等宏
- 生成 → 可编辑预览 → 一键开局（设定作为会话初始信息注入）

**装配内核**
- 12 层条目按 position → priority 排序；世界书触发（关键词 / 次要关键词 / 常驻 / 递归 3 层 / 扫描深度 / 顺序）
- **上下文窗口可控**：模型配置里设「上下文大小（token）」，全局配置选 **只带最近 N 条消息（默认 6）** 或 **全部带**
- **记忆库 = 摘要库**：掉出窗口的对话会**按对**（一条你的输入 + 一条 AI 回复）交给模型压成摘要，
  分「用户 / 叙事」两段存起来，下一轮以「更早的对话摘要」回注，并明确标注**不是最新消息**。
  按当前消息分支验证覆盖范围，只移除确实被摘要覆盖的原文；已删除的摘要保留覆盖标记，避免自动重新生成。
  自动合并目前停用，以免丢失其他分支共享或人工编辑的摘要；压缩期间禁止发送，连续失败退化为本地骨架。
  固定提示词与本轮输入超过上下文预算时会停止请求并保留输入；token 数是估算值
- **MOD（热插拔提示词）**：接在系统提示词之后的一段提示词，开着就**下一轮立刻生效** ——
  加破甲、加写作要求、临时换风格都不用重开对话。设置页管理，聊天页顶栏可当场开关
- token 估算与预算裁剪：先裁最老历史，再裁世界书；**摘要也计入预算**

**渲染内核**
- 思维链注释剥离、记忆区块提取（**提取后仍留在消息里显示**，折叠起来可展开）、A–F 选项提取（点一下即作为下一轮输入）
- 纯文字回覆也能正常显示（没有标籤的回复以前会渲染成空气泡）
- DOMPurify 白名单清洗（样式属性逐条过滤，position:fixed / z-index / url() 一律剔除）
- details→折叠面板、plot→正文块
- 正则替换使用固定版本 RE2JS 与资源上限，最多尝试 32 条已启用且非空的规则；前瞻、反向引用、粘性匹配等不兼容规则或超限规则会跳过并在聊天中提示，原始消息不改写

**模型接入**
- OpenAI 兼容适配器（DeepSeek / OpenRouter / 中转站 / Ollama）+ 原生 Anthropic Messages 适配器
- 参数能力矩阵：模型不支持的参数不发送，界面直接标注；**上下文大小也在参数滑块里**
- 多服务商 + 多模型配置（可编辑）、测试连接、随时切回 mock
- **还没有「使用中」的模型时，保存模型配置会自动切过去**（不必再手动点一次「设为当前」）
- 保存服务商时会检查 API Key 不能为空；**本机/内网地址放行**（否则会挡死 Ollama）
- 请求失败时给出「CORS / 网络 / Base URL」三因提示
- **生成中可随时按「停止」**（保留已吐出的部分，不算错误）；等待吐字时有明确提示
- **网络波动处理**：收到正文或思考内容前，暂时网络失败、408/429/5xx 等最多自动重试两次，间隔 1 秒、2 秒；认证错误等不自动重试。等待期间可停止
- **半途断线**：没有收到正常结束标记就不能视为完成；已收到的正文保存为未完成回复，可直接点「重新生成」。重新生成会建立新回复分支，保留旧半条原文且不重复插入用户消息；不承诺断点续写
- SSE 按完整事件解析，支持跨分片 UTF-8、多行 data 与 CRLF。收到响应头后，读取连续 90 秒没有任何字节会超时；心跳字节也会重置计时。这不是整个 HTTP 请求的总超时

**卡片与图片**
- **卡片封面 + 聊天头像**：magic byte 白名单（PNG/JPEG/WebP/GIF）、拒绝上传 SVG、原图 ≤10 MB、最长边 ≤4096，
  再压到 512 / 128 存起来；**没登录不能上传，但已有的图片照常显示**
- ZIP 导出可选是否包含图片（默认不含）；PNG 导出包含完整卡包与素材，使用实际封面，JPEG/WebP/GIF 与内置 SVG 封面会转换为 PNG。只有卡片本来没有封面时才用透明底图；封面引用损坏会明确报错
- PNG 同时携带标准 `chara` 与私有 `dsh_card` 数据，导回本应用可保留互动页、世界书与素材。ZIP 上限 16 MiB、解压总量 32 MiB、最多 256 个文件；PNG 文件上限 48 MiB，另有内嵌数据上限，超限时明确拒绝

**聊天界面**
- **上下文占用 HUD**：输入框与发送键之间显示占用环形图标，点开看系统提示词 / MOD / 世界书 / 更早的记忆 /
  历史 / 本轮输入各占多少，以及被裁掉了几条
- **自动滚动可自己控制**：贴着底部时自动跟随；往上滑就停住，右下角只显示一颗随滚动方向切换的图标按钮（回到顶部 / 回到底部）
- 多媒体字号（小 / 中 / 大 / 特大）即时生效，不用重新载入
- 「从这里重开」会**自动生成一条新的 AI 回复**；「复制」有成功反馈

**数据**
- IndexedDB（Dexie）分别存储内容、素材与同步元数据；消息是树结构，支持重新生成与分支回溯
- 一键导出/导入全量备份（含对话与素材图片）；备份 JSON **未加密**，导出排除 API Key 和额外请求头，换设备后需重填。恢复会保留可对应服务商的本机凭据；无法对应且会丢失密钥时中止，旧备份也不能覆盖本机已有的密钥
- **恢复默认设置**（保留服务商与模型配置）/ **恢复默认卡片** / **清空本机所有数据**
- 登录后可在「账号」里**删除账号与云端数据**（需输入账号名确认，不可复原）
- **两边都有资料时会先问**：以云端为准 / 以本机为准（四步：拍快照 → 拉 → 覆盖 → 推）；
  冲突面板可解密查看被覆盖的那一版，也能一键覆盖回去

## 未实现（有意留白）

- 社区/评论/MOD 广场/积分充值：纯本地版没有服务器，全部不做
- 语音、AI 生图、群聊卡：按需求砍掉
- Service Worker 离线缓存：目前只有 PWA 清单（可添加到主屏）
- 分支安全的摘要合并与归档：目前停用自动合并，保留原条目
- 尚未建立 Playwright 测试套件；现有验证包括 Vitest/RTL、真实 Chrome CDP 探针和本机/线上 Worker 冒烟

## 已知限制

- iframe 与 CSP 不是完整的浏览器网络隔离，WebRTC、预连接等通道仍需进一步处理；请只导入可信卡片。
- 同步并发覆盖尚未完全解决：旧协议的删除不比较版本，另一台设备的新修改仍可能被删除；正常双设备同步通过不代表并发写入安全。
- 自动摘要合并停用，摘要数量可能超过旧的 100 条设定；缺少消息 ID 范围证明的旧合并摘要仍留在数据库，但不进入提示词。
- 为避免并发新增引用时误删素材，零引用云端 blob 暂时保留并继续计入额度，尚无安全的自动回收机制。
- 流式读取超时从响应头到达后开始；等待响应头与读取 HTTP 错误响应正文目前没有同样的超时保障。

## 界面风格

- **只做手机版式**：单一纵列、大点击区；手机屏幕铺满可用宽高，仅在宽度 ≥480px 时允许收为 430px 居中，不做桌面多栏
- **药丸按钮**：所有按钮 / 标签 / 分页都是 `radius: 9999px`（`dsh-btn` / `dsh-chip`）
- **气泡光晕**：AI 消息 `0 8px 26px rgba(0,114,227,.10)` 柔和外发光 + 细阴影；用户消息蓝色渐变 + `0 10px 24px rgba(0,114,227,.30)`
- **状态栏面板**：`#eef5ff` 浅蓝底、圆角 16px、左侧 ▶ 折叠箭头（对齐参考图）
- 设计 token 全部集中在 `src/index.css` 的 `:root` 与 `.dsh-*` 工具类里，改一处全局生效

## 目录结构

    src/core/assembler/   装配内核：条目模型、宏、世界书、预算、装配、窗口 (window.ts)、摘要压缩 (summarize.ts)
    src/core/render/      渲染内核：提取、正则、清洗、管线
    src/core/providers/   适配内核：OpenAI 兼容、Anthropic、SSE、首字前重试 (stream.ts)、mock、能力矩阵
    src/core/storage/     存储内核：Dexie schema、卡片仓库、摘要库、备份、迁移 (migrate.ts)、MOD (modRepo.ts)、图片校验 (image.ts)
    src/core/cards/       卡片规格、zip 打包、酒馆卡互转、模板、沙箱桥、正则
    src/core/sync/        同步内核：KDF/信封加解密、blob、表↔信封映射、outbox 收敛点、HTTP 客户端、引擎
    worker/               独立的 Cloudflare Worker：wrangler.jsonc + D1 migrations + src + test
    src/ui/               React 手机版界面（游玩 / 卡片列表 / 编辑器 / 交互界面 / 设置）
    src/state/            Zustand 状态（会话、导航、设置、账号同步、换库广播）
    scripts/              真实浏览器验收探针（cdp-ui-check*.mjs）

纪律：`src/core/` 下的四个内核不 import React；`src/ui/` 里不出现提示词拼接与 HTML 解析。

## 卡片包格式

    card.zip
      card.json           清单（spec: "dsh-card/1"）
      ui/index.html       交互界面（可选）
      prompt.template.md  提示词模板（可选）
      worldbook.json      世界书（可选）
      regex.json          正则脚本（可选）
      assets/…            封面与素材

card.json 的 prompts 分三层：pre（前置词）、prompt（主系统提示）、post（后置词）。
