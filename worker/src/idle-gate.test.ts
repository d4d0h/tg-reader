import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockSql = vi.fn();
vi.mock('@neondatabase/serverless', () => ({
  neon: () => mockSql,
}));

import {
  SAFETY_FALLBACK_SECS,
  STUCK_CLAIM_DELAY_SECS,
  accountStateKey,
  buildNextAccountState,
  bumpConfigVersion,
  casPutJson,
  combineConfigVersion,
  computeActionsHint,
  computeJobsHint,
  computeOutboxHint,
  etagMatchesVersion,
  getCombinedConfigVersion,
  markActionsDirty,
  markJobsDirty,
  markOutboxWork,
  readAccountState,
  readJobsState,
  shouldCheckActions,
  shouldCheckJobs,
  shouldCheckOutbox,
  type AccountState,
  type JobsState,
} from './idle-gate';
import {
  handleAckAction,
  handleAckOutbox,
  handleGetActionsPending,
  handleGetChatsConfig,
  handleGetConfig,
  handleGetOutboxDue,
  handlePoll,
  runJobs,
} from './index';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import type { Env } from './types';

function createFakeR2() {
  const store = new Map<string, { body: string; etag: string }>();
  let seq = 0;

  const bucket = {
    async get(key: string) {
      const entry = store.get(key);
      if (!entry) return null;
      return {
        etag: entry.etag,
        async json() {
          return JSON.parse(entry.body);
        },
        async text() {
          return entry.body;
        },
      };
    },
    async put(key: string, value: string, opts?: { onlyIf?: R2Conditional }) {
      const existing = store.get(key);
      const cond = opts?.onlyIf;
      if (cond) {
        if (cond.etagMatches !== undefined && existing?.etag !== cond.etagMatches) {
          return null;
        }
        if (cond.etagDoesNotMatch === '*' && existing !== undefined) {
          return null;
        }
        if (
          cond.etagDoesNotMatch !== undefined &&
          cond.etagDoesNotMatch !== '*' &&
          existing?.etag === cond.etagDoesNotMatch
        ) {
          return null;
        }
      }
      seq++;
      const etag = `etag-${seq}`;
      store.set(key, { body: value, etag });
      return { etag };
    },
    async delete(key: string) {
      store.delete(key);
    },
  } as unknown as R2Bucket;

  return { bucket, store };
}

beforeEach(() => {
  mockSql.mockReset();
});

