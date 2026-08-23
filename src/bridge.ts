/**
 * WeixinDshBridge — the main orchestrator.
 *
 * Connects WeChat's iLink long-poll to the dsh web API (loopback):
 *
 *   你（微信） ⇄ iLink ⇄ [weixin-dsh-bridge] ⇄ HTTP ⇄ dsh web (127.0.0.1:13080)
 *
 * One bridge = one WeChat bot account → many users → one bound dsh session
 * per user (persisted in the session map). Forked from wechat-acp (MIT)
 * with the ACP subprocess layer replaced by {@link DshSessionManager}.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { login, loadToken, type TokenData } from "./weixin/auth.js";
import { startMonitor } from "./weixin/monitor.js";
import {
  sendTextMessage,
  uploadImageMedia,
  sendImageItem,
  uploadFileMedia,
  sendFileItem,
  splitText,
  TEXT_CHUNK_LIMIT,
} from "./weixin/send.js";
import type { UploadedImageMedia, UploadedFileMedia } from "./weixin/send.js";
import { sendTyping, getConfig } from "./weixin/api.js";
import { TypingStatus, MessageType } from "./weixin/types.js";
import type { WeixinMessage } from "./weixin/types.js";
import { DshClient, DshError } from "./dsh/client.js";
import { DshEventStream } from "./dsh/events.js";
import { DshSessionMap } from "./dsh/session-map.js";
import { DshSessionManager, type PendingQuestion } from "./dsh/session.js";
import type { ModelCatalogModel, PromptContentPart, SessionModelsValue, SessionSummary, TurnEndReason, WorkspaceView } from "./dsh/types.js";
import { weixinMessageToPrompt, persistImagePartsToNotices } from "./adapter/inbound.js";
import type { WeixinDshBridgeConfig } from "./config.js";
import { BRIDGE_COMMANDS, matchBridgeCommand } from "./config.js";
import { drainPendingText, PendingTextRegistry } from "./pending-text.js";
import { InjectionMonitor } from "./inject/monitor.js";
import type { InjectedMessage } from "./inject/types.js";
import { resolveUserTarget, updateLastActiveUser } from "./storage/state.js";

const WORK_COMMAND = BRIDGE_COMMANDS.work;
const OPEN_COMMAND = BRIDGE_COMMANDS.open;
const NEW_COMMAND = BRIDGE_COMMANDS.new;
const STATUS_COMMAND = BRIDGE_COMMANDS.status;
const CANCEL_COMMAND = BRIDGE_COMMANDS.cancel;
const SHOT_COMMAND = BRIDGE_COMMANDS.shot;
const SEND_COMMAND = BRIDGE_COMMANDS.send;
const MODEL_COMMAND = BRIDGE_COMMANDS.model;
const HELP_COMMAND = BRIDGE_COMMANDS.help;
const RESET_COMMAND = BRIDGE_COMMANDS.reset;

const PENDING_TEXT_TTL_MS = 10 * 60 * 1000;
const PENDING_TEXT_MAX_SEGMENTS = 50;
const SEGMENT_SEND_MAX_ATTEMPTS = 3;
const SEGMENT_SEND_RETRY_BASE_MS = 300;
/** Minimum spacing between consecutive outbound messages to one user (WeChat ordering). */
const REPLY_SEND_SPACING_MS = 150;
/** /shot watcher cadence and deadline. */
const SHOT_POLL_INTERVAL_MS = 2_000;
const SHOT_WATCH_MS = 120_000;
const SHOT_MAX_SENT = 4;
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "gif"]);

interface AgentImage {
  data: string;
  mediaType: string;
}

interface AgentFile {
  data: string;
  name: string;
  mimeType: string;
}

interface ShotWatcher {
  userId: string;
  timer: ReturnType<typeof setInterval>;
  deadline: number;
  knownFiles: Set<string>;
  sentCount: number;
}

export class WeixinDshBridge {
  private config: WeixinDshBridgeConfig;
  private abortController = new AbortController();
  private tokenData: TokenData | null = null;
  private client: DshClient | null = null;
  private eventStream: DshEventStream | null = null;
  private sessionMap: DshSessionMap | null = null;
  private sessionManager: DshSessionManager | null = null;
  private injectionMonitor: InjectionMonitor | null = null;
  private stateUpdate = Promise.resolve();
  private pendingText: PendingTextRegistry;
  private typingTickets = new Map<string, { ticket: string; expiresAt: number }>();
  private typingChains = new Map<string, Promise<void>>();
  private lastSendAt = new Map<string, number>();
  private sendChains = new Map<string, Promise<void>>();
  private messageHandlingChains = new Map<string, Promise<void>>();
  private questionTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private shotWatchers = new Map<string, ShotWatcher>();
  /** Recently auto-sent image paths (per user) to avoid duplicates. */
  private sentImagePaths = new Map<string, string[]>();
  private log: (msg: string) => void;

  constructor(config: WeixinDshBridgeConfig, log?: (msg: string) => void) {
    this.config = config;
    this.log = log ?? ((msg: string) => console.log(`[wechat-acp-dsh] ${msg}`));
    this.pendingText = new PendingTextRegistry({
      ttlMs: PENDING_TEXT_TTL_MS,
      maxUsers: Math.max(1, config.session.maxConcurrentUsers),
      maxSegmentsPerUser: PENDING_TEXT_MAX_SEGMENTS,
    });
  }

