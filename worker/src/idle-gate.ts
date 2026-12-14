import type { NeonQueryFunction } from '@neondatabase/serverless';

// ---------------------------------------------------------------------------
// Idle gate — lets Neon scale to zero when no outbox, action, config, or job
// work is pending.
//
// Uses the existing strongly-consistent R2 bucket (BACKUP_BUCKET) under the
// `_state/` prefix (outside the `backup-` 30-day lifecycle expiry prefix).
//
// Invariants:
//  1. Fail-open: if BACKUP_BUCKET is unset (e.g. unit/DB tests) or any R2
//     operation throws, callers treat state as dirty and query Neon normally.
//  2. Race-free clearing: pollers read the R2 ETag BEFORE querying Neon and
//     clear dirty flags using conditional put (`onlyIf: { etagMatches }` or
//     `{ etagDoesNotMatch: '*' }`). Any concurrent write bumps the ETag, so a
//     stale poller can never clobber a newly written dirty flag.
//  3. Race-free dirtying: writers use a CAS retry loop; if retries exhaust,
//     they delete the state object (cold = fail-open on the next poll).
//  4. Bounded staleness: SAFETY_FALLBACK_SECS forces a periodic Neon check
//     even if state looks clean (catches out-of-band SQL edits).
// ---------------------------------------------------------------------------

export const SAFETY_FALLBACK_SECS = 6 * 3600; // 6 hours
export const STUCK_CLAIM_DELAY_SECS = 305; // 5s past the 300s stuck-claim threshold

const STATE_PREFIX = '_state';
const GLOBAL_CONFIG_KEY = `${STATE_PREFIX}/config-global.json`;
const JOBS_STATE_KEY = `${STATE_PREFIX}/jobs.json`;

export function accountStateKey(accountId: string): string {
  if (!/^[\w-]{1,64}$/.test(accountId)) {
    throw new Error(`Invalid accountId for state key: ${accountId}`);
  }
  return `${STATE_PREFIX}/account/${accountId}.json`;
}

export interface AccountState {
  v: 1;
  outboxDirty: boolean;
  outboxNextAt: number | null;
  outboxCheckedAt: number;
  actionsDirty: boolean;
  actionsNextAt: number | null;
  actionsCheckedAt: number;
  configVersion: string;
}

export interface GlobalConfigState {
  v: 1;
  configVersion: string;
}

export interface JobsState {
  v: 1;
  dirty: boolean;
  hasEnabled: boolean;
  nextDueAt: number | null;
  checkedAt: number;
}

export interface ReadResult<T> {
  data: T | null;
  etag: string | null;
}

function defaultAccountState(): AccountState {
  return {
    v: 1,
    outboxDirty: true,
    outboxNextAt: null,
    outboxCheckedAt: 0,
    actionsDirty: true,
    actionsNextAt: null,
    actionsCheckedAt: 0,
    configVersion: crypto.randomUUID(),
  };
}

function defaultGlobalConfigState(): GlobalConfigState {
  return {
    v: 1,
    configVersion: '0',
  };
}

function defaultJobsState(): JobsState {
  return {
    v: 1,
    dirty: true,
    hasEnabled: true,
    nextDueAt: null,
    checkedAt: 0,
  };
}

function isValidAccountState(v: unknown): v is AccountState {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return (
    o.v === 1 &&
    typeof o.outboxDirty === 'boolean' &&
    (o.outboxNextAt === null || (typeof o.outboxNextAt === 'number' && Number.isFinite(o.outboxNextAt))) &&
    typeof o.outboxCheckedAt === 'number' &&
    Number.isFinite(o.outboxCheckedAt) &&
    typeof o.actionsDirty === 'boolean' &&
    (o.actionsNextAt === null || (typeof o.actionsNextAt === 'number' && Number.isFinite(o.actionsNextAt))) &&
    typeof o.actionsCheckedAt === 'number' &&
    Number.isFinite(o.actionsCheckedAt) &&
    typeof o.configVersion === 'string' &&
    o.configVersion.length > 0
  );
}

