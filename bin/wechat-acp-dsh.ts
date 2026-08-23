#!/usr/bin/env node

/**
 * wechat-acp-dsh CLI entry point.
 *
 * Usage:
 *   wechat-acp-dsh                       Start the bridge (login if needed)
 *   wechat-acp-dsh --login               Force re-login (new QR code)
 *   wechat-acp-dsh --workspace E:\...    Set the default workspace
 *   wechat-acp-dsh --daemon              Run in background after login
 *   wechat-acp-dsh inject --text "..."   Inject a local message into the daemon
 *   wechat-acp-dsh stop                  Stop a running daemon
 *   wechat-acp-dsh status                Check daemon status
 */

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import qrcodeTerminal from "qrcode-terminal";
import { WeixinDshBridge } from "../src/bridge.js";
import { login as wechatLogin, loadToken as loadWechatToken } from "../src/weixin/auth.js";
import {
  defaultConfig,
  defaultStorageDir,
  parseQuestionTimeoutSec,
  validateCommandAliases,
  validateInstanceName,
} from "../src/config.js";
import type { WeixinDshBridgeConfig } from "../src/config.js";
import { queueInjectedMessage } from "../src/inject/queue.js";
import { DEFAULT_INJECTION_TARGET } from "../src/inject/types.js";
import packageJson from "../package.json" with { type: "json" };

function usage(): void {
  console.log(`
wechat-acp-dsh v${packageJson.version} — 用微信远程操控 dsh (DeepSeek Harness)

Usage:
  wechat-acp-dsh [options]                 Start the bridge
  wechat-acp-dsh inject --text <text>      Inject a local message into the daemon
  wechat-acp-dsh stop                      Stop a running daemon
  wechat-acp-dsh status                    Check daemon status

Options:
  --login                 Force re-login (new QR code), then keep running the bridge
  --login-only            Scan the QR, save the token, then exit (no bridge)
  --daemon                Run in background after login
  --config <file>         Config file path (JSON)
  --instance <name>       Run as a named, isolated instance.
                          Storage/token/daemon pid+log are scoped to
                          ~/.wechat-acp-dsh/instances/<name>/.
  --workspace <path|id>   Default workspace for new WeChat users
  --dsh-base-url <url>    dsh web API base URL (default: http://127.0.0.1:13080)
  --agent-preset <id>     dsh agent preset for bridge-created sessions
  --question-timeout <s>  Question timeout in seconds (10-3600, default: 60)
  --hide-tool-images      Do not forward images produced inside tool results
  --no-auto-images        Do not auto-send image paths found in replies
  --turn-end-message <t>  Send a standalone message after each completed turn
  --inbox-dir <path>      Directory to save binary files received from WeChat
  --no-inbox              Disable saving received files
  --shot-dir <path>       Directory used for /shot screenshots
  --text <text>           Message text for "inject"
  --file <path>           Read injected message text from a file
  --to <target>           Injection target (default: ${DEFAULT_INJECTION_TARGET})
  --context-token <t>     Override stored context token for "inject"
  -v, --verbose           Verbose logging
  -V, --version           Print version and exit
  -h, --help              Show this help
`);
}

async function handleInject(
  config: WeixinDshBridgeConfig,
  args: ReturnType<typeof parseArgs>,
): Promise<void> {
  if (!config.storage.injectDir) {
    throw new Error("storage.injectDir is not configured");
  }
  if (!args.injectText && !args.injectFile) {
    throw new Error("inject requires --text <text> or --file <path>");
  }
  if (args.injectText && args.injectFile) {
    throw new Error("inject accepts only one of --text or --file");
  }

  const text = args.injectFile
    ? fs.readFileSync(path.resolve(args.injectFile), "utf-8")
    : args.injectText!;

  const { job, filePath } = await queueInjectedMessage({
    injectDir: config.storage.injectDir,
    text,
    target: args.injectTo,
    contextToken: args.injectContextToken,
  });

  console.log(`Queued injection ${job.id}`);
  console.log(`Target: ${job.target}`);
  console.log(`File: ${filePath}`);
  console.log("It will be processed by any running wechat-acp-dsh instance using the same storage directory.");
}

