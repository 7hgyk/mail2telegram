import { base64UrlEncode, sha256Hex } from './util';

export interface Cursor {
  uid: number;
  uidValidity: number;
}

export interface FolderStatus {
  uid: number;
  uidValidity: number;
  lastForwardedAt?: string;
}

export interface AccountStatus {
  email: string;
  lastRunAt?: string;
  lastError?: string;
  /** Set when lastError first appeared; used to decide when a mailbox is offline. */
  errorSince?: string;
  folders: Record<string, FolderStatus>;
}

export interface DisabledMailbox {
  at: string;
  reason: string;
  /** When the mailbox may be probed again (one attempt, then re-disabled on failure). */
  retryAt?: string;
}

export const MAILBOX_RETRY_MS = 24 * 60 * 60 * 1000;

export function disabledRetryAt(record: DisabledMailbox): number {
  if (record.retryAt) {
    const retry = Date.parse(record.retryAt);
    if (Number.isFinite(retry)) {
      return retry;
    }
  }
  const at = Date.parse(record.at);
  return Number.isFinite(at) ? at + MAILBOX_RETRY_MS : 0;
}

export function isDisabledRetryDue(record: DisabledMailbox, now: Date): boolean {
  return now.getTime() >= disabledRetryAt(record);
}

const SEEN_TTL_SECONDS = 7 * 24 * 60 * 60;
const STATUS_TTL_SECONDS = 30 * 24 * 60 * 60;

function folderKey(folder: string): string {
  return base64UrlEncode(folder);
}

function cursorKey(accountId: string, folder: string): string {
  return `cursor:${accountId}:${folderKey(folder)}`;
}

function statusKey(accountId: string): string {
  return `status:${accountId}`;
}

function loginKey(accountId: string): string {
  return `login:${accountId}`;
}

function seenKey(accountId: string, messageIdHash: string): string {
  return `seen:${accountId}:${messageIdHash}`;
}

const DISABLED_KEY = 'disabled:v1';

function parseDisabled(value: unknown): Record<string, DisabledMailbox> {
  const out: Record<string, DisabledMailbox> = {};
  if (typeof value !== 'object' || value === null) {
    return out;
  }
  for (const [accountId, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw !== 'object' || raw === null) {
      continue;
    }
    const record = raw as Record<string, unknown>;
    if (typeof record.at !== 'string' || typeof record.reason !== 'string') {
      continue;
    }
    out[accountId] = {
      at: record.at,
      reason: record.reason,
      ...(typeof record.retryAt === 'string' ? { retryAt: record.retryAt } : {}),
    };
  }
  return out;
}

function parseCursor(value: unknown): Cursor | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const uid = record.uid;
  const uidValidity = record.uidValidity;
  if (
    typeof uid !== 'number' ||
    !Number.isSafeInteger(uid) ||
    uid < 0 ||
    typeof uidValidity !== 'number' ||
    !Number.isSafeInteger(uidValidity) ||
    uidValidity < 0
  ) {
    return null;
  }
  return { uid, uidValidity };
}

function parseStatus(value: unknown): AccountStatus | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const record = value as Partial<AccountStatus>;
  if (typeof record.email !== 'string' || typeof record.folders !== 'object' || record.folders === null) {
    return null;
  }
  return {
    email: record.email,
    lastRunAt: typeof record.lastRunAt === 'string' ? record.lastRunAt : undefined,
    lastError: typeof record.lastError === 'string' ? record.lastError : undefined,
    errorSince: typeof record.errorSince === 'string' ? record.errorSince : undefined,
    folders: record.folders,
  };
}

/**
 * KV-backed state, with a per-invocation read-through cache.
 *
 * The key layout is unchanged, so an existing deployment keeps its cursors and
 * nothing needs to be migrated.
 *
 * The cache exists because idle mode re-runs `pollFolder` after every IMAP IDLE
 * event. A 40s window can poll the same folder several times, and each of those
 * used to cost another KV read of the same unchanged cursor. Within one cron
 * invocation that number is now one.
 *
 * The cache is per StateStore instance, and every scheduled run (and every HTTP
 * request) constructs a fresh one, so a stale cursor can never survive into the
 * next invocation. Writes go through the cache too, so a read after a write
 * still sees the value this run just stored.
 *
 * Keys are deliberately kept separate per folder: `windowAll` polls folders
 * concurrently, and merging them into one key would put several writes per
 * second on the same key, which KV rejects with 429.
 */

/**
 * True when the parts of the account status that readers can observe actually
 * changed. lastRunAt is excluded on purpose: it moves on every invocation, and
 * refreshing it every minute turns a persistent error into one KV write per
 * run (1440 writes a day per broken mailbox).
 */