function isValidGlobalConfigState(v: unknown): v is GlobalConfigState {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return o.v === 1 && typeof o.configVersion === 'string' && o.configVersion.length > 0;
}

function isValidJobsState(v: unknown): v is JobsState {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return (
    o.v === 1 &&
    typeof o.dirty === 'boolean' &&
    typeof o.hasEnabled === 'boolean' &&
    (o.nextDueAt === null || (typeof o.nextDueAt === 'number' && Number.isFinite(o.nextDueAt))) &&
    typeof o.checkedAt === 'number' &&
    Number.isFinite(o.checkedAt)
  );
}

async function readJsonState<T>(
  bucket: R2Bucket | undefined,
  key: string,
  validate: (v: unknown) => v is T,
): Promise<ReadResult<T> | null> {
  if (!bucket) return null;
  try {
    const obj = await bucket.get(key);
    if (!obj) return { data: null, etag: null };
    try {
      const parsed: unknown = await obj.json();
      if (validate(parsed)) return { data: parsed, etag: obj.etag };
      return { data: null, etag: obj.etag };
    } catch {
      return { data: null, etag: obj.etag };
    }
  } catch (err) {
    console.warn(`[idle-gate] R2 get(${key}) failed (failing open):`, err instanceof Error ? err.message : String(err));
    return null;
  }
}

export async function casPutJson<T>(
  bucket: R2Bucket | undefined,
  key: string,
  value: T,
  expectedEtag: string | null,
): Promise<boolean> {
  if (!bucket) return false;
  try {
    const onlyIf: R2Conditional = expectedEtag !== null
      ? { etagMatches: expectedEtag }
      : { etagDoesNotMatch: '*' };
    const res = await bucket.put(key, JSON.stringify(value), {
      onlyIf,
      httpMetadata: { contentType: 'application/json' },
    });
    return res !== null;
  } catch (err) {
    console.warn(`[idle-gate] R2 put(${key}) failed:`, err instanceof Error ? err.message : String(err));
    return false;
  }
}

async function updateWithCasRetry<T>(
  bucket: R2Bucket | undefined,
  key: string,
  validate: (v: unknown) => v is T,
  makeDefault: () => T,
  mutate: (cur: T) => T,
  maxRetries = 4,
): Promise<T | null> {
  if (!bucket) return null;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const read = await readJsonState(bucket, key, validate);
    if (!read) return null; // R2 unreachable
    const base = read.data ?? makeDefault();
    const next = mutate(base);
    const ok = await casPutJson(bucket, key, next, read.etag);
    if (ok) return next;
  }
  // Contention exhausted — delete the hint so the next poll fails open to Neon.
  try {
    await bucket.delete(key);
  } catch (err) {
    console.warn(`[idle-gate] R2 delete(${key}) fallback failed:`, err instanceof Error ? err.message : String(err));
  }
  return null;
}

// ---------------------------------------------------------------------------
// Pure decision predicates
// ---------------------------------------------------------------------------

export function shouldCheckOutbox(state: AccountState | null, now: number): boolean {
  if (!state) return true;
  if (state.outboxDirty) return true;
  if (state.outboxNextAt !== null && now >= state.outboxNextAt) return true;
  if (now - state.outboxCheckedAt >= SAFETY_FALLBACK_SECS) return true;
  return false;
}

export function shouldCheckActions(state: AccountState | null, now: number): boolean {
  if (!state) return true;
  if (state.actionsDirty) return true;
  if (state.actionsNextAt !== null && now >= state.actionsNextAt) return true;
  if (now - state.actionsCheckedAt >= SAFETY_FALLBACK_SECS) return true;
  return false;
}

export function shouldCheckJobs(state: JobsState | null, now: number): boolean {
  if (!state) return true;
  if (state.dirty) return true;
  if (now - state.checkedAt >= SAFETY_FALLBACK_SECS) return true;
  if (!state.hasEnabled) return false;
  return state.nextDueAt === null || now >= state.nextDueAt;
}

export function combineConfigVersion(
  account: AccountState | null,
  global: GlobalConfigState | null,
): string | null {
  if (!account) return null;
  const gv = global?.configVersion ?? '0';
  return `${account.configVersion}:${gv}`;
}

