/**
 * dsh question round-trip smoke test: prompts an agent to ask a question,
 * answers it through the bridge's client.answerQuestion (validated batch),
 * and verifies the turn completes.
 *
 * Run: npx tsx scripts/smoke-question.ts [baseUrl]
 */

import path from "node:path";
import { DshClient } from "../src/dsh/client.js";
import { DshEventStream } from "../src/dsh/events.js";
import type { AskUserQuestionItem, MuxFrame } from "../src/dsh/types.js";

const baseUrl = process.argv[2] ?? "http://127.0.0.1:13080";
const client = new DshClient({ baseUrl });

async function main(): Promise<void> {
  const created = await client.sessionCreate({ cwd: path.resolve(process.cwd()) });
  console.log(`[smoke] session.create OK: ${created.sessionId}`);

  const finished = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("smoke test timed out (180s)")), 180_000);
    timer.unref();

    let asked = false;
    let answered = false;
    let resolved = false;

    const stream = new DshEventStream({
      baseUrl,
      log: (msg) => console.log(`[smoke][stream] ${msg}`),
      onFrame: (frame: MuxFrame, envelope) => {
        if (frame.type !== "question/requested" && frame.type !== "question/resolved" &&
            frame.type !== "session/event") return;
        if (frame.type === "question/requested" && frame.sessionId === created.sessionId) {
          asked = true;
          console.log(`[smoke] question/requested rpcId=${envelope.rpcId}: ${frame.questions.map((q) => q.question).join(" | ")}`);
          void answer(created.sessionId, envelope.rpcId, frame.questions).then(() => {
            answered = true;
          });
        } else if (frame.type === "question/resolved" && frame.sessionId === created.sessionId) {
          resolved = true;
          console.log(`[smoke] question/resolved outcome=${frame.outcome}`);
        } else if (frame.type === "session/event" && frame.sessionId === created.sessionId) {
          if (frame.event.type === "turn/end") {
            const data = frame.event.data as { reason?: { kind?: string } };
            console.log(`[smoke] turn/end: ${data.reason?.kind ?? "unknown"}`);
            if (data.reason?.kind === "completed") {
              setTimeout(() => {
                clearTimeout(timer);
                void stream.stop().then(() => {
                  console.log(`[smoke] asked=${asked} answered=${answered} resolved=${resolved}`);
                  if (asked && answered && resolved) {
                    console.log("[smoke] PASS");
                    resolve();
                  } else {
                    reject(new Error(`incomplete question round-trip (asked=${asked} answered=${answered} resolved=${resolved})`));
                  }
                });
              }, 1000);
            }
          }
        }
      },
    });
    stream.start();
  });

  console.log("[smoke] prompting agent to ask a question...");
  await client.sessionPrompt({
    sessionId: created.sessionId,
    mode: "queue",
    content: [
      {
        type: "text",
        text: "请使用 ask_user_question 工具向我提出一个问题：选项为「方案A」和「方案B」，单选。提出后等我的回答。我回答后请回复「收到你的选择」。",
      },
    ],
  });

  await finished;
}

async function answer(sessionId: string, rpcId: string, questions: AskUserQuestionItem[]): Promise<void> {
  // Answer each question with its second option (index 1), mirroring the
  // bridge's parseAnswerText output shape.
  const answers = questions.map((question) => {
    const options = question.options ?? [];
    const selected = options.length > 1 ? [options[1]!.label] : options.map((option) => option.label).slice(0, 1);
    return { id: question.id, selected };
  });
  console.log(`[smoke] answering with: ${JSON.stringify(answers)}`);
  const receipt = await client.answerQuestion(sessionId, rpcId, { answers });
  console.log(`[smoke] answerQuestion receipt: ${JSON.stringify(receipt)}`);
  if (!receipt.accepted) throw new Error(`answer rejected: ${receipt.reason}`);
}

main().catch((err) => {
  console.error(`[smoke] FAIL: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exit(1);
});
