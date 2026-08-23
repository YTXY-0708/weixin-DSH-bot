/**
 * Persistent mapping: one WeChat user ↔ one bound dsh session/workspace.
 *
 * Survives bridge restarts; the JSON file lives under the bridge storage
 * directory (sessionMapFile). Writes are serialized through a promise
 * chain and committed atomically (tmp + rename).
 */

import fs from "node:fs/promises";
import path from "node:path";

const MAP_VERSION = 1;
const MAX_BOUND_USERS = 200;

export interface BoundSession {
  sessionId: string;
  workspaceId?: string;
  updatedAt: string;
}

export interface SessionMapData {
  version: number;
  /** Workspace id used when a new user sends their first message. */
  defaultWorkspaceId?: string;
  users: Record<string, BoundSession>;
}

export class DshSessionMap {
  private data: SessionMapData = { version: MAP_VERSION, users: {} };
  private writeChain: Promise<void> = Promise.resolve();
  private loaded = false;

  constructor(private readonly filePath: string) {}

  async load(): Promise<void> {
    try {
      const raw = await fs.readFile(this.filePath, "utf-8");
      const parsed = JSON.parse(raw) as Partial<SessionMapData>;
      this.data = {
        version: MAP_VERSION,
        users: {},
        ...(parsed.defaultWorkspaceId ? { defaultWorkspaceId: parsed.defaultWorkspaceId } : {}),
        ...(parsed.users && typeof parsed.users === "object" ? { users: parsed.users } : {}),
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      this.data = { version: MAP_VERSION, users: {} };
    }
    this.loaded = true;
  }

  get isLoaded(): boolean {
    return this.loaded;
  }

  get(userId: string): BoundSession | undefined {
    return this.data.users[userId];
  }

  list(): Array<{ userId: string; binding: BoundSession }> {
    return Object.entries(this.data.users)
      .map(([userId, binding]) => ({ userId, binding }))
      .sort((left, right) => right.binding.updatedAt.localeCompare(left.binding.updatedAt));
  }

  bind(userId: string, binding: { sessionId?: string; workspaceId?: string }): Promise<void> {
    return this.update((data) => {
      data.users[userId] = {
        sessionId: binding.sessionId ?? "",
        ...(binding.workspaceId ? { workspaceId: binding.workspaceId } : {}),
        updatedAt: new Date().toISOString(),
      };
      this.pruneUsers(data);
    });
  }

  unbind(userId: string): Promise<void> {
    return this.update((data) => {
      delete data.users[userId];
    });
  }

  get defaultWorkspaceId(): string | undefined {
    return this.data.defaultWorkspaceId;
  }

  setDefaultWorkspace(workspaceId: string): Promise<void> {
    return this.update((data) => {
      data.defaultWorkspaceId = workspaceId;
    });
  }

  private pruneUsers(data: SessionMapData): void {
    const entries = Object.entries(data.users);
    if (entries.length <= MAX_BOUND_USERS) return;
    const keep = entries
      .sort(([, left], [, right]) => right.updatedAt.localeCompare(left.updatedAt))
      .slice(0, MAX_BOUND_USERS);
    data.users = Object.fromEntries(keep);
  }

  private update(mutate: (data: SessionMapData) => void): Promise<void> {
    mutate(this.data);
    const snapshot = JSON.stringify(this.data, null, 2) + "\n";
    const pending = this.writeChain.catch(() => {}).then(() => this.commit(snapshot));
    this.writeChain = pending;
    return pending;
  }

  private async commit(snapshot: string): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmp = path.join(
      path.dirname(this.filePath),
      `.session-map-${process.pid}-${Date.now()}.tmp`,
    );
    await fs.writeFile(tmp, snapshot, "utf-8");
    try {
      await fs.rename(tmp, this.filePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || (code !== "EEXIST" && code !== "EPERM")) {
        throw err;
      }
      await fs.rm(this.filePath, { force: true });
      await fs.rename(tmp, this.filePath);
    }
  }
}