export function etagMatchesVersion(ifNoneMatch: string | null, version: string): boolean {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === '*') return true;
  // Support comma-separated ETags, strong ("v") and weak (W/"v"), and bare version
  return trimmed.split(',').some(part => {
    const cleaned = part.trim().replace(/^W\//i, '').replace(/^"(.*)"$/, '$1');
    return cleaned === version;
  });
}

// ---------------------------------------------------------------------------
// Account & Config state helpers
// ---------------------------------------------------------------------------

export async function readAccountState(
  bucket: R2Bucket | undefined,
  accountId: string,
): Promise<ReadResult<AccountState> | null> {
  return readJsonState(bucket, accountStateKey(accountId), isValidAccountState);
}

export async function readGlobalConfigState(
  bucket: R2Bucket | undefined,
): Promise<ReadResult<GlobalConfigState> | null> {
  return readJsonState(bucket, GLOBAL_CONFIG_KEY, isValidGlobalConfigState);
}

export async function getCombinedConfigVersion(
  bucket: R2Bucket | undefined,
  accountId: string,
): Promise<string | null> {
  if (!bucket) return null;
  const [acct, glob] = await Promise.all([
    readAccountState(bucket, accountId),
    readGlobalConfigState(bucket),
  ]);
  if (!acct || !glob) return null;
  return combineConfigVersion(acct.data, glob.data);
}

export async function markOutboxWork(
  bucket: R2Bucket | undefined,
  accountId: string,
  scheduledAt: number | null,
  now: number,
): Promise<void> {
  await updateWithCasRetry(
    bucket,
    accountStateKey(accountId),
    isValidAccountState,
    defaultAccountState,
    cur => {
      if (scheduledAt === null || scheduledAt <= now) {
        return { ...cur, outboxDirty: true };
      }
      const nextAt = cur.outboxNextAt === null ? scheduledAt : Math.min(cur.outboxNextAt, scheduledAt);
      return { ...cur, outboxNextAt: nextAt };
    },
  );
}

export async function markActionsDirty(
  bucket: R2Bucket | undefined,
  accountId: string,
): Promise<void> {
  await updateWithCasRetry(
    bucket,
    accountStateKey(accountId),
    isValidAccountState,
    defaultAccountState,
    cur => ({ ...cur, actionsDirty: true }),
  );
}

export async function bumpConfigVersion(
  bucket: R2Bucket | undefined,
  accountId: string,
): Promise<void> {
  const nextVer = crypto.randomUUID();
  if (accountId === 'global') {
    await updateWithCasRetry(
      bucket,
      GLOBAL_CONFIG_KEY,
      isValidGlobalConfigState,
      defaultGlobalConfigState,
      cur => ({ ...cur, configVersion: nextVer }),
    );
    return;
  }
  await updateWithCasRetry(
    bucket,
    accountStateKey(accountId),
    isValidAccountState,
    defaultAccountState,
    cur => ({ ...cur, configVersion: nextVer }),
  );
}

// ---------------------------------------------------------------------------
// Jobs state helpers
// ---------------------------------------------------------------------------

export async function readJobsState(
  bucket: R2Bucket | undefined,
): Promise<ReadResult<JobsState> | null> {
  return readJsonState(bucket, JOBS_STATE_KEY, isValidJobsState);
}

export async function markJobsDirty(bucket: R2Bucket | undefined): Promise<void> {
  await updateWithCasRetry(
    bucket,
    JOBS_STATE_KEY,
    isValidJobsState,
    defaultJobsState,
    cur => ({ ...cur, dirty: true }),
  );
}

export async function saveJobsStateCas(
  bucket: R2Bucket | undefined,
  next: JobsState,
  expectedEtag: string | null,
): Promise<boolean> {
  return casPutJson(bucket, JOBS_STATE_KEY, next, expectedEtag);
}

// ---------------------------------------------------------------------------
// Neon hint computation (called ONLY when Neon is already awake)
// ---------------------------------------------------------------------------