  async start(opts?: {
    forceLogin?: boolean;
    renderQrUrl?: (url: string) => void;
  }): Promise<void> {
    const { forceLogin, renderQrUrl } = opts ?? {};

    // 1. Login or load token
    if (!forceLogin) {
      this.tokenData = loadToken(this.config.storage.dir);
      if (this.tokenData) {
        this.log(`Loaded saved token (Bot: ${this.tokenData.accountId}, saved at ${this.tokenData.savedAt})`);
      }
    }

    if (!this.tokenData) {
      this.tokenData = await login({
        baseUrl: this.config.wechat.baseUrl,
        botType: this.config.wechat.botType,
        storageDir: this.config.storage.dir,
        log: this.log,
        renderQrUrl,
      });
    } else {
      this.log(`Use --login to force re-login`);
    }

    try {
      // 2. dsh adapter wiring
      this.client = new DshClient({
        baseUrl: this.config.dsh.baseUrl,
      });

      // Resolve the default workspace (path → workspaceId via registry).
      let defaultWorkspaceId: string | undefined;
      if (this.config.dsh.defaultWorkspace) {
        try {
          const list = await this.client.workspaceList();
          const configured = this.config.dsh.defaultWorkspace;
          const matched = list.items.find(
            (item) => item.workspaceId === configured || item.path === configured || item.title === configured,
          );
          if (matched) {
            defaultWorkspaceId = matched.workspaceId;
            this.log(`Default workspace: ${matched.title} (${matched.workspaceId})`);
          } else {
            // Create (or idempotently adopt) a workspace over the path.
            const created = await this.client.workspaceCreate(configured);
            defaultWorkspaceId = created.workspace.workspaceId;
            this.log(`Default workspace ${created.created ? "created" : "adopted"}: ${created.workspace.title} (${created.workspace.workspaceId})`);
          }
        } catch (err) {
          this.log(`Failed to resolve default workspace: ${String(err)}`);
        }
      }

      if (!this.config.storage.sessionMapFile) {
        throw new Error("storage.sessionMapFile is required");
      }
      this.sessionMap = new DshSessionMap(this.config.storage.sessionMapFile);
      await this.sessionMap.load();

      this.eventStream = new DshEventStream({
        baseUrl: this.config.dsh.baseUrl,
        log: this.log,
      });
      this.sessionManager = new DshSessionManager({
        client: this.client,
        eventStream: this.eventStream,
        sessionMap: this.sessionMap,
        defaultWorkspaceId,
        agentPreset: this.config.dsh.agentPreset,
        showThoughts: this.config.dsh.showThoughts,
        showToolImages: this.config.dsh.showToolImages,
        questionTimeoutSec: this.config.dsh.questionTimeoutSec,
        log: this.log,
        onReply: (userId, text) => {
          void this.sendAgentReply(userId, text).catch((err) => {
            this.log(`Reply delivery failed for ${userId}: ${String(err)}`);
          });
        },
        onReplyImage: (userId, data, mediaType) => {
          void this.sendImageReply(userId, { data, mediaType }).catch((err) => {
            this.log(`Image delivery failed for ${userId}: ${String(err)}`);
          });
        },
        onTurnEnd: (userId, reason) => {
          void this.handleTurnEnd(userId, reason);
        },
        onQuestion: (userId, question, text) => {
          void this.handleQuestionAsked(userId, question, text);
        },
        onQuestionResolved: (userId) => {
          this.clearQuestionTimer(userId);
        },
        onActivity: (userId, active) => {
          void this.sendTypingIndicator(userId, active);
        },
      });
      await this.sessionManager.start();
      this.eventStream.start();

      // 3. Injection queue (local CLI → daemon messages)
      if (this.config.storage.injectDir && this.config.storage.stateFile) {
        this.injectionMonitor = new InjectionMonitor({
          injectDir: this.config.storage.injectDir,
          log: this.log,
          onMessage: (job) => this.enqueueInjectedMessage(job),
        });
        await this.injectionMonitor.start();
        this.log(`Injection queue: ${this.config.storage.injectDir}`);
      }

      // 4. WeChat message polling
      this.log("Starting message polling...");
      await startMonitor({
        baseUrl: this.tokenData.baseUrl,
        token: this.tokenData.token,
        storageDir: this.config.storage.dir,
        abortSignal: this.abortController.signal,
        log: this.log,
        onMessage: (msg) => {
          this.handleMessage(msg).catch((err) => {
            this.log(`Failed to handle message: ${String(err)}`);
          });
        },
      });
    } catch (err) {
      try {
        await this.stop();
      } catch (cleanupErr) {
        throw new AggregateError([err, cleanupErr], "Bridge startup failed and cleanup also failed");
      }
      throw err;
    }
  }

  async stop(): Promise<void> {
    this.log("Stopping bridge...");
    this.abortController.abort();
    const cleanupErrors: unknown[] = [];
    try {
      await this.injectionMonitor?.stop();
    } catch (err) {
      cleanupErrors.push(err);
    }
    this.sessionManager?.stop();
    try {
      await this.eventStream?.stop();
    } catch (err) {
      cleanupErrors.push(err);
    }
    for (const watcher of this.shotWatchers.values()) {
      clearInterval(watcher.timer);
    }
    this.shotWatchers.clear();
    for (const timer of this.questionTimers.values()) {
      clearTimeout(timer);
    }
    this.questionTimers.clear();
    await this.stateUpdate.catch(() => {});
    this.log("Bridge stopped");
    if (cleanupErrors.length > 0) {
      throw new AggregateError(cleanupErrors, "Bridge cleanup failed");
    }
  }

  /* ═══════════════════════════════════════════════════════════════
   * Inbound message routing
   * ═══════════════════════════════════════════════════════════════ */

  async handleMessage(msg: WeixinMessage): Promise<void> {
    if (msg.message_type !== MessageType.USER) return;
    if (msg.group_id) return; // v1: direct chats only

    const userId = msg.from_user_id;
    const contextToken = msg.context_token;
    if (!userId || !contextToken) return;

    // Stranger gate: with an allowlist configured, ignore unknown users.
    const allowlist = this.config.wechat.allowedUsers;
    if (allowlist && allowlist.length > 0 && !allowlist.includes(userId)) {
      this.log(`Ignored message from stranger ${userId} (not in wechat.allowedUsers)`);
      return;
    }

    // Serialize per-user handling so question answers cannot race prompts.
    const previous = this.messageHandlingChains.get(userId) ?? Promise.resolve();
    const current = previous
      .catch(() => {})
      .then(() => this.handleUserMessage(msg, userId, contextToken));
    this.messageHandlingChains.set(userId, current);
    try {
      await current;
    } finally {
      if (this.messageHandlingChains.get(userId) === current) {
        this.messageHandlingChains.delete(userId);
      }
    }
  }

  private async handleUserMessage(
    msg: WeixinMessage,
    userId: string,
    contextToken: string,
  ): Promise<void> {
    this.log(`Message from ${userId}: ${this.previewMessage(msg)}`);
    this.rememberActiveUser(userId, contextToken);

    // 1. Pending question? The reply answers it (unless it's a command).
    const pending = this.sessionManager?.pendingForUser(userId);
    const text = this.plainTextOf(msg);

    if (pending) {
      if (text) {
        const cancelMatch = matchBridgeCommand(text, CANCEL_COMMAND, this.config.commandAliases);
        if (cancelMatch !== null) {
          await this.handleCancelCommand(userId, contextToken);
          return;
        }
        await this.handleQuestionAnswer(userId, contextToken, text);
        return;
      }
      // Non-text message while a question is pending: keep waiting.
      await this.sendReply(
        userId,
        contextToken,
        "⚠️ 当前有待回答的提问，请用文字回复（序号或选项），或发送 /cancel 取消。",
      );
      return;
    }

    // 2. Bridge commands (never forwarded to dsh).
    if (text) {
      const command = this.dispatchCommand(text);
      if (command) {
        await this.runCommand(command, text, userId, contextToken);
        return;
      }
    }

    // 3. Normal message → dsh prompt.
    await this.enqueueMessage(msg, userId, contextToken);
  }

  private plainTextOf(msg: WeixinMessage): string | null {
    const items = msg.item_list ?? [];
    for (const item of items) {
      if (item.type === 1 && item.text_item?.text) return item.text_item.text;
      if (item.type === 3 && item.voice_item?.text) return item.voice_item.text;
    }
    return null;
  }

  /** Match a message against the bridge command set; returns canonical + args or null. */
  private dispatchCommand(text: string): string | null {
    const trimmed = text.trim();
    if (!trimmed.startsWith("/") && !this.isBarePhraseAlias(trimmed)) return null;

    for (const canonical of Object.values(BRIDGE_COMMANDS)) {
      const matched = matchBridgeCommand(trimmed, canonical, this.config.commandAliases);
      if (matched !== null) return matched;
    }
    return trimmed.startsWith("/") ? `__unknown__ ${trimmed}` : null;
  }