describe('idle-gate predicates', () => {
  const baseAccount: AccountState = {
    v: 1,
    outboxDirty: false,
    outboxNextAt: null,
    outboxCheckedAt: 1000,
    actionsDirty: false,
    actionsNextAt: null,
    actionsCheckedAt: 1000,
    configVersion: 'v1',
  };

  it('shouldCheckOutbox skips when clean and wakes on dirty, nextAt, or safety fallback', () => {
    expect(shouldCheckOutbox(null, 1000)).toBe(true);
    expect(shouldCheckOutbox(baseAccount, 1030)).toBe(false);
    expect(shouldCheckOutbox({ ...baseAccount, outboxDirty: true }, 1030)).toBe(true);
    expect(shouldCheckOutbox({ ...baseAccount, outboxNextAt: 1100 }, 1099)).toBe(false);
    expect(shouldCheckOutbox({ ...baseAccount, outboxNextAt: 1100 }, 1100)).toBe(true);
    expect(shouldCheckOutbox(baseAccount, 1000 + SAFETY_FALLBACK_SECS - 1)).toBe(false);
    expect(shouldCheckOutbox(baseAccount, 1000 + SAFETY_FALLBACK_SECS)).toBe(true);
  });

  it('shouldCheckActions skips when clean and wakes on dirty, nextAt, or safety fallback', () => {
    expect(shouldCheckActions(null, 1000)).toBe(true);
    expect(shouldCheckActions(baseAccount, 1030)).toBe(false);
    expect(shouldCheckActions({ ...baseAccount, actionsDirty: true }, 1030)).toBe(true);
    expect(shouldCheckActions({ ...baseAccount, actionsNextAt: 1305 }, 1304)).toBe(false);
    expect(shouldCheckActions({ ...baseAccount, actionsNextAt: 1305 }, 1305)).toBe(true);
    expect(shouldCheckActions(baseAccount, 1000 + SAFETY_FALLBACK_SECS)).toBe(true);
  });

  it('shouldCheckJobs skips when no enabled jobs or nextDueAt is in the future', () => {
    const cleanNoJobs: JobsState = { v: 1, dirty: false, hasEnabled: false, nextDueAt: null, checkedAt: 1000 };
    expect(shouldCheckJobs(null, 1000)).toBe(true);
    expect(shouldCheckJobs(cleanNoJobs, 2000)).toBe(false);
    expect(shouldCheckJobs({ ...cleanNoJobs, dirty: true }, 2000)).toBe(true);
    expect(shouldCheckJobs(cleanNoJobs, 1000 + SAFETY_FALLBACK_SECS)).toBe(true);

    const cleanScheduled: JobsState = { v: 1, dirty: false, hasEnabled: true, nextDueAt: 5000, checkedAt: 1000 };
    expect(shouldCheckJobs(cleanScheduled, 4999)).toBe(false);
    expect(shouldCheckJobs(cleanScheduled, 5000)).toBe(true);
  });

  it('etagMatchesVersion handles strong, weak, bare, comma-separated, and wildcard values', () => {
    expect(etagMatchesVersion('"abc:0"', 'abc:0')).toBe(true);
    expect(etagMatchesVersion('W/"abc:0"', 'abc:0')).toBe(true);
    expect(etagMatchesVersion('abc:0', 'abc:0')).toBe(true);
    expect(etagMatchesVersion('"other", "abc:0"', 'abc:0')).toBe(true);
    expect(etagMatchesVersion('*', 'abc:0')).toBe(true);
    expect(etagMatchesVersion('"def:0"', 'abc:0')).toBe(false);
    expect(etagMatchesVersion(null, 'abc:0')).toBe(false);
  });
});