function parseArgs(argv: string[]): {
  command?: string;
  forceLogin: boolean;
  loginOnly: boolean;
  daemon: boolean;
  configFile?: string;
  instance?: string;
  workspace?: string;
  dshBaseUrl?: string;
  agentPreset?: string;
  questionTimeout?: number;
  hideToolImages: boolean;
  noAutoImages: boolean;
  turnEndMessage?: string;
  inboxDir?: string;
  disableInbox: boolean;
  shotDir?: string;
  injectText?: string;
  injectFile?: string;
  injectTo?: string;
  injectContextToken?: string;
  verbose: boolean;
  version: boolean;
  help: boolean;
} {
  const result = {
    forceLogin: false,
    loginOnly: false,
    daemon: false,
    disableInbox: false,
    hideToolImages: false,
    noAutoImages: false,
    verbose: false,
    version: false,
    help: false,
  } as ReturnType<typeof parseArgs>;

  const args = argv.slice(2);
  let i = 0;

  if (args[0] && !args[0].startsWith("-")) {
    result.command = args[0];
    i = 1;
  }

  while (i < args.length) {
    const arg = args[i];
    switch (arg) {
      case "--login":
        result.forceLogin = true;
        break;
      case "--login-only":
        result.forceLogin = true;
        result.loginOnly = true;
        break;
      case "--daemon":
        result.daemon = true;
        break;
      case "--config":
        result.configFile = args[++i];
        break;
      case "--instance":
        result.instance = args[++i];
        break;
      case "--workspace":
        result.workspace = args[++i];
        break;
      case "--dsh-base-url":
        result.dshBaseUrl = args[++i];
        break;
      case "--agent-preset":
        result.agentPreset = args[++i];
        break;
      case "--question-timeout":
        result.questionTimeout = Number(args[++i]);
        break;
      case "--hide-tool-images":
        result.hideToolImages = true;
        break;
      case "--no-auto-images":
        result.noAutoImages = true;
        break;
      case "--turn-end-message":
        result.turnEndMessage = args[++i];
        break;
      case "--inbox-dir":
        result.inboxDir = args[++i];
        break;
      case "--no-inbox":
        result.disableInbox = true;
        break;
      case "--shot-dir":
        result.shotDir = args[++i];
        break;
      case "--text":
        result.injectText = args[++i];
        break;
      case "--file":
        result.injectFile = args[++i];
        break;
      case "--to":
        result.injectTo = args[++i];
        break;
      case "--context-token":
        result.injectContextToken = args[++i];
        break;
      case "-v":
      case "--verbose":
        result.verbose = true;
        break;
      case "-V":
      case "--version":
        result.version = true;
        break;
      case "-h":
      case "--help":
        result.help = true;
        break;
      default:
        if (arg?.startsWith("-")) {
          console.error(`Unknown option: ${arg}`);
          process.exit(1);
        }
        if (result.command === undefined) {
          result.command = arg;
        } else {
          console.error(`Unexpected argument: ${arg}`);
          process.exit(1);
        }
    }
    i++;
  }

  return result;
}

function loadConfigFile(filePath: string): Partial<WeixinDshBridgeConfig> {
  const content = fs.readFileSync(filePath, "utf-8");
  return JSON.parse(content) as Partial<WeixinDshBridgeConfig>;
}

/**
 * Shallow-merge only non-null/non-undefined values from `source` into
 * `target`. JSON config files may spell "keep the default" as `null`.
 */
function mergeDefined<T extends Record<string, unknown>>(target: T, source: Partial<T> | undefined): void {
  if (!source) return;
  for (const [key, value] of Object.entries(source)) {
    if (value !== null && value !== undefined) {
      (target as Record<string, unknown>)[key] = value;
    }
  }
}

function handleStop(config: WeixinDshBridgeConfig): void {
  const pidFile = config.daemon.pidFile;
  if (!fs.existsSync(pidFile)) {
    console.log("No daemon running (no PID file found)");
    return;
  }

  const pid = parseInt(fs.readFileSync(pidFile, "utf-8").trim(), 10);
  try {
    process.kill(pid, "SIGTERM");
    fs.unlinkSync(pidFile);
    console.log(`Stopped daemon (PID ${pid})`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") {
      fs.unlinkSync(pidFile);
      console.log(`Daemon not running (stale PID ${pid}), cleaned up`);
    } else {
      console.error(`Failed to stop daemon: ${String(err)}`);
    }
  }
}

function handleStatus(config: WeixinDshBridgeConfig): void {
  const pidFile = config.daemon.pidFile;
  if (!fs.existsSync(pidFile)) {
    console.log("Not running");
    return;
  }

  const pid = parseInt(fs.readFileSync(pidFile, "utf-8").trim(), 10);
  try {
    process.kill(pid, 0);
    console.log(`Running (PID ${pid})`);
  } catch {
    console.log(`Not running (stale PID ${pid})`);
    fs.unlinkSync(pidFile);
  }
}

