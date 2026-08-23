/**
 * DshSessionManager — the dsh-side counterpart of wechat-acp's
 * SessionManager. Binds one WeChat user to one dsh session (via
 * {@link DshSessionMap}), dispatches prompts, cancels/resets turns, and
 * routes dsh event-stream frames back to WeChat through the bridge
 * callbacks. Event delivery deduplicates on per-session seq watermarks
 * and re-baselines from session.history after reconnects.
 */

import type { DshClient } from "./client.js";
import type { DshEventStream } from "./events.js";
import type { DshSessionMap, BoundSession } from "./session-map.js";
import { formatQuestions, parseAnswerText } from "./answer.js";
import type {
  AskUserQuestionItem,
  ContentBlock,
  ImageAttachmentRef,
  ModelSelection,
  PromptContentPart,
  ServerRequest,
  SessionEvent,
  SessionSummary,
  TurnEndReason,
  WorkspaceView,
} from "./types.js";

export interface PendingQuestion {
  rpcId: string;
  sessionId: string;
  userId: string;
  questions: AskUserQuestionItem[];
  askedAt: number;
}

export interface PromptOutcome {
  sessionId: string;
  created: boolean;
}

export interface ResetResult {
  hadSession: boolean;
  cancelledTurn: boolean;
}

export interface CancelResult {
  cancelledTurn: boolean;
}

export interface DshSessionManagerOptions {
  client: DshClient;
  eventStream: DshEventStream;
  sessionMap: DshSessionMap;
  /** Workspace used for sessions of users with no explicit binding. */
  defaultWorkspaceId?: string;
  /** cwd fallback for session.create when no workspace applies. */
  defaultCwd?: string;
  agentPreset?: string;
  /** Forward assistant reasoning blocks to WeChat (prefixed with 💭). */
  showThoughts?: boolean;
  /** Forward images produced inside tool results (e.g. screenshots). */
  showToolImages?: boolean;
  /** Seconds a forwarded question waits for a WeChat reply. */
  questionTimeoutSec?: number;
  log: (msg: string) => void;
  onReply: (userId: string, text: string) => void;
  onReplyImage: (userId: string, data: string, mediaType: string) => void;
  onTurnEnd: (userId: string, reason: TurnEndReason) => void;
  onQuestion: (userId: string, question: PendingQuestion, text: string) => void;
  onQuestionResolved: (userId: string, rpcId: string, outcome: "answered" | "cancelled") => void;
  /** Agent activity flip — drives the WeChat typing indicator. */
  onActivity?: (userId: string, active: boolean) => void;
}

interface CollectedMessage {
  text: string;
  images: ImageAttachmentRef[];
}

export class DshSessionManager {
  private readonly client: DshClient;
  private readonly eventStream: DshEventStream;
  private readonly sessionMap: DshSessionMap;
  private readonly log: (msg: string) => void;
  private readonly onReply: DshSessionManagerOptions["onReply"];
  private readonly onReplyImage: DshSessionManagerOptions["onReplyImage"];
  private readonly onTurnEnd: DshSessionManagerOptions["onTurnEnd"];
  private readonly onQuestion: DshSessionManagerOptions["onQuestion"];
  private readonly onQuestionResolved: DshSessionManagerOptions["onQuestionResolved"];
  private readonly onActivity: DshSessionManagerOptions["onActivity"];
  private readonly showThoughts: boolean;
  private readonly showToolImages: boolean;
  private readonly questionTimeoutSec: number;
  private readonly defaultWorkspaceId?: string;
  private readonly defaultCwd?: string;
  private readonly agentPreset?: string;

  /** sessionId → WeChat userId (reverse of the persisted mapping). */
  private sessionToUser = new Map<string, string>();
  /** Per-session seq watermark for event dedupe. */
  private lastSeq = new Map<string, number>();
  /** Pending forwarded questions by rpcId. */
  private pendingQuestions = new Map<string, PendingQuestion>();
  /** userId → pending question rpcId. */
  private pendingByUser = new Map<string, string>();
  private workspaceCache: WorkspaceView[] = [];
  private started = false;