export function statusChanged(previous: AccountStatus | null, next: AccountStatus): boolean {
  if (!previous) {
    return true;
  }
  if (Boolean(previous.lastError) !== Boolean(next.lastError)) {
    return true;
  }
  if ((previous.errorSince ?? '') !== (next.errorSince ?? '')) {
    return true;
  }
  return JSON.stringify(previous.folders) !== JSON.stringify(next.folders);
}

export class StateStore {
  private readonly cache = new Map<string, unknown>();

  constructor(private readonly kv: KVNamespace) {}

  private async readJson<T>(key: string, parse: (value: unknown) => T): Promise<T> {
    if (this.cache.has(key)) {
      return this.cache.get(key) as T;
    }
    const raw = await this.kv.get(key, 'json');
    const parsed = parse(raw);
    this.cache.set(key, parsed);
    return parsed;
  }

  async getCursor(accountId: string, folder: string): Promise<Cursor | null> {
    return this.readJson(cursorKey(accountId, folder), parseCursor);
  }

  async setCursor(accountId: string, folder: string, cursor: Cursor): Promise<void> {
    const key = cursorKey(accountId, folder);
    const value: Cursor = { uid: cursor.uid, uidValidity: cursor.uidValidity };
    this.cache.set(key, value);
    await this.kv.put(key, JSON.stringify(value));
  }

  async isLoginNotified(accountId: string): Promise<boolean> {
    const key = loginKey(accountId);
    if (this.cache.has(key)) {
      return this.cache.get(key) === true;
    }
    const value = await this.kv.get(key);
    const notified = value !== null;
    this.cache.set(key, notified);
    return notified;
  }

  async markLoginNotified(accountId: string): Promise<void> {
    const key = loginKey(accountId);
    this.cache.set(key, true);
    await this.kv.put(key, new Date().toISOString());
  }

  async isDuplicate(accountId: string, messageId: string | undefined): Promise<boolean> {
    if (!messageId) {
      return false;
    }
    const hash = await sha256Hex(messageId);
    return (await this.kv.get(seenKey(accountId, hash))) !== null;
  }

  async markSeen(accountId: string, messageId: string | undefined): Promise<void> {
    if (!messageId) {
      return;
    }
    const hash = await sha256Hex(messageId);
    await this.kv.put(seenKey(accountId, hash), '1', { expirationTtl: SEEN_TTL_SECONDS });
  }

  async getStatus(accountId: string): Promise<AccountStatus | null> {
    return this.readJson(statusKey(accountId), parseStatus);
  }

  async setStatus(accountId: string, status: AccountStatus): Promise<void> {
    const key = statusKey(accountId);
    const safeStatus: AccountStatus = {
      email: status.email,
      lastRunAt: status.lastRunAt,
      lastError: status.lastError ? status.lastError.slice(0, 1000) : undefined,
      errorSince: status.errorSince,
      folders: status.folders,
    };
    this.cache.set(key, safeStatus);
    await this.kv.put(key, JSON.stringify(safeStatus), {
      expirationTtl: STATUS_TTL_SECONDS,
    });
  }
  async getDisabled(): Promise<Record<string, DisabledMailbox>> {
    return this.readJson(DISABLED_KEY, parseDisabled);
  }

  async isDisabled(accountId: string): Promise<boolean> {
    const disabled = await this.getDisabled();
    return Object.prototype.hasOwnProperty.call(disabled, accountId);
  }

  /**
   * Disable/enable are read-modify-write on one shared key. Folders and
   * mailboxes run concurrently inside a window, so chain the mutations to
   * avoid two disables racing and losing one entry.
   */
  private disabledChain: Promise<void> = Promise.resolve();

  private withDisabledLock<T>(task: () => Promise<T>): Promise<T> {
    const run = this.disabledChain.then(task, task);
    this.disabledChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async disableMailbox(accountId: string, reason: string, now: Date = new Date()): Promise<void> {
    await this.withDisabledLock(async () => {
      const disabled = await this.getDisabled();
      const next: Record<string, DisabledMailbox> = {
        ...disabled,
        [accountId]: {
          at: now.toISOString(),
          reason: reason.slice(0, 300),
          retryAt: new Date(now.getTime() + MAILBOX_RETRY_MS).toISOString(),
        },
      };
      this.cache.set(DISABLED_KEY, next);
      await this.kv.put(DISABLED_KEY, JSON.stringify(next));
    });
  }

  async enableMailbox(accountId: string): Promise<void> {
    await this.withDisabledLock(async () => {
      const disabled = await this.getDisabled();
      if (!Object.prototype.hasOwnProperty.call(disabled, accountId)) {
        return;
      }
      const next = { ...disabled };
      delete next[accountId];
      this.cache.set(DISABLED_KEY, next);
      await this.kv.put(DISABLED_KEY, JSON.stringify(next));
    });
  }
}