function toFiniteNumber(val: unknown): number | null {
  if (val === null || val === undefined) return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

export async function computeOutboxHint(
  sql: NeonQueryFunction<false, false>,
  accountId: string,
  now: number,
): Promise<{ outboxDirty: boolean; outboxNextAt: number | null }> {
  const rows = await sql(
    `SELECT
       EXISTS (
         SELECT 1 FROM outbox
         WHERE account_id = $1
           AND (
             (status = 'pending' AND (scheduled_at IS NULL OR scheduled_at <= $2))
             OR (status = 'scheduled' AND scheduled_at <= $2)
           )
       ) AS has_due,
       (
         SELECT MIN(scheduled_at) FROM outbox
         WHERE account_id = $1
           AND status IN ('pending', 'scheduled')
           AND scheduled_at > $2
       ) AS next_scheduled_at,
       (
         SELECT MIN(updated_at) FROM outbox
         WHERE account_id = $1
           AND status = 'sending'
       ) AS oldest_sending_at`,
    [accountId, now],
  ) as Array<{ has_due: boolean; next_scheduled_at: unknown; oldest_sending_at: unknown }>;

  const row = rows[0];
  const hasDue = Boolean(row?.has_due);
  const nextScheduled = toFiniteNumber(row?.next_scheduled_at);
  const oldestSending = toFiniteNumber(row?.oldest_sending_at);
  const nextStuck = oldestSending !== null ? oldestSending + STUCK_CLAIM_DELAY_SECS : null;

  let outboxNextAt: number | null = null;
  if (nextScheduled !== null && nextStuck !== null) {
    outboxNextAt = Math.min(nextScheduled, nextStuck);
  } else {
    outboxNextAt = nextScheduled ?? nextStuck;
  }

  return { outboxDirty: hasDue, outboxNextAt };
}

export async function computeActionsHint(
  sql: NeonQueryFunction<false, false>,
  accountId: string,
): Promise<{ actionsDirty: boolean; actionsNextAt: number | null }> {
  const rows = await sql(
    `SELECT
       EXISTS (
         SELECT 1 FROM pending_actions
         WHERE account_id = $1 AND status = 'pending'
       ) AS has_pending,
       (
         SELECT MIN(claimed_at) FROM pending_actions
         WHERE account_id = $1 AND status = 'sending'
       ) AS oldest_sending_at`,
    [accountId],
  ) as Array<{ has_pending: boolean; oldest_sending_at: unknown }>;

  const row = rows[0];
  const hasPending = Boolean(row?.has_pending);
  const oldestSending = toFiniteNumber(row?.oldest_sending_at);
  const actionsNextAt = oldestSending !== null ? oldestSending + STUCK_CLAIM_DELAY_SECS : null;

  return { actionsDirty: hasPending, actionsNextAt };
}

export async function computeJobsHint(
  sql: NeonQueryFunction<false, false>,
): Promise<{ hasEnabled: boolean; nextDueAt: number | null }> {
  // getDueJobs uses strict `last_run_at < now - cooldown_secs`, i.e.
  // `now >= last_run_at + cooldown_secs + 1`, so add +1 to avoid waking 1s early.
  const rows = await sql(
    `SELECT
       COUNT(*)::int AS enabled_count,
       MIN(CASE WHEN last_run_at IS NULL THEN 0 ELSE last_run_at + cooldown_secs + 1 END) AS next_due_at
     FROM jobs
     WHERE enabled = 1 AND token_id IS NOT NULL`,
  ) as Array<{ enabled_count: unknown; next_due_at: unknown }>;

  const row = rows[0];
  const count = toFiniteNumber(row?.enabled_count) ?? 0;
  const hasEnabled = count > 0;
  const nextDueAt = hasEnabled ? toFiniteNumber(row?.next_due_at) : null;

  return { hasEnabled, nextDueAt };
}

export function buildNextAccountState(
  existing: AccountState | null,
  patch: Partial<AccountState>,
): AccountState {
  // When cold (existing === null), default unchecked subsystems to dirty=true
  // so updating only outbox never marks actions clean (and vice versa).
  const base: AccountState = existing ?? defaultAccountState();
  return { ...base, ...patch, v: 1 };
}
