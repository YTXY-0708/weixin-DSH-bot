/**
 * Wire types for the dsh web HTTP API (http://127.0.0.1:13080).
 *
 * Shapes mirror the host's zod schemas (verified against the dsh runtime
 * checkout); they are deliberately narrow — the bridge only models the
 * fields it consumes. Unknown fields ride the JSON untouched.
 */

/** RPC envelope: client → server unary call. */
export interface ClientRequest<P = unknown> {
  type: "client-request";
  rpcId: string;
  method: string;
  payload: P;
}

/** RPC envelope: server → client response to a unary call. */
export interface ServerResponse<T = unknown> {
  type: "server-response";
  rpcId: string;
  result: RpcResult<T>;
}

export type RpcResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { message: string; code?: string } };

/** RPC envelope: server → client push frame on an event stream. */
export interface ServerRequest<P = unknown> {
  type: "server-request";
  rpcId: string;
  method: string;
  payload: P;
}

/** RPC envelope: client → server answer to a server-request (POST /api/respond). */
export interface ClientResponse<T = unknown> {
  type: "client-response";
  rpcId: string;
  result: RpcResult<T>;
}

/* ── workspace domain ─────────────────────────────────────────────── */

export interface WorkspaceView {
  workspaceId: string;
  path: string;
  title: string;
  sessionIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceListValue {
  items: WorkspaceView[];
  archivedSessionIds: string[];
}

export interface WorkspaceCreateValue {
  workspace: WorkspaceView;
  created: boolean;
}

/* ── session domain ───────────────────────────────────────────────── */

/** Prompt content part accepted by session.prompt. */
export type PromptContentPart =
  | { type: "text"; text: string }
  | { type: "image"; mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif"; data: string; name?: string };

export interface SessionCreateValue {
  sessionId: string;
  agentPreset?: string;
}

export interface SessionPromptValue {
  accepted: true;
  command?: { kind: "success"; text?: string };
}

export interface SessionCancelValue {
  accepted: true;
}

export interface ModelSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

export interface ModelReasoningEffort {
  id: string;
  name: string;
  description?: string;
}

export interface ModelCatalogModel {
  id: string;
  name: string;
  description?: string;
  reasoning?: { efforts: ModelReasoningEffort[]; defaultEffort?: string };
}

export interface ModelProviderGroup {
  id: string;
  name: string;
  models: ModelCatalogModel[];
}

export interface SessionModelsValue {
  current: ModelSelection;
  routable: boolean;
  groups: ModelProviderGroup[];
  failures: Array<{ id: string; name: string; message: string }>;
}

export interface SessionSelectModelValue {
  selected: ModelSelection;
}

export interface SessionSummary {
  sessionId: string;
  updatedAt: number;
  running: boolean;
  blank: boolean;
  parentSessionId?: string;
  origin?: "subagent";
  cwd?: string;
  agentPreset?: string;
  projections?: SessionProjectionsBlock;
}

export interface SessionListValue {
  items: SessionSummary[];
}

export interface SessionSearchValue {
  items: Array<{ sessionId: string; snippet: string }>;
  hasMore: boolean;
}

/* ── session events (persisted log vocabulary) ────────────────────── */

/** Content blocks inside assistant/tool messages (merge-extensible union). */
export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "image"; attachment: ImageAttachmentRef }
  | { type: "tool-call"; id: string; name: string; arguments: string }
  | { type: "tool-result"; toolCallId: string; content: ContentBlock[]; isError?: boolean };

export interface ImageAttachmentRef {
  attachmentId: string;
  mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  bytes: number;
  width: number;
  height: number;
  name?: string;
}

export interface SessionAttachmentValue {
  attachment: ImageAttachmentRef;
  /** Base64-encoded image bytes. */
  data: string;
}

export interface AssistantMessage {
  id: string;
  role: "assistant";
  content: ContentBlock[];
  source: Record<string, unknown>;
}

export interface ToolResultMessage {
  id: string;
  role: "user";
  content: Array<{
    type: "tool-result";
    toolCallId: string;
    content: ContentBlock[];
    isError?: boolean;
  }>;
  source: Record<string, unknown>;
}

export interface TurnEndReasonMap {
  completed: { kind: "completed" };
  aborted: { kind: "aborted"; reason: Record<string, unknown> };
  blocked: { kind: "blocked" };
  error: { kind: "error"; error: { message?: string; code?: string } };
  "max-tokens": { kind: "max-tokens" };
  interrupted: { kind: "interrupted" };
}
export type TurnEndReason = TurnEndReasonMap[keyof TurnEndReasonMap];

/** Session event envelope (type + seq + time + data). */
export interface SessionEvent<T extends string = string, D = unknown> {
  type: T;
  seq: number;
  time: number;
  data: D;
  ignorable?: true;
  sourceEventSeqs?: number[];
  surfaceOp?: unknown;
}

export interface AssistantMessageEventData {
  turn: number;
  step: number;
  message: AssistantMessage;
  usage?: unknown;
}

export interface ToolResultEventData {
  turn: number;
  step: number;
  message: ToolResultMessage;
  error?: { name: string; code: string };
  meta?: unknown;
}

export interface TurnEndEventData {
  turn: number;
  reason: TurnEndReason;
}

export interface UserMessageEventData {
  message: unknown;
  source: Record<string, unknown>;
}

/** Known session event payload shapes the bridge consumes. */
export type SessionEventDataMap = {
  "assistant/message": AssistantMessageEventData;
  "tool/result": ToolResultEventData;
  "turn/end": TurnEndEventData;
  "user/message": UserMessageEventData;
};

/** A session event with a narrow data view by type. */
export type SessionEventView<T extends keyof SessionEventDataMap> = SessionEvent<T, SessionEventDataMap[T]>;

export interface HistoryEntry {
  event: SessionEvent;
  view?: unknown;
}

export interface SessionProjectionsBlock {
  asOfSeq: number;
  values: Record<string, unknown>;
}

export interface SessionHistoryValue {
  events: HistoryEntry[];
  projections?: SessionProjectionsBlock;
}

/* ── question/requested (user questions) ──────────────────────────── */

export interface AskUserQuestionOption {
  label: string;
  description?: string;
}

export interface AskUserQuestionItem {
  id: string;
  question: string;
  detail?: string;
  header?: string;
  options?: AskUserQuestionOption[];
  multiSelect?: boolean;
  intent?: { kind: "plan-review"; approve: string };
}

export interface AskUserQuestionAnswerItem {
  id: string;
  selected: string[];
  custom?: string;
}

export interface AskUserQuestionAnswer {
  answers: AskUserQuestionAnswerItem[];
}

/* ── events.mux frames ────────────────────────────────────────────── */

export type MuxFrame =
  | { type: "session/event"; sessionId: string; event: SessionEvent; view?: unknown }
  | { type: "session/subscribed"; sessionId: string; lastSeq: number }
  | { type: "question/requested"; sessionId: string; questions: AskUserQuestionItem[] }
  | { type: "question/resolved"; sessionId: string; questionRpcId: string; outcome: "answered" | "cancelled" }
  | { type: "session/queue"; sessionId: string; items: unknown[] }
  | { type: "session/jobs"; sessionId: string; jobs: unknown[] }
  | { type: "session/projection"; sessionId: string; key: string; value: unknown; seq: number }
  | { type: "stream/error"; error: { message: string; code?: string } };
