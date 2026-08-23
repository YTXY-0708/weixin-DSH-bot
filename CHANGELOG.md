# Changelog

> 0.1.0 起为 weixin-dsh-bridge fork 的独立版本线；此前的历史请见上游
> [formulahendry/wechat-acp](https://github.com/formulahendry/wechat-acp/blob/main/CHANGELOG.md)。

## 0.1.0 — 2026-08-23

**fork 自 wechat-acp 0.10.0，agent 层替换为 dsh HTTP/WebSocket 适配器。**

### 新增

- `src/dsh/` 适配器层：
  - `client.ts` — dsh unary RPC 客户端（workspace/session/models 全套方法 + `/api/respond` 提问应答/取消通道，严格匹配 host 校验规则）；
  - `events.ts` — `/api/events.mux` WebSocket downlink 订阅（自动重连 + 指数退避，Node ≥22 内置 WebSocket，零依赖）；
  - `session-map.ts` — 微信用户 ↔ dsh 会话/工作区映射，JSON 原子持久化、重启恢复、接管去重；
  - `session.ts` — 会话管理器：绑定/创建/接管/重置/取消、模型目录与切换、事件路由（assistant 文本、工具图片、turn/end）、seq 水位去重、重连后 history 轮询兜底；
  - `answer.ts` — 提问微信化格式与回复解析（序号/选项文字/字母/多选/多题 `1:2` 格式），严格遵守 dsh 应答校验（全题按序作答、选项 label 精确匹配、custom 规则）。
- 微信命令集：`/work /open /new /status /cancel /shot /send /model /help /reset` + 中文别名与裸词别名。
- 提问交互：60s 超时自动取消（走 dsh 专用 cancelled 通道，不误杀整个 turn）。
- `/shot` 截图回传：目录监视 + 回复文本路径扫描双保险。
- `/send <路径>` 本机文件发微信；`autoSendImagePaths` 自动转发回复里的图片路径。
- 陌生人忽略白名单 `wechat.allowedUsers`。
- Windows 服务化脚本：`install-service.ps1`（NSSM 自动下载/注册/自启/崩溃重启/日志轮转）、`uninstall-service.ps1`、`stop-service.ps1`、`start.ps1`、`login.ps1`、`login-service.ps1`。
- 冒烟脚本：`scripts/smoke-dsh.ts`（真实 dsh 消息往返）、`scripts/smoke-question.ts`（真实 dsh 提问往返）。
- 单元测试扩展至 50 项（dsh client 信封/错误路径、session-map 持久化、答案解析矩阵）。

### 变更

- 包名 `wechat-acp` → `weixin-dsh-bridge`；bin `wechat-acp` → `wechat-acp-dsh`；存储目录 `~/.wechat-acp/` → `~/.wechat-acp-dsh/`。
- 配置模型：`agent.*`（ACP 子进程）替换为 `dsh.*`（baseUrl/defaultWorkspace/agentPreset/questionTimeoutSec/showThoughts/showToolImages/autoSendImagePaths/shotDir）。
- 配置文件加载只合并非 null 字段（JSON 里 `null` = 保持默认）。
- `inject` 子命令保留（本地 CLI → 常驻进程注入），目标语义不变。

### 移除

- `src/acp/`（agent-manager/client/session）、`src/artifacts/`（ACP MCP 产物服务器）。
- `src/telemetry/`（Application Insights）——本项目无任何遥测。
- ACP 相关依赖：`@agentclientprotocol/sdk`、`@modelcontextprotocol/sdk`、`applicationinsights`、`zod`。
- ACP 相关旧命令 `/acp-new /acp-cancel /acp-config /acp-more /acp-prompt-start /acp-prompt-done`。
