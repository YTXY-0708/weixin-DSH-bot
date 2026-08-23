/**
 * dsh HTTP API client — unary RPC over POST /api/<method> plus the
 * /api/respond carrier for answering server-request frames.
 *
 * Loopback-only by design: the bridge and dsh web run on the same machine,
 * and the dsh API skips authentication on 127.0.0.1.
 */

import crypto from "node:crypto";
import type {
  AskUserQuestionAnswer,
  ClientRequest,
  ClientResponse,
  PromptContentPart,
  RpcResult,
  ServerResponse,
  SessionAttachmentValue,
  SessionCancelValue,
  SessionCreateValue,
  SessionHistoryValue,
  SessionListValue,
  SessionModelsValue,
  SessionPromptValue,
  SessionSearchValue,
  SessionSelectModelValue,
  WorkspaceCreateValue,
  WorkspaceListValue,
} from "./types.js";

export interface DshClientOptions {
  baseUrl: string;
  timeoutMs?: number;
}

export class DshError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "DshError";
  }
}

export class DshClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(options: DshClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  private mintRpcId(): string {
    return crypto.randomUUID();
  }

  /**
   * POST /api/<method> with a client-request envelope. Resolves the parsed
   * `result.value`, or throws {@link DshError} when the call fails or the
   * host reports an error result.
   */
  async call<T>(method: string, payload: unknown): Promise<T> {
    const request: ClientRequest = {
      type: "client-request",
      rpcId: this.mintRpcId(),
      method,
      payload,
    };

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/api/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new DshError(
        `dsh call ${method} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const text = await response.text();
    if (!response.ok) {
      throw new DshError(`dsh call ${method} failed: HTTP ${response.status} ${text.slice(0, 200)}`);
    }

    let envelope: ServerResponse<unknown>;
    try {
      envelope = JSON.parse(text) as ServerResponse<unknown>;
    } catch {
      throw new DshError(`dsh call ${method} returned non-JSON response`);
    }
    if (envelope.type !== "server-response" || envelope.rpcId !== request.rpcId) {
      throw new DshError(`dsh call ${method}: malformed response envelope`);
    }
    return this.unwrap(method, envelope.result) as T;
  }

  private unwrap<T>(method: string, result: RpcResult<unknown>): T {
    if (result.ok) return result.value as T;
    throw new DshError(
      `dsh call ${method} rejected: ${result.error?.message ?? "unknown error"}`,
      result.error?.code,
    );
  }

  /**
   * POST /api/respond with a client-response answering a server-request
   * (e.g. question/requested). Returns the carrier receipt (accepted or not).
   */
  async respond(rpcId: string, value: unknown): Promise<{ accepted: boolean; reason?: string }> {
    const response: ClientResponse = {
      type: "client-response",
      rpcId,
      result: { ok: true, value },
    };

    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/api/respond`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(response),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new DshError(
        `dsh respond failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const text = await res.text();
    if (!res.ok) {
      throw new DshError(`dsh respond failed: HTTP ${res.status} ${text.slice(0, 200)}`);
    }
    try {
      return JSON.parse(text) as { accepted: boolean; reason?: string };
    } catch {
      return { accepted: false, reason: "bad-response" };
    }
  }

  /* ── workspace domain ───────────────────────────────────────────── */

  async workspaceList(): Promise<WorkspaceListValue> {
    return this.call<WorkspaceListValue>("workspace.list", {});
  }

  async workspaceCreate(path: string): Promise<WorkspaceCreateValue> {
    return this.call<WorkspaceCreateValue>("workspace.create", { path });
  }

  /* ── session domain ─────────────────────────────────────────────── */

  async sessionCreate(params: {
    workspaceId?: string;
    cwd?: string;
    sessionId?: string;
    agentPreset?: string;
  }): Promise<SessionCreateValue> {
    const payload: Record<string, unknown> = {};
    if (params.workspaceId) payload.workspaceId = params.workspaceId;
    if (params.cwd) payload.cwd = params.cwd;
    if (params.sessionId) payload.sessionId = params.sessionId;
    if (params.agentPreset) payload.agentPreset = params.agentPreset;
    return this.call<SessionCreateValue>("session.create", payload);
  }

  async sessionPrompt(params: {
    sessionId: string;
    mode: "queue" | "steer";
    content: PromptContentPart[];
    clientTimeZone?: string;
  }): Promise<SessionPromptValue> {
    return this.call<SessionPromptValue>("session.prompt", params);
  }

  async sessionHistory(params: {
    sessionId: string;
    beforeSeq?: number;
    maxMessages?: number;
  }): Promise<SessionHistoryValue> {
    return this.call<SessionHistoryValue>("session.history", params);
  }

  async sessionCancel(sessionId: string): Promise<SessionCancelValue> {
    return this.call<SessionCancelValue>("session.cancel", { sessionId });
  }

  async sessionList(): Promise<SessionListValue> {
    return this.call<SessionListValue>("session.list", {});
  }

  async sessionSearch(query: string): Promise<SessionSearchValue> {
    return this.call<SessionSearchValue>("session.search", { query });
  }

  async sessionModels(sessionId: string): Promise<SessionModelsValue> {
    return this.call<SessionModelsValue>("session.models", { sessionId });
  }

  async sessionSelectModel(params: {
    sessionId: string;
    provider: string;
    model: string;
    reasoningEffort?: string;
  }): Promise<SessionSelectModelValue> {
    return this.call<SessionSelectModelValue>("session.selectModel", params);
  }

  async sessionAttachment(sessionId: string, attachmentId: string): Promise<SessionAttachmentValue> {
    return this.call<SessionAttachmentValue>("session.attachment", { sessionId, attachmentId });
  }

  /* ── question answering ─────────────────────────────────────────── */

  async answerQuestion(
    sessionId: string,
    rpcId: string,
    answer: AskUserQuestionAnswer,
  ): Promise<{ accepted: boolean; reason?: string }> {
    return this.respond(rpcId, { sessionId, answer });
  }

  /**
   * Cancel a pending question. The host-side contract treats an error result
   * with code `cancelled` as the cancellation path: it resolves the pending
   * question as cancelled and rejects the agent's ask with ASK_CANCELLED.
   */
  async cancelQuestion(rpcId: string): Promise<{ accepted: boolean; reason?: string }> {
    const response: ClientResponse = {
      type: "client-response",
      rpcId,
      result: {
        ok: false,
        error: { code: "cancelled", message: "question cancelled by WeChat bridge" },
      },
    };

    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/api/respond`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(response),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new DshError(
        `dsh respond failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const text = await res.text();
    if (!res.ok) {
      throw new DshError(`dsh respond failed: HTTP ${res.status} ${text.slice(0, 200)}`);
    }
    try {
      return JSON.parse(text) as { accepted: boolean; reason?: string };
    } catch {
      return { accepted: false, reason: "bad-response" };
    }
  }
}