  constructor(options: DshSessionManagerOptions) {
    this.client = options.client;
    this.eventStream = options.eventStream;
    this.sessionMap = options.sessionMap;
    this.log = options.log;
    this.onReply = options.onReply;
    this.onReplyImage = options.onReplyImage;
    this.onTurnEnd = options.onTurnEnd;
    this.onQuestion = options.onQuestion;
    this.onQuestionResolved = options.onQuestionResolved;
    this.onActivity = options.onActivity;
    this.showThoughts = options.showThoughts ?? false;
    this.showToolImages = options.showToolImages ?? true;
    this.questionTimeoutSec = options.questionTimeoutSec ?? 60;
    this.defaultWorkspaceId = options.defaultWorkspaceId;
    this.defaultCwd = options.defaultCwd;
    this.agentPreset = options.agentPreset;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.rebuildReverseMap();
    // Seed seq watermarks for restored bindings so the first reconnect's
    // history catch-up doesn't replay messages delivered before the bridge
    // (re)started — only events produced while the bridge was down arrive.
    await this.seedWatermarks([...new Set(this.sessionToUser.keys())]);
    this.eventStream.setHandlers({
      onFrame: this.handleFrame,
      onReconnect: () => {
        void this.catchUpAll();
      },
    });
    this.client.workspaceList().then(
      (value) => {
        this.workspaceCache = value.items;
      },
      (err) => this.log(`Failed to load workspace list: ${String(err)}`),
    );
  }

  private async seedWatermarks(sessionIds: string[]): Promise<void> {
    await Promise.allSettled(
      sessionIds.map(async (sessionId) => {
        try {
          const tail = await this.client.sessionHistory({ sessionId, maxMessages: 1 });
          const maxSeq = tail.events.reduce((max, entry) => Math.max(max, entry.event.seq), 0);
          if (maxSeq > 0) this.lastSeq.set(sessionId, maxSeq);
        } catch (err) {
          this.log(`Failed to seed watermark for ${sessionId}: ${String(err)}`);
        }
      }),
    );
  }

  stop(): void {
    this.started = false;
  }

  /* ── session binding ────────────────────────────────────────────── */

  private rebuildReverseMap(): void {
    this.sessionToUser.clear();
    for (const { userId, binding } of this.sessionMap.list()) {
      if (binding.sessionId) this.sessionToUser.set(binding.sessionId, userId);
    }
  }

  private async rebindUser(
    userId: string,
    binding: { sessionId?: string; workspaceId?: string },
  ): Promise<void> {
    const previous = this.sessionMap.get(userId);
    if (previous?.sessionId && previous.sessionId !== binding.sessionId) {
      this.sessionToUser.delete(previous.sessionId);
    }
    await this.sessionMap.bind(userId, binding);
    if (binding.sessionId) this.sessionToUser.set(binding.sessionId, userId);
  }

  /** Binding status for one WeChat user. */
  bindingFor(userId: string): BoundSession | undefined {
    return this.sessionMap.get(userId);
  }

  /**
   * Ensure the user has a bound dsh session, creating one from the bound
   * workspace / default workspace / cwd fallback when needed.
   */
  async ensureSession(userId: string): Promise<PromptOutcome> {
    const binding = this.sessionMap.get(userId);
    if (binding?.sessionId) {
      return { sessionId: binding.sessionId, created: false };
    }

    const workspaceId = binding?.workspaceId ?? this.defaultWorkspaceId;
    const created = await this.client.sessionCreate({
      ...(workspaceId ? { workspaceId } : this.defaultCwd ? { cwd: this.defaultCwd } : {}),
      ...(this.agentPreset ? { agentPreset: this.agentPreset } : {}),
    });
    await this.rebindUser(userId, { sessionId: created.sessionId, workspaceId });
    this.log(`Created dsh session ${created.sessionId} for ${userId} (workspace: ${workspaceId ?? this.defaultCwd ?? "default"})`);
    return { sessionId: created.sessionId, created: true };
  }

