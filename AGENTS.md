# AGENTS.md — 织境AI（LoomTaleAI）

> 接手先确认分支和实际检出路径：`git branch --show-current`、`git rev-parse --show-toplevel`、`git worktree list --porcelain`。不要按目录名猜当前模式。

## 1. 先守住模式边界

| 名称 | 用途 | 工作位置 |
| --- | --- | --- |
| **织境AI / LoomTaleAI** | 产品名；本地主仓库目标目录 `D:\AI\Codex\LoomTaleAI` | 同一个 Git 仓库 |
| **经典模式 / Classic** | 现有卡片、互动页、聊天与可选同步；目前正式站运行的是 Classic | `main` |
| **新章模式 / New Chapter** | 正在独立重建的模式；不是已发布功能 | 现有 `codex/phase3-narrative` worktree |
| **重织计划** | 新章模式的内部工程名，不是第三个模式 | 新章 worktree 的 `AGENTS.md` 和 `docs/systems/README.md` 为接手入口 |

历史分支名、`P3*.md` 和 Phase 3 文档是定位旧工作所用，不改这些标识来凑命名一致。新章不从 Classic 的行为反推需求；改 Classic 不顺便改新章。未经确认不合并、重置、清理或重建另一边的 worktree。产品命名也不等于更改发布域名、GitHub 地址、IndexedDB 名、卡片格式、API 或同步标识。

## 2. Classic 的硬约束

- **手机优先，一列到底。** 主壳 `width: 100%` + `height: 100dvh`；基础样式不加 `max-width`。只允许在 `min-width: 480px` 及以上收成 430px 并置中。保留大点击区、药丸按钮和安全区；卡片作者的 iframe 内样式不受外壳规则限制。
- **本地优先。** 未登录也能管理卡片、打开本地对话及连接用户配置的模型；联网模型本身要能连到服务商。没有内置模拟回复；未配置模型时明确提示且保留草稿。云端同步是可选项，不是发消息的登录门槛。
- **卡片是数据。** `src/core/` 不引入 React；UI 不负责提示词拼接或卡片 HTML 解析。卡片互动页只运行在 `sandbox="allow-scripts"`（不得加 `allow-same-origin`），通过 `postMessage` 桥接。保留宿主与沙箱的防护，不宣称 WebRTC、预连接等网络隔离缺口已消失。不要把不可信卡片当成可信代码。
- **原文不可变。** `messages.raw` 一旦落库不得被正则、清洗或重新生成覆盖。显示规则与请求变换分开；重新生成保留旧原文，以现有消息树表达。生成和摘要期间锁发送，保留停止。首字前停止恢复文字和图片草稿；有输出则保留未完成的回复。
- **分清模型请求与云同步。** 不引模型 SDK。OpenAI 兼容和 Anthropic 直连失败要提示 CORS、网络、Base URL；不擅自换服务商或上传到第三方图床。同步服务不解密；`apiKey`、`extraHeaders` 不上云；不在日志、截图、文档或提交中暴露密钥、完整账号 token、密文或私密正文。测试 KDF 参数可注入低成本值。

## 3. 改动最容易踩错的地方

