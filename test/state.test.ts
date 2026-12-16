import { describe, expect, it } from 'vitest';
import { StateStore, isDisabledRetryDue, statusChanged } from '../src/state';
import { FakeKV } from './helpers/fake-kv';

describe('StateStore', () => {
  it('stores and reads cursors per folder', async () => {
    const kv = new FakeKV();
    const store = new StateStore(kv as unknown as KVNamespace);

    expect(await store.getCursor('a@example.com', 'INBOX')).toBeNull();
    await store.setCursor('a@example.com', 'INBOX', { uid: 12, uidValidity: 99 });
    expect(await store.getCursor('a@example.com', 'INBOX')).toEqual({
      uid: 12,
      uidValidity: 99,
    });
    expect(await store.getCursor('a@example.com', 'Junk')).toBeNull();
  });

  it('tracks login notifications and duplicates', async () => {
    const kv = new FakeKV();
    const store = new StateStore(kv as unknown as KVNamespace);

    expect(await store.isLoginNotified('a@example.com')).toBe(false);
    await store.markLoginNotified('a@example.com');
    expect(await store.isLoginNotified('a@example.com')).toBe(true);

    expect(await store.isDuplicate('a@example.com', '<one@example.com>')).toBe(false);
    await store.markSeen('a@example.com', '<one@example.com>');
    expect(await store.isDuplicate('a@example.com', '<one@example.com>')).toBe(true);
    expect(await store.isDuplicate('a@example.com', undefined)).toBe(false);
  });

  it('stores account status', async () => {
    const kv = new FakeKV();
    const store = new StateStore(kv as unknown as KVNamespace);

    expect(await store.getStatus('a@example.com')).toBeNull();
    await store.setStatus('a@example.com', {
      email: 'a@example.com',
      lastRunAt: '2026-10-17T00:00:00.000Z',
      folders: { INBOX: { uid: 5, uidValidity: 1 } },
    });
    const status = await store.getStatus('a@example.com');
    expect(status?.email).toBe('a@example.com');
    expect(status?.folders.INBOX).toEqual({ uid: 5, uidValidity: 1 });
  });

  it('ignores lastRunAt-only changes when deciding to rewrite status', () => {
    const base = {
      email: 'a@example.com',
      lastRunAt: '2026-12-15T00:00:00.000Z',
      folders: { INBOX: { uid: 3, uidValidity: 1 } },
    };
    const later = { ...base, lastRunAt: '2026-12-15T00:01:00.000Z' };
    expect(statusChanged(base, later)).toBe(false);
    expect(statusChanged(null, later)).toBe(true);
    expect(statusChanged(base, { ...later, lastError: 'boom' })).toBe(true);
    expect(statusChanged({ ...base, lastError: 'boom' }, { ...later, lastError: 'boom' })).toBe(false);
    expect(
      statusChanged(base, { ...later, folders: { INBOX: { uid: 4, uidValidity: 1 } } }),
    ).toBe(true);
  });

  it('persists errorSince through setStatus', async () => {
    const kv = new FakeKV();
    const store = new StateStore(kv as unknown as KVNamespace);

    await store.setStatus('a@example.com', {
      email: 'a@example.com',
      lastRunAt: '2026-12-16T03:00:00.000Z',
      lastError: 'IMAP connection closed unexpectedly',
      errorSince: '2026-12-16T02:55:00.000Z',
      folders: { INBOX: { uid: 0, uidValidity: 0 } },
    });

    const status = await store.getStatus('a@example.com');
    expect(status?.errorSince).toBe('2026-12-16T02:55:00.000Z');
    expect(status?.lastError).toBe('IMAP connection closed unexpectedly');
  });

  it('schedules a daily retry for disabled mailboxes', async () => {
    const kv = new FakeKV();
    const store = new StateStore(kv as unknown as KVNamespace);
    const t0 = new Date('2026-12-16T03:49:05.000Z');

    await store.disableMailbox('a@example.com', 'Connection queue full', t0);
    const record = (await store.getDisabled())['a@example.com']!;

    expect(record.retryAt).toBe('2026-12-17T03:49:05.000Z');
    expect(isDisabledRetryDue(record, new Date(t0.getTime() + 23 * 3600 * 1000))).toBe(false);
    expect(isDisabledRetryDue(record, new Date(t0.getTime() + 24 * 3600 * 1000))).toBe(true);
  });

  it('falls back to at + 24h for a disabled record without retryAt', () => {
    const legacy = { at: '2026-12-16T03:49:05.000Z', reason: 'boom' };
    expect(isDisabledRetryDue(legacy, new Date('2026-12-17T03:00:00Z'))).toBe(false);
    expect(isDisabledRetryDue(legacy, new Date('2026-12-17T03:49:05Z'))).toBe(true);
  });
});
