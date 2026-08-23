/**
 * Tests for persistImagePartsToNotices — the fallback used when the dsh
 * deployment's models reject prompts containing image parts
 * (MODEL_DOES_NOT_SUPPORT_IMAGES). Verifies that images are persisted to
 * the inbox and replaced with path-carrying text notices, that text parts
 * pass through, and that save failures degrade gracefully.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { persistImagePartsToNotices } from "../src/adapter/inbound.js";
import type { PromptContentPart } from "../src/dsh/types.js";

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

test("text-only parts return null (nothing to rebuild)", async () => {
  const parts: PromptContentPart[] = [{ type: "text", text: "hello" }];
  const logs: string[] = [];
  const result = await persistImagePartsToNotices(parts, "/tmp/irrelevant", (m) => logs.push(m));
  assert.equal(result, null);
  assert.equal(logs.length, 0);
});

test("image part is saved to the inbox and replaced with a path notice", async () => {
  const inbox = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-test-"));
  try {
    const parts: PromptContentPart[] = [
      { type: "text", text: "看这张图" },
      { type: "image", mediaType: "image/png", data: PNG_BYTES.toString("base64"), name: "photo.png" },
    ];
    const logs: string[] = [];
    const result = await persistImagePartsToNotices(parts, inbox, (m) => logs.push(m));

    assert.ok(result);
    assert.equal(result!.length, 2);
    assert.deepEqual(result![0], { type: "text", text: "看这张图" });

    const notice = (result![1] as { type: "text"; text: string }).text;
    assert.match(notice, /已保存到/);
    assert.match(notice, /vision_analyze/);

    const match = notice.match(/已保存到 (.+?)。/);
    assert.ok(match);
    const savedPath = match![1];
    assert.ok(fs.existsSync(savedPath));
    assert.deepEqual(fs.readFileSync(savedPath), PNG_BYTES);
    assert.equal(logs.length, 0);
  } finally {
    fs.rmSync(inbox, { recursive: true, force: true });
  }
});

test("image-only input rebuilds to a single notice", async () => {
  const inbox = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-test-"));
  try {
    const parts: PromptContentPart[] = [
      { type: "image", mediaType: "image/png", data: PNG_BYTES.toString("base64"), name: "only.png" },
    ];
    const result = await persistImagePartsToNotices(parts, inbox, () => {});
    assert.ok(result);
    assert.equal(result!.length, 1);
    assert.match((result![0] as { text: string }).text, /^\[收到图片：only\.png/);
  } finally {
    fs.rmSync(inbox, { recursive: true, force: true });
  }
});

test("save failure degrades to a size-only notice instead of throwing", async () => {
  // A regular file blocks mkdir underneath it, forcing saveToInbox to fail.
  const blocker = path.join(os.tmpdir(), `inbox-block-${Date.now()}`);
  fs.writeFileSync(blocker, "");
  try {
    const parts: PromptContentPart[] = [
      { type: "image", mediaType: "image/png", data: "aGVsbG8=", name: "x.png" },
    ];
    const logs: string[] = [];
    const result = await persistImagePartsToNotices(parts, path.join(blocker, "sub"), (m) => logs.push(m));
    assert.ok(result);
    assert.equal(result!.length, 1);
    assert.match((result![0] as { text: string }).text, /保存到本地失败/);
    assert.ok(logs.length > 0);
  } finally {
    fs.rmSync(blocker, { force: true });
  }
});
