/**
 * weixin-dsh-bridge — public API
 */

export { WeixinDshBridge } from "./bridge.js";
export type { WeixinDshBridgeConfig } from "./config.js";
export {
  BRIDGE_COMMANDS,
  defaultConfig,
  defaultStorageDir,
  matchBridgeCommand,
  parseQuestionTimeoutSec,
  resolveCommandAliases,
  resolveCommandNames,
  validateCommandAliases,
  validateInstanceName,
} from "./config.js";
export { DshClient, DshError } from "./dsh/client.js";
export { DshEventStream } from "./dsh/events.js";
export { DshSessionMap } from "./dsh/session-map.js";
export { DshSessionManager } from "./dsh/session.js";
export type { PendingQuestion, PromptOutcome, ResetResult, CancelResult } from "./dsh/session.js";
export { formatQuestions, parseAnswerText } from "./dsh/answer.js";
export { weixinMessageToPrompt, detectImageMediaType, saveToInbox } from "./adapter/inbound.js";
export type { ImageMediaType } from "./adapter/inbound.js";
export type {
  AskUserQuestionItem,
  AskUserQuestionAnswer,
  ContentBlock,
  MuxFrame,
  PromptContentPart,
  SessionEvent,
  SessionSummary,
  TurnEndReason,
  WorkspaceView,
} from "./dsh/types.js";