  private isBarePhraseAlias(text: string): boolean {
    const aliases = this.config.commandAliases ?? {};
    for (const list of Object.values(aliases)) {
      for (const alias of list) {
        if (!alias.startsWith("/") && alias.trim() === text) return true;
      }
    }
    return false;
  }

  private async runCommand(
    commandWithArgs: string,
    original: string,
    userId: string,
    contextToken: string,
  ): Promise<void> {
    const spaceIndex = commandWithArgs.indexOf(" ");
    const command = spaceIndex === -1 ? commandWithArgs : commandWithArgs.slice(0, spaceIndex);
    const args = spaceIndex === -1 ? "" : commandWithArgs.slice(spaceIndex + 1).trim();

    if (command === "__unknown__") {
      await this.sendReply(userId, contextToken, `未知命令：${original.split(" ")[0]}\n发送 ${HELP_COMMAND} 查看可用命令。`);
      return;
    }

    switch (command) {
      case WORK_COMMAND:
        await this.handleWorkCommand(userId, contextToken, args);
        return;
      case OPEN_COMMAND:
        await this.handleOpenCommand(userId, contextToken, args);
        return;
      case NEW_COMMAND:
        await this.handleNewCommand(userId, contextToken);
        return;
      case STATUS_COMMAND:
        await this.handleStatusCommand(userId, contextToken);
        return;
      case CANCEL_COMMAND:
        await this.handleCancelCommand(userId, contextToken);
        return;
      case SHOT_COMMAND:
        await this.handleShotCommand(userId, contextToken);
        return;
      case SEND_COMMAND:
        await this.handleSendCommand(userId, contextToken, args);
        return;
      case MODEL_COMMAND:
        await this.handleModelCommand(userId, contextToken, args);
        return;
      case HELP_COMMAND:
        await this.sendReply(userId, contextToken, this.helpText());
        return;
      case RESET_COMMAND:
        await this.handleResetCommand(userId, contextToken);
        return;
      default:
        return;
    }
  }

  /* ═══════════════════════════════════════════════════════════════
   * Commands
   * ═══════════════════════════════════════════════════════════════ */

  private async handleWorkCommand(userId: string, contextToken: string, args: string): Promise<void> {
    try {
      const workspaces = await this.sessionManager!.listWorkspaces();
      if (args) {
        const index = Number(args.trim()) - 1;
        if (!Number.isInteger(index) || index < 0 || index >= workspaces.length) {
          await this.sendReply(
            userId,
            contextToken,
            `⚠️ 无效的工作区序号：${args}。可用 1-${workspaces.length}。`,
          );
          return;
        }
        const workspace = workspaces[index]!;
        await this.sessionManager!.setWorkspace(userId, workspace.workspaceId);
        await this.sendReply(
          userId,
          contextToken,
          `✅ 已切换到工作区「${workspace.title}」（${workspace.path}）。下一条消息将在新会话中执行。`,
        );
        return;
      }

      const binding = this.sessionManager!.bindingFor(userId);
      const currentWorkspaceId = binding?.workspaceId ?? this.sessionMap!.defaultWorkspaceId;
      const lines: string[] = ["🗂 **工作区列表**"];
      workspaces.forEach((workspace, index) => {
        const marker = workspace.workspaceId === currentWorkspaceId ? " ← 当前" : "";
        lines.push(`${index + 1}. ${workspace.title}${marker}\n   ${workspace.path}`);
      });
      lines.push("");
      lines.push(`切换：${WORK_COMMAND} <序号>（如 ${WORK_COMMAND} 2）`);
      await this.sendReply(userId, contextToken, lines.join("\n"));
    } catch (err) {
      await this.sendReply(userId, contextToken, `⚠️ 获取工作区列表失败：${this.describeError(err)}`);
    }
  }

  private async handleOpenCommand(userId: string, contextToken: string, args: string): Promise<void> {
    try {
      const [workspaces, sessions] = await Promise.all([
        this.sessionManager!.listWorkspaces(),
        this.sessionManager!.listSessions(),
      ]);
      const recent = sessions.filter((session) => !session.blank);
      const currentSessionId = this.sessionManager!.bindingFor(userId)?.sessionId;

      if (args) {
        const index = Number(args.trim()) - 1;
        if (!Number.isInteger(index) || index < 0 || index >= recent.length) {
          await this.sendReply(
            userId,
            contextToken,
            `⚠️ 无效的会话序号：${args}。可用 1-${recent.length}。`,
          );
          return;
        }
        const session = recent[index]!;
        await this.sessionManager!.takeOverSession(userId, session.sessionId);
        await this.sendReply(
          userId,
          contextToken,
          `✅ 已接管会话「${sessionDisplayTitle(session)}」。后续消息继续该会话。`,
        );
        return;
      }

      if (recent.length === 0) {
        await this.sendReply(userId, contextToken, "暂无 dsh 会话。发送普通消息即可新建。");
        return;
      }
      const lines: string[] = [`💬 **dsh 会话**（共 ${recent.length} 个）`];
      let serial = 1;
      for (const group of groupSessionsByWorkspace(recent, workspaces)) {
        lines.push("");
        lines.push(group.header);
        for (const { session } of group.sessions) {
          const marker = session.sessionId === currentSessionId ? " ← 当前" : "";
          lines.push(`${serial}. ${sessionDisplayTitle(session)}${marker}`);
          serial++;
        }
      }
      lines.push("");
      lines.push(`接管：${OPEN_COMMAND} <会话序号>`);
      lines.push(`切换工作区：${WORK_COMMAND} <工作区序号>`);
      await this.sendReply(userId, contextToken, lines.join("\n"));
    } catch (err) {
      await this.sendReply(userId, contextToken, `⚠️ 获取会话列表失败：${this.describeError(err)}`);
    }
  }

  private async handleNewCommand(userId: string, contextToken: string): Promise<void> {
    try {
      const reset = await this.sessionManager!.resetSession(userId);
      this.clearQuestionForUser(userId);
      this.clearShotWatcher(userId);
      const created = await this.sessionManager!.ensureSession(userId);
      await this.sendReply(
        userId,
        contextToken,
        `✅ 已新建 dsh 会话 ${created.sessionId}${reset.hadSession ? "（旧会话已解除绑定）" : ""}。`,
      );
    } catch (err) {
      await this.sendReply(userId, contextToken, `⚠️ 新建会话失败：${this.describeError(err)}`);
    }
  }

