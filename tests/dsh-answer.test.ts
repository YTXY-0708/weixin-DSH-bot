import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAnswerText, formatQuestions } from "../src/dsh/answer.js";
import type { AskUserQuestionItem } from "../src/dsh/types.js";

function questionWithOptions(overrides: Partial<AskUserQuestionItem> = {}): AskUserQuestionItem {
  return {
    id: "q1",
    question: "选哪个？",
    options: [
      { label: "继续", description: "接着干" },
      { label: "停下" },
      { label: "换方案" },
    ],
    ...overrides,
  };
}

test("single question: numeric option index", () => {
  const result = parseAnswerText("2", [questionWithOptions()]);
  assert.deepEqual(result, {
    ok: true,
    answers: [{ id: "q1", selected: ["停下"] }],
  });
});

test("single question: option label text", () => {
  const result = parseAnswerText("换方案", [questionWithOptions()]);
  assert.deepEqual(result, {
    ok: true,
    answers: [{ id: "q1", selected: ["换方案"] }],
  });
});

test("single question: letter index", () => {
  const result = parseAnswerText("a", [questionWithOptions()]);
  assert.deepEqual(result, {
    ok: true,
    answers: [{ id: "q1", selected: ["继续"] }],
  });
});

test("single question: multi-select accepts multiple picks", () => {
  const result = parseAnswerText("1 3", [questionWithOptions({ multiSelect: true })]);
  assert.deepEqual(result, {
    ok: true,
    answers: [{ id: "q1", selected: ["继续", "换方案"] }],
  });
});

test("single question: single-select rejects multiple picks", () => {
  const result = parseAnswerText("1 2", [questionWithOptions()]);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /只能选择一个/);
});

test("single question: out-of-range index fails", () => {
  const result = parseAnswerText("9", [questionWithOptions()]);
  assert.equal(result.ok, false);
});

test("single question: unrecognized token fails with options", () => {
  const result = parseAnswerText("随便", [questionWithOptions()]);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /无法识别/);
});

test("single open question: whole message is custom", () => {
  const result = parseAnswerText("先做数据库迁移", [
    { id: "q1", question: "接下来做什么？" },
  ]);
  assert.deepEqual(result, {
    ok: true,
    answers: [{ id: "q1", selected: [], custom: "先做数据库迁移" }],
  });
});

test("multiple questions: prefixed parts", () => {
  const questions: AskUserQuestionItem[] = [
    questionWithOptions({ id: "q1" }),
    { id: "q2", question: "补充说明" },
    questionWithOptions({ id: "q3", options: [{ label: "甲" }, { label: "乙" }] }),
  ];
  const result = parseAnswerText("1:2, 2:尽快上线, q3:乙", questions);
  assert.deepEqual(result, {
    ok: true,
    answers: [
      { id: "q1", selected: ["停下"] },
      { id: "q2", selected: [], custom: "尽快上线" },
      { id: "q3", selected: ["乙"] },
    ],
  });
});

test("multiple questions: missing answer fails", () => {
  const questions: AskUserQuestionItem[] = [
    questionWithOptions({ id: "q1" }),
    questionWithOptions({ id: "q2", options: [{ label: "甲" }, { label: "乙" }] }),
  ];
  const result = parseAnswerText("1:1", questions);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /缺少第 2 题/);
});

test("multiple questions: out-of-range question fails", () => {
  const result = parseAnswerText("1:1, 3:1", [
    questionWithOptions({ id: "q1" }),
    questionWithOptions({ id: "q2", options: [{ label: "甲" }, { label: "乙" }] }),
  ]);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /超出范围/);
});

test("empty reply fails", () => {
  const result = parseAnswerText("  ", [questionWithOptions()]);
  assert.equal(result.ok, false);
});

test("formatQuestions renders options and usage", () => {
  const text = formatQuestions([questionWithOptions()], 60);
  assert.match(text, /需要你确认/);
  assert.match(text, /60 秒/);
  assert.match(text, /1\. 继续/);
  assert.match(text, /2\. 停下/);
  assert.match(text, /回复序号/);
});

test("formatQuestions renders multi-question usage", () => {
  const text = formatQuestions(
    [questionWithOptions({ id: "q1" }), { id: "q2", question: "补充" }],
    60,
  );
  assert.match(text, /第1题/);
  assert.match(text, /第2题/);
  assert.match(text, /1:序号，2:内容/);
});
