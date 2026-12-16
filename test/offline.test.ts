import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig, Mailbox } from '../src/env';
import { OFFLINE_DISABLE_MS, handleMailboxFailure, settleMailboxProbe } from '../src/poll';
import { StateStore, type AccountStatus } from '../src/state';
import { FakeKV } from './helpers/fake-kv';

const config: AppConfig = {
  telegramToken: '123456:ABC',
  chatId: '42',
  junkChatId: '',
  adminToken: '',
  language: 'Chinese',
  timeZone: 'Asia/Shanghai',
  maxEmailChars: 3000,
  maxEmailBytes: 10 * 1024 * 1024,
  maxMessagesPerRun: 20,
  initialSync: 'skip',
  loginNotify: false,
  dedupe: true,
  dryRun: false,
  listenMode: 'idle',
  idleWindowSeconds: 40,
  pollWindowSeconds: 45,
  pollIntervalSeconds: 20,
  mailboxes: [],
  verification: {
    enabled: false,
    webdavUrl: '',
    webdavUsername: '',
    webdavPassword: '',
    webdavPath: 'SyncClipboard.json',
  },
};

const mailbox: Mailbox = {
  id: 'a@example.com',
  email: 'a@example.com',
  password: 'secret',
  host: 'imap.example.com',
  port: 993,
};

const sender = { token: '123456:ABC', chatId: '42', dryRun: false };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('mailbox offline handling', () => {
  it('starts the timer on the first error without disabling', async () => {
    const store = new StateStore(new FakeKV() as unknown as KVNamespace);
    const now = new Date('2026-12-15T13:00:00Z');
    const status: AccountStatus = { email: mailbox.email, lastError: 'boom', folders: {} };

    const disabled = await handleMailboxFailure(config, mailbox, status, null, store, sender, now);

    expect(disabled).toBe(false);
    expect(status.errorSince).toBe(now.toISOString());
    expect(await store.isDisabled(mailbox.id)).toBe(false);
  });

  it('sends one notice and disables after the threshold', async () => {
    const sent: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: URL, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { chat_id: string; text: string };
        sent.push(body.text);
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );

    const store = new StateStore(new FakeKV() as unknown as KVNamespace);
    const previous: AccountStatus = {
      email: mailbox.email,
      lastError: 'boom',
      errorSince: '2026-12-15T12:50:00.000Z',
      folders: {},
    };
    const status: AccountStatus = { email: mailbox.email, lastError: 'boom', folders: {} };
    const now = new Date('2026-12-15T13:00:00.000Z');

    const disabled = await handleMailboxFailure(config, mailbox, status, previous, store, sender, now);

    expect(disabled).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('邮箱离线');
    expect(sent[0]).toContain('a@example.com');
    expect(await store.isDisabled(mailbox.id)).toBe(true);
    expect(OFFLINE_DISABLE_MS).toBe(5 * 60 * 1000);
  });

  it('re-enables a disabled mailbox', async () => {
    const store = new StateStore(new FakeKV() as unknown as KVNamespace);
    await store.disableMailbox(mailbox.id, 'boom');
    expect(await store.isDisabled(mailbox.id)).toBe(true);
    await store.enableMailbox(mailbox.id);
    expect(await store.isDisabled(mailbox.id)).toBe(false);
  });

  it('re-disables a probed mailbox that still fails and enables one that recovers', async () => {
    const store = new StateStore(new FakeKV() as unknown as KVNamespace);
    await store.disableMailbox(mailbox.id, 'Connection queue full', new Date('2026-12-16T03:49:05Z'));

    await settleMailboxProbe(store, mailbox, { email: mailbox.email, folders: [], error: 'still down' });
    expect(await store.isDisabled(mailbox.id)).toBe(true);
    expect((await store.getDisabled())[mailbox.id]!.retryAt).toBeTruthy();

    await settleMailboxProbe(store, mailbox, {
      email: mailbox.email,
      folders: [
        {
          name: 'INBOX',
          isJunk: false,
          newMessages: 0,
          forwarded: 0,
          skipped: 0,
          lastUid: 12,
          uidValidity: 34,
          remaining: 0,
        },
      ],
    });
    expect(await store.isDisabled(mailbox.id)).toBe(false);
  });
});