  private async handleStatusCommand(userId: string, contextToken: string): Promise<void> {
    try {
      const binding = this.sessionManager!.bindingFor(userId);
      const lines: string[] = ["📊 **当前状态**"];
      const workspaceId = binding?.workspaceId ?? this.sessionMap!.defaultWorkspaceId;
      if (workspaceId) {
        const workspace = await this.sessionManager!.workspaceFromCache(workspaceId) ??
          (await this.sessionManager!.listWorkspaces()).find((item) => item.workspaceId === workspaceId);
        lines.push(`工作区：${workspace?.title ?? workspaceId}${workspace ? `（${workspace.path}）` : ""}`);
      } else {
        lines.push("工作区：未配置（使用 dsh 默认）");
      }
      lines.push(`会话：${binding?.sessionId ?? "未绑定（下一条消息时创建）"}`);

      if (binding?.sessionId) {
        try {
          const models = await this.sessionManager!.listModels(userId);
          lines.push(`模型：${models.current.provider}/${models.current.model}${models.current.reasoningEffort ? `（effort: ${models.current.reasoningEffort}）` : ""}`);
        } catch {
          lines.push("模型：未知");
        }
      }

      const pending = this.sessionManager!.pendingForUser(userId);
      lines.push(pending ? `待回答提问：${pending.questions.length} 题（未回复）` : "待回答提问：无");
      await this.sendReply(userId, contextToken, lines.join("\n"));
    } catch (err) {
      await this.sendReply(userId, contextToken, `⚠️ 获取状态失败：${this.describeError(err)}`);
    }
  }

  private async handleCancelCommand(userId: string, contextToken: string): Promise<void> {
    // A pending question cancels through the dedicated question path.
    if (this.sessionManager!.pendingForUser(userId)) {
      const cancelled = await this.sessionManager!.cancelQuestion(userId);
      await this.sendReply(
        userId,
        contextToken,
        cancelled ? "🛑 已取消当前提问。" : "ℹ️ 当前没有待取消的提问。",
      );
      return;
    }

    const result = await this.sessionManager!.cancelTurn(userId);
    this.clearShotWatcher(userId);
    await this.sendReply(
      userId,
      contextToken,
      result.cancelledTurn
        ? "🛑 已发送中断信号，当前任务将尽快停止。"
        : "ℹ️ 当前没有绑定会话，无需中断。",
    );
  }

  private async handleResetCommand(userId: string, contextToken: string): Promise<void> {
    const result = await this.sessionManager!.resetSession(userId);
    this.clearQuestionForUser(userId);
    this.clearShotWatcher(userId);
    this.pendingText.clearExisting(userId);
    await this.sendReply(
      userId,
      contextToken,
      result.hadSession
        ? "✅ 已重置：当前会话已解除绑定（旧任务已发送中断信号）。下一条消息将创建全新会话。"
        : "✅ 已重置。下一条消息将创建全新会话。",
    );
  }

  private async handleShotCommand(userId: string, contextToken: string): Promise<void> {
    const manager = this.sessionManager!;
    const shotDir = this.config.dsh.shotDir;
    try {
      fs.mkdirSync(shotDir, { recursive: true });
      const outcome = await manager.ensureSession(userId);
      await this.sendReply(userId, contextToken, "📸 正在让 agent 截图，请稍候…");

      const prompt = [
        `请截取当前屏幕并保存为 PNG 图片到目录：${shotDir}`,
        `文件名使用 shot-${Date.now()}.png（时间戳可自定）。`,
        `完成后回复该 PNG 文件的完整路径。`,
      ].join("\n");
      await this.client!.sessionPrompt({
        sessionId: outcome.sessionId,
        mode: "queue",
        content: [{ type: "text", text: prompt }],
      });

      this.startShotWatcher(userId, shotDir);
    } catch (err) {
      await this.sendReply(userId, contextToken, `⚠️ 截图请求失败：${this.describeError(err)}`);
    }
  }

  private startShotWatcher(userId: string, shotDir: string): void {
    this.clearShotWatcher(userId);
    let knownFiles: Set<string>;
    try {
      knownFiles = new Set(fs.readdirSync(shotDir).filter((name) => this.isImageName(name)));
    } catch {
      knownFiles = new Set();
    }

    const watcher: ShotWatcher = {
      userId,
      timer: setInterval(() => {
        void this.pollShotDir(watcher, shotDir);
      }, SHOT_POLL_INTERVAL_MS),
      deadline: Date.now() + SHOT_WATCH_MS,
      knownFiles,
      sentCount: 0,
    };
    watcher.timer.unref();
    this.shotWatchers.set(userId, watcher);
  }

  private async pollShotDir(watcher: ShotWatcher, shotDir: string): Promise<void> {
    if (Date.now() > watcher.deadline || watcher.sentCount >= SHOT_MAX_SENT) {
      this.clearShotWatcher(watcher.userId);
      return;
    }

    let entries: string[];
    try {
      entries = fs.readdirSync(shotDir).filter((name) => this.isImageName(name));
    } catch {
      return;
    }

    const fresh = entries.filter((name) => !watcher.knownFiles.has(name));
    if (fresh.length === 0) return;
    for (const name of fresh) watcher.knownFiles.add(name);

    const contextToken = this.contextTokenFor(watcher.userId);
    if (!contextToken) return;
    for (const name of fresh.slice(0, SHOT_MAX_SENT - watcher.sentCount)) {
      const filePath = path.join(shotDir, name);
      try {
        const data = fs.readFileSync(filePath);
        await this.sendImageReply(watcher.userId, {
          data: data.toString("base64"),
          mediaType: this.mediaTypeFor(name),
        });
        watcher.sentCount++;
        this.log(`/shot sent ${filePath} (${data.length} bytes)`);
      } catch (err) {
        this.log(`/shot failed to send ${filePath}: ${String(err)}`);
      }
    }
  }

  private clearShotWatcher(userId: string): void {
    const watcher = this.shotWatchers.get(userId);
    if (watcher) {
      clearInterval(watcher.timer);
      this.shotWatchers.delete(userId);
    }
  }

  private async handleSendCommand(userId: string, contextToken: string, args: string): Promise<void> {
    if (!args) {
      await this.sendReply(userId, contextToken, `用法：${SEND_COMMAND} <本机文件路径>\n例如：${SEND_COMMAND} E:\\报告\\result.pdf`);
      return;
    }

    let filePath = args.trim().replace(/^["']|["']$/g, "");
    if (!path.isAbsolute(filePath)) {
      const workspace = this.currentWorkspaceFor(userId);
      if (workspace) {
        filePath = path.resolve(workspace.path, filePath);
      } else {
        filePath = path.resolve(filePath);
      }
    }

    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) {
        throw new Error(`${filePath} 不是文件`);
      }
      const buffer = fs.readFileSync(filePath);
      const file: AgentFile = {
        data: buffer.toString("base64"),
        name: path.basename(filePath),
        mimeType: "application/octet-stream",
      };
      await this.deliverFileDirect(userId, contextToken, file);
      await this.sendReply(userId, contextToken, `📎 已发送：${file.name}（${buffer.length} 字节）`);
    } catch (err) {
      await this.sendReply(userId, contextToken, `⚠️ 发送文件失败：${this.describeError(err)}`);
    }
  }

