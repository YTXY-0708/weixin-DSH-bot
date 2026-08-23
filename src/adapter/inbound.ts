/**
 * Inbound adapter: convert WeChat messages to dsh prompt content parts
 * ({type:"text"} / {type:"image"}).
 */

import fsp from "node:fs/promises";
import path from "node:path";
import type { WeixinMessage, MessageItem } from "../weixin/types.js";
import { MessageItemType } from "../weixin/types.js";
import { parseAesKey, downloadAndDecrypt } from "../weixin/media.js";
import type { PromptContentPart } from "../dsh/types.js";

/**
 * Extract text body from a WeChat message's item_list.
 */
function extractText(itemList?: MessageItem[]): string {
  if (!itemList?.length) return "";
  for (const item of itemList) {
    if (item.type === MessageItemType.TEXT && item.text_item?.text != null) {
      const text = String(item.text_item.text);
      const ref = item.ref_msg;
      if (!ref) return text;
      // Build quoted context
      const parts: string[] = [];
      if (ref.title) parts.push(ref.title);
      if (ref.message_item?.text_item?.text) parts.push(ref.message_item.text_item.text);
      if (!parts.length) return text;
      return `[引用: ${parts.join(" | ")}]\n${text}`;
    }
    // Voice transcription
    if (item.type === MessageItemType.VOICE && item.voice_item?.text) {
      return item.voice_item.text;
    }
  }
  return "";
}

/**
 * Find the first media item in a message.
 */
function findMediaItem(itemList?: MessageItem[]): MessageItem | undefined {
  if (!itemList) return undefined;
  return (
    itemList.find((i) => i.type === MessageItemType.IMAGE && i.image_item?.media?.encrypt_query_param) ??
    itemList.find((i) => i.type === MessageItemType.VIDEO && i.video_item?.media?.encrypt_query_param) ??
    itemList.find((i) => i.type === MessageItemType.FILE && i.file_item?.media?.encrypt_query_param) ??
    itemList.find(
      (i) => i.type === MessageItemType.VOICE && i.voice_item?.media?.encrypt_query_param && !i.voice_item.text,
    )
  );
}

export const IMAGE_MEDIA_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number];

/** Sniff the raster media type from magic bytes (defaults to jpeg). */
export function detectImageMediaType(buffer: Buffer): ImageMediaType {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return "image/png";
  }
  if (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
    return "image/webp";
  }
  if (buffer.length >= 6 && buffer.toString("ascii", 0, 3) === "GIF") {
    return "image/gif";
  }
  return "image/jpeg";
}

/**
 * Convert a WeChat message to dsh prompt content parts.
 */
export async function weixinMessageToPrompt(
  msg: WeixinMessage,
  cdnBaseUrl: string,
  log: (msg: string) => void,
  inboxDir?: string | null,
): Promise<PromptContentPart[]> {
  const parts: PromptContentPart[] = [];

  // Extract text
  const text = extractText(msg.item_list);
  if (text) {
    parts.push({ type: "text", text });
  }

  // Try to download and attach media
  const mediaItem = findMediaItem(msg.item_list);
  if (mediaItem) {
    try {
      const attached = await convertMediaItem(mediaItem, cdnBaseUrl, log, inboxDir ?? null);
      if (attached) parts.push(attached);
    } catch (err) {
      log(`Media download failed, skipping: ${String(err)}`);
      const mediaType = mediaItem.type === MessageItemType.IMAGE ? "image"
        : mediaItem.type === MessageItemType.VIDEO ? "video"
        : mediaItem.type === MessageItemType.FILE ? `file (${mediaItem.file_item?.file_name ?? "unknown"})`
        : mediaItem.type === MessageItemType.VOICE ? "voice"
        : "media";
      parts.push({ type: "text", text: `[Received ${mediaType} - download failed]` });
    }
  }

  // Fallback: always have at least one content part
  if (parts.length === 0) {
    parts.push({ type: "text", text: "[empty message]" });
  }

  return parts;
}

async function convertMediaItem(
  item: MessageItem,
  cdnBaseUrl: string,
  log: (msg: string) => void,
  inboxDir: string | null,
): Promise<PromptContentPart | null> {
  if (item.type === MessageItemType.IMAGE && item.image_item?.media) {
    const media = item.image_item.media;
    const aesKey = parseAesKey(media);
    if (!aesKey || !media.encrypt_query_param) return null;

    log("Downloading image from CDN...");
    const buffer = await downloadAndDecrypt(media.encrypt_query_param, aesKey, cdnBaseUrl);
    return {
      type: "image",
      mediaType: detectImageMediaType(buffer),
      data: buffer.toString("base64"),
      name: `wechat-image.${mediaTypeExtension(detectImageMediaType(buffer))}`,
    };
  }

  if (item.type === MessageItemType.FILE && item.file_item?.media) {
    const media = item.file_item.media;
    const aesKey = parseAesKey(media);
    if (!aesKey || !media.encrypt_query_param) return null;

    log(`Downloading file "${item.file_item.file_name}" from CDN...`);
    const buffer = await downloadAndDecrypt(media.encrypt_query_param, aesKey, cdnBaseUrl);

    const fileName = item.file_item.file_name ?? "file";
    if (isTextFile(fileName)) {
      return { type: "text", text: `[文件 ${fileName} 内容]\n${buffer.toString("utf-8")}` };
    }

    return { type: "text", text: await buildBinaryFileText(fileName, buffer, inboxDir, log) };
  }

  if (item.type === MessageItemType.VOICE && item.voice_item?.media) {
    // If there's a transcription, it was already handled in extractText.
    return { type: "text", text: "[Received voice message - no transcription available]" };
  }

  if (item.type === MessageItemType.VIDEO) {
    return { type: "text", text: "[Received video message]" };
  }

  return null;
}

