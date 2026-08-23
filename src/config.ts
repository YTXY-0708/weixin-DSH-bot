/**
 * Configuration types and defaults for weixin-dsh-bridge.
 *
 * Forked from wechat-acp (MIT) with the agent layer replaced by the dsh
 * HTTP adapter: `agent.*` becomes `dsh.*`, and the bridge command set is
 * the WeChat-facing control vocabulary (/work /open /new /status /cancel
 * /shot /send /model /help /reset).
 */

import path from "node:path";
import os from "node:os";

/**
 * Canonical bridge slash commands handled by the bridge itself (never
 * forwarded to the dsh agent). Keys of {@link WeixinDshBridgeConfig.commandAliases}.
 */
export const BRIDGE_COMMANDS = {
  work: "/work",
  open: "/open",
  new: "/new",
  status: "/status",
  cancel: "/cancel",
  shot: "/shot",
  send: "/send",
  model: "/model",
  help: "/help",
  reset: "/reset",
} as const;

export interface WeixinDshBridgeConfig {
  /**
   * Optional user-defined aliases for bridge slash commands, e.g.
   * `{ "/cancel": ["/取消"], "/work": ["/工作区"] }`. Canonical names
   * always keep working. Bare-phrase aliases (no leading "/") match only
   * when they equal the whole message — useful for voice input.
   */
  commandAliases?: Record<string, string[]>;
  wechat: {
    baseUrl: string;
    cdnBaseUrl: string;
    botType: string;
    /**
     * Optional WeChat user id allowlist. When set, messages from any other
     * user are logged and ignored (never forwarded to dsh). Empty/unset
     * accepts everyone — the default, since the bot is invite-only anyway.
     * Each WeChat user's id is visible in the bridge log line
     * "Message from <userId>: ..." when they first message the bot.
     */
    allowedUsers?: string[];
  };
  dsh: {
    /** dsh web API base URL (loopback, unauthenticated). */
    baseUrl: string;
    /** Default workspace path (or workspaceId) for new WeChat users. */
    defaultWorkspace?: string;
    /** Agent preset applied to sessions the bridge creates. */
    agentPreset?: string;
    /** Seconds a forwarded question waits for a WeChat reply. */
    questionTimeoutSec: number;
    /** Forward assistant reasoning blocks (💭) to WeChat. */
    showThoughts: boolean;
    /** Forward images produced inside tool results (e.g. screenshots). */
    showToolImages: boolean;
    /**
     * Auto-send image files referenced by path in the agent's replies
     * (e.g. "...saved to E:\...\x.png"). Set false to disable.
     */
    autoSendImagePaths: boolean;
    /**
     * Directory the bridge passes to the agent as the /shot screenshot
     * target. Defaults to <storage.dir>/shots.
     */
    shotDir: string;
  };
  session: {
    maxConcurrentUsers: number;
    /** Optional standalone message sent after a completed dsh turn. */
    turnEndMessage?: string;
  };
  daemon: {
    enabled: boolean;
    logFile: string;
    pidFile: string;
  };
  storage: {
    dir: string;
    instance?: string;
    /** Last-active-user state (used by inject). */
    stateFile?: string;
    injectDir?: string;
    /**
     * Directory where incoming binary files from WeChat are persisted so
     * the agent can read them by path. Set to null to disable saving.
     */
    inboxDir?: string | null;
    /** Persistent user ↔ dsh session/workspace mapping. */
    sessionMapFile?: string;
  };
}

const INSTANCE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Validate an instance name. Names are used as a directory segment under
 * `~/.wechat-acp-dsh/instances/`, so we restrict them to a safe character
 * set to prevent path traversal and platform quirks.
 */
export function validateInstanceName(instance: string): void {
  if (!INSTANCE_NAME_PATTERN.test(instance)) {
    throw new Error(
      `Invalid --instance name: ${JSON.stringify(instance)}. ` +
        "Must be 1-64 chars, start with a letter or digit, " +
        "and contain only letters, digits, '.', '_', or '-'.",
    );
  }
}

export function defaultStorageDir(instance?: string): string {
  const root = path.join(os.homedir(), ".wechat-acp-dsh");
  if (!instance) return root;
  validateInstanceName(instance);
  return path.join(root, "instances", instance);
}