  /**
   * Adopt an existing dsh session (from session.list) as this user's
   * binding. Steals the session from its previous owner if any, and seeds
   * the seq watermark so a later reconnect doesn't replay its old history.
   */
  async takeOverSession(userId: string, sessionId: string): Promise<void> {
    const list = await this.client.sessionList();
    const exists = list.items.some((item) => item.sessionId === sessionId);
    if (!exists) {
      throw new Error(`dsh 中不存在会话 ${sessionId}`);
    }
    const previousOwner = this.sessionToUser.get(sessionId);
    if (previousOwner && previousOwner !== userId) {
      await this.sessionMap.unbind(previousOwner);
      this.log(`Session ${sessionId} taken over from ${previousOwner} by ${userId}`);
    }
    await this.rebindUser(userId, { sessionId });
    try {
      const tail = await this.client.sessionHistory({ sessionId, maxMessages: 1 });
      const maxSeq = tail.events.reduce((max, entry) => Math.max(max, entry.event.seq), 0);
      if (maxSeq > 0) this.lastSeq.set(sessionId, maxSeq);
    } catch (err) {
      this.log(`Failed to seed watermark for ${sessionId}: ${String(err)}`);
    }
  }

  /** Switch the user to another workspace; the next prompt creates a fresh session there. */
  async setWorkspace(userId: string, workspaceId: string): Promise<void> {
    const workspaces = await this.listWorkspaces();
    const workspace = workspaces.find((candidate) => candidate.workspaceId === workspaceId);
    if (!workspace) {
      throw new Error(`dsh 中不存在工作区 ${workspaceId}`);
    }
    const binding = this.sessionMap.get(userId);
    if (binding?.sessionId) {
      try {
        await this.client.sessionCancel(binding.sessionId);
      } catch {
        // Best effort — the old session may already be idle.
      }
    }
    await this.rebindUser(userId, { workspaceId });
  }

  async resetSession(userId: string): Promise<ResetResult> {
    const binding = this.sessionMap.get(userId);
    if (!binding?.sessionId) {
      return { hadSession: false, cancelledTurn: false };
    }
    let cancelledTurn = true;
    try {
      await this.client.sessionCancel(binding.sessionId);
    } catch {
      cancelledTurn = false;
    }
    await this.sessionMap.unbind(userId);
    this.sessionToUser.delete(binding.sessionId);
    this.clearPendingForUser(userId);
    return { hadSession: true, cancelledTurn };
  }

  async cancelTurn(userId: string): Promise<CancelResult> {
    const binding = this.sessionMap.get(userId);
    if (!binding?.sessionId) {
      return { cancelledTurn: false };
    }
    try {
      await this.client.sessionCancel(binding.sessionId);
      return { cancelledTurn: true };
    } catch (err) {
      this.log(`session.cancel failed for ${userId}: ${String(err)}`);
      return { cancelledTurn: false };
    }
  }

  /* ── prompts ────────────────────────────────────────────────────── */

  async prompt(userId: string, content: PromptContentPart[]): Promise<PromptOutcome> {
    const outcome = await this.ensureSession(userId);
    try {
      await this.client.sessionPrompt({
        sessionId: outcome.sessionId,
        mode: "queue",
        content,
      });
    } catch (err) {
      // The bound session may have been deleted out from under us (e.g. the
      // user cleared it in dsh web). Rebind a fresh session and retry once.
      const message = err instanceof Error ? err.message : String(err);
      if (/session-not-found|not found|not-found/i.test(message)) {
        this.log(`Bound session ${outcome.sessionId} vanished, creating a fresh one for ${userId}`);
        await this.sessionMap.unbind(userId);
        this.sessionToUser.delete(outcome.sessionId);
        const retry = await this.ensureSession(userId);
        await this.client.sessionPrompt({ sessionId: retry.sessionId, mode: "queue", content });
        return retry;
      }
      throw err;
    }
    this.onActivity?.(userId, true);
    return outcome;
  }

  /* ── models ─────────────────────────────────────────────────────── */

  async listModels(userId: string) {
    const { sessionId } = await this.ensureSession(userId);
    return this.client.sessionModels(sessionId);
  }

  async selectModel(userId: string, selection: { provider: string; model: string; reasoningEffort?: string }): Promise<ModelSelection> {
    const { sessionId } = await this.ensureSession(userId);
    const result = await this.client.sessionSelectModel({ sessionId, ...selection });
    return result.selected;
  }

  /* ── listings ───────────────────────────────────────────────────── */

  async listWorkspaces(): Promise<WorkspaceView[]> {
    const value = await this.client.workspaceList();
    this.workspaceCache = value.items;
    return value.items;
  }

  workspaceFromCache(workspaceId: string): WorkspaceView | undefined {
    return this.workspaceCache.find((candidate) => candidate.workspaceId === workspaceId);
  }

  async listSessions(): Promise<SessionSummary[]> {
    const value = await this.client.sessionList();
    return value.items;
  }