- **互动页只复制，玩家自己粘贴发送。** `【初始信息设定】` 是普通首条用户消息。不要自动发送，也不要从 `chat.promptSnapshot` 独立注入。Classic 现行顺序：卡片系统提示 → MOD → 卡片前置 → 全局前置 → 全局提示 → 世界书 → 更早摘要 → 历史 → 全局后置 → 卡片后置 → 本轮输入。卡片简介、旧主人公/前情字段不另注入。
- **窗口和摘要按完整交换。** 最近 N 条（默认 6）不含本轮输入；窗口边界不拆交换。预算使用完整 `contextLength`，不减去最大回复长度。摘要只覆盖当前分支中可证明的区间；没攒够批次时不丢未覆盖历史。默认不合并摘要；删除摘要的覆盖标记不让它复活。摘要失败只按现有退路处理，不截断原文或篡改覆盖范围。
- **真实图片和文本分开。** 聊天图二进位放 `assets`，消息保留引用；只发图也是一条用户消息。模型需启用「支持图片输入」，请求携带本轮与仍在窗口的真实图片；不支持或素材缺失要报错，不能静默丢图。图片通过本地库或既有加密 blob 通道，不做额外托管。卡片封面/头像调整另走卡片素材流程，最长边分别为 1920/512 px，不把已失去的细节靠放大补回。
- **流式恢复有边界。** 只在首字或思考内容到来前重试暂时错误；开始输出后中断应保留半条，不能自动重发。SSE 正常结束必须有协议终止事件，EOF 不算成功。90 秒空闲超时只覆盖响应头后的流式读取。
- **同步不能把本机资料变少。** 应用远端记录时保留未包含的本机字段；KV 暂无 blob 时保留引用待重试，单颗坏密文不能拖垮整次同步。同内容多条图片引用均须可下载；不能拿 KV 一致性当成即时可用。D1 单语句不得超过 100 个绑定；错误响应须带 CORS。
- **备份、清库和不可信输入。** JSON 全量备份并未加密且不含凭据；导入先保护现有密钥。真正清空本机涉及账号分库与模块状态；被其他页面拦住删除时不能报成功。卡包、PNG、正则和素材保留格式校验与资源上限，不用扩展名代替字节校验。

## 4. 找代码

| 范围 | 路径 |
| --- | --- |
| 会话发送、取消、历史和摘要调度 | `src/state/useSession.ts`、`src/state/useComposer.ts` |
| 组装/预算/摘要、渲染、模型 | `src/core/assembler/`、`src/core/render/`、`src/core/providers/` |
| 卡包、沙箱、存储、加密同步 | `src/core/cards/`、`src/core/storage/`、`src/core/sync/` |
| Play、卡片、设置 UI | `src/ui/play/`、`src/ui/cards/`、`src/ui/settings/` |
| 同步 Worker、浏览器探针 | `worker/`、`scripts/cdp-ui-check*.mjs` |

较早的完整排坑记录与旧规格只供追溯：`git show b8d6942:AGENTS.md`、`git show b8d6942:README.md`、[早期本地优先设计](docs/superpowers/specs/2026-10-13-fengyue-like-roleplay-app-design.md)、[早期同步设计](docs/superpowers/specs/2026-10-14-account-sync-design.md)。若与现行规则冲突，先查当前代码和最新验收。

## 5. 交付和发布

1. 修 bug 先复现并写会失败的用例，再修根因。运行时改动用 Node.js 24 跑 `npm ci`、`npm run test`、`npm run build`（`.nvmrc` 尚为 22；完整测试和 CI 用 24）。Windows 避开不正确传参的 shim，必要时用 `npm.cmd`／`node.exe`。
2. UI 改动用独立的 Chrome profile 在 390×844 实测。宽度问题量主壳和页面溢出；按场景跑两个 CDP 探针。探针自带测试模型夹具，不能覆盖真实服务商配置。账号、模型请求和真实用户资料测试分开。
3. 纯文档改动检查相对链接、Git diff 和边界表述，不把它称为运行时验收。中文提交说明原因，只暂存本任务内容。推送、线上写入与部署按用户授权分别进行。
4. GitHub CI 只测试和构建，不等于上线。生产 Pages 是项目 `air-roleplay` 的 Direct Upload；带正式 `VITE_SYNC_API` 构建。只改前端不部署 Worker；两端都改时先 Worker 与冒烟，再 Pages。发布后核对 Cloudflare 记录的 SHA、正式域名实际加载的资源和线上探针；不打印凭据。
5. 可追溯基线：Classic `b8d6942` 的完整套件为 67 个文件、571 个用例通过，生产构建通过；2026-11-29 手动发布并在正式站通过两个手机尺寸探针。不要把基线当成以后提交的验证结果。

## 6. 本地主仓库迁移

只迁移 `main` 的主检出和原 `.git`，不移动 C 盘的关联 worktree，不把它替换成新克隆。切换前固定并核对两侧分支、HEAD 和未提交内容；不要在另一处运行 Git 写入时搬动共享元数据。迁移后在**新主目录**运行 `git worktree repair`，确认主仓库、关联 worktree、未提交差异与 Git 公用目录，再通知接手人员用新路径访问 `main`。不要因为旧路径暂时不可用而运行 `worktree prune`、`worktree remove`、`reset --hard` 或 `clean`。