describe('idle-gate R2 OCC concurrency and fail-open semantics', () => {
  it('concurrent write prevents stale poller CAS from clobbering dirty flag', async () => {
    const { bucket } = createFakeR2();
    const key = accountStateKey('acct1');

    // Seed initial state
    await markOutboxWork(bucket, 'acct1', null, 1000);
    const beforePoll = await readAccountState(bucket, 'acct1');
    expect(beforePoll?.data?.outboxDirty).toBe(true);

    // Concurrent write arrives while poller is querying Neon
    await markOutboxWork(bucket, 'acct1', null, 1001);

    // Stale poller tries to clear outboxDirty using old ETag -> rejected by R2 CAS
    const cleared = await casPutJson(
      bucket,
      key,
      buildNextAccountState(beforePoll!.data, { outboxDirty: false, outboxCheckedAt: 1000 }),
      beforePoll!.etag,
    );
    expect(cleared).toBe(false);

    // Dirty flag survived!
    const after = await readAccountState(bucket, 'acct1');
    expect(after?.data?.outboxDirty).toBe(true);
  });

  it('cold-boot poller CAS (etagDoesNotMatch: *) does not clobber a concurrent first write', async () => {
    const { bucket } = createFakeR2();
    const key = accountStateKey('acct1');

    const beforePoll = await readAccountState(bucket, 'acct1');
    expect(beforePoll).toEqual({ data: null, etag: null });

    // Concurrent write creates the state object first
    await markActionsDirty(bucket, 'acct1');

    // Cold poller tries to write initial clean state -> rejected
    const cleared = await casPutJson(
      bucket,
      key,
      buildNextAccountState(null, { outboxDirty: false, actionsDirty: false, outboxCheckedAt: 1000, actionsCheckedAt: 1000 }),
      null,
    );
    expect(cleared).toBe(false);

    const after = await readAccountState(bucket, 'acct1');
    expect(after?.data?.actionsDirty).toBe(true);
  });

  it('future scheduled outbox updates outboxNextAt without waking Neon early', async () => {
    const { bucket } = createFakeR2();
    const key = accountStateKey('acct1');
    await casPutJson(
      bucket,
      key,
      {
        v: 1,
        outboxDirty: false,
        outboxNextAt: null,
        outboxCheckedAt: 1000,
        actionsDirty: false,
        actionsNextAt: null,
        actionsCheckedAt: 1000,
        configVersion: 'c1',
      },
      null,
    );

    await markOutboxWork(bucket, 'acct1', 2000, 1000);
    const s1 = await readAccountState(bucket, 'acct1');
    expect(s1?.data?.outboxDirty).toBe(false);
    expect(s1?.data?.outboxNextAt).toBe(2000);
    expect(shouldCheckOutbox(s1!.data, 1500)).toBe(false);
    expect(shouldCheckOutbox(s1!.data, 2000)).toBe(true);

    // Earlier scheduled item tightens outboxNextAt
    await markOutboxWork(bucket, 'acct1', 1600, 1000);
    const s2 = await readAccountState(bucket, 'acct1');
    expect(s2?.data?.outboxNextAt).toBe(1600);
  });

  it('global config bump changes combined version for all accounts', async () => {
    const { bucket } = createFakeR2();
    await bumpConfigVersion(bucket, 'acct1');
    await bumpConfigVersion(bucket, 'acct2');
    const v1a = await getCombinedConfigVersion(bucket, 'acct1');
    const v2a = await getCombinedConfigVersion(bucket, 'acct2');
    expect(v1a).not.toBeNull();
    expect(v2a).not.toBeNull();

    await bumpConfigVersion(bucket, 'global');
    const v1b = await getCombinedConfigVersion(bucket, 'acct1');
    const v2b = await getCombinedConfigVersion(bucket, 'acct2');
    expect(v1b).not.toBe(v1a);
    expect(v2b).not.toBe(v2a);
  });

  it('fails open when R2 throws or bucket is undefined', async () => {
    expect(await readAccountState(undefined, 'acct1')).toBeNull();
    expect(await readJobsState(undefined)).toBeNull();

    const brokenBucket = {
      async get() {
        throw new Error('R2 outage');
      },
    } as unknown as R2Bucket;
    expect(await readAccountState(brokenBucket, 'acct1')).toBeNull();
  });

  it('combineConfigVersion returns null on cold account state', () => {
    expect(combineConfigVersion(null, { v: 1, configVersion: 'g1' })).toBeNull();
  });
});