  private async handleModelCommand(userId: string, contextToken: string, args: string): Promise<void> {
    const manager = this.sessionManager!;
    try {
      const models = await manager.listModels(userId);
      const catalog = flattenModelCatalog(models);
      const currentKey = `${models.current.provider}/${models.current.model}`;
      const currentEffort = models.current.reasoningEffort;

      // 无参数：只回当前模型，保持简洁。
      if (!args) {
        const effortText = currentEffort ? `（effort: ${currentEffort}）` : "";
        await this.sendReply(
          userId,
          contextToken,
          `🧠 当前模型：${currentKey}${effortText}\n查看全部：${MODEL_COMMAND} list\n切换：${MODEL_COMMAND} <序号> [effort]`,
        );
        return;
      }

      // /model list（或 ?）：完整列表，带全局序号 + 当前标记。
      if (args.trim().toLowerCase() === "list" || args.trim() === "?") {
        const lines: string[] = ["🧠 **可用模型**"];
        for (const entry of catalog) {
          const efforts = entry.model.reasoning?.efforts.map((effort) => effort.id).join("/");
          const marker = `${entry.groupId}/${entry.model.id}` === currentKey ? " ← 当前" : "";
          lines.push(`${entry.index}. ${entry.groupId}/${entry.model.id}${efforts ? ` [${efforts}]` : ""}${marker}`);
        }
        if (catalog.length === 0) lines.push("（无可用模型）");
        for (const failure of models.failures) {
          lines.push(`• ${failure.name}: 不可用（${failure.message}）`);
        }
        lines.push("");
        lines.push(`切换：${MODEL_COMMAND} <序号> [effort]（如 ${MODEL_COMMAND} 1 max）`);
        await this.sendReply(userId, contextToken, lines.join("\n"));
        return;
      }

      const tokens = args.split(/\s+/);
      const modelToken = tokens[0]!;
      const effortToken = tokens[1];

      // 序号优先，其次按 ID / 短名匹配。
      const numeric = /^\d+$/.test(modelToken);
      let match: { groupId: string; model: ModelCatalogModel } | undefined;
      if (numeric) {
        const idx = Number(modelToken) - 1;
        const entry = catalog[idx];
        if (!entry) {
          await this.sendReply(
            userId,
            contextToken,
            `⚠️ 无效的模型序号：${modelToken}。可用 1-${catalog.length}（${MODEL_COMMAND} list 查看列表）。`,
          );
          return;
        }
        match = { groupId: entry.groupId, model: entry.model };
      } else {
        match = this.findModel(models, modelToken);
        if (!match) {
          await this.sendReply(
            userId,
            contextToken,
            `⚠️ 未找到模型「${modelToken}」。可用 ${MODEL_COMMAND} list 查看列表。`,
          );
          return;
        }
      }

      let effort: string | undefined;
      if (effortToken) {
        const efforts = match.model.reasoning?.efforts ?? [];
        const resolved = efforts.find((candidate) => candidate.id === effortToken);
        if (!resolved) {
          await this.sendReply(
            userId,
            contextToken,
            `⚠️ 模型 ${match.model.id} 不支持 effort「${effortToken}」。可用：${efforts.map((candidate) => candidate.id).join("/")}`,
          );
          return;
        }
        effort = resolved.id;
      }

      const selected = await manager.selectModel(userId, {
        provider: match.groupId,
        model: match.model.id,
        ...(effort ? { reasoningEffort: effort } : {}),
      });
      await this.sendReply(
        userId,
        contextToken,
        `✅ 已切换模型：${selected.provider}/${selected.model}${selected.reasoningEffort ? `（effort: ${selected.reasoningEffort}）` : ""}`,
      );
    } catch (err) {
      await this.sendReply(userId, contextToken, `⚠️ 模型操作失败：${this.describeError(err)}`);
    }
  }

  private findModel(
    models: Awaited<ReturnType<DshSessionManager["listModels"]>>,
    token: string,
  ): { groupId: string; model: NonNullable<Awaited<ReturnType<DshSessionManager["listModels"]>>["groups"][number]["models"][number]> } | undefined {
    const lower = token.toLowerCase();
    for (const group of models.groups) {
      for (const model of group.models) {
        if (
          model.id.toLowerCase() === lower ||
          `${group.id}/${model.id}`.toLowerCase() === lower ||
          `${group.id}/${model.id}`.toLowerCase().endsWith(`/${lower}`)
        ) {
          return { groupId: group.id, model };
        }
      }
    }
    return undefined;
  }

  private helpText(): string {
    const lines: string[] = [
      "🤖 **weixin-dsh-bridge 命令**",
      "",
      `${WORK_COMMAND} — 列出/切换工作区（${WORK_COMMAND} 2）`,
      `${OPEN_COMMAND} — 列出/接管 dsh 会话（${OPEN_COMMAND} 2）`,
      `${NEW_COMMAND} — 新建会话`,
      `${STATUS_COMMAND} — 查看当前工作区/会话/模型`,
      `${CANCEL_COMMAND} — 中断当前任务（或取消待回答提问）`,
      `${SHOT_COMMAND} — 让 agent 截屏并回传图片`,
      `${SEND_COMMAND} <路径> — 发送本机文件到微信`,
      `${MODEL_COMMAND} — 当前模型；${MODEL_COMMAND} list 看列表；${MODEL_COMMAND} <序号> [effort] 切换`,
      `${RESET_COMMAND} — 重置绑定（下条消息新建会话）`,
      `${HELP_COMMAND} — 本帮助`,
      "",
      "其他消息都会转发给当前工作区的 dsh agent 执行。",
    ];
    return lines.join("\n");
  }

  /* ═══════════════════════════════════════════════════════════════
   * Question flow
   * ═══════════════════════════════════════════════════════════════ */

  private async handleQuestionAsked(
    userId: string,
    question: PendingQuestion,
    text: string,
  ): Promise<void> {
    const contextToken = this.contextTokenFor(userId);
    if (!contextToken) return;
    this.clearQuestionTimer(userId);
    await this.sendReply(userId, contextToken, text);

    const timeoutMs = this.config.dsh.questionTimeoutSec * 1000;
    const timer = setTimeout(() => {
      void this.expireQuestion(userId, contextToken);
    }, timeoutMs);
    timer.unref();
    this.questionTimers.set(userId, timer);
    this.log(`Question forwarded to ${userId} (rpcId ${question.rpcId})`);
  }

  private async expireQuestion(userId: string, contextToken: string): Promise<void> {
    this.questionTimers.delete(userId);
    const cancelled = await this.sessionManager!.cancelQuestion(userId);
    if (cancelled) {
      await this.sendReply(userId, contextToken, "⏰ 提问已超时并自动取消。重新发送消息即可继续。");
    }
  }

  private async handleQuestionAnswer(
    userId: string,
    contextToken: string,
    rawText: string,
  ): Promise<void> {
    this.log(`Question answer from ${userId}: ${rawText.slice(0, 80)}`);
    const result = await this.sessionManager!.answerQuestion(userId, rawText);
    if (result.ok) {
      this.clearQuestionTimer(userId);
      await this.sendReply(userId, contextToken, "✅ 已提交回答，agent 继续执行…");
    } else {
      await this.sendReply(userId, contextToken, `⚠️ ${result.error}`);
    }
  }

  private clearQuestionTimer(userId: string): void {
    const timer = this.questionTimers.get(userId);
    if (timer) {
      clearTimeout(timer);
      this.questionTimers.delete(userId);
    }
  }

