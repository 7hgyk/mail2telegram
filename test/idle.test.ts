import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig, Env } from '../src/env';
import { windowAll } from '../src/idle';
import { StateStore } from '../src/state';
import { FakeKV } from './helpers/fake-kv';
import { FakeImapServer } from './helpers/fake-imap';

const RAW = [
  'From: Alice <alice@example.com>',
  'To: test@example.com',
  'Subject: hello',
  'Date: Sat, 17 Oct 2026 10:00:00 +0800',
  'Message-ID: <hello@example.com>',
  'MIME-Version: 1.0',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'hello body',
].join('\r\n');

function makeConfig(port: number): AppConfig {
  return {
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
    verification: {
      enabled: false,
      webdavUrl: '',
      webdavUsername: '',
      webdavPassword: '',
      webdavPath: 'SyncClipboard.json',
    },
    mailboxes: [
      {
        id: 'test@example.com',
        email: 'test@example.com',
        password: 'secret',
        host: '127.0.0.1',
        port,
        folders: ['INBOX'],
      },
    ],
  };
}

let server: FakeImapServer;
let kv: FakeKV;

beforeEach(async () => {
  server = new FakeImapServer();
  server.addFolder('INBOX', 1000);
  server.addMessage('INBOX', 1, RAW);
  await server.start();
  kv = new FakeKV();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{"ok":true}', { status: 200 })));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await server.close();
});

function env(): Env {
  return { MAIL2TG_KV: kv as unknown as KVNamespace };
}

function options() {
  return { mode: 'idle' as const, windowMs: 300, intervalMs: 100, allowPrivateRemote: true };
}

describe('windowAll probe', () => {
  it('probes a disabled mailbox whose retryAt is due and removes the disable marker on success', async () => {
    const store = new StateStore(kv as unknown as KVNamespace);
    await store.disableMailbox('test@example.com', 'offline', new Date(Date.now() - 25 * 3600 * 1000));

    const summary = await windowAll(env(), makeConfig(server.port), options());

    expect(summary.mailboxes).toHaveLength(1);
    const fresh = new StateStore(kv as unknown as KVNamespace);
    expect(await fresh.isDisabled('test@example.com')).toBe(false);
  });

  it('does not run a disabled mailbox before retryAt', async () => {
    const store = new StateStore(kv as unknown as KVNamespace);
    await store.disableMailbox('test@example.com', 'offline');

    const summary = await windowAll(env(), makeConfig(server.port), options());

    expect(summary.mailboxes).toHaveLength(0);
    const fresh = new StateStore(kv as unknown as KVNamespace);
    expect(await fresh.isDisabled('test@example.com')).toBe(true);
  });
});