describe('Worker handlers skip Neon when R2 idle gate is clean', () => {
  it('GET /poll checks Neon once on cold boot, then skips Neon completely while idle', async () => {
    const { bucket } = createFakeR2();
    const env = { DATABASE_URL: 'postgres://mock', BACKUP_BUCKET: bucket } as unknown as Env;

    // Cold poll: claimDueOutbox, computeOutboxHint, claimPendingActions, computeActionsHint
    mockSql
      .mockResolvedValueOnce([]) // claimDueOutbox
      .mockResolvedValueOnce([{ has_due: false, next_scheduled_at: null, oldest_sending_at: null }]) // computeOutboxHint
      .mockResolvedValueOnce([]) // claimPendingActions
      .mockResolvedValueOnce([{ has_pending: false, oldest_sending_at: null }]); // computeActionsHint

    const first = await handlePoll(new Request('https://worker.test/poll'), env, 'acct1');
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      outbox: unknown[];
      actions: unknown[];
      config_version: string | null;
      config_changed: boolean;
    };
    expect(firstBody.outbox).toEqual([]);
    expect(firstBody.actions).toEqual([]);
    expect(firstBody.config_version).toBeTruthy();
    expect(firstBody.config_changed).toBe(false);
    expect(mockSql).toHaveBeenCalledTimes(4);

    // Second poll while idle -> ZERO Neon queries!
    mockSql.mockClear();
    const second = await handlePoll(
      new Request(`https://worker.test/poll?config_version=${encodeURIComponent(firstBody.config_version!)}`),
      env,
      'acct1',
    );
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as typeof firstBody;
    expect(secondBody.outbox).toEqual([]);
    expect(secondBody.actions).toEqual([]);
    expect(secondBody.config_changed).toBe(false);
    expect(mockSql).not.toHaveBeenCalled();

    // Standalone /outbox/due and /actions/pending also skip Neon while idle
    const outboxRes = await handleGetOutboxDue(new Request('https://worker.test/outbox/due'), env, 'acct1');
    expect(await outboxRes.json()).toEqual([]);
    const actionsRes = await handleGetActionsPending(new Request('https://worker.test/actions/pending'), env, 'acct1');
    expect(await actionsRes.json()).toEqual([]);
    expect(mockSql).not.toHaveBeenCalled();

    // Config change signals config_changed=true on /poll WITHOUT waking Neon
    await bumpConfigVersion(bucket, 'acct1');
    const afterCfg = await handlePoll(
      new Request(`https://worker.test/poll?config_version=${encodeURIComponent(firstBody.config_version!)}`),
      env,
      'acct1',
    );
    const afterCfgBody = (await afterCfg.json()) as typeof firstBody;
    expect(afterCfgBody.config_changed).toBe(true);
    expect(afterCfgBody.config_version).not.toBe(firstBody.config_version);
    expect(mockSql).not.toHaveBeenCalled();

    // Outbox write wakes ONLY outbox on /poll (actions stays skipped)
    await markOutboxWork(bucket, 'acct1', null, Math.floor(Date.now() / 1000));
    mockSql
      .mockResolvedValueOnce([{ id: 7, tg_chat_id: '555', text: 'hi', status: 'sending' }]) // claimDueOutbox
      .mockResolvedValueOnce([{ has_due: false, next_scheduled_at: null, oldest_sending_at: Math.floor(Date.now() / 1000) }]); // computeOutboxHint
    const afterOutbox = await handlePoll(
      new Request(`https://worker.test/poll?config_version=${encodeURIComponent(afterCfgBody.config_version!)}`),
      env,
      'acct1',
    );
    const afterOutboxBody = (await afterOutbox.json()) as typeof firstBody;
    expect(afterOutboxBody.outbox).toHaveLength(1);
    expect(afterOutboxBody.actions).toEqual([]);
    expect(mockSql).toHaveBeenCalledTimes(2); // outbox claim + outbox hint only, not actions
  });

  it('runJobs skips Neon on subsequent 15m crons when no jobs are enabled, and wakes on markJobsDirty', async () => {
    const { bucket } = createFakeR2();
    const env = { DATABASE_URL: 'postgres://mock', BACKUP_BUCKET: bucket } as unknown as Env;

    // Cold cron: getDueJobs -> [], computeJobsHint -> 0 enabled
    mockSql
      .mockResolvedValueOnce([]) // getDueJobs
      .mockResolvedValueOnce([{ enabled_count: 0, next_due_at: null }]); // computeJobsHint

    await runJobs(env);
    expect(mockSql).toHaveBeenCalledTimes(2);

    // Next 15m cron -> ZERO Neon queries!
    mockSql.mockClear();
    await runJobs(env);
    expect(mockSql).not.toHaveBeenCalled();

    // Creating/toggling a job marks jobs dirty -> next cron wakes Neon!
    await markJobsDirty(bucket);
    mockSql
      .mockResolvedValueOnce([]) // getDueJobs
      .mockResolvedValueOnce([{ enabled_count: 1, next_due_at: Math.floor(Date.now() / 1000) + 3600 }]); // computeJobsHint
    await runJobs(env);
    expect(mockSql).toHaveBeenCalledTimes(2);

    // While nextDueAt is in the future -> ZERO Neon queries!
    mockSql.mockClear();
    await runJobs(env);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('GET /config and GET /chats/config emit cache headers and return 304 without waking Neon', async () => {
    const { bucket } = createFakeR2();
    const env = { DATABASE_URL: 'postgres://mock', BACKUP_BUCKET: bucket } as unknown as Env;

    await bumpConfigVersion(bucket, 'acct1');
    const ver = await getCombinedConfigVersion(bucket, 'acct1');
    expect(ver).toBeTruthy();

    mockSql.mockResolvedValueOnce([{ key: 'sync_mode', value: 'whitelist' }]);
    const res200 = await handleGetConfig(new Request('https://worker.test/config'), env, 'acct1');
    expect(res200.status).toBe(200);
    expect(res200.headers.get('ETag')).toBe(`"${ver}"`);
    expect(res200.headers.get('X-Config-Version')).toBe(ver);
    expect(res200.headers.get('Cache-Control')).toBe('private, no-cache');
    expect(res200.headers.get('Vary')).toBe('X-Account-ID, X-Ingest-Token');

    mockSql.mockClear();
    const res304 = await handleGetConfig(
      new Request('https://worker.test/config', { headers: { 'If-None-Match': `"${ver}"` } }),
      env,
      'acct1',
    );
    expect(res304.status).toBe(304);
    expect(res304.headers.get('Cache-Control')).toBe('private, no-cache');
    expect(res304.headers.get('Vary')).toBe('X-Account-ID, X-Ingest-Token');
    expect(mockSql).not.toHaveBeenCalled();

    const chats304 = await handleGetChatsConfig(
      new Request('https://worker.test/chats/config', { headers: { 'If-None-Match': `"${ver}"` } }),
      env,
      'acct1',
    );
    expect(chats304.status).toBe(304);
    expect(chats304.headers.get('Cache-Control')).toBe('private, no-cache');
    expect(chats304.headers.get('Vary')).toBe('X-Account-ID, X-Ingest-Token');
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('handleAckOutbox requeue dirties outbox and terminal ack clears outboxNextAt', async () => {
    const { bucket } = createFakeR2();
    const env = { DATABASE_URL: 'postgres://mock', BACKUP_BUCKET: bucket } as unknown as Env;

    // Seed clean state with stuck-claim timer
    const now = Math.floor(Date.now() / 1000);
    await casPutJson(
      bucket,
      accountStateKey('acct1'),
      {
        v: 1,
        outboxDirty: false,
        outboxNextAt: now + 305,
        outboxCheckedAt: now,
        actionsDirty: false,
        actionsNextAt: null,
        actionsCheckedAt: now,
        configVersion: 'c1',
      },
      null,
    );

    // Terminal ack clears outboxNextAt immediately
    mockSql
      .mockResolvedValueOnce([{ id: 1, status: 'sent' }])
      .mockResolvedValueOnce([{ has_due: false, next_scheduled_at: null, oldest_sending_at: null }]);
    const sentRes = await handleAckOutbox(
      1,
      new Request('https://worker.test/outbox/1/ack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'sent', sent_message_id: '99' }),
      }),
      env,
      'acct1',
    );
    expect(sentRes.status).toBe(200);
    const afterSent = await readAccountState(bucket, 'acct1');
    expect(afterSent?.data?.outboxDirty).toBe(false);
    expect(afterSent?.data?.outboxNextAt).toBeNull();

    // Operator requeue (status='pending') dirties outbox
    mockSql.mockResolvedValueOnce([{ id: 2, status: 'pending' }]);
    const reqRes = await handleAckOutbox(
      2,
      new Request('https://worker.test/outbox/2/ack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'pending' }),
      }),
      env,
      'acct1',
    );
    expect(reqRes.status).toBe(200);
    const afterRequeue = await readAccountState(bucket, 'acct1');
    expect(afterRequeue?.data?.outboxDirty).toBe(true);
  });

  it('handleAckAction clears actionsNextAt on terminal ack', async () => {
    const { bucket } = createFakeR2();
    const env = { DATABASE_URL: 'postgres://mock', BACKUP_BUCKET: bucket } as unknown as Env;
    const now = Math.floor(Date.now() / 1000);
    await casPutJson(
      bucket,
      accountStateKey('acct1'),
      {
        v: 1,
        outboxDirty: false,
        outboxNextAt: null,
        outboxCheckedAt: now,
        actionsDirty: false,
        actionsNextAt: now + 305,
        actionsCheckedAt: now,
        configVersion: 'c1',
      },
      null,
    );

    mockSql
      .mockResolvedValueOnce([{ id: 3 }])
      .mockResolvedValueOnce([{ has_pending: false, oldest_sending_at: null }]);
    const res = await handleAckAction(
      3,
      new Request('https://worker.test/actions/3/ack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'done' }),
      }),
      env,
      'acct1',
    );
    expect(res.status).toBe(200);
    const after = await readAccountState(bucket, 'acct1');
    expect(after?.data?.actionsNextAt).toBeNull();
  });

  it('preserves already-claimed rows when hint queries or secondary poll claims throw', async () => {
    const { bucket } = createFakeR2();
    const env = { DATABASE_URL: 'postgres://mock', BACKUP_BUCKET: bucket } as unknown as Env;

    // handleGetOutboxDue: claim succeeds, hint throws -> still returns 200 with claimed item
    mockSql
      .mockResolvedValueOnce([{ id: 10, tg_chat_id: '555', text: 'hi', status: 'sending' }])
      .mockRejectedValueOnce(new Error('transient neon hiccup'));
    const outboxRes = await handleGetOutboxDue(new Request('https://worker.test/outbox/due'), env, 'acct1');
    expect(outboxRes.status).toBe(200);
    expect(await outboxRes.json()).toHaveLength(1);

    // handleGetActionsPending: claim succeeds, hint throws -> still returns 200 with claimed action
    mockSql
      .mockResolvedValueOnce([{ id: 11, action: 'edit', tg_chat_id: '555', tg_message_id: '1' }])
      .mockRejectedValueOnce(new Error('transient neon hiccup'));
    const actRes = await handleGetActionsPending(new Request('https://worker.test/actions/pending'), env, 'acct1');
    expect(actRes.status).toBe(200);
    expect(await actRes.json()).toHaveLength(1);

    // handlePoll: outbox claims 1 row, actions claim throws -> returns 200 with claimed outbox (not 500!)
    mockSql
      .mockResolvedValueOnce([{ id: 12, tg_chat_id: '555', text: 'hello', status: 'sending' }])
      .mockResolvedValueOnce([{ has_due: false, next_scheduled_at: null, oldest_sending_at: 1000 }])
      .mockRejectedValueOnce(new Error('actions DB blip'));
    const pollRes = await handlePoll(new Request('https://worker.test/poll'), env, 'acct1');
    expect(pollRes.status).toBe(200);
    const pollBody = (await pollRes.json()) as { outbox: unknown[]; actions: unknown[] };
    expect(pollBody.outbox).toHaveLength(1);
    expect(pollBody.actions).toEqual([]);
  });

  it('handlePoll returns config_version=null when global config read fails or cold-boot CAS fails', async () => {
    const { bucket, store } = createFakeR2();
    // Inject a failure only on _state/config-global.json
    const flakyGlobalBucket = {
      async get(key: string) {
        if (key === '_state/config-global.json') throw new Error('R2 global blip');
        return (bucket as unknown as { get(k: string): Promise<unknown> }).get(key);
      },
      put: bucket.put.bind(bucket),
      delete: bucket.delete.bind(bucket),
    } as unknown as R2Bucket;

    const now = Math.floor(Date.now() / 1000);
    await casPutJson(
      bucket,
      accountStateKey('acct1'),
      {
        v: 1,
        outboxDirty: false,
        outboxNextAt: null,
        outboxCheckedAt: now,
        actionsDirty: false,
        actionsNextAt: null,
        actionsCheckedAt: now,
        configVersion: 'a1',
      },
      null,
    );

    const env1 = { DATABASE_URL: 'postgres://mock', BACKUP_BUCKET: flakyGlobalBucket } as unknown as Env;
    const res1 = await handlePoll(new Request('https://worker.test/poll?config_version=a1:g1'), env1, 'acct1');
    const body1 = (await res1.json()) as { config_version: string | null; config_changed: boolean };
    expect(body1.config_version).toBeNull();
    expect(body1.config_changed).toBe(false);

    // Cold-boot CAS failure must not emit an unpersisted random UUID
    store.clear();
    const rejectPutBucket = {
      get: bucket.get.bind(bucket),
      async put() { return null; },
      delete: bucket.delete.bind(bucket),
    } as unknown as R2Bucket;
    const env2 = { DATABASE_URL: 'postgres://mock', BACKUP_BUCKET: rejectPutBucket } as unknown as Env;
    mockSql
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ has_due: false, next_scheduled_at: null, oldest_sending_at: null }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ has_pending: false, oldest_sending_at: null }]);
    const res2 = await handlePoll(new Request('https://worker.test/poll'), env2, 'acct1');
    const body2 = (await res2.json()) as { config_version: string | null; config_changed: boolean };
    expect(body2.config_version).toBeNull();
    expect(body2.config_changed).toBe(false);
  });

  it('hint computation coerces Neon BIGINT-as-string values and accountStateKey rejects invalid IDs', async () => {
    const fakeSql = vi.fn() as unknown as NeonQueryFunction<false, false>;

    (fakeSql as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      { has_due: false, next_scheduled_at: '2000', oldest_sending_at: '1500' },
    ]);
    expect(await computeOutboxHint(fakeSql, 'acct1', 1600)).toEqual({
      outboxDirty: false,
      outboxNextAt: 1500 + STUCK_CLAIM_DELAY_SECS,
    });

    (fakeSql as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      { has_pending: true, oldest_sending_at: '1400' },
    ]);
    expect(await computeActionsHint(fakeSql, 'acct1')).toEqual({
      actionsDirty: true,
      actionsNextAt: 1400 + STUCK_CLAIM_DELAY_SECS,
    });

    (fakeSql as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      { enabled_count: '2', next_due_at: '9001' },
    ]);
    expect(await computeJobsHint(fakeSql)).toEqual({
      hasEnabled: true,
      nextDueAt: 9001,
    });

    expect(() => accountStateKey('../escape')).toThrow('Invalid accountId');
    expect(() => accountStateKey('a/b')).toThrow('Invalid accountId');
  });

  it('recovers from corrupt R2 JSON via CAS and deletes key on contention exhaustion', async () => {
    const { bucket, store } = createFakeR2();
    const key = accountStateKey('acct1');
    store.set(key, { body: '{corrupt json', etag: 'bad-1' });

    const read = await readAccountState(bucket, 'acct1');
    expect(read).toEqual({ data: null, etag: 'bad-1' });

    // markActionsDirty overwrites corrupt object cleanly via etagMatches
    await markActionsDirty(bucket, 'acct1');
    const fixed = await readAccountState(bucket, 'acct1');
    expect(fixed?.data?.actionsDirty).toBe(true);

    // Contention exhaustion deletes the state key so next poll fails open
    const deletedKeys: string[] = [];
    const contendingBucket = {
      get: bucket.get.bind(bucket),
      async put() { return null; }, // always contend
      async delete(k: string) {
        deletedKeys.push(k);
        await bucket.delete(k);
      },
    } as unknown as R2Bucket;
    await markActionsDirty(contendingBucket, 'acct1');
    expect(deletedKeys).toEqual([key]);
    expect(await readAccountState(bucket, 'acct1')).toEqual({ data: null, etag: null });
  });
});
