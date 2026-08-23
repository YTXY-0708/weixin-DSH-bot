/**
 * dsh-side smoke test (no WeChat involved): exercises the bridge's
 * DshClient + DshEventStream against the live dsh web API.
 *
 * Run: npx tsx scripts/smoke-dsh.ts [baseUrl]
 *
 * Creates one session in the current directory, sends a tiny prompt,
 * waits for the assistant reply and turn end, prints them, then cleans up
 * nothing (the session stays; you can see it in dsh web and delete it).
 */

import path from "node:path";
import { DshClient } from "../src/dsh/client.js";
import { DshEventStream } from "../src/dsh/events.js";
import type { MuxFrame } from "../src/dsh/types.js";

const baseUrl = process.argv[2] ?? "http://127.0.0.1:13080";
const cwd = process.argv[3] ?? process.cwd();
const client = new DshClient({ baseUrl });

async function main(): Promise<void> {
  console.log(`[smoke] baseUrl=${baseUrl}`);
  const workspaces = await client.workspaceList();
  console.log(`[smoke] workspace.list OK: ${workspaces.items.length} workspace(s)`);

  const created = await client.sessionCreate({ cwd: path.resolve(cwd) });
  console.log(`[smoke] session.create OK: ${created.sessionId}`);

  const history = await client.sessionHistory({ sessionId: created.sessionId, maxMessages: 5 });
  console.log(`[smoke] session.history OK: ${history.events.length} event(s)`);

  const models = await client.sessionModels(created.sessionId);
  console.log(`[smoke] session.models OK: current=${models.current.provider}/${models.current.model}, routable=${models.routable}`);

  const finished = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("smoke test timed out (120s)")), 120_000);
    timer.unref();

    const stream = new DshEventStream({
      baseUrl,
      log: (msg) => console.log(`[smoke][stream] ${msg}`),
      onFrame: (frame: MuxFrame) => {
        if (frame.type !== "session/event" || frame.sessionId !== created.sessionId) return;
        const event = frame.event;
        if (event.type === "assistant/message") {
          const data = event.data as { message?: { content?: Array<{ type: string; text?: string }> } };
          const text = (data.message?.content ?? [])
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("\n");
          if (text) console.log(`[smoke] assistant reply: ${text.slice(0, 200)}`);
        } else if (event.type === "turn/end") {
          const data = event.data as { reason?: { kind?: string } };
          console.log(`[smoke] turn/end: ${data.reason?.kind ?? "unknown"}`);
          if (data.reason?.kind === "completed") {
            clearTimeout(timer);
            void stream.stop().then(resolve, resolve);
          }
        }
      },
      onDisconnect: () => console.log("[smoke][stream] disconnected"),
    });
    stream.start();
  });

  console.log("[smoke] sending prompt...");
  const prompt = await client.sessionPrompt({
    sessionId: created.sessionId,
    mode: "queue",
    content: [{ type: "text", text: "请只回复四个字：桥测试OK" }],
  });
  console.log(`[smoke] session.prompt OK: accepted=${prompt.accepted}`);

  await finished;
  console.log("[smoke] PASS");
}

main().catch((err) => {
  console.error(`[smoke] FAIL: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exit(1);
});
