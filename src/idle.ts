import type { AppConfig, Env, Mailbox } from './env';
import { ImapClient } from './imap/client';
import type { FolderInfo } from './imap/parser';
import {
  buildLoginMessage,
  handleMailboxFailure,
  pollFolder,
  resolveFolders,
  settleMailboxProbe,
  type FolderSummary,
  type MailboxSummary,
} from './poll';
import {
  StateStore,
  isDisabledRetryDue,
  statusChanged,
  type AccountStatus,
} from './state';
import {
  makeSenderOptions,
  sendTelegramText,
  telegramErrorForLog,
  type TelegramSenderOptions,
} from './telegram';
import { errorMessage, sleep } from './util';

const DISCOVERY_BUDGET_MS = 30_000;
const POST_WINDOW_BUDGET_MS = 30_000;
const FALLBACK_POLL_INTERVAL_MS = 20_000;

export interface IdleOptions {
  windowMs?: number;
  /** Test-only escape hatch, mirrors PollDeps.allowPrivateRemote. */
  allowPrivateRemote?: boolean;
}

export interface WindowOptions {
  mode: 'idle' | 'poll';
  windowMs: number;
  intervalMs: number;
  allowPrivateRemote?: boolean;
}

export interface WindowSummary {
  startedAt: string;
  finishedAt: string;
  listenMode: 'idle' | 'poll';
  windowSeconds: number;
  intervalSeconds: number;
  mailboxes: MailboxSummary[];
}

export type IdleSummary = WindowSummary;

function mergeSummary(target: FolderSummary, next: FolderSummary): void {
  target.newMessages += next.newMessages;
  target.forwarded += next.forwarded;
  target.skipped += next.skipped;
  target.lastUid = next.lastUid;
  target.uidValidity = next.uidValidity;
  target.remaining = next.remaining;
  if (next.error) {
    target.error = next.error;
  }
}

async function runWithConcurrency<T>(
  tasks: Array<() => Promise<T>>,
  limit: number,
): Promise<T[]> {
  const results = new Array<T>(tasks.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= tasks.length) {
        return;
      }
      results[index] = await tasks[index]!();
    }
  }

  const workers = Array.from(
    { length: Math.min(Math.max(1, limit), tasks.length) },
    () => worker(),
  );
  await Promise.all(workers);
  return results;
}

function clientFor(
  mailbox: Mailbox,
  config: AppConfig,
  deadline: number,
  allowPrivateRemote = false,
): ImapClient {
  return new ImapClient({
    host: mailbox.host,
    port: mailbox.port,
    deadline,
    maxLiteralBytes: Math.min(config.maxEmailBytes + 2 * 1024 * 1024, 32 * 1024 * 1024),
    allowPrivateRemote,
  });
}

async function persistStatus(
  store: StateStore,
  mailbox: Mailbox,
  status: AccountStatus,
): Promise<void> {
  try {
    await store.setStatus(mailbox.id, status);
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'status-write-failed',
        mailbox: mailbox.email,
        error: errorMessage(error),
      }),
    );
  }
}

async function sendLoginNotification(
  config: AppConfig,
  mailbox: Mailbox,
  store: StateStore,
  sender: TelegramSenderOptions,
): Promise<boolean> {
  if (!config.loginNotify || (await store.isLoginNotified(mailbox.id))) {
    return false;
  }
  try {
    await sendTelegramText(sender, config.chatId, buildLoginMessage(config, mailbox));
    await store.markLoginNotified(mailbox.id);
    return true;
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'login-notification-failed',
        mailbox: mailbox.email,
        error: telegramErrorForLog(error, config.telegramToken),
      }),
    );
    return false;
  }
}

