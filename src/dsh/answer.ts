/**
 * WeChat-side rendering and parsing for dsh user questions.
 *
 * The host validates answer batches strictly (verified against the dsh
 * runtime): every question must be answered, in the same order they were
 * asked, `selected` entries must be exact option labels, single-select
 * questions accept at most one label, and `custom` free text is only
 * accepted by questions without options (plus multi-select combos).
 */

import type {
  AskUserQuestionAnswerItem,
  AskUserQuestionItem,
} from "./types.js";

export type AnswerParseResult =
  | { ok: true; answers: AskUserQuestionAnswerItem[] }
  | { ok: false; error: string };

/**
 * Render questions as a WeChat text message.
 */
export function formatQuestions(questions: AskUserQuestionItem[], timeoutSec: number): string {
  const lines: string[] = [];
  lines.push(`📋 **需要你确认**（${timeoutSec} 秒内回复，超时自动取消）`);

  questions.forEach((question, index) => {
    const no = questions.length > 1 ? `第${index + 1}题 ` : "";
    lines.push("");
    lines.push(`${no}${question.header ? `【${question.header}】` : ""}${question.question}`);
    if (question.detail) {
      const detail = question.detail.length > 400 ? `${question.detail.slice(0, 400)}…` : question.detail;
      lines.push(detail);
    }
    if (question.options && question.options.length > 0) {
      question.options.forEach((option, optionIndex) => {
        lines.push(`   ${optionIndex + 1}. ${option.label}${option.description ? ` — ${option.description}` : ""}`);
      });
    }
  });

  lines.push("");
  lines.push(renderUsageHint(questions));
  return lines.join("\n");
}

function renderUsageHint(questions: AskUserQuestionItem[]): string {
  const multi = questions.length > 1;
  const single = questions[0];
  if (!multi && single && single.options && single.options.length > 0) {
    return `回复序号（如 "1"${single.multiSelect ? "，多选用空格分隔如 \"1 3\"" : ""}）或直接回复选项文字。`;
  }
  if (!multi && single && (!single.options || single.options.length === 0)) {
    return `直接回复你的答案。`;
  }
  const parts: string[] = [];
  questions.forEach((question, index) => {
    if (question.options && question.options.length > 0) {
      parts.push(`${index + 1}:序号`);
    } else {
      parts.push(`${index + 1}:内容`);
    }
  });
  return `依次回复所有题目，格式：${parts.join("，")}（如 "1:1, 2:是"）。`;
}

/**
 * Parse a WeChat reply into a validated answer batch for the dsh host.
 *
 * Supported forms:
 *  - single question with options: `2`, `b`, or the option label text;
 *    multi-select additionally accepts `1 3` or `1,3`.
 *  - multiple questions: prefixed parts like `1:2` / `1-2` / `1.2` /
 *    `q1:2` for option questions, `2:内容` for open questions, separated
 *    by commas/Chinese commas/semicolons/newlines.
 *  - single open question (no options): the whole message becomes `custom`.
 */
export function parseAnswerText(rawText: string, questions: AskUserQuestionItem[]): AnswerParseResult {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, error: "回复为空。" };
  }

  // Single question: treat the whole message as one part.
  if (questions.length === 1) {
    const question = questions[0]!;
    const resolved = resolvePart(question, trimmed);
    if (!resolved.ok) return resolved;
    return { ok: true, answers: [{ id: question.id, ...resolved.answer }] };
  }

  // Multiple questions: extract `N:<value>` parts.
  const parts = extractPrefixedParts(trimmed);
  const answers: AskUserQuestionAnswerItem[] = [];
  const seen = new Set<number>();

  for (const part of parts) {
    if (part.index < 0 || part.index >= questions.length) {
      return { ok: false, error: `题目编号 ${part.index + 1} 超出范围（共 ${questions.length} 题）。` };
    }
    if (seen.has(part.index)) {
      return { ok: false, error: `第 ${part.index + 1} 题重复作答。` };
    }
    seen.add(part.index);
    const resolved = resolvePart(questions[part.index]!, part.value);
    if (!resolved.ok) {
      return { ok: false, error: `第 ${part.index + 1} 题：${resolved.error}` };
    }
    answers.push({ id: questions[part.index]!.id, ...resolved.answer });
  }

  for (let index = 0; index < questions.length; index++) {
    if (!seen.has(index)) {
      return { ok: false, error: `缺少第 ${index + 1} 题的答案。请按格式一次回复所有题目。` };
    }
  }

  return { ok: true, answers };
}

interface AnswerPart {
  index: number;
  value: string;
}

/**
 * Extract `N:value` / `N-value` / `N.value` parts, separated by commas,
 * Chinese commas, semicolons, Chinese semicolons, or newlines. A plain
 * `N` followed by a colon-like separator starts a part; the value runs to
 * the next separator that is followed by a numbered prefix.
 */
function extractPrefixedParts(text: string): AnswerPart[] {
  const parts: AnswerPart[] = [];
  const pattern = /(?:^|[,，;；\n])\s*q?(\d+)\s*[:：\-.]\s*([^,，;；\n]*)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const index = Number(match[1]) - 1;
    const value = match[2]!.trim();
    if (value) parts.push({ index, value });
  }
  return parts;
}

type ResolvedAnswer =
  | { ok: true; answer: { selected: string[]; custom?: string } }
  | { ok: false; error: string };

function resolvePart(question: AskUserQuestionItem, rawValue: string): ResolvedAnswer {
  const options = question.options ?? [];

  if (options.length === 0) {
    return { ok: true, answer: { selected: [], custom: rawValue.trim() } };
  }

  const labels = options.map((option) => option.label);
  const value = rawValue.trim();

  // Whole-value label match first ("继续" etc.).
  const directLabel = labels.find((label) => label.toLowerCase() === value.toLowerCase());
  if (directLabel !== undefined) {
    return { ok: true, answer: { selected: [directLabel] } };
  }

  // Numbered / lettered picks: "1", "1 3", "1,3", "a", "ac".
  const tokens = value.split(/[\s,，、]+/).filter(Boolean);
  const selected: string[] = [];
  for (const token of tokens) {
    const label = pickByToken(token, labels);
    if (label === undefined) {
      return {
        ok: false,
        error: `无法识别 "${token}"。可选：${labels.map((label, index) => `${index + 1}.${label}`).join(" ")}`,
      };
    }
    if (!selected.includes(label)) selected.push(label);
  }

  if (question.multiSelect !== true && selected.length > 1) {
    return { ok: false, error: "本题只能选择一个选项。" };
  }
  return { ok: true, answer: { selected } };
}

function pickByToken(token: string, labels: string[]): string | undefined {
  const lower = token.toLowerCase();
  // Digits: 1-based option index.
  if (/^\d+$/.test(lower)) {
    const index = Number(lower) - 1;
    return index >= 0 && index < labels.length ? labels[index] : undefined;
  }
  // Single letters a-z: option index (only when option count ≤ 26).
  if (/^[a-z]$/.test(lower) && labels.length <= 26) {
    const index = lower.charCodeAt(0) - "a".charCodeAt(0);
    return index >= 0 && index < labels.length ? labels[index] : undefined;
  }
  return undefined;
}