function mediaTypeExtension(mediaType: ImageMediaType): string {
  return mediaType.split("/")[1] === "jpeg" ? "jpg" : mediaType.split("/")[1]!;
}

function isTextFile(name: string): boolean {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return [
    "txt", "md", "json", "js", "ts", "py", "java", "c", "cpp", "h",
    "css", "html", "xml", "yaml", "yml", "toml", "ini", "cfg", "sh",
    "bash", "rs", "go", "rb", "php", "sql", "csv", "log", "env",
  ].includes(ext);
}

/**
 * Build the text part describing a received binary file.
 *
 * When `inboxDir` is set, the buffer is persisted to disk so the agent
 * can read it by path. On any save failure we silently fall back to the
 * size-only notice (with a log line for diagnostics).
 */
async function buildBinaryFileText(
  fileName: string,
  buffer: Buffer,
  inboxDir: string | null,
  log: (msg: string) => void,
): Promise<string> {
  if (!inboxDir) {
    return `[Received file: ${fileName}, ${buffer.length} bytes]`;
  }
  try {
    const savedPath = await saveToInbox(buffer, fileName, inboxDir);
    return `[Received file: ${fileName} (${buffer.length} bytes) \u2014 saved to: ${savedPath}]`;
  } catch (err) {
    log(`Failed to save received file "${fileName}" to inbox: ${String(err)}`);
    return `[Received file: ${fileName}, ${buffer.length} bytes]`;
  }
}

const INBOX_DIR_MODE = 0o700;
const INBOX_FILE_MODE = 0o600;
const INBOX_MAX_COLLISION_RETRIES = 100;

/**
 * Write `buffer` into `inboxDir` and return the absolute path.
 *
 * Filename convention: `${ISO-timestamp}-${safeName}`, with a numeric
 * suffix on collision retries. Writes use the `wx` flag (fail-if-exists)
 * so two messages never silently overwrite each other.
 */
export async function saveToInbox(
  buffer: Buffer,
  fileName: string,
  inboxDir: string,
): Promise<string> {
  await fsp.mkdir(inboxDir, { recursive: true, mode: INBOX_DIR_MODE });
  await fsp.chmod(inboxDir, INBOX_DIR_MODE).catch(() => {});

  const safeBase = sanitizeFilename(fileName);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");

  for (let attempt = 0; attempt < INBOX_MAX_COLLISION_RETRIES; attempt++) {
    const suffix = attempt === 0 ? "" : `-${attempt}`;
    const target = path.resolve(inboxDir, `${stamp}${suffix}-${safeBase}`);
    try {
      await fsp.writeFile(target, buffer, { flag: "wx", mode: INBOX_FILE_MODE });
      await fsp.chmod(target, INBOX_FILE_MODE).catch(() => {});
      return target;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  throw new Error(
    `saveToInbox: exhausted ${INBOX_MAX_COLLISION_RETRIES} collision retries for ${safeBase}`,
  );
}

function sanitizeFilename(name: string): string {
  const tail = name.split(/[\\/]/).pop() ?? "";
  const cleaned = tail
    .replace(/[\x00-\x1f<>:"/\\|?*]/g, "_")
    .replace(/^\.+/, "_")
    .replace(/[. ]+$/, "_");
  return cleaned.length > 0 ? cleaned : "file";
}

/**
 * Replace image content parts with inbox-file notices.
 *
 * Used when the dsh deployment's models reject prompts containing images
 * (MODEL_DOES_NOT_SUPPORT_IMAGES): each image's bytes are persisted under
 * `inboxDir` and the notice names the saved path, so the agent can still
 * view the file through its local vision tools (e.g. a zhipu vision MCP).
 *
 * Text parts pass through unchanged. Returns null when there are no image
 * parts (nothing to rebuild).
 */
export async function persistImagePartsToNotices(
  parts: PromptContentPart[],
  inboxDir: string,
  log: (msg: string) => void,
): Promise<PromptContentPart[] | null> {
  let sawImage = false;
  const rebuilt: PromptContentPart[] = [];

  for (const part of parts) {
    if (part.type === "text") {
      rebuilt.push(part);
      continue;
    }
    if (part.type !== "image") continue;
    sawImage = true;

    const name = part.name ?? "wechat-image.png";
    const buffer = Buffer.from(part.data, "base64");
    try {
      const savedPath = await saveToInbox(buffer, name, inboxDir);
      rebuilt.push({
        type: "text",
        text:
          `[收到图片：${name}（${buffer.length} 字节），已保存到 ${savedPath}。` +
          `当前模型不支持直接在对话中看图，请用视觉工具（如 mcp__zhipu-vision__vision_analyze 或 read_image）读取该文件。]`,
      });
    } catch (err) {
      log(`persistImagePartsToNotices: save "${name}" failed: ${String(err)}`);
      rebuilt.push({
        type: "text",
        text: `[收到图片：${name}（${buffer.length} 字节），但保存到本地失败：${String(err)}]`,
      });
    }
  }

  return sawImage ? rebuilt : null;
}