async function watchFolder(
  config: AppConfig,
  mailbox: Mailbox,
  folder: FolderInfo,
  store: StateStore,
  sender: TelegramSenderOptions,
  options: WindowOptions,
  reusable?: ImapClient,
): Promise<FolderSummary> {
  const summary: FolderSummary = {
    name: folder.name,
    isJunk: folder.name.toUpperCase() !== 'INBOX',
    newMessages: 0,
    forwarded: 0,
    skipped: 0,
    lastUid: 0,
    uidValidity: 0,
    remaining: 0,
  };

  const client =
    reusable ??
    clientFor(
      mailbox,
      config,
      Date.now() + options.windowMs + POST_WINDOW_BUDGET_MS,
      options.allowPrivateRemote ?? false,
    );
  let useIdle = false;

  try {
    if (!reusable) {
      await client.connect();
      await client.login(mailbox.email, mailbox.password);
    }
    mergeSummary(summary, await pollFolder(client, mailbox, folder, config, sender, store));

    const endAt = Date.now() + options.windowMs;
    useIdle = options.mode === 'idle' && client.capabilities.has('IDLE');

    while (Date.now() < endAt) {
      if (useIdle) {
        try {
          await client.startIdle();
        } catch {
          useIdle = false;
          continue;
        }

        try {
          await client.waitForIdleEvent(Math.max(1, endAt - Date.now()));
        } catch (error) {
          summary.error = errorMessage(error);
          break;
        }

        if (Date.now() >= endAt) {
          break;
        }
      } else {
        const wait = Math.min(options.intervalMs, Math.max(1, endAt - Date.now()));
        if (wait <= 0) {
          break;
        }
        await sleep(wait);
        if (Date.now() >= endAt) {
          break;
        }
      }

      try {
        mergeSummary(
          summary,
          await pollFolder(client, mailbox, folder, config, sender, store),
        );
      } catch (error) {
        summary.error = errorMessage(error);
        break;
      }
    }
  } catch (error) {
    summary.error = errorMessage(error);
  } finally {
    await client.close();
  }

  return summary;
}

async function idleAccount(
  config: AppConfig,
  mailbox: Mailbox,
  store: StateStore,
  sender: TelegramSenderOptions,
  options: WindowOptions,
  now: Date,
  probing = false,
): Promise<MailboxSummary> {
  const summary: MailboxSummary = { email: mailbox.email, folders: [] };
  const previous = await store.getStatus(mailbox.id);
  const status: AccountStatus = {
    email: mailbox.email,
    lastRunAt: now.toISOString(),
    folders: { ...(previous?.folders ?? {}) },
  };
  const discovery = clientFor(
    mailbox,
    config,
    Date.now() + Math.max(DISCOVERY_BUDGET_MS, options.windowMs + POST_WINDOW_BUDGET_MS),
    options.allowPrivateRemote ?? false,
  );
  let folders: FolderInfo[] = [];

  try {
    await discovery.connect();
    await discovery.login(mailbox.email, mailbox.password);
    await sendLoginNotification(config, mailbox, store, sender);
    folders = resolveFolders(mailbox, await discovery.list());
  } catch (error) {
    const message = telegramErrorForLog(error, config.telegramToken);
    summary.error = message;
    status.lastError = message;
    console.error(
      JSON.stringify({ event: 'idle-discovery-failed', mailbox: mailbox.email, error: message }),
    );
    await discovery.close();
    if (!probing) {
      await handleMailboxFailure(config, mailbox, status, previous, store, sender, now);
    }
    if (statusChanged(previous, status)) {
      await persistStatus(store, mailbox, status);
    }
    return summary;
  }

  // Reuse the discovery connection for the first folder instead of closing it
  // and opening a fresh TCP+TLS+login for the same mailbox in the same window.
  let reusable: ImapClient | null = discovery;
  if (folders.length === 0) {
    await discovery.close();
    reusable = null;
  }

  const tasks = folders.map(
    (folder, index) => async (): Promise<FolderSummary> => {
      const existing = index === 0 ? reusable ?? undefined : undefined;
      if (index === 0) {
        reusable = null;
      }
      try {
        return await watchFolder(config, mailbox, folder, store, sender, options, existing);
      } catch (error) {
        return {
          name: folder.name,
          isJunk: folder.name.toUpperCase() !== 'INBOX',
          newMessages: 0,
          forwarded: 0,
          skipped: 0,
          lastUid: 0,
          uidValidity: 0,
          remaining: 0,
          error: errorMessage(error),
        };
      }
    },
  );

  const folderResults = await runWithConcurrency(tasks, 6);
  for (const folderSummary of folderResults) {
    summary.folders.push(folderSummary);
    status.folders[folderSummary.name] = {
      uid: folderSummary.lastUid,
      uidValidity: folderSummary.uidValidity,
      ...(folderSummary.forwarded > 0 ? { lastForwardedAt: new Date().toISOString() } : {}),
    };
    if (folderSummary.error) {
      status.lastError = folderSummary.error;
    }
    console.log(
      JSON.stringify({
        event: 'idle-folder-finished',
        mailbox: mailbox.email,
        folder: folderSummary.name,
        newMessages: folderSummary.newMessages,
        forwarded: folderSummary.forwarded,
        skipped: folderSummary.skipped,
        error: folderSummary.error,
      }),
    );
  }

  if (!probing) {
    await handleMailboxFailure(config, mailbox, status, previous, store, sender, now);
  }

  const stale =
    !previous?.lastRunAt ||
    now.getTime() - Date.parse(previous.lastRunAt) > 60 * 60 * 1000;
  if (statusChanged(previous, status) || stale) {
    await persistStatus(store, mailbox, status);
  }

  return summary;
}