  private clearQuestionForUser(userId: string): void {
    this.clearQuestionTimer(userId);
  }

  /* ═══════════════════════════════════════════════════════════════
   * dsh prompt + turn/reply pipeline
   * ═══════════════════════════════════════════════════════════════ */

  private async enqueueMessage(
    msg: WeixinMessage,
    userId: string,
    contextToken: string,
  ): Promise<void> {
    const parts = await weixinMessageToPrompt(
      msg,
      this.config.wechat.cdnBaseUrl,
      this.log,
      this.config.storage.inboxDir,
    );

    // Deliver any previously failed reply segments first (nothing is lost).
    await drainPendingText(this.pendingText, userId, (segment) =>
      this.sendTextSegment(userId, contextToken, segment),
    );

    this.beginAgentPrompt(userId, contextToken);
    try {
      await this.sessionManager!.prompt(userId, parts);
    } catch (err) {
      await this.handlePromptRejection(userId, contextToken, parts, err);
    }
  }

  /**
   * Recover from a rejected prompt instead of swallowing it silently.
   *
   * Image parts make the host reject the whole prompt when the bound model
   * does not accept image input (MODEL_DOES_NOT_SUPPORT_IMAGES). In that
   * case every image is persisted to the inbox and the prompt is retried as
   * text — the dsh agent can still view the file with its local vision
   * tools (e.g. the zhipu vision MCP). Anything else is reported back to
   * the WeChat user so no inbound message is ever dropped without a reply.
   */
  private async handlePromptRejection(
    userId: string,
    contextToken: string,
    parts: PromptContentPart[],
    err: unknown,
  ): Promise<void> {
    const message = err instanceof Error ? err.message : String(err);
    const imageRejected =
      (err instanceof DshError && err.code === "attachment-error") ||
      /does not support image|image input/i.test(message);

    if (imageRejected && this.config.storage.inboxDir) {
      const rebuilt = await persistImagePartsToNotices(parts, this.config.storage.inboxDir, this.log);
      if (rebuilt) {
        this.log(`Model rejects image input for ${userId}; persisting to inbox and re-prompting as text`);
        await this.sendReply(
          userId,
          contextToken,
          "ℹ️ 当前模型不支持直接接收图片：图片已保存到本地收件箱，agent 会用视觉工具（智谱）查看。",
        );
        try {
          await this.sessionManager!.prompt(userId, rebuilt);
          return;
        } catch (retryErr) {
          this.log(`Re-prompt after image persist failed for ${userId}: ${String(retryErr)}`);
          await this.sendReply(
            userId,
            contextToken,
            `⚠️ 图片已保存，但重投递失败：${retryErr instanceof Error ? retryErr.message : String(retryErr)}`,
          );
          return;
        }
      }
    }

    this.log(`Prompt rejected for ${userId}: ${message}`);
    await this.sendReply(userId, contextToken, `⚠️ 消息处理失败：${message}`);
  }

  private beginAgentPrompt(userId: string, contextToken: string): void {
    this.pendingText.supersede(userId, contextToken);
  }

  private async enqueueInjectedMessage(job: InjectedMessage): Promise<void> {
    if (!this.sessionManager || !this.config.storage.stateFile) {
      throw new Error("Bridge is not ready to process injected messages");
    }
    const target = await resolveUserTarget(
      this.config.storage.stateFile,
      job.target,
      job.contextToken,
    );
    const content: PromptContentPart[] = [{ type: "text", text: job.text }];
    this.log(`[inject] enqueue ${job.id} for ${target.userId}`);
    this.beginAgentPrompt(target.userId, target.contextToken);
    await this.sessionManager.prompt(target.userId, content);
  }

  private async handleTurnEnd(userId: string, reason: TurnEndReason): Promise<void> {
    this.clearShotWatcher(userId);
    const contextToken = this.contextTokenFor(userId);
    if (!contextToken) return;

    let message: string | null = null;
    switch (reason.kind) {
      case "completed":
        message = this.config.session.turnEndMessage ?? null;
        break;
      case "aborted":
        message = "🛑 任务已中断。";
        break;
      case "blocked":
        message = "⏸ 任务已阻塞。";
        break;
      case "error":
        message = `⚠️ 任务出错：${reason.error?.message ?? "未知错误"}`;
        break;
      case "max-tokens":
        message = "⚠️ 输出达到上限（max-tokens），任务提前结束。";
        break;
      default:
        message = null;
        break;
    }
    if (message) {
      await this.sendReply(userId, contextToken, message);
    }
    this.cancelTypingIndicator(userId, contextToken).catch(() => {});
  }

  /* ═══════════════════════════════════════════════════════════════
   * Reply delivery (split / pace / retry / typing)
   * ═══════════════════════════════════════════════════════════════ */

  private async sendReply(userId: string, contextToken: string, text: string): Promise<void> {
    return this.queueSendTask(userId, () =>
      this.deliverReply(userId, contextToken, text, undefined, () => true),
    );
  }

  private async sendAgentReply(userId: string, text: string): Promise<void> {
    const contextToken = this.contextTokenFor(userId);
    if (!contextToken) return;
    const generation = this.pendingText.generationForContext(userId, contextToken);
    await this.queueSendTask(userId, () =>
      this.deliverReply(userId, contextToken, text, generation, () => true),
    );
    await this.scanAndSendImagePaths(userId, contextToken, text);
  }