export function defaultConfig(opts?: { instance?: string }): WeixinDshBridgeConfig {
  const instance = opts?.instance;
  const storageDir = defaultStorageDir(instance);
  return {
    commandAliases: {
      [BRIDGE_COMMANDS.work]: ["/工作区", "/workspace"],
      [BRIDGE_COMMANDS.open]: ["/会话"],
      [BRIDGE_COMMANDS.new]: ["/新会话"],
      [BRIDGE_COMMANDS.status]: ["/状态"],
      [BRIDGE_COMMANDS.cancel]: ["/取消", "取消"],
      [BRIDGE_COMMANDS.shot]: ["/截图"],
      [BRIDGE_COMMANDS.send]: ["/发文件"],
      [BRIDGE_COMMANDS.model]: ["/模型"],
      [BRIDGE_COMMANDS.help]: ["/帮助", "帮助"],
      [BRIDGE_COMMANDS.reset]: ["/重置", "重置"],
    },
    wechat: {
      baseUrl: "https://ilinkai.weixin.qq.com",
      cdnBaseUrl: "https://novac2c.cdn.weixin.qq.com/c2c",
      botType: "3",
    },
    dsh: {
      baseUrl: "http://127.0.0.1:13080",
      questionTimeoutSec: 60,
      showThoughts: false,
      showToolImages: true,
      autoSendImagePaths: true,
      shotDir: path.join(storageDir, "shots"),
    },
    session: {
      maxConcurrentUsers: 10,
    },
    daemon: {
      enabled: false,
      logFile: path.join(storageDir, "wechat-acp-dsh.log"),
      pidFile: path.join(storageDir, "daemon.pid"),
    },
    storage: {
      dir: storageDir,
      instance,
      stateFile: path.join(storageDir, "state.json"),
      injectDir: path.join(storageDir, "inject"),
      inboxDir: path.join(storageDir, "inbox"),
      sessionMapFile: path.join(storageDir, "session-map.json"),
    },
  };
}

/**
 * Resolve the configured aliases for a canonical bridge command into a
 * trimmed, de-duplicated list. The canonical command itself is not
 * included — use {@link resolveCommandNames} for the full trigger set.
 */
export function resolveCommandAliases(
  canonical: string,
  aliases?: Record<string, string[]>,
): string[] {
  const configured = aliases?.[canonical];
  if (!configured) return [];
  const result: string[] = [];
  for (const alias of configured) {
    const trimmed = alias.trim();
    if (trimmed && !result.includes(trimmed)) {
      result.push(trimmed);
    }
  }
  return result;
}

/**
 * Full ordered list of names that trigger a bridge command: the canonical
 * name first, then any user-defined aliases.
 */
export function resolveCommandNames(
  canonical: string,
  aliases?: Record<string, string[]>,
): string[] {
  return [canonical, ...resolveCommandAliases(canonical, aliases).filter((a) => a !== canonical)];
}

/**
 * Match a message text against a canonical bridge command (with aliases).
 * Returns `null` when there is no match; for a match with arguments the
 * return value is `canonical + " " + arguments`.
 */
export function matchBridgeCommand(
  text: string,
  canonical: string,
  aliases?: Record<string, string[]>,
): string | null {
  const trimmed = text.trim();
  for (const name of resolveCommandNames(canonical, aliases)) {
    if (trimmed === name) return canonical;
    if (name.startsWith("/") && trimmed.startsWith(`${name} `)) {
      return canonical + trimmed.slice(name.length);
    }
  }
  return null;
}

/**
 * Validate a `commandAliases` map. Each key must be a known bridge
 * command (see {@link BRIDGE_COMMANDS}). Slash aliases may carry
 * arguments; bare-phrase aliases match only the whole message.
 */
export function validateCommandAliases(aliases: Record<string, string[]> | undefined): void {
  if (aliases === undefined) return;
  if (typeof aliases !== "object" || aliases === null || Array.isArray(aliases)) {
    throw new Error("commandAliases must be an object mapping a command to a list of aliases.");
  }

  const knownCommands = new Set<string>(Object.values(BRIDGE_COMMANDS));
  const seen = new Map<string, string>();

  for (const [canonical, list] of Object.entries(aliases)) {
    if (!knownCommands.has(canonical)) {
      throw new Error(
        `commandAliases: unknown command ${JSON.stringify(canonical)}. ` +
          `Known commands: ${[...knownCommands].join(", ")}.`,
      );
    }
    if (!Array.isArray(list)) {
      throw new Error(`commandAliases[${JSON.stringify(canonical)}] must be an array of strings.`);
    }
    for (const alias of list) {
      if (typeof alias !== "string" || alias.trim() === "") {
        throw new Error(`commandAliases[${JSON.stringify(canonical)}] contains an empty alias.`);
      }
      const trimmed = alias.trim();
      if (trimmed.startsWith("/") && /\s/.test(trimmed)) {
        throw new Error(
          `commandAliases: slash alias ${JSON.stringify(trimmed)} must not contain whitespace.`,
        );
      }
      if (knownCommands.has(trimmed) && trimmed !== canonical) {
        throw new Error(
          `commandAliases: alias ${JSON.stringify(trimmed)} collides with built-in command ${JSON.stringify(trimmed)}.`,
        );
      }
      const owner = seen.get(trimmed);
      if (owner && owner !== canonical) {
        throw new Error(
          `commandAliases: alias ${JSON.stringify(trimmed)} is mapped to both ` +
            `${JSON.stringify(owner)} and ${JSON.stringify(canonical)}.`,
        );
      }
      seen.set(trimmed, canonical);
    }
  }
}

/** Parse a `--question-timeout <seconds>` CLI value. */
export function parseQuestionTimeoutSec(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 10 || parsed > 3600) {
    throw new Error(
      `Invalid question timeout: ${JSON.stringify(value)}. Expected seconds from 10 to 3600.`,
    );
  }
  return Math.round(parsed);
}
