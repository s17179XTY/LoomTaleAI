# 织境AI · LoomTaleAI

织境AI 是一个手机优先的 AI 角色扮演 PWA。导入一张卡，设定角色与故事，再用自己选的模型把故事写下去。卡片、对话和设置默认保存在本机；登入后可以选择端到端加密的云同步。

| 模式 | 现在能用什么 |
| --- | --- |
| **经典模式（Classic）** | 现有卡片互动页、聊天、上下文和摘要管理。可在[正式站](https://air-roleplay.pages.dev/)使用。 |
| **新章模式（New Chapter）** | 通过独立的故事与人物设计重建中。内部工程叫**重织计划**，还未在 Classic 正式站发布。 |

## 使用经典模式

1. 在**卡片**页打开内置演示卡，或导入 `.card.zip`／酒馆 PNG 卡。
2. 在**设置**里添加服务商，选择一个 OpenAI 兼容模型或 Anthropic 模型。没有模拟模型；尚未选择模型时会提示配置，并保留草稿。
3. 打开卡片的互动页，填好设定，点「复制内容并开始游戏」，再粘贴到聊天框发送。设定是第一条普通用户消息，不会作为独立提示词重复送出。
4. 聊天输入框左边可以选图、预览、移除。勾选模型的「支持图片输入」后可只发图或图文一起发；图片随消息保存，仍在上下文窗口内的历史图片也会进入模型请求。登录不是聊天发图的前提。
5. 卡片编辑器可调整封面和头像的缩放、比例及裁切。PNG 导出使用已保存的封面；旧封面如果已被压小，重新上传原图才能找回细节。卡片图片编辑仍沿用现有的登录要求。

云同步不向同步服务器交付明文，也不同步模型密钥或额外请求头。**你选择的模型服务仍会收到你发给模型的内容**。本地导出的 JSON 全量备份并未加密，请妥善保管。仅打开信任的互动卡片：浏览器沙箱限制访问，但不是完整的网络隔离。

## 本地开发

用 **Node.js 24**（完整测试包含 `node:sqlite`；`.nvmrc` 目前仍写 22）。

```powershell
npm.cmd ci
npm.cmd run dev
npm.cmd run test
npm.cmd run build
```

开发站默认是 `http://localhost:5173`，构建结果在 `dist/`。只开发 Classic 不必启动同步后端。要开本机同步，先运行 `npm run d1:migrate:local`，再运行 `npm run worker:dev`，并把本机 `VITE_SYNC_API` 指到 `http://127.0.0.1:8787`。

- 改 Classic 用 `main`。项目本地主目录迁移目标：`D:\AI\Codex\LoomTaleAI`。
- 做新章在现有的 `codex/phase3-narrative` worktree 继续；工作树入口是它自己的 `AGENTS.md` 和 `docs/systems/README.md`。分支名中的 `phase3` 是历史标识，工程名是**重织计划**。
- 维护规则、目录地图、验证方式与迁移注意事项见 [AGENTS.md](AGENTS.md)。

## 卡片格式

```text
card.zip
  card.json           清单（dsh-card/1）
  ui/index.html       可选的互动页
  prompt.template.md  可选的模板
  worldbook.json      可选的世界书
  regex.json          可选的正则规则
  assets/…            封面、头像等素材
```

PNG 卡同时携带酒馆标准资料和织境AI 的完整卡包；导回本应用时优先恢复完整包。卡片不等于对话备份。要保留聊天记录，请使用设置中的全量备份。

## 生产环境

Classic 正式站使用 Cloudflare Pages 的 **Direct Upload**（项目名 `air-roleplay`），GitHub push 或 CI 成功不会自动发布。部署前用正式 `VITE_SYNC_API` 构建，上传 `dist/`；发布后核对部署提交与正式站资源。同步 Worker 是单独的应用，只在有后端改动并获授权时发布。产品改名不会改变现有网址、GitHub 仓库或浏览器数据标识。

历史设计和规格可在 `docs/superpowers/` 与 Git 历史中查阅；它们不代表新章已上线，也不覆盖 [AGENTS.md](AGENTS.md) 的现行规则。
