/**
 * dsh events.mux subscription over the host's WebSocket downlink.
 *
 * The live dsh web server only serves /api/events.mux as a WebSocket
 * upgrade (plain GET is answered with 426). Each WebSocket text message
 * carries one server-request envelope with the mux frame as payload —
 * the same shape the browser SSE path would emit. The link is downlink
 * only: the server closes (1008) if the client sends anything.
 *
 * Uses the WebSocket client built into Node.js ≥ 22 (no dependency).
 */

import type { MuxFrame, ServerRequest } from "./types.js";

const INITIAL_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 15_000;
const RECONNECT_RESET_AFTER_MS = 60_000;

export type MuxFrameHandler = (frame: MuxFrame, envelope: ServerRequest) => void;
export type ReconnectHandler = () => void;

export interface DshEventStreamOptions {
  baseUrl: string;
  log?: (msg: string) => void;
  onFrame?: MuxFrameHandler;
  /** Called after a connection (re)establishes; consumers re-read history. */
  onReconnect?: ReconnectHandler;
  /** Called when a running connection drops; consumers pause event-based delivery. */
  onDisconnect?: () => void;
}

export class DshEventStream {
  private readonly wsUrl: string;
  private readonly log: (msg: string) => void;
  private onFrame?: MuxFrameHandler;
  private onReconnect?: ReconnectHandler;
  private onDisconnect?: () => void;

  private socket: WebSocket | null = null;
  private backoffTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private backoffMs = INITIAL_BACKOFF_MS;
  private lastConnectedAt = 0;
  private generation = 0;

  constructor(options: DshEventStreamOptions) {
    const base = options.baseUrl.replace(/\/+$/, "");
    this.wsUrl = base.replace(/^http/, "ws") + "/api/events.mux";
    this.log = options.log ?? (() => {});
    this.onFrame = options.onFrame;
    this.onReconnect = options.onReconnect;
    this.onDisconnect = options.onDisconnect;
  }

  /** Replace the frame/reconnect/disconnect handlers (used by late wiring). */
  setHandlers(handlers: {
    onFrame?: MuxFrameHandler;
    onReconnect?: ReconnectHandler;
    onDisconnect?: () => void;
  }): void {
    this.onFrame = handlers.onFrame ?? this.onFrame;
    this.onReconnect = handlers.onReconnect ?? this.onReconnect;
    this.onDisconnect = handlers.onDisconnect ?? this.onDisconnect;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.loop();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.generation++;
    if (this.backoffTimer) {
      clearTimeout(this.backoffTimer);
      this.backoffTimer = null;
    }
    const socket = this.socket;
    this.socket = null;
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.close(1000, "bridge shutdown");
    } else if (socket) {
      socket.close();
    }
  }

  private async loop(): Promise<void> {
    while (this.running) {
      const generation = ++this.generation;
      const connected = await this.openOnce(generation);
      if (!connected || generation !== this.generation || !this.running) return;
      this.onDisconnect?.();

      const waitMs = this.nextBackoff();
      this.log(`events.mux reconnecting in ${Math.round(waitMs / 1000)}s...`);
      await new Promise<void>((resolve) => {
        this.backoffTimer = setTimeout(resolve, waitMs);
      });
      this.backoffTimer = null;
    }
  }

  /** Open one WebSocket and pump until it closes. Resolves false when aborted. */
  private openOnce(generation: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const socket = new WebSocket(this.wsUrl);
      this.socket = socket;
      let settled = false;

      const finish = (connected: boolean) => {
        if (settled) return;
        settled = true;
        if (this.socket === socket) this.socket = null;
        resolve(connected);
      };

      const isCurrent = () => this.running && generation === this.generation;

      socket.onopen = () => {
        if (!isCurrent()) {
          socket.close();
          return;
        }
        this.connected();
        this.log("events.mux connected");
        this.onReconnect?.();
      };

      socket.onmessage = (event: MessageEvent) => {
        if (!isCurrent()) return;
        let envelope: ServerRequest<MuxFrame>;
        try {
          envelope = JSON.parse(String(event.data)) as ServerRequest<MuxFrame>;
        } catch {
          this.log("events.mux: skipping unparseable frame");
          return;
        }
        if (
          envelope.type !== "server-request" ||
          typeof envelope.payload !== "object" ||
          envelope.payload === null
        ) {
          this.log("events.mux: skipping non-server-request frame");
          return;
        }
        try {
          this.onFrame?.(envelope.payload, envelope);
        } catch (err) {
          this.log(`events.mux: frame handler failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      };

      socket.onclose = () => {
        finish(true);
      };

      socket.onerror = () => {
        // onclose always follows onerror in the WebSocket lifecycle.
      };
    });
  }

  private connected(): void {
    const now = Date.now();
    if (now - this.lastConnectedAt > RECONNECT_RESET_AFTER_MS) {
      this.backoffMs = INITIAL_BACKOFF_MS;
    }
    this.lastConnectedAt = now;
  }

  private nextBackoff(): number {
    const waitMs = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
    return waitMs;
  }
}