  /* ── questions ──────────────────────────────────────────────────── */

  pendingForUser(userId: string): PendingQuestion | undefined {
    const rpcId = this.pendingByUser.get(userId);
    return rpcId ? this.pendingQuestions.get(rpcId) : undefined;
  }

  /**
   * Parse and submit a WeChat reply as the answer to the user's pending
   * question. Returns the parse error message on invalid input so the
   * bridge can re-ask without clearing the pending question.
   */
  async answerQuestion(userId: string, rawText: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const pending = this.pendingForUser(userId);
    if (!pending) {
      return { ok: false, error: "当前没有待回答的提问。" };
    }

    const parsed = parseAnswerText(rawText, pending.questions);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }

    const receipt = await this.client.answerQuestion(
      pending.sessionId,
      pending.rpcId,
      { answers: parsed.answers },
    );
    if (!receipt.accepted) {
      this.log(`Question answer rejected for ${userId}: ${receipt.reason ?? "unknown"}`);
      this.clearPending(pending.rpcId);
      return {
        ok: false,
        error:
          receipt.reason === "not-pending"
            ? "该提问已失效（可能已被其他端回答或取消）。"
            : "dsh 拒绝了该回答，请检查格式后重试。",
      };
    }

    this.clearPending(pending.rpcId);
    this.onQuestionResolved(userId, pending.rpcId, "answered");
    return { ok: true };
  }

  /** Cancel the user's pending question on the dsh side (ASK_CANCELLED). */
  async cancelQuestion(userId: string): Promise<boolean> {
    const pending = this.pendingForUser(userId);
    if (!pending) return false;
    const rpcId = pending.rpcId;
    this.clearPending(rpcId);
    try {
      await this.client.cancelQuestion(rpcId);
    } catch (err) {
      this.log(`Question cancel failed for ${userId}: ${String(err)}`);
    }
    this.onQuestionResolved(userId, rpcId, "cancelled");
    return true;
  }

  private clearPending(rpcId: string): void {
    const pending = this.pendingQuestions.get(rpcId);
    if (pending && this.pendingByUser.get(pending.userId) === rpcId) {
      this.pendingByUser.delete(pending.userId);
    }
    this.pendingQuestions.delete(rpcId);
  }

  private clearPendingForUser(userId: string): void {
    const rpcId = this.pendingByUser.get(userId);
    if (rpcId) this.clearPending(rpcId);
  }

  /* ── event stream handling ──────────────────────────────────────── */

  handleFrame = (frame: unknown, envelope: ServerRequest): void => {
    const payload = frame as {
      type?: string;
      sessionId?: string;
      event?: SessionEvent;
      questions?: AskUserQuestionItem[];
      questionRpcId?: string;
      outcome?: "answered" | "cancelled";
      lastSeq?: number;
    };

    switch (payload.type) {
      case "session/event": {
        if (!payload.sessionId || !payload.event) return;
        this.routeSessionEvent(payload.sessionId, payload.event);
        return;
      }
      case "session/subscribed": {
        if (!payload.sessionId) return;
        const current = this.lastSeq.get(payload.sessionId) ?? 0;
        if (payload.lastSeq !== undefined && payload.lastSeq > current) {
          this.lastSeq.set(payload.sessionId, payload.lastSeq);
        }
        return;
      }
      case "question/requested": {
        if (!payload.sessionId || !payload.questions) return;
        this.onQuestionRequested(payload.sessionId, envelope.rpcId, payload.questions);
        return;
      }
      case "question/resolved": {
        if (payload.questionRpcId) this.clearPending(payload.questionRpcId);
        const userId = payload.sessionId ? this.sessionToUser.get(payload.sessionId) : undefined;
        if (userId && payload.questionRpcId) {
          this.onQuestionResolved(userId, payload.questionRpcId, payload.outcome ?? "answered");
        }
        return;
      }
      default:
        return;
    }
  };

  private onQuestionRequested(sessionId: string, rpcId: string, questions: AskUserQuestionItem[]): void {
    const userId = this.sessionToUser.get(sessionId);
    if (!userId) {
      this.log(`question/requested for unbound session ${sessionId}, ignoring`);
      return;
    }
    if (this.pendingQuestions.has(rpcId)) {
      // Replayed frame after reconnect — the question is already forwarded.
      return;
    }
    const pending: PendingQuestion = { rpcId, sessionId, userId, questions, askedAt: Date.now() };
    this.pendingQuestions.set(rpcId, pending);
    this.pendingByUser.set(userId, rpcId);
    this.onQuestion(userId, pending, formatQuestions(questions, this.questionTimeoutSec));
  }

  private routeSessionEvent(sessionId: string, event: SessionEvent): void {
    const userId = this.sessionToUser.get(sessionId);
    if (!userId) return;

    const watermark = this.lastSeq.get(sessionId) ?? 0;
    if (event.seq <= watermark) return;
    this.lastSeq.set(sessionId, event.seq);

    switch (event.type) {
      case "assistant/message": {
        const data = event.data as { message?: { content?: ContentBlock[] } };
        if (!data.message?.content) return;
        this.deliverAssistant(sessionId, userId, data.message.content);
        return;
      }
      case "tool/result": {
        const data = event.data as { message?: { content?: Array<{ type: string; content?: ContentBlock[] }> } };
        if (!this.showToolImages) return;
        const toolResult = data.message?.content?.find((block) => block.type === "tool-result");
        const images = collectImages(toolResult?.content ?? []);
        for (const image of images) {
          void this.fetchAndSendImage(sessionId, userId, image);
        }
        return;
      }
      case "turn/end": {
        const data = event.data as { reason?: TurnEndReason };
        if (data.reason) {
          this.onTurnEnd(userId, data.reason);
          this.onActivity?.(userId, false);
        }
        return;
      }
      default:
        return;
    }
  }

  private deliverAssistant(sessionId: string, userId: string, content: ContentBlock[]): void {
    const collected = collectMessage(content, this.showThoughts);
    if (collected.text) {
      this.onReply(userId, collected.text);
    }
    for (const image of collected.images) {
      void this.fetchAndSendImage(sessionId, userId, image);
    }
  }

  private async fetchAndSendImage(sessionId: string, userId: string, image: ImageAttachmentRef): Promise<void> {
    try {
      const attached = await this.client.sessionAttachment(sessionId, image.attachmentId);
      this.onReplyImage(userId, attached.data, attached.attachment.mediaType);
    } catch (err) {
      this.log(`Failed to fetch image ${image.attachmentId} for ${userId}: ${String(err)}`);
    }
  }

  /** History-based catch-up for one session (reconnect fallback). */
  async catchUpSession(sessionId: string): Promise<void> {
    const userId = this.sessionToUser.get(sessionId);
    if (!userId) return;
    let value: { events?: Array<{ event: SessionEvent }> };
    try {
      value = await this.client.sessionHistory({ sessionId, maxMessages: 50 });
    } catch (err) {
      this.log(`History catch-up failed for ${sessionId}: ${String(err)}`);
      return;
    }

    const watermark = this.lastSeq.get(sessionId) ?? 0;
    const events = (value.events ?? [])
      .map((entry) => entry.event)
      .filter((event) => event.seq > watermark)
      .sort((left, right) => left.seq - right.seq);
    for (const event of events) {
      this.routeSessionEvent(sessionId, event);
    }
  }

  /** Catch up every bound session (called after each mux reconnect). */
  async catchUpAll(): Promise<void> {
    const sessionIds = [...new Set(this.sessionToUser.keys())];
    await Promise.allSettled(sessionIds.map((sessionId) => this.catchUpSession(sessionId)));
  }
}

/** Collect visible text (and optional reasoning) from content blocks. */
function collectMessage(content: ContentBlock[], includeThoughts: boolean): CollectedMessage {
  const textParts: string[] = [];
  const images: ImageAttachmentRef[] = [];
  for (const block of content) {
    if (block.type === "text" && block.text) {
      textParts.push(block.text);
    } else if (block.type === "reasoning" && includeThoughts && block.text) {
      textParts.push(`💭 ${block.text}`);
    } else if (block.type === "image" && block.attachment) {
      images.push(block.attachment);
    }
  }
  return { text: textParts.join("\n").trim(), images };
}

function collectImages(content: ContentBlock[]): ImageAttachmentRef[] {
  const images: ImageAttachmentRef[] = [];
  for (const block of content) {
    if (block.type === "image" && block.attachment) {
      images.push(block.attachment);
    }
  }
  return images;
}