function daemonize(config: WeixinDshBridgeConfig): void {
  const logFile = config.daemon.logFile;
  const pidFile = config.daemon.pidFile;

  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });

  const out = fs.openSync(logFile, "a");
  const err = fs.openSync(logFile, "a");

  const args = process.argv.slice(1).filter((a) => a !== "--daemon");
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: ["ignore", out, err],
    env: { ...process.env, WECHAT_ACP_DSH_DAEMON: "1" },
    windowsHide: true,
  });

  child.unref();
  fs.writeFileSync(pidFile, String(child.pid), "utf-8");
  console.log(`Daemon started (PID ${child.pid})`);
  console.log(`Logs: ${logFile}`);
  console.log(`PID file: ${pidFile}`);
  process.exit(0);
}

function renderQrInTerminal(url: string): void {
  qrcodeTerminal.generate(url, { small: true }, (qr: string) => {
    console.log(qr);
  });
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv);

  if (args.version) {
    console.log(packageJson.version);
    process.exit(0);
  }

  if (args.help) {
    usage();
    process.exit(0);
  }

  if (args.instance !== undefined) {
    try {
      validateInstanceName(args.instance);
    } catch (err) {
      console.error(`Error: ${(err as Error).message}`);
      process.exit(1);
    }
  }

  const config = defaultConfig({ instance: args.instance });

  // Load config file if specified
  let configFileSetInboxDir = false;
  let configFileSetStateFile = false;
  let configFileSetInjectDir = false;
  let configFileSetSessionMapFile = false;
  let configFileSetShotDir = false;
  if (args.configFile) {
    const fileConfig = loadConfigFile(args.configFile);
    mergeDefined(config.wechat, fileConfig.wechat);
    mergeDefined(config.dsh, fileConfig.dsh);
    mergeDefined(config.session, fileConfig.session);
    mergeDefined(config.daemon, fileConfig.daemon);
    if (Object.prototype.hasOwnProperty.call(fileConfig, "commandAliases")) {
      config.commandAliases = fileConfig.commandAliases;
    }
    if (
      fileConfig.storage &&
      Object.prototype.hasOwnProperty.call(fileConfig.storage, "inboxDir")
    ) {
      configFileSetInboxDir = true;
    }
    if (
      fileConfig.storage &&
      Object.prototype.hasOwnProperty.call(fileConfig.storage, "stateFile")
    ) {
      configFileSetStateFile = true;
    }
    if (
      fileConfig.storage &&
      Object.prototype.hasOwnProperty.call(fileConfig.storage, "injectDir")
    ) {
      configFileSetInjectDir = true;
    }
    if (
      fileConfig.storage &&
      Object.prototype.hasOwnProperty.call(fileConfig.storage, "sessionMapFile")
    ) {
      configFileSetSessionMapFile = true;
    }
    if (
      fileConfig.dsh &&
      Object.prototype.hasOwnProperty.call(fileConfig.dsh, "shotDir")
    ) {
      configFileSetShotDir = true;
    }
    mergeDefined(config.storage, fileConfig.storage);
  }

  // CLI --instance always wins over config-file storage.dir.
  if (args.instance) {
    config.storage.instance = args.instance;
    config.storage.dir = defaultStorageDir(args.instance);
    config.daemon.logFile = path.join(config.storage.dir, "wechat-acp-dsh.log");
    config.daemon.pidFile = path.join(config.storage.dir, "daemon.pid");
  }

  // inboxDir precedence: --no-inbox > --inbox-dir > config file > default
  if (args.disableInbox) {
    config.storage.inboxDir = null;
  } else if (args.inboxDir) {
    config.storage.inboxDir = path.resolve(args.inboxDir);
  } else if (configFileSetInboxDir) {
    if (config.storage.inboxDir && !path.isAbsolute(config.storage.inboxDir)) {
      config.storage.inboxDir = path.resolve(config.storage.inboxDir);
    }
  } else {
    config.storage.inboxDir = path.join(config.storage.dir, "inbox");
  }

  // stateFile / injectDir / sessionMapFile: config-file value (relative →
  // absolute) or re-derived default from the final storage.dir.
  if (configFileSetStateFile) {
    if (config.storage.stateFile && !path.isAbsolute(config.storage.stateFile)) {
      config.storage.stateFile = path.resolve(config.storage.stateFile);
    }
  } else {
    config.storage.stateFile = path.join(config.storage.dir, "state.json");
  }

  if (configFileSetInjectDir) {
    if (config.storage.injectDir && !path.isAbsolute(config.storage.injectDir)) {
      config.storage.injectDir = path.resolve(config.storage.injectDir);
    }
  } else {
    config.storage.injectDir = path.join(config.storage.dir, "inject");
  }

  if (configFileSetSessionMapFile) {
    if (config.storage.sessionMapFile && !path.isAbsolute(config.storage.sessionMapFile)) {
      config.storage.sessionMapFile = path.resolve(config.storage.sessionMapFile);
    }
  } else {
    config.storage.sessionMapFile = path.join(config.storage.dir, "session-map.json");
  }

  // shotDir: config-file/CLI value or re-derived default.
  if (args.shotDir) {
    config.dsh.shotDir = path.resolve(args.shotDir);
  } else if (configFileSetShotDir) {
    if (!path.isAbsolute(config.dsh.shotDir)) {
      config.dsh.shotDir = path.resolve(config.dsh.shotDir);
    }
  } else {
    config.dsh.shotDir = path.join(config.storage.dir, "shots");
  }

  // CLI overrides
  if (args.workspace) config.dsh.defaultWorkspace = args.workspace;
  if (args.dshBaseUrl) config.dsh.baseUrl = args.dshBaseUrl;
  if (args.agentPreset) config.dsh.agentPreset = args.agentPreset;
  if (args.hideToolImages) config.dsh.showToolImages = false;
  if (args.noAutoImages) config.dsh.autoSendImagePaths = false;
  if (args.turnEndMessage !== undefined) {
    config.session.turnEndMessage = args.turnEndMessage;
  }
  if (args.questionTimeout !== undefined) {
    try {
      config.dsh.questionTimeoutSec = parseQuestionTimeoutSec(args.questionTimeout);
    } catch (err) {
      console.error(`Error: ${(err as Error).message}`);
      process.exit(1);
    }
  }

  try {
    validateCommandAliases(config.commandAliases);
  } catch (err) {
    console.error(`Error: ${(err as Error).message}`);
    process.exit(1);
  }

  // Handle subcommands
  if (args.command === "inject") {
    await handleInject(config, args);
    return;
  }
  if (args.command === "stop") {
    handleStop(config);
    return;
  }
  if (args.command === "status") {
    handleStatus(config);
    return;
  }
  if (args.command !== undefined) {
    console.error(`Error: unknown subcommand ${args.command}\n`);
    usage();
    process.exit(1);
  }

  config.daemon.enabled = args.daemon;

  if (args.daemon && !process.env.WECHAT_ACP_DSH_DAEMON) {
    daemonize(config);
    return;
  }

  // --login-only: scan the QR, save the token, exit (for login.ps1 and the
  // service login flow — the bridge itself is not started).
  if (args.loginOnly) {
    const existing = loadWechatToken(config.storage.dir);
    if (existing) {
      console.log(`Already logged in as ${existing.accountId} (saved at ${existing.savedAt}). Token file: ${config.storage.dir}`);
      process.exit(0);
    }
    const token = await wechatLogin({
      baseUrl: config.wechat.baseUrl,
      botType: config.wechat.botType,
      storageDir: config.storage.dir,
      log: console.log,
      renderQrUrl: renderQrInTerminal,
    });
    console.log(`Login successful! Bot: ${token.accountId}`);
    console.log(`Token saved to ${config.storage.dir}. Start the bridge with: wechat-acp-dsh ${args.configFile ? `--config ${args.configFile} ` : ""}${args.instance ? `--instance ${args.instance} ` : ""}${args.workspace ? `--workspace ${args.workspace}` : ""}`);
    process.exit(0);
  }

  // Create and start bridge
  const bridge = new WeixinDshBridge(config, (msg) => {
    const ts = new Date().toISOString().substring(11, 19);
    console.log(`[${ts}] ${msg}`);
  });

  const shutdown = async () => {
    await bridge.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  try {
    await bridge.start({
      forceLogin: args.forceLogin,
      renderQrUrl: renderQrInTerminal,
    });
  } catch (err) {
    if ((err as Error).message === "aborted") {
      // Normal shutdown
    } else {
      console.error(`Fatal: ${String(err)}`);
      process.exit(1);
    }
  }
}

main().catch((err) => {
  console.error(`Fatal: ${String(err)}`);
  process.exit(1);
});
