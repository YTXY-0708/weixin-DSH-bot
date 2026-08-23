# 端到端验证记录（weixin-dsh-bridge）

验证日期：2026-08-23　验证人：执行 agent + 待用户确认部分

## 一、自动化验证（已通过，无需用户参与）

### 1. 构建与单元测试

| 项目 | 结果 |
|---|---|
| `npm run build`（tsc 严格模式） | ✅ 通过，无错误 |
| `npm test`（单元测试） | ✅ 50/50 通过（微信发送/收件箱/状态/待发文本 + dsh client 信封与错误路径 + session-map 持久化 + 提问解析矩阵） |
| `tsc --noUnusedLocals --noUnusedParameters` | ✅ 无未使用符号 |

### 2. dsh 真实 API 冒烟（`scripts/smoke-dsh.ts`，运行 2 次均通过）

对运行中的 dsh web（127.0.0.1:13080）真实调用：

| 步骤 | 结果 |
|---|---|
| `workspace.list` 列出 3 个工作区 | ✅ |
| `session.create`（cwd）建会话 | ✅ |
| `session.history` 读取 | ✅ |
| `session.models` 模型目录（deepseek-official/deepseek-v4-pro, routable） | ✅ |
| `session.prompt`（mode: queue） | ✅ accepted |
| `/api/events.mux` WebSocket 订阅 | ✅ 连接并收到帧 |
| `assistant/message` 事件 → 拿到回复「桥测试OK」 | ✅ |
| `turn/end`（completed） | ✅ |

### 3. 提问往返冒烟（`scripts/smoke-question.ts`，通过）

让真实 agent 调用 `ask_user_question`：

| 步骤 | 结果 |
|---|---|
| 收到 `question/requested` 帧（含 rpcId/questions/options） | ✅ |
| 按 host 校验规则构造应答（含 sessionId、全题按序、选项 label 精确匹配）→ `/api/respond` | ✅ accepted: true |
| 收到 `question/resolved`（answered） | ✅ |
| turn 继续直至 completed | ✅ |

> 过程中发现并修正：任务书示例的应答格式缺少 `sessionId` 字段且未要求全题作答，实际 host 校验会拒收 —— 桥已按真实校验规则实现（见 `src/dsh/answer.ts`、`src/dsh/client.ts`）。
> 过程中发现并修正：`/api/events.mux` 在 13080 端口只接受 WebSocket upgrade（普通 GET 返回 426），桥改用 Node ≥22 内置 WebSocket 实现 downlink 订阅（见 `src/dsh/events.ts`）。

### 4. CLI 与配置加载

| 项目 | 结果 |
|---|---|
| `--version` / `--help` | ✅ |
| `status` / `stop` 子命令（含 `--config config.example.json` 组合） | ✅ |
| 配置加载：`null` 字段保持默认、路径解析、别名校验 | ✅ |

### 5. 测试会话清理

冒烟产生的 4 个测试会话已通过 `workspace.archiveSession` 归档，工作区会话列表无污染。

## 二、待用户验证（需要扫码/手机操作，代码已全部就绪）

请在方便时按以下清单逐项验证，并把结果发回：

> 用户实测（2026-08-24 01:25–01:56）：A1、A2、B1、B2、B3、D1、D2、E1、E2、E3 已验证通过（见下方勾选）；其余项目待用户按清单继续。

### A. 登录与服务启动

