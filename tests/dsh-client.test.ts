import assert from "node:assert/strict";
import { test } from "node:test";
import { DshClient, DshError } from "../src/dsh/client.js";

/** Minimal fetch stub recording the last request and returning canned responses. */
function stubFetch(handler: (url: string, init: RequestInit) => Response): typeof fetch {
  return ((url: string | URL | Request, init?: RequestInit) =>
    Promise.resolve(handler(String(url), init ?? {}))) as typeof fetch;
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

test("call sends a client-request envelope and unwraps the value", async () => {
  const requests: Array<{ url: string; body: unknown }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = stubFetch((url, init) => {
    requests.push({ url, body: JSON.parse(String(init.body)) });
    return jsonResponse({
      type: "server-response",
      rpcId: (JSON.parse(String(init.body)) as { rpcId: string }).rpcId,
      result: { ok: true, value: { items: [{ workspaceId: "ws-1", path: "E:\\x", title: "x" }], archivedSessionIds: [] } },
    });
  });

  try {
    const client = new DshClient({ baseUrl: "http://127.0.0.1:13080/" });
    const value = await client.workspaceList();
    assert.equal(value.items[0]?.workspaceId, "ws-1");

    const envelope = requests[0]!.body as { type: string; method: string; payload: unknown };
    assert.equal(requests[0]!.url, "http://127.0.0.1:13080/api/workspace.list");
    assert.equal(envelope.type, "client-request");
    assert.equal(envelope.method, "workspace.list");
    assert.deepEqual(envelope.payload, {});
  } finally {
    globalThis.fetch = original;
  }
});

test("call throws DshError on host error result", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = stubFetch((_url, init) =>
    jsonResponse({
      type: "server-response",
      rpcId: (JSON.parse(String(init.body)) as { rpcId: string }).rpcId,
      result: { ok: false, error: { message: "session-not-found", code: "SESSION_NOT_FOUND" } },
    }),
  );

  try {
    const client = new DshClient({ baseUrl: "http://127.0.0.1:13080" });
    await assert.rejects(
      () => client.sessionHistory({ sessionId: "gone" }),
      (err: unknown) => err instanceof DshError && err.code === "SESSION_NOT_FOUND",
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("call throws DshError on HTTP failure", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = stubFetch(() => new Response("boom", { status: 500 }));

  try {
    const client = new DshClient({ baseUrl: "http://127.0.0.1:13080" });
    await assert.rejects(
      () => client.workspaceList(),
      (err: unknown) => err instanceof DshError && /HTTP 500/.test(err.message),
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("answerQuestion wraps value as { sessionId, answer }", async () => {
  const original = globalThis.fetch;
  let sent: unknown;
  globalThis.fetch = stubFetch((_url, init) => {
    sent = JSON.parse(String(init.body));
    return jsonResponse({ accepted: true });
  });

  try {
    const client = new DshClient({ baseUrl: "http://127.0.0.1:13080" });
    const receipt = await client.answerQuestion("session-1", "rpc-1", {
      answers: [{ id: "q1", selected: ["继续"] }],
    });
    assert.deepEqual(receipt, { accepted: true });
    const envelope = sent as { type: string; rpcId: string; result: { ok: boolean; value: unknown } };
    assert.equal(envelope.type, "client-response");
    assert.equal(envelope.rpcId, "rpc-1");
    assert.deepEqual(envelope.result, {
      ok: true,
      value: { sessionId: "session-1", answer: { answers: [{ id: "q1", selected: ["继续"] }] } },
    });
  } finally {
    globalThis.fetch = original;
  }
});

test("cancelQuestion sends an error result with code cancelled", async () => {
  const original = globalThis.fetch;
  let sent: unknown;
  globalThis.fetch = stubFetch((_url, init) => {
    sent = JSON.parse(String(init.body));
    return jsonResponse({ accepted: true });
  });

  try {
    const client = new DshClient({ baseUrl: "http://127.0.0.1:13080" });
    const receipt = await client.cancelQuestion("rpc-1");
    assert.deepEqual(receipt, { accepted: true });
    const envelope = sent as { result: { ok: boolean; error?: { code?: string } } };
    assert.equal(envelope.result.ok, false);
    assert.equal(envelope.result.error?.code, "cancelled");
  } finally {
    globalThis.fetch = original;
  }
});
