import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DshSessionMap } from "../src/dsh/session-map.js";

async function withTempMap(fn: (filePath: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dsh-map-"));
  try {
    await fn(path.join(dir, "session-map.json"));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("load on a missing file starts empty", async () => {
  await withTempMap(async (filePath) => {
    const map = new DshSessionMap(filePath);
    await map.load();
    assert.equal(map.get("user-1"), undefined);
    assert.equal(map.list().length, 0);
  });
});

test("bind + get round-trips and persists across instances", async () => {
  await withTempMap(async (filePath) => {
    const map = new DshSessionMap(filePath);
    await map.load();
    await map.bind("user-1", { sessionId: "session-a", workspaceId: "ws-1" });
    assert.deepEqual(map.get("user-1"), {
      sessionId: "session-a",
      workspaceId: "ws-1",
      updatedAt: map.get("user-1")!.updatedAt,
    });

    const reloaded = new DshSessionMap(filePath);
    await reloaded.load();
    assert.equal(reloaded.get("user-1")?.sessionId, "session-a");
    assert.equal(reloaded.get("user-1")?.workspaceId, "ws-1");
  });
});

test("bind without session keeps a workspace-only binding", async () => {
  await withTempMap(async (filePath) => {
    const map = new DshSessionMap(filePath);
    await map.load();
    await map.bind("user-1", { workspaceId: "ws-2" });
    assert.equal(map.get("user-1")?.sessionId, "");
    assert.equal(map.get("user-1")?.workspaceId, "ws-2");
  });
});

test("unbind removes the user", async () => {
  await withTempMap(async (filePath) => {
    const map = new DshSessionMap(filePath);
    await map.load();
    await map.bind("user-1", { sessionId: "session-a" });
    await map.unbind("user-1");
    assert.equal(map.get("user-1"), undefined);
  });
});

test("default workspace set/get persists", async () => {
  await withTempMap(async (filePath) => {
    const map = new DshSessionMap(filePath);
    await map.load();
    await map.setDefaultWorkspace("ws-9");
    assert.equal(map.defaultWorkspaceId, "ws-9");

    const reloaded = new DshSessionMap(filePath);
    await reloaded.load();
    assert.equal(reloaded.defaultWorkspaceId, "ws-9");
  });
});

test("list returns bindings sorted by recency", async () => {
  await withTempMap(async (filePath) => {
    const map = new DshSessionMap(filePath);
    await map.load();
    await map.bind("user-old", { sessionId: "session-old" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await map.bind("user-new", { sessionId: "session-new" });
    const list = map.list();
    assert.equal(list[0]?.userId, "user-new");
    assert.equal(list[1]?.userId, "user-old");
  });
});