  private queueSendTask(userId: string, task: () => Promise<void>): Promise<void> {
    const previous = this.sendChains.get(userId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(task);
    this.sendChains.set(userId, current.catch(() => {}));
    return current;
  }

  private async deliverReply(
    userId: string,
    contextToken: string,
    text: string,
    generation?: number,
    isCurrent: () => boolean = () => true,
  ): Promise<void> {
    const segments = splitText(text, TEXT_CHUNK_LIMIT);
    const failedSegments: string[] = [];

    for (const segment of segments) {
      if (!isCurrent()) return;
      const sent = await this.sendTextSegment(userId, contextToken, segment, isCurrent);
      if (!isCurrent()) return;
      if (!sent) failedSegments.push(segment);
    }

    if (generation !== undefined) {
      this.pendingText.recordFailures(userId, generation, failedSegments);
    }
    if (failedSegments.length > 0) {
      this.log(`deliverReply: ${failedSegments.length}/${segments.length} segment(s) failed for ${userId}`);
    }
    this.cancelTypingIndicator(userId, contextToken).catch(() => {});
  }

  private async sendTextSegment(
    userId: string,
    contextToken: string,
    segment: string,
    isCurrent: () => boolean = () => true,
  ): Promise<boolean> {
    const segmentClientId = `wechat-acp-dsh-${crypto.randomUUID()}`;
    for (let attempt = 1; attempt <= SEGMENT_SEND_MAX_ATTEMPTS; attempt++) {
      if (!isCurrent()) return false;
      try {
        await this.paceConsecutiveSend(userId);
        if (!isCurrent()) return false;
        await sendTextMessage(
          userId,
          segment,
          {
            baseUrl: this.tokenData!.baseUrl,
            token: this.tokenData!.token,
            contextToken,
          },
          segmentClientId,
        );
        return true;
      } catch (err) {
        if (!isCurrent()) return false;
        this.log(`Text segment send failed for ${userId} (attempt ${attempt}): ${String(err)}`);
        if (attempt < SEGMENT_SEND_MAX_ATTEMPTS) {
          await new Promise((r) => setTimeout(r, SEGMENT_SEND_RETRY_BASE_MS * attempt));
        }
      }
    }
    return false;
  }

  private async sendImageReply(userId: string, image: AgentImage): Promise<void> {
    const contextToken = this.contextTokenFor(userId);
    if (!contextToken) return;
    return this.queueSendTask(userId, () =>
      this.deliverImage(userId, contextToken, image, () => true),
    );
  }

  private async deliverImage(
    userId: string,
    contextToken: string,
    image: AgentImage,
    isCurrent: () => boolean,
  ): Promise<void> {
    if (!isCurrent()) return;
    const buffer = Buffer.from(image.data, "base64");
    const clientId = `wechat-acp-dsh-${crypto.randomUUID()}`;
    const sendOpts = {
      baseUrl: this.tokenData!.baseUrl,
      token: this.tokenData!.token,
      contextToken,
      cdnBaseUrl: this.config.wechat.cdnBaseUrl,
    };
    let media: UploadedImageMedia | null = null;
    let lastError: unknown;

    for (let attempt = 1; attempt <= SEGMENT_SEND_MAX_ATTEMPTS; attempt++) {
      if (!isCurrent()) return;
      try {
        media ??= await uploadImageMedia(userId, buffer, sendOpts);
        if (!isCurrent()) return;
        await this.paceConsecutiveSend(userId);
        if (!isCurrent()) return;
        await sendImageItem(userId, media, sendOpts, clientId);
        this.cancelTypingIndicator(userId, contextToken).catch(() => {});
        return;
      } catch (err) {
        if (!isCurrent()) return;
        lastError = err;
        this.log(`Image send failed for ${userId} (attempt ${attempt}): ${String(err)}`);
        if (attempt < SEGMENT_SEND_MAX_ATTEMPTS) {
          await new Promise((r) => setTimeout(r, SEGMENT_SEND_RETRY_BASE_MS * attempt));
        }
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(`deliverImage: failed after ${SEGMENT_SEND_MAX_ATTEMPTS} attempts`);
  }

  /** /send path: upload a local file and send it as a WeChat file card. */
  private async deliverFileDirect(userId: string, contextToken: string, file: AgentFile): Promise<void> {
    const buffer = Buffer.from(file.data, "base64");
    const clientId = `wechat-acp-dsh-${crypto.randomUUID()}`;
    const sendOpts = {
      baseUrl: this.tokenData!.baseUrl,
      token: this.tokenData!.token,
      contextToken,
      cdnBaseUrl: this.config.wechat.cdnBaseUrl,
    };
    let media: UploadedFileMedia | null = null;
    let lastError: unknown;

    for (let attempt = 1; attempt <= SEGMENT_SEND_MAX_ATTEMPTS; attempt++) {
      try {
        media ??= await uploadFileMedia(userId, buffer, sendOpts);
        await this.paceConsecutiveSend(userId);
        await sendFileItem(userId, media, sanitizeSendName(file.name), sendOpts, clientId);
        return;
      } catch (err) {
        lastError = err;
        this.log(`File send failed for ${userId} (attempt ${attempt}): ${String(err)}`);
        if (attempt < SEGMENT_SEND_MAX_ATTEMPTS) {
          await new Promise((r) => setTimeout(r, SEGMENT_SEND_RETRY_BASE_MS * attempt));
        }
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(`deliverFileDirect: failed after ${SEGMENT_SEND_MAX_ATTEMPTS} attempts`);
  }

  /**
   * Scan an agent reply for absolute image paths and auto-send existing
   * files (config dsh.autoSendImagePaths). Deduplicates per user.
   */
  private async scanAndSendImagePaths(userId: string, _contextToken: string, text: string): Promise<void> {
    if (!this.config.dsh.autoSendImagePaths) return;
    const pattern = /(?:[A-Za-z]:[\\/]|\/)[^\s"'`<>|]+\.(?:png|jpe?g|webp|gif)/gi;
    const matches = text.match(pattern) ?? [];
    if (matches.length === 0) return;

    const sent = this.sentImagePaths.get(userId) ?? [];
    for (const rawPath of [...new Set(matches)].slice(0, SHOT_MAX_SENT)) {
      const filePath = rawPath.replace(/[),.;]+$/, "");
      if (sent.includes(filePath)) continue;
      try {
        const buffer = fs.readFileSync(filePath);
        await this.sendImageReply(userId, {
          data: buffer.toString("base64"),
          mediaType: this.mediaTypeFor(filePath),
        });
        sent.push(filePath);
        this.sentImagePaths.set(userId, sent.slice(-30));
        this.log(`Auto-sent image path from reply: ${filePath}`);
      } catch {
        // Not a readable local file — ignore silently.
      }
    }
  }

  /* ═══════════════════════════════════════════════════════════════
   * Typing indicator + helpers
   * ═══════════════════════════════════════════════════════════════ */

  private async sendTypingIndicator(userId: string, active: boolean): Promise<void> {
    return this.queueTypingTask(userId, async () => {
      try {
        const ticket = await this.getTypingTicket(userId);
        if (!ticket) return;
        await this.sendTypingStatus(userId, ticket, active ? TypingStatus.TYPING : TypingStatus.CANCEL);
      } catch {
        // Typing is best-effort
      }
    });
  }

  private async cancelTypingIndicator(userId: string, contextToken: string): Promise<void> {
    return this.queueTypingTask(userId, async () => {
      const ticket = await this.getTypingTicket(userId, contextToken);
      if (!ticket) return;
      await this.sendTypingStatus(userId, ticket, TypingStatus.CANCEL);
    });
  }

  private async sendTypingStatus(
    userId: string,
    ticket: string,
    status: (typeof TypingStatus)[keyof typeof TypingStatus],
  ): Promise<void> {
    await sendTyping({
      baseUrl: this.tokenData!.baseUrl,
      token: this.tokenData!.token,
      body: {
        ilink_user_id: userId,
        typing_ticket: ticket,
        status,
      },
    });
  }

  private queueTypingTask(userId: string, task: () => Promise<void>): Promise<void> {
    const previous = this.typingChains.get(userId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(task);
    const stored = current.catch(() => {});
    this.typingChains.set(userId, stored);
    void stored.finally(() => {
      if (this.typingChains.get(userId) === stored) {
        this.typingChains.delete(userId);
      }
    });
    return current;
  }

  private async getTypingTicket(userId: string, contextToken?: string): Promise<string | null> {
    const cached = this.typingTickets.get(userId);
    if (cached && cached.expiresAt > Date.now()) return cached.ticket;

    try {
      const token = contextToken ?? this.contextTokenFor(userId);
      if (!token) return null;
      const resp = await getConfig({
        baseUrl: this.tokenData!.baseUrl,
        token: this.tokenData!.token,
        ilinkUserId: userId,
        contextToken: token,
      });
      if (resp.typing_ticket) {
        this.typingTickets.set(userId, {
          ticket: resp.typing_ticket,
          expiresAt: Date.now() + 24 * 60 * 60_000,
        });
        return resp.typing_ticket;
      }
    } catch {
      // Not critical
    }
    return null;
  }

  private async paceConsecutiveSend(userId: string): Promise<void> {
    const last = this.lastSendAt.get(userId);
    const now = Date.now();
    if (last !== undefined) {
      const wait = REPLY_SEND_SPACING_MS - (now - last);
      if (wait > 0) {
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
    this.lastSendAt.set(userId, Date.now());
  }

  /* ═══════════════════════════════════════════════════════════════
   * Small helpers
   * ═══════════════════════════════════════════════════════════════ */

  private contextTokenFor(userId: string): string | undefined {
    return this.lastContextTokens.get(userId);
  }

  private lastContextTokens = new Map<string, string>();

  private rememberActiveUser(userId: string, contextToken: string): void {
    this.lastContextTokens.set(userId, contextToken);
    if (!this.config.storage.stateFile) return;
    const update = this.enqueueStateUpdate(() =>
      updateLastActiveUser(this.config.storage.stateFile!, userId, contextToken),
    );
    update.catch((err) => {
      this.log(`Failed to persist last active user: ${String(err)}`);
    });
  }

  private enqueueStateUpdate(update: () => Promise<void>): Promise<void> {
    const pending = this.stateUpdate.catch(() => {}).then(update);
    this.stateUpdate = pending;
    return pending;
  }

  private currentWorkspaceFor(userId: string) {
    const binding = this.sessionManager!.bindingFor(userId);
    const workspaceId = binding?.workspaceId ?? this.sessionMap!.defaultWorkspaceId;
    if (!workspaceId) return undefined;
    return this.sessionManager!.workspaceFromCache(workspaceId);
  }

  private isImageName(name: string): boolean {
    const ext = name.split(".").pop()?.toLowerCase() ?? "";
    return IMAGE_EXTENSIONS.has(ext);
  }

  private mediaTypeFor(filePath: string): string {
    const ext = (filePath.split(".").pop() ?? "").toLowerCase();
    switch (ext) {
      case "png": return "image/png";
      case "webp": return "image/webp";
      case "gif": return "image/gif";
      default: return "image/jpeg";
    }
  }

  private previewMessage(msg: WeixinMessage): string {
    const items = msg.item_list ?? [];
    for (const item of items) {
      if (item.type === 1 && item.text_item?.text) {
        const text = item.text_item.text;
        return text.length > 50 ? text.substring(0, 50) + "..." : text;
      }
      if (item.type === 2) return "[image]";
      if (item.type === 3) return item.voice_item?.text ? `[voice] ${item.voice_item.text.substring(0, 30)}` : "[voice]";
      if (item.type === 4) return `[file] ${item.file_item?.file_name ?? ""}`;
      if (item.type === 5) return "[video]";
    }
    return "[empty]";
  }

  private describeError(err: unknown): string {
    if (err instanceof DshError) return err.message;
    if (err instanceof Error) return err.message;
    if (typeof err === "object" && err !== null && "message" in err && typeof (err as { message: unknown }).message === "string") {
      return (err as { message: string }).message;
    }
    return String(err);
  }
}

function sanitizeSendName(name: string): string {
  const tail = name.split(/[\\/]/).pop() ?? "file";
  const cleaned = tail.replace(/[\x00-\x1f<>:"/\\|?*]/g, "_");
  return cleaned.length > 0 ? cleaned : "file";
}

/** Max length of a session title shown in WeChat lists. */
const SESSION_TITLE_MAX = 50;

/** One model in the numbered /model catalog. */
interface ModelCatalogEntry {
  index: number;
  groupId: string;
  model: ModelCatalogModel;
}

/** Flatten provider groups into a global 1..N model list for /model <序号>. */
function flattenModelCatalog(models: SessionModelsValue): ModelCatalogEntry[] {
  const entries: ModelCatalogEntry[] = [];
  let serial = 1;
  for (const group of models.groups) {
    for (const model of group.models) {
      entries.push({ index: serial++, groupId: group.id, model });
    }
  }
  return entries;
}

/**
 * Human-readable label for a dsh session: its projected title (the name
 * dsh web shows in the session list) when available. Fallbacks avoid
 * exposing raw paths: the working-directory leaf name, then a generic
 * label.
 */
function sessionDisplayTitle(session: SessionSummary): string {
  const raw = session.projections?.values?.["title"];
  if (typeof raw === "string") {
    const title = raw.trim();
    if (title) {
      return title.length > SESSION_TITLE_MAX ? `${title.slice(0, SESSION_TITLE_MAX)}…` : title;
    }
  }
  if (session.cwd) {
    const leaf = session.cwd.split(/[\\/]/).filter(Boolean).pop();
    if (leaf) return `未命名（${leaf}）`;
  }
  return "未命名会话";
}

interface SessionGroup {
  /** Group header line, e.g. "▸ 微信操控桥（工作区1）". */
  header: string;
  sessions: Array<{ session: SessionSummary; index: number }>;
}

/**
 * Group sessions by their workspace (matched through cwd, longest path
 * prefix wins), preserving the workspace list order — the same order and
 * numbering as /work — so WeChat users can correlate the two lists.
 * Sessions that match no known workspace land in a trailing "其他" group.
 */
function groupSessionsByWorkspace(
  sessions: SessionSummary[],
  workspaces: WorkspaceView[],
): SessionGroup[] {
  const normPath = (p: string): string =>
    p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const byPath = workspaces
    .map((workspace) => ({ workspace, path: normPath(workspace.path) }))
    .sort((left, right) => right.path.length - left.path.length);

  const matchWorkspace = (cwd: string | undefined): number => {
    if (!cwd) return -1;
    const cwdNorm = normPath(cwd);
    for (let i = 0; i < byPath.length; i++) {
      const { workspace, path } = byPath[i]!;
      if (cwdNorm === path || cwdNorm.startsWith(`${path}/`)) {
        return workspaces.indexOf(workspace);
      }
    }
    return -1;
  };

  const buckets = new Map<number, Array<{ session: SessionSummary; index: number }>>();
  sessions.forEach((session, index) => {
    const wsIndex = matchWorkspace(session.cwd);
    const key = wsIndex >= 0 ? wsIndex : -1;
    const list = buckets.get(key) ?? [];
    list.push({ session, index });
    buckets.set(key, list);
  });

  const groups: SessionGroup[] = [];
  workspaces.forEach((workspace, wsIndex) => {
    const list = buckets.get(wsIndex);
    if (list && list.length > 0) {
      groups.push({ header: `▸ ${workspace.title}（工作区${wsIndex + 1}）`, sessions: list });
    }
  });
  const others = buckets.get(-1);
  if (others && others.length > 0) {
    groups.push({ header: "▸ 其他", sessions: others });
  }
  return groups;
}