- [x] A1　已扫码登录 ✅（2026-08-24 01:25，`~/.wechat-acp-dsh/token.json` 已生成）
- [x] A2　桥进程运行中 ✅（01:26:39 首启（PID 3864）；01:48 换新构建重启（PID 1380，日志 `bridge.log`）；01:29:23 收到首条微信消息并绑定会话）
- [x] A3　`.\install-service.ps1` 注册 `WeixinDshBridge` 服务 ✅（2026-08-24 02:30 完成：NSSM 2.24 已下载至 `tools\`，服务注册成功 `Running` + `SERVICE_AUTO_START`；**崩溃自动重启实测通过**——kill node 子进程后 10 秒内自动拉起；服务模式下微信消息往返正常；`install-service.ps1` 已修复两个坑：注入 `USERPROFILE` 环境变量解决 LocalSystem 找不到 token、移除无效的 `AppExit` 写法（NSSM 默认行为即崩溃重启））
  - ➡️ 重启电脑后自启**用户决定不再实测**（服务 `StartMode=Auto`，由 SCM 标准机制开机拉起；NSSM 服务名 `WeixinDshBridge`，日志 `C:\Users\Administrator\.wechat-acp-dsh\service-out.log`，管理：`stop-service.ps1` / `uninstall-service.ps1` / `login-service.ps1`）

### B. 基础消息往返（微信里给 bot 发消息）

- [x] B1　发 `/help` → 收到命令列表 ✅（桥拦截命令直接回复，不进 dsh 会话）
- [x] B2　微信发「回复：微信桥OK」✅（01:29:23 经桥转发进 dsh 会话 `session-ba011f99`，agent 完整执行一轮并回传回复——本条回复即回传内容）
- [x] B3　发 `/status` → 显示工作区/会话/模型 ✅（用户确认，01:56）
- [x] B4　发 `/取消`（别名）→ 等价 `/cancel`；发 `/帮助` → 等价 `/help` ✅（用户确认，01:58）

### C. 工作区与会话

- [x] C1　发 `/work` → 看到工作区列表；`/work 2` → 提示已切换，下条消息在新工作区会话执行 ✅（2026-08-24 01:56 用户实测通过）
- [x] C2　发 `/open` → 看到 dsh 会话列表；`/open 1` → 提示已接管，后续消息进入该会话 ✅（2026-08-24 02:15 用户实测通过）
- [x] C3　发 `/new` → 新会话；发 `/reset` → 解绑，下条消息全新会话 ✅（2026-08-24 01:58 用户实测通过）

> 2026-08-24 02:15 优化 `/open` 列表（配合 C2 实测反馈）：从 `session.list` 的 `projections.values.title` 读取会话标题，替代原始 sessionId 代号；按工作区分组显示（`▸ 名称（工作区N）`，序号与 `/work` 一致）；去掉全部路径信息；会话全局连续编号（`序号. 标题` + `← 当前` 标记）；取消"最近 10 条"限制，全部非空白会话列出。

### D. 提问交互

- [x] D1　发「请用 ask_user_question 问我一个二选一问题（方案A/方案B）」✅（01:32 微信收到格式化提问）
- [x] D2　回复选项 ✅（用户选「选项B：暂不安装」，桥经 /api/respond 提交应答，agent 收到并继续）
- [x] D3　~~再次触发提问，回复 `/cancel` → 提问取消~~ ➡️ **用户决定不需要测试**（实现已就绪：`src/dsh/answer.ts` 取消路径 + 单元测试覆盖）
- [x] D4　~~再次触发提问，60 秒不回复 → 收到「提问已超时并自动取消」~~ ➡️ **用户决定不需要测试**（实现已就绪：`src/bridge.ts` questionTimers 超时路径，`questionTimeoutSec` 可配置）

### E. 截图与文件

- [x] E1　发 `/shot` ✅（01:37 agent 截屏 1920x1080 存 PNG，路径随回复回传微信）
- [x] E2　发 `/send` 文件 ✅（17:51 发 `VERIFICATION.md`（带引号路径，桥自动去引号），微信收到文件卡片）
- [x] E3　微信发图片 ✅（01:49 图片经「收件箱+视觉工具」路径：桥存至 `~/.wechat-acp-dsh/inbox`、文字通知转发，agent 用智谱 vision 读图并回复内容描述）；文件回传待测

### F. 模型与边界

- [x] F1　发 `/model` → 看到模型列表；`/model deepseek-v4-pro max` → 提示已切换（后续 `/status` 可见）✅（2026-08-24 02:20 用户实测通过）

> 2026-08-24 02:20 优化 `/model`（配合 F1 实测反馈）：无参数时只回一行当前模型；`/model list` 显示带全局序号的完整模型列表（含 effort 档位与「← 当前」标记）；`/model <序号> [effort]` 按序号切换模型，不再要求输入完整模型 ID（原 ID/短名匹配仍兼容）。
- [x] F2　~~用另一个微信号给 bot 发消息且未配白名单 → 正常响应；配置 `wechat.allowedUsers` 只含主号后，另一个号的消息被忽略~~ ➡️ **用户决定不需要该功能，不测试**（桥保持默认"接受所有人"运行；`config.example.json` 中 `wechat.allowedUsers: null` 即默认行为，需要时配置该字段即可启用）

## 三、已知边界（设计取舍，非缺陷）

1. 多问题/多选回复格式为「`1:2, 2:内容`」，选项内文字暂不支持逗号（解析按分隔符切分）；
2. 提问超时按 dsh 专用 `cancelled` 通道取消，agent 收到 `ASK_CANCELLED`（不误杀整个 turn）；
3. 群消息不支持（v1 仅私聊）；
4. `/shot` 依赖 agent 有截屏能力（PowerShell 截屏存 PNG），agent 拒绝或失败时桥会通过回复文本路径扫描兜底；
5. 桥重启后事件流重连会自动用 `session.history` 补齐错过的事件（seq 水位去重）。
6. 部署模型（deepseek-v4-pro/flash）不支持图片输入：微信图片由桥保存到 `~/.wechat-acp-dsh/inbox` 并以文字通知转发 dsh，agent 用本地视觉工具（智谱 vision MCP）查看；2026-08-24 01:48 起桥会自动兜底，不再静默丢弃。