/**
 * Holds IMAP connections for one cron invocation. In idle mode the server
 * pushes EXISTS notifications; in poll mode the folder is checked every
 * intervalMs. Workers cannot keep a connection alive across invocations, so the
 * window should be shorter than the cron interval.
 */
export async function windowAll(
  env: Env,
  config: AppConfig,
  options: WindowOptions,
): Promise<WindowSummary> {
  if (!env.MAIL2TG_KV) {
    throw new Error('MAIL2TG_KV binding is missing');
  }
  if (!config.telegramToken && !config.dryRun) {
    throw new Error('TELEGRAM_BOT_TOKEN is not configured');
  }
  if (!config.chatId && !config.dryRun) {
    throw new Error('TELEGRAM_CHAT_ID is not configured');
  }

  const now = new Date();
  const startedAt = now.toISOString();
  const store = new StateStore(env.MAIL2TG_KV);
  const sender = makeSenderOptions(config.telegramToken, config.chatId, config.dryRun);

  const disabled = await store.getDisabled();
  const tasks = config.mailboxes
    .filter((mailbox) => {
      const record = disabled[mailbox.id];
      return !record || isDisabledRetryDue(record, now);
    })
    .map((mailbox) => async (): Promise<MailboxSummary> => {
      const probing = Boolean(disabled[mailbox.id]);
      let summary: MailboxSummary;
      try {
        summary = await idleAccount(config, mailbox, store, sender, options, now, probing);
      } catch (error) {
        const message = telegramErrorForLog(error, config.telegramToken);
        console.error(
          JSON.stringify({
            event: 'window-mailbox-crashed',
            mailbox: mailbox.email,
            error: message,
          }),
        );
        summary = { email: mailbox.email, folders: [], error: message };
      }
      if (probing) {
        await settleMailboxProbe(store, mailbox, summary);
      }
      return summary;
    },
  );

  const mailboxes = await runWithConcurrency(tasks, 4);

  return {
    startedAt,
    finishedAt: new Date().toISOString(),
    listenMode: options.mode,
    windowSeconds: Math.round(options.windowMs / 1000),
    intervalSeconds: Math.round(options.intervalMs / 1000),
    mailboxes,
  };
}

export async function idleAll(
  env: Env,
  config: AppConfig,
  options: IdleOptions = {},
): Promise<WindowSummary> {
  const windowMs = Math.max(
    10_000,
    options.windowMs ?? config.idleWindowSeconds * 1000,
  );
  return windowAll(env, config, {
    mode: 'idle',
    windowMs,
    intervalMs: FALLBACK_POLL_INTERVAL_MS,
    allowPrivateRemote: options.allowPrivateRemote ?? false,
  });
}

export async function pollWindowAll(
  env: Env,
  config: AppConfig,
): Promise<WindowSummary> {
  const windowMs = Math.max(10_000, config.pollWindowSeconds * 1000);
  const intervalMs = Math.max(5_000, config.pollIntervalSeconds * 1000);
  return windowAll(env, config, {
    mode: 'poll',
    windowMs,
    intervalMs,
  });
}
