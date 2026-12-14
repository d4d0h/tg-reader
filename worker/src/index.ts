import type { NeonQueryFunction } from '@neondatabase/serverless';
import type { Env, Message, OutboxItem, OutboxRecipient, RoleRow, TokenContext } from './types';
import { MCP_TOOL_DEFINITIONS } from './mcp-tools';
import { json, getSql, toISO, hashToken, parseJsonColumn, buildReadScopeClause, encodeCursor, decodeCursor, dedupeByLast } from './helpers';
import { authenticate, authenticateMcp, timingSafeTokenEqual } from './auth';
import { applyMigrations } from './migrations';
import {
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
  readGlobalConfigState,
  readJobsState,
  saveJobsStateCas,
  shouldCheckActions,
  shouldCheckJobs,
  shouldCheckOutbox,
} from './idle-gate';

// Worker bindings/secrets that observer-job model_config.api_key_ref must never reference.
const RESERVED_ENV_KEYS = new Set([
  'INGEST_TOKEN',
  'MASTER_TOKEN',
  'DATABASE_URL',
  'ADMIN_MIGRATE_TOKEN',
  'BACKUP_BUCKET',
  'AI',
]);


// Check write permission for a scoped agent. Returns a permission_denied object on failure,
// or null on success. MASTER_TOKEN callers (role === null) always pass.
function checkWritePermission(
  role: RoleRow | null,
  action: 'send' | 'edit' | 'delete' | 'forward',
  chatType: string | null,
  label: string | null,
  chatId: string,
): { error: string; message: string; action: string; target_chat_type: string | null } | null {
  if (!role) return null; // MASTER_TOKEN — bypass all checks

  const canMap: Record<string, number> = {
    send: role.can_send,
    edit: role.can_edit,
    delete: role.can_delete,
    forward: role.can_forward,
  };
  if (!canMap[action]) {
    return {
      error: 'permission_denied',
      message: `This token cannot ${action}.`,
      action,
      target_chat_type: chatType,
    };
  }

  const writeTypes = role.write_chat_types;
  const writeLabels = role.write_labels;
  const writeChatIds = role.write_chat_ids;
  const hasExplicitWriteScope = writeTypes || writeLabels || writeChatIds;

  if (hasExplicitWriteScope) {
    if (writeTypes && (!chatType || !writeTypes.includes(chatType))) {
      return {
        error: 'permission_denied',
        message: chatType
          ? `This token cannot ${action} to ${chatType} chats. Allowed: ${writeTypes.join(', ')}.`
          : `This token cannot ${action} to this chat — chat type is unknown. Allowed types: ${writeTypes.join(', ')}.`,
        action,
        target_chat_type: chatType,
      };
    }
    if (writeChatIds && !writeChatIds.includes(chatId)) {
      return {
        error: 'permission_denied',
        message: `This token cannot ${action} to chat ${chatId}.`,
        action,
        target_chat_type: chatType,
      };
    }
    if (writeLabels && (!label || !writeLabels.includes(label))) {
      return {
        error: 'permission_denied',
        message: label
          ? `This token cannot ${action} to chats with label "${label}". Allowed: ${writeLabels.join(', ')}.`
          : `This token cannot ${action} to unlabeled chats. Allowed labels: ${writeLabels.join(', ')}.`,
        action,
        target_chat_type: chatType,
      };
    }
    return null; // all active conditions passed
  }

  // No explicit write scope — inherit from read scope
  if (role.read_mode === 'whitelist') {
    const okById = role.read_chat_ids?.includes(chatId) ?? false;
    const okByLabel = label ? (role.read_labels?.includes(label) ?? false) : false;
    if (!okById && !okByLabel) {
      return {
        error: 'permission_denied',
        message: `This token cannot ${action} to chat ${chatId} (out of read scope).`,
        action,
        target_chat_type: chatType,
      };
    }
  } else if (role.read_mode === 'blacklist') {
    const blockedById = role.read_chat_ids?.includes(chatId) ?? false;
    const blockedByLabel = label ? (role.read_labels?.includes(label) ?? false) : false;
    if (blockedById || blockedByLabel) {
      return {
        error: 'permission_denied',
        message: `This token cannot ${action} to chat ${chatId} (blacklisted).`,
        action,
        target_chat_type: chatType,
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Write permission + audit log helper
// ---------------------------------------------------------------------------

// Shared by send / edit_message / delete_message / forward_message MCP tools.
// Looks up chat_type + label for the target chat, calls checkWritePermission,
// and registers a non-blocking audit_log INSERT via ctx.waitUntil on success.
// Returns a permission-denied error object, or null if the write is allowed.
async function checkAndAuditWrite(
  action: 'send' | 'edit' | 'delete' | 'forward',
  chatId: string,
  detail: Record<string, unknown>,
  ctx: TokenContext,
  accountId: string,
  env: Env,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<{ error: string; message: string; action: string; target_chat_type: string | null } | null> {
  if (!ctx.role) return null; // MASTER_TOKEN — bypass
  const sql = getSql(env);
  const chatRows = await sql(
    `SELECT m.chat_type, cc.label
     FROM messages m
     LEFT JOIN chat_config cc ON cc.account_id = m.account_id AND cc.tg_chat_id = m.tg_chat_id
     WHERE m.account_id = $1 AND m.tg_chat_id = $2
     ORDER BY m.sent_at DESC LIMIT 1`,
    [accountId, chatId],
  ) as Array<{ chat_type: string | null; label: string | null }>;
  const { chat_type, label } = chatRows[0] ?? { chat_type: null, label: null };
  const permErr = checkWritePermission(ctx.role, action, chat_type, label, chatId);
  if (permErr) return permErr;
  if (ctx.token_id !== null) {
    const now = Math.floor(Date.now() / 1000);
    const auditPromise = sql(
      `INSERT INTO audit_log (token_id, account_id, action, target_chat_id, detail, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [ctx.token_id, accountId, action, chatId, JSON.stringify(detail), now],
    ).catch(() => { /* non-fatal */ });
    waitUntil?.(auditPromise);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

export async function handleIngest(request: Request, env: Env, accountId: string): Promise<Response> {
  // Parse body
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: 'Invalid JSON body' }, 400);
  }

  // Validate messages array
  if (
    typeof body !== 'object' ||
    body === null ||
    !Array.isArray((body as Record<string, unknown>).messages)
  ) {
    return json({ ok: false, error: 'Body must be { messages: Message[] }' }, 400);
  }

  const messages = (body as { messages: unknown[] }).messages;

  if (messages.length < 1 || messages.length > 100) {
    return json(
      { ok: false, error: 'messages array must have 1–100 items' },
      400,
    );
  }

  // Validate required fields on each message (S-1: tg_message_id is now string)
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i] as Record<string, unknown>;
    if (typeof m.tg_message_id !== 'string' || typeof m.tg_chat_id !== 'string' || typeof m.sent_at !== 'number') {
      return json({ ok: false, error: `messages[${i}] missing required fields: tg_message_id (string), tg_chat_id (string), sent_at (number)` }, 400);
    }
  }

  // H2 (#98): dedupe by conflict key, last occurrence wins. A duplicate
  // (tg_chat_id, tg_message_id) inside one UNNEST batch would otherwise abort
  // the whole statement ("cannot affect row a second time") and 500. The key
  // is a JSON pair — a plain `${chat}:${msg}` concatenation would be
  // ambiguous for ids containing the separator.
  const msgs = dedupeByLast(
    messages as Message[],
    m => JSON.stringify([m.tg_chat_id, m.tg_message_id]),
  );

  console.log(`[POST /ingest] account=${accountId} count=${messages.length} deduped=${msgs.length}`);

  // Single UNNEST INSERT — one round trip for up to 100 messages.
  // $1 = account_id scalar; $2–$21 = per-column arrays in message order.
  const SQL = `
    INSERT INTO messages (
      account_id, tg_message_id, tg_chat_id, chat_name, chat_type,
      sender_id, sender_username, sender_first_name, sender_last_name,
      message_type, text, media_type, media_file_id,
      reply_to_message_id, forwarded_from_id, forwarded_from_name,
      sent_at, edit_date, is_deleted, deleted_at
    )
    SELECT $1,
      v.tg_message_id, v.tg_chat_id, v.chat_name, v.chat_type,
      v.sender_id, v.sender_username, v.sender_first_name, v.sender_last_name,
      v.message_type, v.text, v.media_type, v.media_file_id,
      v.reply_to_message_id, v.forwarded_from_id, v.forwarded_from_name,
      v.sent_at, v.edit_date, v.is_deleted, v.deleted_at
    FROM UNNEST(
      $2::text[], $3::text[], $4::text[], $5::text[],
      $6::text[], $7::text[], $8::text[], $9::text[],
      $10::text[], $11::text[], $12::text[], $13::text[],
      $14::text[], $15::text[], $16::text[],
      $17::bigint[], $18::bigint[], $19::smallint[], $20::bigint[]
    ) AS v(
      tg_message_id, tg_chat_id, chat_name, chat_type,
      sender_id, sender_username, sender_first_name, sender_last_name,
      message_type, text, media_type, media_file_id,
      reply_to_message_id, forwarded_from_id, forwarded_from_name,
      sent_at, edit_date, is_deleted, deleted_at
    )
    ON CONFLICT(account_id, tg_chat_id, tg_message_id) DO UPDATE SET
      text = EXCLUDED.text,
      edit_date = EXCLUDED.edit_date,
      is_deleted = EXCLUDED.is_deleted,
      deleted_at = EXCLUDED.deleted_at,
      -- W-4/C-2: COALESCE so a richer incoming value wins over null,
      -- but an existing non-null value is never overwritten by null.
      -- Backfill sends null chat_type; live listener sends the correct type.
      chat_name         = COALESCE(EXCLUDED.chat_name, messages.chat_name),
      chat_type         = COALESCE(EXCLUDED.chat_type, messages.chat_type),
      sender_id         = COALESCE(EXCLUDED.sender_id, messages.sender_id),
      sender_username   = COALESCE(EXCLUDED.sender_username, messages.sender_username),
      sender_first_name = COALESCE(EXCLUDED.sender_first_name, messages.sender_first_name),
      sender_last_name  = COALESCE(EXCLUDED.sender_last_name, messages.sender_last_name),
      message_type      = COALESCE(EXCLUDED.message_type, messages.message_type),
      media_type        = COALESCE(EXCLUDED.media_type, messages.media_type),
      reply_to_message_id  = COALESCE(EXCLUDED.reply_to_message_id, messages.reply_to_message_id),
      forwarded_from_id    = COALESCE(EXCLUDED.forwarded_from_id, messages.forwarded_from_id),
      forwarded_from_name  = COALESCE(EXCLUDED.forwarded_from_name, messages.forwarded_from_name),
      original_text = CASE
        WHEN EXCLUDED.edit_date IS NOT NULL
        THEN COALESCE(messages.original_text, messages.text)
        ELSE messages.original_text
      END
  `.trim();

  const sql = getSql(env);
  let result;
  try {
    result = await sql(SQL, [
      accountId,
      msgs.map(m => m.tg_message_id),
      msgs.map(m => m.tg_chat_id),
      msgs.map(m => m.chat_name ?? null),
      msgs.map(m => m.chat_type ?? null),
      msgs.map(m => m.sender_id ?? null),
      msgs.map(m => m.sender_username ?? null),
      msgs.map(m => m.sender_first_name ?? null),
      msgs.map(m => m.sender_last_name ?? null),
      msgs.map(m => m.message_type ?? null),
      msgs.map(m => m.text ?? null),
      msgs.map(m => m.media_type ?? null),
      msgs.map(m => m.media_file_id ?? null),
      msgs.map(m => m.reply_to_message_id ?? null),
      msgs.map(m => m.forwarded_from_id ?? null),
      msgs.map(m => m.forwarded_from_name ?? null),
      msgs.map(m => m.sent_at),
      msgs.map(m => m.edit_date ?? null),
      msgs.map(m => m.is_deleted ?? 0),
      msgs.map(m => m.deleted_at ?? null),
    ], { fullResults: true });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error('[POST /ingest] DB error', errMsg);
    return json({ ok: false, error: 'DB error', detail: errMsg }, 500);
  }

  const written = result.rowCount ?? 0;
  const noop = msgs.length - written;
  console.log(`[POST /ingest] written=${written} noop=${noop}`);
  return json({ written, noop });
}

const VALID_SYNC_MODES = ['all', 'blacklist', 'whitelist', 'none'] as const;
const VALID_CHAT_SYNC_VALUES = ['include', 'exclude'] as const;

// Parse epoch seconds or ISO date string → epoch seconds
function parseDate(raw: string | null, fallback: number): number {
  if (raw === null || raw === '') return fallback;
  // ISO date/datetime string
  if (raw.includes('-') || raw.includes('T')) {
    const ms = Date.parse(raw);
    return isNaN(ms) ? fallback : Math.floor(ms / 1000);
  }
  const n = parseInt(raw, 10);
  return isNaN(n) ? fallback : n;
}

async function handleSearch(
  request: Request,
  env: Env,
  accountId: string,
  role?: RoleRow | null,
): Promise<Response> {
  const url = new URL(request.url);
  const p = url.searchParams;
  console.log(`[GET /search] account=${accountId} params=${[...p.keys()].join(',')}`);

  const qRaw = p.get('q');
  // Sanitize tsquery: strip non-word chars from each token first, then enforce min length of 2
  // on the stripped form (W-9: prevents unbounded FTS prefix scans and invalid ":*" tokens
  // that would result from purely-symbolic input like "---" or emojis stripping to empty).
  const qTokens = qRaw !== null
    ? qRaw.trim().split(/\s+/)
        .map(t => t.replace(/[^a-zA-Z0-9\u00C0-\u017F]/g, ''))
        .filter(t => t.length >= 2)
    : null;
  if (qRaw !== null && qRaw.trim() !== '' && qTokens !== null && qTokens.length === 0) {
    return json({ ok: false, error: 'Search query must contain at least one term with 2 or more characters' }, 400);
  }
  const q = qTokens !== null && qTokens.length > 0
    ? qTokens.map(t => t + ':*').join(' & ')
    : null;
  const chatId = p.get('chat_id') ?? null;
  const chatType = p.get('chat_type') ?? null;
  const senderUsername = p.get('sender_username') ?? null;
  const senderNameRaw = p.get('sender_name');
  const senderNamePattern = senderNameRaw !== null && senderNameRaw.trim() !== ''
    ? `%${senderNameRaw.trim().replace(/[%_\\]/g, '\\$&')}%`
    : null;
  const mediaType = p.get('media_type') ?? null;
  const forwardedFromNameRaw = p.get('forwarded_from_name');
  const forwardedFromNamePattern = forwardedFromNameRaw !== null && forwardedFromNameRaw.trim() !== ''
    ? `%${forwardedFromNameRaw.trim().replace(/[%_\\]/g, '\\$&')}%`
    : null;
  const from = parseDate(p.get('from'), 0);
  const to = parseDate(p.get('to'), Math.floor(Date.now() / 1000) + 86400);
  const limit = Math.min(Math.max(parseInt(p.get('limit') ?? '50', 10) || 50, 1), 200);
  // Keyset pagination: (sent_at, id) pair for stable ordering regardless of insert order
  const beforeSentAt = p.get('before_sent_at') ? parseInt(p.get('before_sent_at')!, 10) : null;
  const beforeId = p.get('before_id') ? parseInt(p.get('before_id')!, 10) : null;

  const sql = getSql(env);

  try {
    let dataRows: Array<{ id: number; sent_at: number }>;
    let total: number;

    // Shared filter fragment for both FTS and B-tree paths. Uses $BASE_OFFSET+1..+4
    // for the four optional filters so they slot in after whatever accountId/chatId/
    // senderUsername/from/to parameters the caller places first.
    const extraFilterClause = (offset: number, tablePrefix: string) => {
      const p = (n: number) => `$${offset + n}`;
      return `
        AND (${p(1)}::text IS NULL OR ${tablePrefix}chat_type = ${p(1)})
        AND (${p(2)}::text IS NULL OR
             (COALESCE(${tablePrefix}sender_username,'') || ' ' ||
              COALESCE(${tablePrefix}sender_first_name,'') || ' ' ||
              COALESCE(${tablePrefix}sender_last_name,'')) ILIKE ${p(2)})
        AND (${p(3)}::text IS NULL OR ${tablePrefix}media_type = ${p(3)})
        AND (${p(4)}::text IS NULL OR ${tablePrefix}forwarded_from_name ILIKE ${p(4)})
      `;
    };
    const extraFilterBinds: unknown[] = [chatType, senderNamePattern, mediaType, forwardedFromNamePattern];

    if (q !== null) {
      // FTS path: search_vector @@ to_tsquery, sort by recency.
      // Base binds: $1=q, $2=accountId, $3=chatId, $4=senderUsername, $5=from, $6=to,
      // $7=chatType, $8=senderNamePattern, $9=mediaType, $10=forwardedFromNamePattern
      const dataKeysetClause = beforeSentAt !== null && beforeId !== null
        ? `AND (m.sent_at < $11 OR (m.sent_at = $11 AND m.id < $12))`
        : ``;
      const countKeysetClause = beforeSentAt !== null && beforeId !== null
        ? `AND (sent_at < $11 OR (sent_at = $11 AND id < $12))`
        : ``;
      const baseBinds: unknown[] = [q, accountId, chatId, senderUsername, from, to, ...extraFilterBinds];
      const keysetBinds: unknown[] = beforeSentAt !== null && beforeId !== null
        ? [beforeSentAt, beforeId]
        : [];
      const { clause: scopeClause, binds: scopeBinds } = buildReadScopeClause(
        role ?? null, 'm', baseBinds.length + keysetBinds.length + 1, 2,
      );
      const countScope = buildReadScopeClause(role ?? null, '', baseBinds.length + keysetBinds.length + 1, 2);
      const limitIdx = baseBinds.length + keysetBinds.length + scopeBinds.length + 1;

      const DATA_SQL = `
        SELECT m.id, m.tg_message_id, m.tg_chat_id, m.chat_name, m.chat_type,
               m.sender_id,
               COALESCE(m.sender_username, c.username) AS sender_username,
               COALESCE(m.sender_first_name, c.first_name) AS sender_first_name,
               COALESCE(m.sender_last_name, c.last_name) AS sender_last_name,
               m.message_type, m.text, m.media_type,
               m.reply_to_message_id, m.forwarded_from_name, m.sent_at
        FROM messages m
        LEFT JOIN contacts c ON c.account_id = m.account_id AND c.tg_user_id = m.sender_id
        WHERE m.search_vector @@ to_tsquery('simple', $1)
          AND m.account_id = $2
          AND m.is_deleted = 0
          AND ($3::text IS NULL OR m.tg_chat_id = $3)
          AND ($4::text IS NULL OR m.sender_username = $4
            OR m.sender_id IN (SELECT tg_user_id FROM contacts WHERE account_id = $2 AND username = $4))
          AND m.sent_at >= $5
          AND m.sent_at <= $6
          ${extraFilterClause(6, 'm.')}
          ${dataKeysetClause}
          ${scopeClause}
        ORDER BY m.sent_at DESC, m.id DESC
        LIMIT $${limitIdx}
      `.trim();

      const COUNT_SQL = `
        SELECT COUNT(*) AS total
        FROM messages
        WHERE search_vector @@ to_tsquery('simple', $1)
          AND account_id = $2
          AND is_deleted = 0
          AND ($3::text IS NULL OR tg_chat_id = $3)
          AND ($4::text IS NULL OR sender_username = $4
            OR sender_id IN (SELECT tg_user_id FROM contacts WHERE account_id = $2 AND username = $4))
          AND sent_at >= $5
          AND sent_at <= $6
          ${extraFilterClause(6, '')}
          ${countKeysetClause}
          ${countScope.clause}
      `.trim();

      const allBinds = [...baseBinds, ...keysetBinds, ...scopeBinds];
      const [dataResult, countResult] = await Promise.all([
        sql(DATA_SQL, [...allBinds, limit]),
        sql(COUNT_SQL, allBinds),
      ]);
      dataRows = dataResult as Array<{ id: number; sent_at: number }>;
      total = parseInt((countResult[0] as { total: string }).total, 10);
    } else {
      // B-tree path: no query, sort by recency.
      // Base binds: $1=accountId, $2=chatId, $3=senderUsername, $4=from, $5=to,
      // $6=chatType, $7=senderNamePattern, $8=mediaType, $9=forwardedFromNamePattern
      const keysetClause = beforeSentAt !== null && beforeId !== null
        ? `AND (sent_at < $10 OR (sent_at = $10 AND id < $11))`
        : ``;
      const baseBinds: unknown[] = [accountId, chatId, senderUsername, from, to, ...extraFilterBinds];
      const keysetBinds: unknown[] = beforeSentAt !== null && beforeId !== null
        ? [beforeSentAt, beforeId]
        : [];
      const { clause: scopeClause, binds: scopeBinds } = buildReadScopeClause(
        role ?? null, 'm', baseBinds.length + keysetBinds.length + 1, 1,
      );
      const countScope = buildReadScopeClause(role ?? null, '', baseBinds.length + keysetBinds.length + 1, 1);
      const limitIdx = baseBinds.length + keysetBinds.length + scopeBinds.length + 1;

      const DATA_SQL = `
        SELECT m.id, m.tg_message_id, m.tg_chat_id, m.chat_name, m.chat_type,
               m.sender_id,
               COALESCE(m.sender_username, c.username) AS sender_username,
               COALESCE(m.sender_first_name, c.first_name) AS sender_first_name,
               COALESCE(m.sender_last_name, c.last_name) AS sender_last_name,
               m.message_type, m.text, m.media_type,
               m.reply_to_message_id, m.forwarded_from_name, m.sent_at
        FROM messages m
        LEFT JOIN contacts c ON c.account_id = m.account_id AND c.tg_user_id = m.sender_id
        WHERE m.account_id = $1
          AND m.is_deleted = 0
          AND ($2::text IS NULL OR m.tg_chat_id = $2)
          AND ($3::text IS NULL OR m.sender_username = $3
            OR m.sender_id IN (SELECT tg_user_id FROM contacts WHERE account_id = $1 AND username = $3))
          AND m.sent_at >= $4
          AND m.sent_at <= $5
          ${extraFilterClause(5, 'm.')}
          ${keysetClause}
          ${scopeClause}
        ORDER BY m.sent_at DESC, m.id DESC
        LIMIT $${limitIdx}
      `.trim();

      const COUNT_SQL = `
        SELECT COUNT(*) AS total
        FROM messages
        WHERE account_id = $1
          AND is_deleted = 0
          AND ($2::text IS NULL OR tg_chat_id = $2)
          AND ($3::text IS NULL OR sender_username = $3
            OR sender_id IN (SELECT tg_user_id FROM contacts WHERE account_id = $1 AND username = $3))
          AND sent_at >= $4
          AND sent_at <= $5
          ${extraFilterClause(5, '')}
          ${keysetClause}
          ${countScope.clause}
      `.trim();

      const allBinds = [...baseBinds, ...keysetBinds, ...scopeBinds];
      const [dataResult, countResult] = await Promise.all([
        sql(DATA_SQL, [...allBinds, limit]),
        sql(COUNT_SQL, allBinds),
      ]);
      dataRows = dataResult as Array<{ id: number; sent_at: number }>;
      total = parseInt((countResult[0] as { total: string }).total, 10);
    }

    const lastRow = dataRows.length === limit ? dataRows[dataRows.length - 1] : null;
    return json({
      results: dataRows,
      total,
      limit,
      next_before_id: lastRow?.id ?? null,
      next_before_sent_at: lastRow?.sent_at ?? null,
    });
  } catch (err) {
    if (q !== null && err instanceof Error && err.message.toLowerCase().includes('tsquery')) {
      return json({ ok: false, error: 'Invalid search query — check for unmatched quotes or special characters' }, 400);
    }
    console.error('[GET /search] DB error', err);
    return json({ ok: false, error: 'DB error' }, 500);
  }
}

// ---------------------------------------------------------------------------
// History (REST — for dashboard chat view)
// ---------------------------------------------------------------------------

async function handleHistory(request: Request, env: Env, accountId: string): Promise<Response> {
  const url = new URL(request.url);
  const p = url.searchParams;
  const chatId = p.get('chat_id');
  if (!chatId) return json({ ok: false, error: 'chat_id is required' }, 400);
  const limit = Math.min(parseInt(p.get('limit') ?? '50', 10) || 50, 100);
  const afterId = p.has('after_id') ? parseInt(p.get('after_id')!, 10) : null;
  const afterSentAt = p.has('after_sent_at') ? parseInt(p.get('after_sent_at')!, 10) : null;

  const baseBinds: unknown[] = [accountId, chatId];
  const keysetBinds: unknown[] = afterSentAt !== null && afterId !== null ? [afterSentAt, afterId] : [];
  const keysetClause = keysetBinds.length > 0
    ? `AND (m.sent_at > $3 OR (m.sent_at = $3 AND m.id > $4))`
    : ``;
  const limitIdx = baseBinds.length + keysetBinds.length + 1;

  const SQL = `
    SELECT m.id, m.tg_message_id, m.tg_chat_id, m.chat_name, m.chat_type,
           m.sender_id,
           COALESCE(m.sender_username, c.username) AS sender_username,
           COALESCE(m.sender_first_name, c.first_name) AS sender_first_name,
           COALESCE(m.sender_last_name, c.last_name) AS sender_last_name,
           m.text, m.sent_at
    FROM messages m
    LEFT JOIN contacts c ON c.account_id = m.account_id AND c.tg_user_id = m.sender_id
    WHERE m.account_id = $1
      AND m.tg_chat_id = $2
      AND m.is_deleted = 0
      ${keysetClause}
    ORDER BY m.sent_at ASC, m.id ASC
    LIMIT $${limitIdx}
  `.trim();

  const sql = getSql(env);
  try {
    const rows = await sql(SQL, [...baseBinds, ...keysetBinds, limit]) as Array<{ id: number; sent_at: number }>;
    const lastRow = rows.length === limit ? rows[rows.length - 1] : null;
    return json({
      messages: rows,
      next_after_id: lastRow?.id ?? null,
      next_after_sent_at: lastRow?.sent_at ?? null,
    });
  } catch (err) {
    console.error('[GET /history] DB error', err);
    return json({ ok: false, error: 'DB error' }, 500);
  }
}

// ---------------------------------------------------------------------------
// Contacts ingest
// ---------------------------------------------------------------------------

interface ContactPayload {
  tg_user_id: string;    // always string — 64-bit ID
  phone?: string;
  username?: string;
  first_name?: string;
  last_name?: string;
  is_mutual?: number;    // 1 or 0
  is_bot?: number;       // 1 or 0
}

export async function handlePostContacts(request: Request, env: Env, accountId: string): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: 'Invalid JSON body' }, 400);
  }

  if (
    typeof body !== 'object' ||
    body === null ||
    !Array.isArray((body as Record<string, unknown>).contacts)
  ) {
    return json({ ok: false, error: 'Body must be { contacts: Contact[] }' }, 400);
  }

  const contacts = (body as { contacts: unknown[] }).contacts;

  if (contacts.length < 1 || contacts.length > 500) {
    return json({ ok: false, error: 'contacts array must have 1–500 items' }, 400);
  }

  // Per-item validation (mirrors /ingest): tg_user_id must be a string, or
  // mixed number/string forms of the same id would defeat the dedupe key.
  for (let i = 0; i < contacts.length; i++) {
    const c = contacts[i] as Record<string, unknown>;
    if (typeof c.tg_user_id !== 'string') {
      return json({ ok: false, error: `contacts[${i}].tg_user_id must be a string (Telegram ids are 64-bit)` }, 400);
    }
  }

  // H2 (#98): one conflict key twice inside a single UNNEST batch aborts the
  // whole statement — dedupe first, last occurrence wins.
  const cs = dedupeByLast(contacts as ContactPayload[], c => c.tg_user_id);

  console.log(`[POST /contacts] account=${accountId} count=${contacts.length} deduped=${cs.length}`);

  const sql = getSql(env);

  // H1 (#97): two statements instead of a single upsert.
  //  1) INSERT ... DO NOTHING creates missing rows, with omitted is_mutual /
  //     is_bot stored as 0 — an explicit NULL would defeat the column default
  //     and 500 the whole batch.
  //  2) UPDATE applies explicit values to existing rows, where NULL still
  //     means "not provided, keep the stored value" — so partial upserts
  //     (the listener's sender upsert does not know mutual status) never
  //     clobber a known 1, while explicit values always apply.
  const INSERT_SQL = `
    INSERT INTO contacts (account_id, tg_user_id, phone, username, first_name, last_name, is_mutual, is_bot, updated_at)
    SELECT $1, v.tg_user_id, v.phone, v.username, v.first_name, v.last_name,
           COALESCE(v.is_mutual, 0), COALESCE(v.is_bot, 0),
           EXTRACT(EPOCH FROM NOW())::BIGINT
    FROM UNNEST($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::smallint[], $8::smallint[])
      AS v(tg_user_id, phone, username, first_name, last_name, is_mutual, is_bot)
    ON CONFLICT(account_id, tg_user_id) DO NOTHING
  `.trim();

  const UPDATE_SQL = `
    UPDATE contacts c SET
      phone       = COALESCE(v.phone, c.phone),
      username    = COALESCE(v.username, c.username),
      first_name  = COALESCE(v.first_name, c.first_name),
      last_name   = COALESCE(v.last_name, c.last_name),
      is_mutual   = COALESCE(v.is_mutual, c.is_mutual),
      is_bot      = COALESCE(v.is_bot, c.is_bot),
      updated_at  = EXTRACT(EPOCH FROM NOW())::BIGINT
    FROM UNNEST($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::smallint[], $8::smallint[])
      AS v(tg_user_id, phone, username, first_name, last_name, is_mutual, is_bot)
    WHERE c.account_id = $1 AND c.tg_user_id = v.tg_user_id
  `.trim();

  const params = [
    accountId,
    cs.map(c => c.tg_user_id),
    cs.map(c => c.phone ?? null),
    cs.map(c => c.username ?? null),
    cs.map(c => c.first_name ?? null),
    cs.map(c => c.last_name ?? null),
    cs.map(c => c.is_mutual ?? null),
    cs.map(c => c.is_bot ?? null),
  ];

  let inserted: number;
  let updated: number;
  try {
    const ins = await sql(INSERT_SQL, params, { fullResults: true });
    const upd = await sql(UPDATE_SQL, params, { fullResults: true });
    inserted = ins.rowCount ?? 0;
    updated = upd.rowCount ?? 0;
  } catch (err) {
    console.error('[POST /contacts] DB error', err);
    return json({ ok: false, error: 'DB error' }, 500);
  }

  console.log(`[POST /contacts] inserted=${inserted} updated=${updated}`);
  // The UPDATE statement touches every row in the (deduped) batch — including
  // the ones the INSERT just created — so its rowCount is the distinct-contact
  // count, matching the old single-statement upsert's semantics.
  return json({ upserted: updated });
}

async function handleGetContacts(request: Request, env: Env, accountId: string): Promise<Response> {
  const url = new URL(request.url);
  const hasMessages = url.searchParams.get('has_messages') === 'true';
  const search = url.searchParams.get('search') ?? null;
  const limit = Math.min(parseInt(url.searchParams.get('limit') ?? '50', 10) || 50, 200);
  const offset = parseInt(url.searchParams.get('offset') ?? '0', 10) || 0;

  const searchPattern = search !== null ? `%${search.replace(/[%_\\]/g, '\\$&')}%` : null;

  // LATERAL per-contact lookup: with idx_sender_id each contact becomes an
  // index seek instead of the full 640k-row GROUP BY join we had before.
  const SQL = `
    SELECT
      c.tg_user_id,
      c.phone,
      c.username,
      c.first_name,
      c.last_name,
      c.is_mutual,
      c.is_bot,
      COALESCE(s.message_count, 0) AS message_count,
      s.last_seen
    FROM contacts c
    LEFT JOIN LATERAL (
      SELECT COUNT(*)::bigint AS message_count, MAX(sent_at) AS last_seen
      FROM messages
      WHERE account_id = c.account_id AND sender_id = c.tg_user_id
    ) s ON TRUE
    WHERE c.account_id = $1
      AND ($3::text IS NULL OR c.username ILIKE $3 OR c.first_name ILIKE $3 OR c.last_name ILIKE $3)
      AND ($2::boolean IS NOT TRUE OR s.message_count > 0)
    ORDER BY last_seen DESC NULLS LAST
    LIMIT $4 OFFSET $5
  `.trim();

  const sql = getSql(env);
  try {
    const rows = await sql(SQL, [accountId, hasMessages || null, searchPattern, limit, offset]) as Array<{
      tg_user_id: string; phone: string | null; username: string | null;
      first_name: string | null; last_name: string | null;
      is_mutual: number; is_bot: number;
      message_count: string; last_seen: string | null;
    }>;
    console.log(`[GET /contacts] account=${accountId} count=${rows.length}`);
    return json(rows.map(r => ({
      ...r,
      message_count: parseInt(r.message_count, 10),
      last_seen: r.last_seen !== null ? parseInt(r.last_seen, 10) : null,
    })));
  } catch (err) {
    console.error('[GET /contacts] DB error', err);
    return json({ ok: false, error: 'DB error' }, 500);
  }
}

async function handleGetSenders(
  request: Request,
  env: Env,
  accountId: string,
  role?: RoleRow | null,
): Promise<Response> {
  const url = new URL(request.url);
  const search = url.searchParams.get('search') ?? null;
  const chatId = url.searchParams.get('chat_id') ?? null;
  const limit = Math.min(parseInt(url.searchParams.get('limit') ?? '50', 10) || 50, 200);
  const offset = parseInt(url.searchParams.get('offset') ?? '0', 10) || 0;
  const includeTopChats = url.searchParams.get('include_top_chats') !== 'false';

  const searchPattern = search !== null ? `%${search.replace(/[%_\\]/g, '\\$&')}%` : null;

  // Aggregate distinct senders from messages (not contacts). Uses trigram
  // partial match on the concatenated names so non-saved group members show up.
  //
  // Note on denormalized names: messages row carries sender_username at ingest
  // time. If a user renames, older rows keep the old name. We COALESCE against
  // contacts for the *display* values, but the search pattern runs against the
  // stored denorm fields so recency is preserved in matches. Acceptable trade-off
  // until a backfill job catches old rows (see docs/roadmap.md).
  //
  // Scope: apply buildReadScopeClause so scoped tokens can only enumerate
  // senders from chats they are allowed to read — otherwise they could
  // discover group members and top_chats from blacklisted chats.
  const baseBinds: unknown[] = [accountId, chatId, searchPattern];
  const { clause: scopeClause, binds: scopeBinds } = buildReadScopeClause(
    role ?? null, 'm', baseBinds.length + 1, 1,
  );
  const limitIdx = baseBinds.length + scopeBinds.length + 1;
  const offsetIdx = limitIdx + 1;

  const SQL = `
    SELECT
      m.sender_id AS tg_user_id,
      MAX(COALESCE(c.username,    m.sender_username))    AS username,
      MAX(COALESCE(c.first_name,  m.sender_first_name))  AS first_name,
      MAX(COALESCE(c.last_name,   m.sender_last_name))   AS last_name,
      BOOL_OR(c.tg_user_id IS NOT NULL) AS in_address_book,
      COUNT(*)::bigint AS message_count,
      MAX(m.sent_at) AS last_seen
    FROM messages m
    LEFT JOIN contacts c ON c.account_id = m.account_id AND c.tg_user_id = m.sender_id
    WHERE m.account_id = $1
      AND m.sender_id IS NOT NULL
      AND m.is_deleted = 0
      AND ($2::text IS NULL OR m.tg_chat_id = $2)
      AND ($3::text IS NULL OR
           (COALESCE(m.sender_username,'') || ' ' ||
            COALESCE(m.sender_first_name,'') || ' ' ||
            COALESCE(m.sender_last_name,'')) ILIKE $3)
      ${scopeClause}
    GROUP BY m.sender_id
    ORDER BY last_seen DESC
    LIMIT $${limitIdx} OFFSET $${offsetIdx}
  `.trim();

  const sql = getSql(env);
  try {
    const rows = await sql(SQL, [...baseBinds, ...scopeBinds, limit, offset]) as Array<{
      tg_user_id: string;
      username: string | null;
      first_name: string | null;
      last_name: string | null;
      in_address_book: boolean;
      message_count: string;
      last_seen: string | null;
    }>;

    const base = rows.map(r => ({
      tg_user_id: r.tg_user_id,
      username: r.username,
      first_name: r.first_name,
      last_name: r.last_name,
      in_address_book: r.in_address_book,
      message_count: parseInt(r.message_count, 10),
      last_seen: r.last_seen !== null ? parseInt(r.last_seen, 10) : null,
    }));

    // Per-sender top chats: single grouped query scoped to the senders returned.
    // Same scope clause so we don't leak chat names from blacklisted chats.
    let topChatsBySender: Map<string, Array<{ tg_chat_id: string; chat_name: string | null; message_count: number }>> = new Map();
    if (includeTopChats && base.length > 0) {
      const topBaseBinds: unknown[] = [accountId, base.map(b => b.tg_user_id)];
      const { clause: topScopeClause, binds: topScopeBinds } = buildReadScopeClause(
        role ?? null, 'm', topBaseBinds.length + 1, 1,
      );
      const TOP_SQL = `
        WITH per_sender_chat AS (
          SELECT
            m.sender_id,
            m.tg_chat_id,
            MAX(m.chat_name) AS chat_name,
            COUNT(*)::bigint AS message_count,
            ROW_NUMBER() OVER (PARTITION BY m.sender_id ORDER BY COUNT(*) DESC) AS rn
          FROM messages m
          WHERE m.account_id = $1
            AND m.sender_id = ANY($2::text[])
            AND m.is_deleted = 0
            ${topScopeClause}
          GROUP BY m.sender_id, m.tg_chat_id
        )
        SELECT sender_id, tg_chat_id, chat_name, message_count
        FROM per_sender_chat
        WHERE rn <= 3
        ORDER BY sender_id, rn
      `.trim();
      const topRows = await sql(TOP_SQL, [...topBaseBinds, ...topScopeBinds]) as Array<{
        sender_id: string;
        tg_chat_id: string;
        chat_name: string | null;
        message_count: string;
      }>;
      topChatsBySender = new Map();
      for (const r of topRows) {
        const existing = topChatsBySender.get(r.sender_id) ?? [];
        existing.push({
          tg_chat_id: r.tg_chat_id,
          chat_name: r.chat_name,
          message_count: parseInt(r.message_count, 10),
        });
        topChatsBySender.set(r.sender_id, existing);
      }
    }

    const result = base.map(b => ({
      ...b,
      top_chats: includeTopChats ? (topChatsBySender.get(b.tg_user_id) ?? []) : undefined,
    }));

    console.log(`[GET /senders] account=${accountId} count=${result.length}`);
    return json(result);
  } catch (err) {
    console.error('[GET /senders] DB error', err);
    return json({ ok: false, error: 'DB error' }, 500);
  }
}

async function handleChats(
  request: Request,
  env: Env,
  accountId: string,
  role?: RoleRow | null,
): Promise<Response> {
  const url = new URL(request.url);
  const nameFilter = url.searchParams.get('name') ?? null;
  const labelFilter = url.searchParams.get('label') ?? null;
  const chatTypeFilter = url.searchParams.get('chat_type') ?? null;
  const unansweredOnly = url.searchParams.get('filter') === 'unanswered';
  const sortBy = url.searchParams.get('sort_by') ?? 'last_activity';
  const orderClause = sortBy === 'message_count' ? 'message_count DESC' : 'last_message_at DESC';
  const limit = Math.min(parseInt(url.searchParams.get('limit') ?? '50', 10) || 50, 200);
  const offset = parseInt(url.searchParams.get('offset') ?? '0', 10) || 0;

  // W-6: escape LIKE metacharacters so % and _ in nameFilter are treated as literals
  const namePattern = nameFilter !== null
    ? `%${nameFilter.replace(/[%_\\]/g, '\\$&')}%`
    : null;

  // Base binds: $1=accountId, $2=namePattern, $3=labelFilter, $4=chatTypeFilter, $5=unansweredOnly
  // Scope clause: accountId is $1; starts at $6
  const { clause: scopeClause, binds: scopeBinds } = buildReadScopeClause(role ?? null, 'm', 6, 1);

  // GROUP BY tg_chat_id only — avoids duplicate rows if chat_name/type changed over time.
  // MAX(chat_name)/MAX(chat_type) picks a deterministic canonical value per chat.
  const SQL = `
    SELECT
      m.tg_chat_id,
      MAX(m.chat_name) AS chat_name,
      MAX(m.chat_type) AS chat_type,
      COUNT(m.id) AS message_count,
      MAX(m.sent_at) AS last_message_at,
      COALESCE(MAX(cc.sync), 'default') AS sync_status,
      MAX(cc.label) AS label
    FROM messages m
    LEFT JOIN chat_config cc ON cc.account_id = m.account_id AND cc.tg_chat_id = m.tg_chat_id
    WHERE m.account_id = $1
      AND ($2::text IS NULL OR m.chat_name ILIKE $2)
      AND ($3::text IS NULL OR cc.label = $3)
      AND ($4::text IS NULL OR m.chat_type = $4)
      ${scopeClause}
    GROUP BY m.tg_chat_id
    HAVING ($5::boolean IS NOT TRUE OR (
      MAX(CASE WHEN m.sender_id != $1 THEN m.sent_at ELSE 0 END) >
      MAX(CASE WHEN m.sender_id = $1 THEN m.sent_at ELSE 0 END)
    ))
    ORDER BY ${orderClause}
    LIMIT $${6 + scopeBinds.length} OFFSET $${7 + scopeBinds.length}
  `.trim();

  const sql = getSql(env);
  try {
    const rows = await sql(
      SQL,
      [accountId, namePattern, labelFilter, chatTypeFilter, unansweredOnly || null, ...scopeBinds, limit, offset],
    ) as Array<{
      tg_chat_id: string; chat_name: string | null; chat_type: string | null;
      message_count: string; last_message_at: string | null; sync_status: string; label: string | null;
    }>;
    console.log(`[GET /chats] account=${accountId} count=${rows.length}`);
    return json(rows.map(r => ({
      ...r,
      message_count: parseInt(r.message_count, 10),
      last_message_at: r.last_message_at !== null ? parseInt(r.last_message_at, 10) : null,
    })));
  } catch (err) {
    console.error('[GET /chats] DB error', err);
    return json({ ok: false, error: 'DB error' }, 500);
  }
}

async function handleStats(_request: Request, env: Env, accountId: string): Promise<Response> {
  const SQL = `
    SELECT
      COUNT(*) AS total_messages,
      COUNT(DISTINCT tg_chat_id) AS total_chats,
      MIN(sent_at) AS earliest_message_at,
      MAX(sent_at) AS latest_message_at,
      SUM(CASE WHEN is_deleted = 1 THEN 1 ELSE 0 END) AS deleted_count,
      SUM(CASE WHEN edit_date IS NOT NULL THEN 1 ELSE 0 END) AS edited_count
    FROM messages
    WHERE account_id = $1
  `.trim();

  const CONTACT_SQL = `SELECT COUNT(*) AS total_contacts FROM contacts WHERE account_id = $1`;

  const sql = getSql(env);
  try {
    const [msgResult, contactResult] = await Promise.all([
      sql(SQL, [accountId]) as unknown as Promise<Array<{
        total_messages: string;
        total_chats: string;
        earliest_message_at: number | null;
        latest_message_at: number | null;
        deleted_count: string;
        edited_count: string;
      }>>,
      sql(CONTACT_SQL, [accountId]) as unknown as Promise<Array<{ total_contacts: string }>>,
    ]);
    const stats = msgResult[0];
    const total_contacts = parseInt(contactResult[0].total_contacts, 10);
    // my_user_id: if accountId is numeric (the user's own TG ID), expose it for MCP consumers
    const my_user_id = /^\d+$/.test(accountId) ? accountId : null;
    return json({
      total_messages: parseInt(stats.total_messages, 10),
      total_chats: parseInt(stats.total_chats, 10),
      earliest_message_at: stats.earliest_message_at,
      latest_message_at: stats.latest_message_at,
      deleted_count: parseInt(stats.deleted_count, 10),
      edited_count: parseInt(stats.edited_count, 10),
      total_contacts,
      my_user_id,
    });
  } catch (err) {
    console.error('[GET /stats] DB error', err);
    return json({ ok: false, error: 'DB error' }, 500);
  }
}


const CONFIG_CACHE_HEADERS = {
  'Cache-Control': 'private, no-cache',
  'Vary': 'X-Account-ID, X-Ingest-Token',
};

export async function handleGetConfig(request: Request, env: Env, accountId: string): Promise<Response> {
  const configVersion = await getCombinedConfigVersion(env.BACKUP_BUCKET, accountId);
  if (configVersion !== null && etagMatchesVersion(request.headers.get('If-None-Match'), configVersion)) {
    return new Response(null, {
      status: 304,
      headers: { ...CORS_HEADERS, ...CONFIG_CACHE_HEADERS, ETag: `"${configVersion}"`, 'X-Config-Version': configVersion },
    });
  }
  const sql = getSql(env);
  try {
    const rows = await sql(
      `SELECT key, value FROM global_config
       WHERE key IN ('sync_mode', 'mass_send_max_recipients', 'mass_send_contacts_only')
         AND account_id IN ($1, 'global')
       ORDER BY key, CASE WHEN account_id = $1 THEN 0 ELSE 1 END`,
      [accountId],
    ) as Array<{ key: string; value: string }>;
    // Per-account value wins over global default (take first occurrence per key)
    const cfg: Record<string, string> = {};
    for (const r of rows) {
      if (!(r.key in cfg)) cfg[r.key] = r.value;
    }
    const extraHeaders: Record<string, string> = configVersion !== null
      ? { ...CONFIG_CACHE_HEADERS, ETag: `"${configVersion}"`, 'X-Config-Version': configVersion }
      : { ...CONFIG_CACHE_HEADERS };
    return json({
      sync_mode: cfg['sync_mode'] ?? 'all',
      mass_send_max_recipients: parseInt(cfg['mass_send_max_recipients'] ?? '25', 10),
      mass_send_contacts_only: (cfg['mass_send_contacts_only'] ?? '1') !== '0',
    }, 200, extraHeaders);
  } catch (err) {
    console.error('[GET /config] DB error', err);
    return json({ ok: false, error: 'DB error' }, 500);
  }
}

async function handlePostConfig(request: Request, env: Env, accountId: string): Promise<Response> {
  let body: unknown;
  try { body = await request.json(); } catch { return json({ ok: false, error: 'Invalid JSON body' }, 400); }

  const b = body as Record<string, unknown>;
  const updates: Array<[string, string]> = [];

  if ('sync_mode' in b) {
    const syncMode = b.sync_mode;
    if (!VALID_SYNC_MODES.includes(syncMode as typeof VALID_SYNC_MODES[number])) {
      return json({ ok: false, error: `sync_mode must be one of: ${VALID_SYNC_MODES.join(', ')}` }, 400);
    }
    updates.push(['sync_mode', syncMode as string]);
  }

  if ('mass_send_max_recipients' in b) {
    const v = parseInt(String(b.mass_send_max_recipients), 10);
    if (!Number.isFinite(v) || v < 1 || v > 500) {
      return json({ ok: false, error: 'mass_send_max_recipients must be a number between 1 and 500' }, 400);
    }
    updates.push(['mass_send_max_recipients', String(v)]);
  }

  if ('mass_send_contacts_only' in b) {
    updates.push(['mass_send_contacts_only', b.mass_send_contacts_only ? '1' : '0']);
  }

  if (updates.length === 0) {
    return json({ ok: false, error: 'No valid fields to update' }, 400);
  }

  const sql = getSql(env);
  try {
    for (const [key, value] of updates) {
      await sql(
        `INSERT INTO global_config (account_id, key, value) VALUES ($1, $2, $3) ON CONFLICT(account_id, key) DO UPDATE SET value = EXCLUDED.value`,
        [accountId, key, value],
      );
    }
    await bumpConfigVersion(env.BACKUP_BUCKET, accountId);
    return json({ ok: true });
  } catch (err) {
    console.error('[POST /config] DB error', err);
    return json({ ok: false, error: 'DB error' }, 500);
  }
}

export async function handleGetChatsConfig(request: Request, env: Env, accountId: string): Promise<Response> {
  const configVersion = await getCombinedConfigVersion(env.BACKUP_BUCKET, accountId);
  if (configVersion !== null && etagMatchesVersion(request.headers.get('If-None-Match'), configVersion)) {
    return new Response(null, {
      status: 304,
      headers: { ...CORS_HEADERS, ...CONFIG_CACHE_HEADERS, ETag: `"${configVersion}"`, 'X-Config-Version': configVersion },
    });
  }
  const sql = getSql(env);
  try {
    const rows = await sql(
      `SELECT tg_chat_id, chat_name, sync, label, updated_at FROM chat_config WHERE account_id = $1 ORDER BY updated_at DESC`,
      [accountId],
    );
    const extraHeaders: Record<string, string> = configVersion !== null
      ? { ...CONFIG_CACHE_HEADERS, ETag: `"${configVersion}"`, 'X-Config-Version': configVersion }
      : { ...CONFIG_CACHE_HEADERS };
    return json(rows, 200, extraHeaders);
  } catch (err) {
    console.error('[GET /chats/config] DB error', err);
    return json({ ok: false, error: 'DB error' }, 500);
  }
}

async function handlePostChatsConfig(request: Request, env: Env, accountId: string): Promise<Response> {
  let body: unknown;
  try { body = await request.json(); } catch { return json({ ok: false, error: 'Invalid JSON body' }, 400); }

  const b = body as Record<string, unknown>;
  if (!b.tg_chat_id || typeof b.tg_chat_id !== 'string') {
    return json({ ok: false, error: 'tg_chat_id is required' }, 400);
  }
  if (b.sync !== undefined && !VALID_CHAT_SYNC_VALUES.includes(b.sync as typeof VALID_CHAT_SYNC_VALUES[number])) {
    return json({ ok: false, error: `sync must be 'include' or 'exclude'` }, 400);
  }
  const syncVal = b.sync ?? null;
  const labelVal = typeof b.label === 'string' ? b.label : null;

  const sql = getSql(env);
  try {
    await sql(
      `INSERT INTO chat_config (account_id, tg_chat_id, chat_name, sync, label, updated_at)
       VALUES ($1, $2, $3, $4, $5, EXTRACT(EPOCH FROM NOW())::BIGINT)
       ON CONFLICT(account_id, tg_chat_id) DO UPDATE SET
         chat_name = EXCLUDED.chat_name,
         sync = COALESCE(EXCLUDED.sync, chat_config.sync),
         label = COALESCE(EXCLUDED.label, chat_config.label),
         updated_at = EXTRACT(EPOCH FROM NOW())::BIGINT`,
      [accountId, b.tg_chat_id, b.chat_name ?? null, syncVal, labelVal],
    );
    await bumpConfigVersion(env.BACKUP_BUCKET, accountId);
    return json({ ok: true });
  } catch (err) {
    console.error('[POST /chats/config] DB error', err);
    return json({ ok: false, error: 'DB error' }, 500);
  }
}

async function handleDeleteChatsConfig(tgChatId: string, env: Env, accountId: string): Promise<Response> {
  const sql = getSql(env);
  try {
    await sql(
      `DELETE FROM chat_config WHERE account_id = $1 AND tg_chat_id = $2`,
      [accountId, tgChatId],
    );
    await bumpConfigVersion(env.BACKUP_BUCKET, accountId);
    return json({ ok: true });
  } catch (err) {
    console.error('[DELETE /chats/config] DB error', err);
    return json({ ok: false, error: 'DB error' }, 500);
  }
}

// ---------------------------------------------------------------------------
// Backfill handlers
// ---------------------------------------------------------------------------

interface BackfillSeedDialog {
  tg_chat_id: string;
  chat_name: string | null;
  total_messages: number | null;
}

async function handleDeleted(request: Request, env: Env, accountId: string): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: 'Invalid JSON body' }, 400);
  }

  const b = body as Record<string, unknown>;
  if (!Array.isArray(b.messages)) {
    return json({ ok: false, error: 'Body must be { messages: [{tg_chat_id, tg_message_id}][] }' }, 400);
  }

  const rawMessages = b.messages as Array<unknown>;
  if (rawMessages.length < 1 || rawMessages.length > 500) {
    return json({ ok: false, error: 'messages array must have 1–500 items' }, 400);
  }

  // W-8: validate each item individually
  for (let i = 0; i < rawMessages.length; i++) {
    const m = rawMessages[i] as Record<string, unknown>;
    if (typeof m.tg_chat_id !== 'string' || typeof m.tg_message_id !== 'string') {
      return json({
        ok: false,
        error: `messages[${i}] must have tg_chat_id (string) and tg_message_id (string)`,
      }, 400);
    }
  }
  const messages = rawMessages as Array<{ tg_chat_id: string; tg_message_id: string }>;

  console.log(`[POST /deleted] account=${accountId} count=${messages.length}`);

  // Single UPDATE with UNNEST — one round trip for up to 500 deletions.
  const SQL = `
    UPDATE messages
    SET is_deleted = 1, deleted_at = EXTRACT(EPOCH FROM NOW())::BIGINT
    WHERE account_id = $1
      AND (tg_chat_id, tg_message_id) IN (SELECT * FROM UNNEST($2::text[], $3::text[]))
  `.trim();

  const sql = getSql(env);
  let result;
  try {
    result = await sql(SQL, [
      accountId,
      messages.map(m => m.tg_chat_id),
      messages.map(m => m.tg_message_id),
    ], { fullResults: true });
  } catch (err) {
    console.error('[POST /deleted] DB error', err);
    return json({ ok: false, error: 'DB error' }, 500);
  }

  const marked = result.rowCount ?? 0;
  console.log(`[POST /deleted] marked=${marked}`);
  return json({ marked });
}

async function handleBackfillSeed(request: Request, env: Env, accountId: string): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: 'Invalid JSON body' }, 400);
  }

  const b = body as Record<string, unknown>;
  if (!Array.isArray(b.dialogs)) {
    return json({ ok: false, error: 'Body must be { dialogs: Dialog[] }' }, 400);
  }

  const dialogs = b.dialogs as BackfillSeedDialog[];
  if (dialogs.length < 1 || dialogs.length > 500) {
    return json({ ok: false, error: 'dialogs array must have 1–500 items' }, 400);
  }

  console.log(`[POST /backfill/seed] account=${accountId} count=${dialogs.length}`);

  // Single UNNEST INSERT — one round trip for up to 500 dialogs.
  const SQL = `
    INSERT INTO backfill_state (account_id, tg_chat_id, chat_name, total_messages, status)
    SELECT $1, v.tg_chat_id, v.chat_name, v.total_messages, 'pending'
    FROM UNNEST($2::text[], $3::text[], $4::bigint[]) AS v(tg_chat_id, chat_name, total_messages)
    ON CONFLICT DO NOTHING
  `.trim();

  const sql = getSql(env);
  let result;
  try {
    result = await sql(SQL, [
      accountId,
      dialogs.map(d => d.tg_chat_id),
      dialogs.map(d => d.chat_name ?? null),
      dialogs.map(d => d.total_messages ?? null),
    ], { fullResults: true });
  } catch (err) {
    console.error('[POST /backfill/seed] DB error', err);
    return json({ ok: false, error: 'DB error' }, 500);
  }

  const seeded = result.rowCount ?? 0;
  console.log(`[POST /backfill/seed] seeded=${seeded}`);
  return json({ seeded });
}

async function handleBackfillPending(request: Request, env: Env, accountId: string): Promise<Response> {
  const all = new URL(request.url).searchParams.get('all') === '1';
  const SQL = all
    ? `SELECT tg_chat_id, chat_name, total_messages, fetched_messages, oldest_message_id, status FROM backfill_state WHERE account_id = $1 ORDER BY status, tg_chat_id`
    : `SELECT tg_chat_id, chat_name, total_messages, fetched_messages, oldest_message_id, status FROM backfill_state WHERE account_id = $1 AND status IN ('pending', 'in_progress') ORDER BY tg_chat_id`;

  const sql = getSql(env);
  try {
    const rows = await sql(SQL, [accountId]);
    console.log(`[GET /backfill/pending] account=${accountId} all=${all} count=${rows.length}`);
    return json(rows);
  } catch (err) {
    console.error('[GET /backfill/pending] DB error', err);
    return json({ ok: false, error: 'DB error' }, 500);
  }
}

async function handleBackfillProgress(request: Request, env: Env, accountId: string): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: 'Invalid JSON body' }, 400);
  }

  const b = body as Record<string, unknown>;
  if (!b.tg_chat_id || typeof b.tg_chat_id !== 'string') {
    return json({ ok: false, error: 'tg_chat_id is required' }, 400);
  }

  const VALID_BACKFILL_STATUSES = ['in_progress', 'complete', 'failed'] as const;
  if (b.status !== undefined && !VALID_BACKFILL_STATUSES.includes(b.status as typeof VALID_BACKFILL_STATUSES[number])) {
    return json({ ok: false, error: `status must be one of: ${VALID_BACKFILL_STATUSES.join(', ')}` }, 400);
  }

  const sets: string[] = [];
  const binds: (string | number | null)[] = [];
  let p = 0;
  const next = () => `$${++p}`;

  // W-7: validate each field type before accepting
  if (b.status !== undefined) { sets.push(`status = ${next()}`); binds.push(b.status as string); }
  if (b.oldest_message_id !== undefined) {
    if (typeof b.oldest_message_id !== 'number' || !Number.isInteger(b.oldest_message_id)) {
      return json({ ok: false, error: 'oldest_message_id must be an integer' }, 400);
    }
    sets.push(`oldest_message_id = ${next()}`); binds.push(b.oldest_message_id);
  }
  if (b.fetched_messages !== undefined) {
    if (typeof b.fetched_messages !== 'number' || !Number.isInteger(b.fetched_messages)) {
      return json({ ok: false, error: 'fetched_messages must be an integer' }, 400);
    }
    sets.push(`fetched_messages = ${next()}`); binds.push(b.fetched_messages);
  }
  if (b.total_messages !== undefined) {
    if (typeof b.total_messages !== 'number' || !Number.isInteger(b.total_messages)) {
      return json({ ok: false, error: 'total_messages must be an integer' }, 400);
    }
    sets.push(`total_messages = COALESCE(total_messages, ${next()})`); binds.push(b.total_messages);
  }
  if (b.last_error !== undefined) {
    if (typeof b.last_error !== 'string') {
      return json({ ok: false, error: 'last_error must be a string' }, 400);
    }
    sets.push(`last_error = ${next()}`); binds.push((b.last_error as string).slice(0, 1000));
  }
  if (b.status === 'in_progress') {
    sets.push(`started_at = COALESCE(started_at, ${next()})`);
    binds.push(Math.floor(Date.now() / 1000));
  }
  if (b.status === 'complete' || b.status === 'failed') {
    sets.push(`completed_at = ${next()}`);
    binds.push(Math.floor(Date.now() / 1000));
  }

  if (sets.length === 0) {
    return json({ ok: false, error: 'nothing to update' }, 400);
  }

  binds.push(accountId);
  binds.push(b.tg_chat_id as string);

  const SQL = `UPDATE backfill_state SET ${sets.join(', ')} WHERE account_id = ${next()} AND tg_chat_id = ${next()}`;

  console.log(`[POST /backfill/progress] account=${accountId} sets=${sets.length}`);

  const sql = getSql(env);
  try {
    await sql(SQL, binds);
    return json({ ok: true });
  } catch (err) {
    console.error('[POST /backfill/progress] DB error', err);
    return json({ ok: false, error: 'DB error' }, 500);
  }
}

// ---------------------------------------------------------------------------
// Outbox — drafts, scheduled sends, replies, mass sends
// ---------------------------------------------------------------------------

const VALID_OUTBOX_STATUSES = ['draft', 'scheduled', 'pending', 'sending', 'sent', 'failed', 'partial', 'needs_review'] as const;

async function handlePostOutbox(request: Request, env: Env, accountId: string): Promise<Response> {
  let body: unknown;
  try { body = await request.json(); } catch { return json({ ok: false, error: 'Invalid JSON body' }, 400); }

  const b = body as Record<string, unknown>;
  if (typeof b.text !== 'string' || b.text.trim() === '') {
    return json({ ok: false, error: 'text is required' }, 400);
  }

  const recipients = Array.isArray(b.recipients) ? (b.recipients as Array<Record<string, unknown>>) : null;
  const isMass = recipients !== null && recipients.length > 0;
  if (!isMass && (typeof b.tg_chat_id !== 'string' || !b.tg_chat_id)) {
    return json({ ok: false, error: 'tg_chat_id is required for single sends' }, 400);
  }

  const requestedStatus = (b.status as string) ?? 'draft';
  if (!VALID_OUTBOX_STATUSES.includes(requestedStatus as typeof VALID_OUTBOX_STATUSES[number])) {
    return json({ ok: false, error: `status must be one of: ${VALID_OUTBOX_STATUSES.join(', ')}` }, 400);
  }
  const scheduledAt = typeof b.scheduled_at === 'number' ? b.scheduled_at : null;
  if (requestedStatus === 'scheduled' && scheduledAt === null) {
    return json({ ok: false, error: 'scheduled_at (unix epoch seconds) is required when status is "scheduled"' }, 400);
  }

  const replyTo = typeof b.reply_to_message_id === 'number' ? b.reply_to_message_id : null;
  const tgChatId = !isMass ? (b.tg_chat_id as string) : null;
  const now = Math.floor(Date.now() / 1000);

  const sql = getSql(env);
  try {
    const outboxRows = await sql(
      `INSERT INTO outbox (account_id, tg_chat_id, reply_to_message_id, text, status, scheduled_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
       RETURNING id`,
      [accountId, tgChatId, replyTo, b.text as string, requestedStatus, scheduledAt, now],
    ) as Array<{ id: number }>;
    const outboxId = outboxRows[0].id;

    if (isMass && recipients!.length > 0) {
      await sql(
        `INSERT INTO outbox_recipients (outbox_id, tg_chat_id, first_name, username, last_name)
         SELECT $1, v.tg_chat_id, v.first_name, v.username, v.last_name
         FROM UNNEST($2::text[], $3::text[], $4::text[], $5::text[]) AS v(tg_chat_id, first_name, username, last_name)`,
        [
          outboxId,
          recipients!.map(r => r.tg_chat_id as string),
          recipients!.map(r => (r.first_name as string) ?? null),
          recipients!.map(r => (r.username as string) ?? null),
          recipients!.map(r => (r.last_name as string) ?? null),
        ],
      );
    }

    if (requestedStatus === 'pending' || requestedStatus === 'sending') {
      await markOutboxWork(env.BACKUP_BUCKET, accountId, requestedStatus === 'pending' ? scheduledAt : null, now);
    } else if (requestedStatus === 'scheduled') {
      await markOutboxWork(env.BACKUP_BUCKET, accountId, scheduledAt, now);
    }

    console.log(`[POST /outbox] account=${accountId} id=${outboxId} status=${requestedStatus} mass=${isMass} recipients=${recipients?.length ?? 0}`);
    return json({ id: outboxId, status: requestedStatus });
  } catch (err) {
    console.error('[POST /outbox] DB error', err);
    return json({ ok: false, error: 'DB error' }, 500);
  }
}

async function handleGetOutbox(request: Request, env: Env, accountId: string): Promise<Response> {
  const url = new URL(request.url);
  const statusFilter = url.searchParams.get('status') ?? null;
  if (statusFilter !== null && !VALID_OUTBOX_STATUSES.includes(statusFilter as typeof VALID_OUTBOX_STATUSES[number])) {
    return json({ ok: false, error: `status must be one of: ${VALID_OUTBOX_STATUSES.join(', ')}` }, 400);
  }
  const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') ?? '50', 10) || 50, 1), 200);
  const offset = Math.max(parseInt(url.searchParams.get('offset') ?? '0', 10) || 0, 0);

  const sql = getSql(env);
  try {
    const rows = await sql(
      `SELECT id, tg_chat_id, reply_to_message_id, text, status, scheduled_at, error, created_at, updated_at, sent_at
       FROM outbox
       WHERE account_id = $1 AND ($2::text IS NULL OR status = $2)
       ORDER BY created_at DESC
       LIMIT $3 OFFSET $4`,
      [accountId, statusFilter, limit, offset],
    );
    return json(rows);
  } catch (err) {
    console.error('[GET /outbox] DB error', err);
    return json({ ok: false, error: 'DB error' }, 500);
  }
}

// Atomically resolves stuck 'sending' items (>5 min) and claims up to 10 due
// outbox items (with pending mass-send recipients). Shared by GET /outbox/due
// and GET /poll.
async function claimDueOutbox(
  sql: NeonQueryFunction<false, false>,
  accountId: string,
  now: number,
): Promise<OutboxItem[]> {
  // Single atomic CTE: resolve stuck 'sending' items (>5 min), then claim due items.
  // W3 (#107): a stuck item WITH a recorded sent_message_id was delivered —
  // finalize it as 'sent' (never re-send). WITHOUT one, park it in
  // 'needs_review' instead of blindly retrying: the send may or may not have
  // gone out, and a duplicate would go to a real person from the owner's
  // account. The operator resolves parked items via the ack endpoint:
  // a terminal status closes the item; status 'pending' requeues it
  // (single sends only without a recorded delivery id; mass sends requeue
  // safely because re-claiming re-sends only recipients still 'pending').
  const rows = await sql(
    `WITH finalize_delivered AS (
       UPDATE outbox
       SET status = 'sent', updated_at = $1
       WHERE account_id = $2
         AND status = 'sending'
         AND updated_at < $1 - 300
         AND tg_chat_id IS NOT NULL
         AND sent_message_id IS NOT NULL
       RETURNING id
     ),
     finalize_mass AS (
       -- W3 audit: a mass send whose recipients are ALL terminal (each with
       -- its own delivered/failed record) is fully reconciled — finalize it
       -- instead of parking a verifiably-delivered batch.
       UPDATE outbox o
       SET status = CASE
             WHEN NOT EXISTS (SELECT 1 FROM outbox_recipients r WHERE r.outbox_id = o.id AND r.status = 'sent') THEN 'failed'
             WHEN NOT EXISTS (SELECT 1 FROM outbox_recipients r WHERE r.outbox_id = o.id AND r.status = 'failed') THEN 'sent'
             ELSE 'partial'
           END,
           updated_at = $1
       WHERE o.account_id = $2
         AND o.status = 'sending'
         AND o.updated_at < $1 - 300
         AND o.tg_chat_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM outbox_recipients r WHERE r.outbox_id = o.id AND r.status = 'pending')
       RETURNING o.id
     ),
     park_unconfirmed AS (
       UPDATE outbox
       SET status = 'needs_review', updated_at = $1,
           error = COALESCE(error, 'stuck in sending >5min with no confirmed delivery — parked, never auto-retried; delivery may have partially or fully happened, check recipient records before re-sending (requeue via ack status=pending re-sends only undelivered recipients)')
       WHERE account_id = $2
         AND status = 'sending'
         AND updated_at < $1 - 300
         AND id NOT IN (SELECT id FROM finalize_delivered)
         AND id NOT IN (SELECT id FROM finalize_mass)
       RETURNING id
     ),
     claimed AS (
       UPDATE outbox
       SET status = 'sending', updated_at = $1
       WHERE id IN (
         SELECT id FROM outbox
         WHERE account_id = $2
           AND (
             (status = 'pending' AND (scheduled_at IS NULL OR scheduled_at <= $1))
             OR (status = 'scheduled' AND scheduled_at <= $1)
           )
         ORDER BY id
         LIMIT 10
         FOR UPDATE SKIP LOCKED
       )
       -- W3 audit: the status re-test on the OUTER update is what makes this
       -- a claim — under READ COMMITTED a concurrent statement's inner
       -- SELECT snapshots before our flip to 'sending', and without this
       -- re-test EvalPlanQual re-claims the same row (probe-proven
       -- double-claim; SKIP LOCKED alone also fixes it, both are kept).
       AND status IN ('pending', 'scheduled')
       RETURNING id, tg_chat_id, reply_to_message_id, text, scheduled_at, sent_at, created_at, updated_at
     )
     SELECT c.*, 'sending' AS status FROM claimed c`,
    [now, accountId],
  ) as Array<OutboxItem>;

  if (rows.length === 0) return [];

  // Fetch recipients for mass sends
  const massIds = rows.filter(r => r.tg_chat_id === null).map(r => r.id);
  const recipientMap: Map<number, OutboxRecipient[]> = new Map();
  if (massIds.length > 0) {
    const recpRows = await sql(
      `SELECT id, outbox_id, tg_chat_id, first_name, username, last_name, status, sent_at, error
       FROM outbox_recipients
       WHERE outbox_id = ANY($1::bigint[]) AND status = 'pending'`,
      [massIds],
    ) as Array<OutboxRecipient & { outbox_id: number }>;
    for (const r of recpRows) {
      if (!recipientMap.has(r.outbox_id)) recipientMap.set(r.outbox_id, []);
      recipientMap.get(r.outbox_id)!.push(r);
    }
  }

  return rows.map(r => ({
    ...r,
    recipients: recipientMap.get(r.id) ?? undefined,
  }));
}

// GET /outbox/due — atomically claims pending/due-scheduled items for GramJS to process.
// Skips Neon completely when the R2 idle gate says no outbox work is due.
export async function handleGetOutboxDue(_request: Request, env: Env, accountId: string): Promise<Response> {
  const now = Math.floor(Date.now() / 1000);
  const acctRead = await readAccountState(env.BACKUP_BUCKET, accountId);
  if (acctRead !== null && !shouldCheckOutbox(acctRead.data, now)) {
    return json([]);
  }

  const sql = getSql(env);
  let items: OutboxItem[];
  try {
    items = await claimDueOutbox(sql, accountId, now);
  } catch (err) {
    console.error('[GET /outbox/due] DB error', err);
    return json({ ok: false, error: 'DB error' }, 500);
  }

  // Best-effort idle-gate refresh: never discard already-claimed rows if the
  // hint query or R2 write fails (failing open leaves the gate dirty).
  if (acctRead !== null) {
    try {
      const hint = await computeOutboxHint(sql, accountId, now);
      const next = buildNextAccountState(acctRead.data, {
        ...hint,
        outboxCheckedAt: now,
      });
      await casPutJson(env.BACKUP_BUCKET, accountStateKey(accountId), next, acctRead.etag);
    } catch (err) {
      console.warn('[GET /outbox/due] idle-gate hint update failed:', err instanceof Error ? err.message : String(err));
    }
  }
  if (items.length > 0) {
    console.log(`[GET /outbox/due] account=${accountId} claimed=${items.length}`);
  }
  return json(items);
}

async function handlePatchOutbox(outboxId: number, request: Request, env: Env, accountId: string): Promise<Response> {
  let body: unknown;
  try { body = await request.json(); } catch { return json({ ok: false, error: 'Invalid JSON body' }, 400); }

  const b = body as Record<string, unknown>;
  const now = Math.floor(Date.now() / 1000);
  const sets: string[] = ['updated_at = $1'];
  const binds: unknown[] = [now];
  let p = 1;

  if (typeof b.text === 'string') { p++; sets.push(`text = $${p}`); binds.push(b.text); }
  if (typeof b.scheduled_at === 'number' || b.scheduled_at === null) { p++; sets.push(`scheduled_at = $${p}`); binds.push(b.scheduled_at ?? null); }
  if (typeof b.tg_chat_id === 'string') { p++; sets.push(`tg_chat_id = $${p}`); binds.push(b.tg_chat_id); }

  if (sets.length === 1) return json({ ok: false, error: 'nothing to update' }, 400);

  p++; binds.push(accountId);
  p++; binds.push(outboxId);

  const sql = getSql(env);
  try {
    const rows = await sql(
      `UPDATE outbox SET ${sets.join(', ')} WHERE account_id = $${p - 1} AND id = $${p} AND status = 'draft' RETURNING id`,
      binds,
    ) as Array<{ id: number }>;
    if (rows.length === 0) return json({ ok: false, error: 'draft not found or not in draft status' }, 404);
    return json({ ok: true });
  } catch (err) {
    console.error('[PATCH /outbox/:id] DB error', err);
    return json({ ok: false, error: 'DB error' }, 500);
  }
}

async function handleDeleteOutbox(outboxId: number, env: Env, accountId: string): Promise<Response> {
  const sql = getSql(env);
  try {
    const rows = await sql(
      `DELETE FROM outbox WHERE account_id = $1 AND id = $2 AND status = 'draft' RETURNING id`,
      [accountId, outboxId],
    ) as Array<{ id: number }>;
    if (rows.length === 0) return json({ ok: false, error: 'draft not found or not in draft status' }, 404);
    return json({ ok: true });
  } catch (err) {
    console.error('[DELETE /outbox/:id] DB error', err);
    return json({ ok: false, error: 'DB error' }, 500);
  }
}

async function handleSendOutbox(outboxId: number, request: Request, env: Env, accountId: string): Promise<Response> {
  let body: Record<string, unknown> = {};
  try { body = (await request.json()) as Record<string, unknown>; } catch { /* empty body ok */ }

  const scheduledAt = typeof body.scheduled_at === 'number' ? body.scheduled_at : null;
  const newStatus = scheduledAt !== null ? 'scheduled' : 'pending';

  const sql = getSql(env);
  try {
    const rows = await sql(
      `UPDATE outbox SET status = $1, scheduled_at = $2, updated_at = $3
       WHERE account_id = $4 AND id = $5 AND status = 'draft'
       RETURNING id`,
      [newStatus, scheduledAt, Math.floor(Date.now() / 1000), accountId, outboxId],
    ) as Array<{ id: number }>;
    if (rows.length === 0) return json({ ok: false, error: 'draft not found or not in draft status' }, 404);
    await markOutboxWork(env.BACKUP_BUCKET, accountId, scheduledAt, Math.floor(Date.now() / 1000));
    return json({ ok: true, status: newStatus });
  } catch (err) {
    console.error('[POST /outbox/:id/send] DB error', err);
    return json({ ok: false, error: 'DB error' }, 500);
  }
}

export async function handleAckOutbox(outboxId: number, request: Request, env: Env, accountId: string): Promise<Response> {
  let body: unknown;
  try { body = await request.json(); } catch { return json({ ok: false, error: 'Invalid JSON body' }, 400); }

  const b = body as Record<string, unknown>;
  const status = b.status as string;
  // W3 (#107/#108): 'sending' is a progress ack — it records per-recipient
  // results (incl. sent ids) and refreshes the claim timestamp so a long mass
  // send is never "stuck"-reset mid-flight, but never finalizes the item.
  // 'pending' is the OPERATOR REQUEUE for a parked item (audit finding: the
  // old comment claimed PATCH could resolve parks — it is draft-only). A
  // single send with a recorded sent id cannot be requeued (it demonstrably
  // went out); a mass send can — re-claiming re-sends only recipients still
  // 'pending', thanks to the per-recipient delivery records.
  if (!['sent', 'failed', 'partial', 'sending', 'pending'].includes(status)) {
    return json({ ok: false, error: 'status must be sent, failed, partial, sending, or pending (requeue)' }, 400);
  }

  const now = Math.floor(Date.now() / 1000);
  const sentAt = typeof b.sent_at === 'number' ? b.sent_at : now;
  const error = typeof b.error === 'string' ? b.error : null;
  const sentMessageId = typeof b.sent_message_id === 'string' ? b.sent_message_id : null;

  const sql = getSql(env);
  try {
    // W3 (#108): the ack respects the claim. Terminal acks land only while the
    // item is 'sending' (the listener's claim) or 'needs_review' (an operator
    // resolving a parked item); progress acks only while 'sending'; the
    // requeue only from 'needs_review' and only when no delivery was recorded.
    const rows = await sql(
      `UPDATE outbox
       SET status = CASE WHEN $1 = 'sending' THEN status ELSE $1 END,
           sent_at = CASE WHEN $1 = 'pending' THEN NULL WHEN $1 = 'sending' THEN sent_at ELSE $2 END,
           error = CASE WHEN $1 = 'pending' THEN NULL WHEN $1 = 'sending' THEN error ELSE $3 END,
           -- a requeue records no delivery id (closing-pass note: a
           -- contradictory pending+id ack must not plant a phantom id that
           -- would later finalize the item as delivered)
           sent_message_id = CASE WHEN $1 = 'pending' THEN sent_message_id ELSE COALESCE($4, sent_message_id) END,
           updated_at = $5
       WHERE account_id = $6 AND id = $7
         AND ( ($1 = 'sending' AND status = 'sending')
            OR ($1 IN ('sent','failed','partial') AND status IN ('sending','needs_review'))
            OR ($1 = 'pending' AND status = 'needs_review'
                AND (tg_chat_id IS NULL OR sent_message_id IS NULL)) )
       RETURNING id, status`,
      [status, sentAt, error, sentMessageId, now, accountId, outboxId],
    ) as Array<{ id: number; status: string }>;
    if (rows.length === 0) {
      return json({ ok: false, error: 'outbox item not found or not in a claimable state' }, 409);
    }

    // Update per-recipient results if provided. NOTE: ids arrive as numeric
    // strings in practice (the pg/Neon drivers serialize BIGINT as string),
    // and the old typeof-number check silently discarded every update.
    const results = Array.isArray(b.results) ? (b.results as Array<Record<string, unknown>>) : null;
    if (results && results.length > 0) {
      for (const r of results) {
        const rid = typeof r.id === 'number'
          ? r.id
          : typeof r.id === 'string' && /^\d+$/.test(r.id) ? Number(r.id) : null;
        if (rid === null) continue;
        await sql(
          `UPDATE outbox_recipients SET status = $1, sent_at = $2, error = $3, sent_message_id = COALESCE($4, sent_message_id)
           WHERE id = $5 AND outbox_id = $6`,
          [r.status ?? 'sent', r.sent_at ?? now, r.error ?? null, typeof r.sent_message_id === 'string' ? r.sent_message_id : null, rid, outboxId],
        );
      }
    }

    if (status === 'pending') {
      await markOutboxWork(env.BACKUP_BUCKET, accountId, null, now);
    } else if (env.BACKUP_BUCKET) {
      // Neon is already warm: refresh the idle hint right away so clearing the
      // last in-flight claim lets Neon sleep immediately without waiting 5m.
      try {
        const acctRead = await readAccountState(env.BACKUP_BUCKET, accountId);
        if (acctRead !== null) {
          const hint = await computeOutboxHint(sql, accountId, now);
          const next = buildNextAccountState(acctRead.data, {
            ...hint,
            outboxCheckedAt: now,
          });
          await casPutJson(env.BACKUP_BUCKET, accountStateKey(accountId), next, acctRead.etag);
        }
      } catch {
        // Non-fatal — stuck-claim timer or fallback will self-heal
      }
    }

    console.log(`[POST /outbox/${outboxId}/ack] account=${accountId} status=${status}`);
    return json({ ok: true, status: rows[0]!.status });
  } catch (err) {
    console.error('[POST /outbox/:id/ack] DB error', err);
    return json({ ok: false, error: 'DB error' }, 500);
  }
}

// ---------------------------------------------------------------------------
// Pending actions — edit / delete / forward on already-sent messages
// ---------------------------------------------------------------------------

async function handlePostAction(request: Request, env: Env, accountId: string, action: 'edit' | 'delete' | 'forward'): Promise<Response> {
  let body: unknown;
  try { body = await request.json(); } catch { return json({ ok: false, error: 'Invalid JSON body' }, 400); }

  const b = body as Record<string, unknown>;
  if (typeof b.tg_chat_id !== 'string' || !b.tg_chat_id) {
    return json({ ok: false, error: 'tg_chat_id is required' }, 400);
  }
  if (typeof b.tg_message_id !== 'string' || !b.tg_message_id) {
    return json({ ok: false, error: 'tg_message_id is required' }, 400);
  }
  if (action === 'edit' && (typeof b.text !== 'string' || !b.text)) {
    return json({ ok: false, error: 'text is required for edit' }, 400);
  }
  if (action === 'forward' && (typeof b.to_chat_id !== 'string' || !b.to_chat_id)) {
    return json({ ok: false, error: 'to_chat_id is required for forward' }, 400);
  }

  const sql = getSql(env);
  try {
    const rows = await sql(
      `INSERT INTO pending_actions (account_id, action, tg_chat_id, tg_message_id, text, to_chat_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [
        accountId,
        action,
        b.tg_chat_id,
        b.tg_message_id,
        action === 'edit' ? b.text : null,
        action === 'forward' ? b.to_chat_id : null,
        Math.floor(Date.now() / 1000),
      ],
    ) as Array<{ id: number }>;
    await markActionsDirty(env.BACKUP_BUCKET, accountId);
    console.log(`[POST /actions/${action}] account=${accountId} id=${rows[0].id} chat=${b.tg_chat_id} msg=${b.tg_message_id}`);
    return json({ id: rows[0].id, action, status: 'pending' });
  } catch (err) {
    console.error(`[POST /actions/${action}] DB error`, err);
    return json({ ok: false, error: 'DB error' }, 500);
  }
}

async function claimPendingActions(
  sql: NeonQueryFunction<false, false>,
  accountId: string,
  now: number,
): Promise<Array<Record<string, unknown>>> {
  // W3 (#109): claim-based handout. A single atomic CTE parks claims stuck
  // >5 min ('needs_review' — a re-executed forward duplicates a message, so
  // stuck claims are never auto-retried) and hands out pending rows by
  // flipping them to 'sending' — two pollers can never receive the same row.
  return await sql(
    `WITH park_stuck AS (
       UPDATE pending_actions
       SET status = 'needs_review',
           error = COALESCE(error, 'claim stuck >5min — parked, never auto-retried')
       WHERE account_id = $1
         AND status = 'sending'
         AND claimed_at < $2 - 300
       RETURNING id
     ),
     claimed AS (
       UPDATE pending_actions
       SET status = 'sending', claimed_at = $2
       WHERE id IN (
         SELECT id FROM pending_actions
         WHERE account_id = $1 AND status = 'pending'
         ORDER BY created_at ASC
         LIMIT 10
         FOR UPDATE SKIP LOCKED
       )
       -- W3 audit: outer status re-test — without it a concurrent claim
       -- re-hands out the same row (READ COMMITTED + stale inner snapshot).
       AND status = 'pending'
       RETURNING id, action, tg_chat_id, tg_message_id, text, to_chat_id, created_at
     )
     SELECT * FROM claimed`,
    [accountId, now],
  ) as Array<Record<string, unknown>>;
}

export async function handleGetActionsPending(_request: Request, env: Env, accountId: string): Promise<Response> {
  const now = Math.floor(Date.now() / 1000);
  const acctRead = await readAccountState(env.BACKUP_BUCKET, accountId);
  if (acctRead !== null && !shouldCheckActions(acctRead.data, now)) {
    return json([]);
  }

  const sql = getSql(env);
  let rows: Array<Record<string, unknown>>;
  try {
    rows = await claimPendingActions(sql, accountId, now);
  } catch (err) {
    console.error('[GET /actions/pending] DB error', err);
    return json({ ok: false, error: 'DB error' }, 500);
  }

  // Best-effort idle-gate refresh: never discard already-claimed actions.
  if (acctRead !== null) {
    try {
      const hint = await computeActionsHint(sql, accountId);
      const next = buildNextAccountState(acctRead.data, {
        ...hint,
        actionsCheckedAt: now,
      });
      await casPutJson(env.BACKUP_BUCKET, accountStateKey(accountId), next, acctRead.etag);
    } catch (err) {
      console.warn('[GET /actions/pending] idle-gate hint update failed:', err instanceof Error ? err.message : String(err));
    }
  }
  return json(rows);
}

export async function handleAckAction(actionId: number, request: Request, env: Env, accountId: string): Promise<Response> {
  let body: unknown;
  try { body = await request.json(); } catch { return json({ ok: false, error: 'Invalid JSON body' }, 400); }

  const b = body as Record<string, unknown>;
  const status = b.status as string;
  if (!['done', 'failed'].includes(status)) {
    return json({ ok: false, error: 'status must be done or failed' }, 400);
  }

  const now = Math.floor(Date.now() / 1000);
  const sql = getSql(env);
  try {
    // W3 (#109): the ack respects the claim — terminal acks land only from
    // 'sending' (the listener) or 'needs_review' (an operator resolving a
    // parked action).
    const rows = await sql(
      `UPDATE pending_actions SET status = $1, error = $2
       WHERE account_id = $3 AND id = $4 AND status IN ('sending','needs_review')
       RETURNING id`,
      [status, typeof b.error === 'string' ? b.error : null, accountId, actionId],
    ) as Array<{ id: number }>;
    if (rows.length === 0) {
      return json({ ok: false, error: 'action not found or not claimed' }, 409);
    }
    if (env.BACKUP_BUCKET) {
      try {
        const acctRead = await readAccountState(env.BACKUP_BUCKET, accountId);
        if (acctRead !== null) {
          const hint = await computeActionsHint(sql, accountId);
          const next = buildNextAccountState(acctRead.data, {
            ...hint,
            actionsCheckedAt: now,
          });
          await casPutJson(env.BACKUP_BUCKET, accountStateKey(accountId), next, acctRead.etag);
        }
      } catch {
        // Non-fatal — stuck-claim timer or fallback will self-heal
      }
    }
    console.log(`[POST /actions/${actionId}/ack] account=${accountId} status=${status}`);
    return json({ ok: true });
  } catch (err) {
    console.error('[POST /actions/:id/ack] DB error', err);
    return json({ ok: false, error: 'DB error' }, 500);
  }
}

// GET /poll — combined listener poll (outbox + actions + config version).
// When idle (no dirty flags, no due timers, within safety fallback), returns
// immediately from R2 state with ZERO Neon queries so Neon can scale to zero.
export async function handlePoll(request: Request, env: Env, accountId: string): Promise<Response> {
  const now = Math.floor(Date.now() / 1000);
  const url = new URL(request.url);
  const clientConfigVersion = url.searchParams.get('config_version');

  const [acctRead, globRead] = await Promise.all([
    readAccountState(env.BACKUP_BUCKET, accountId),
    readGlobalConfigState(env.BACKUP_BUCKET),
  ]);

  const needOutbox = acctRead === null || shouldCheckOutbox(acctRead.data, now);
  const needActions = acctRead === null || shouldCheckActions(acctRead.data, now);

  if (!needOutbox && !needActions) {
    const configVersion = globRead !== null ? combineConfigVersion(acctRead.data, globRead.data) : null;
    const configChanged = Boolean(clientConfigVersion && configVersion && clientConfigVersion !== configVersion);
    return json({
      outbox: [],
      actions: [],
      config_version: configVersion,
      config_changed: configChanged,
    });
  }

  const sql = getSql(env);
  let outbox: OutboxItem[] = [];
  let actions: Array<Record<string, unknown>> = [];
  const patch: Partial<import('./idle-gate').AccountState> = {};

  if (needOutbox) {
    try {
      outbox = await claimDueOutbox(sql, accountId, now);
    } catch (err) {
      console.error('[GET /poll] outbox DB error', err);
      return json({ ok: false, error: 'DB error' }, 500);
    }
    if (acctRead !== null) {
      try {
        const hint = await computeOutboxHint(sql, accountId, now);
        patch.outboxDirty = hint.outboxDirty;
        patch.outboxNextAt = hint.outboxNextAt;
        patch.outboxCheckedAt = now;
      } catch (err) {
        console.warn('[GET /poll] outbox idle-gate hint failed:', err instanceof Error ? err.message : String(err));
      }
    }
  }

  if (needActions) {
    let actionsClaimedOk = false;
    try {
      actions = await claimPendingActions(sql, accountId, now);
      actionsClaimedOk = true;
    } catch (err) {
      console.error('[GET /poll] actions DB error', err);
      // If outbox rows were already claimed in this request, return 200 with
      // them instead of 500 (which would strand claimed outbox items into
      // needs_review). Actions remain unpatched so the next poll retries them.
      if (outbox.length === 0) {
        return json({ ok: false, error: 'DB error' }, 500);
      }
    }
    if (actionsClaimedOk && acctRead !== null) {
      try {
        const hint = await computeActionsHint(sql, accountId);
        patch.actionsDirty = hint.actionsDirty;
        patch.actionsNextAt = hint.actionsNextAt;
        patch.actionsCheckedAt = now;
      } catch (err) {
        console.warn('[GET /poll] actions idle-gate hint failed:', err instanceof Error ? err.message : String(err));
      }
    }
  }

  let persistedState = acctRead?.data ?? null;
  if (acctRead !== null && Object.keys(patch).length > 0) {
    const candidate = buildNextAccountState(acctRead.data, patch);
    const casOk = await casPutJson(env.BACKUP_BUCKET, accountStateKey(accountId), candidate, acctRead.etag);
    if (casOk) {
      persistedState = candidate;
    }
    // If cold boot (acctRead.data === null) and CAS failed, leave
    // persistedState = null so we do not expose an unpersisted random UUID.
  }

  if (outbox.length > 0 || actions.length > 0) {
    console.log(`[GET /poll] account=${accountId} outbox=${outbox.length} actions=${actions.length}`);
  }

  const configVersion = globRead !== null ? combineConfigVersion(persistedState, globRead.data) : null;
  const configChanged = Boolean(clientConfigVersion && configVersion && clientConfigVersion !== configVersion);
  return json({
    outbox,
    actions,
    config_version: configVersion,
    config_changed: configChanged,
  });
}

// ---------------------------------------------------------------------------
// MCP (Model Context Protocol) — Streamable HTTP transport, spec 2024-11-05
// ---------------------------------------------------------------------------

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Ingest-Token, X-Account-ID, Authorization, If-None-Match',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'Access-Control-Expose-Headers': 'ETag, X-Config-Version',
};

function mcpJson(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
  });
}

function mcpError(id: unknown, code: number, message: string): object {
  return { jsonrpc: '2.0', id, error: { code, message } };
}


const TEXT_SNIPPET_LEN = 500;
function truncateText(row: Record<string, unknown>): Record<string, unknown> {
  if (typeof row.text === 'string' && row.text.length > TEXT_SNIPPET_LEN) {
    return { ...row, text: row.text.slice(0, TEXT_SNIPPET_LEN) + '…' };
  }
  return row;
}

export async function dispatchMcpTool(
  name: string,
  args: Record<string, unknown>,
  env: Env,
  accountId: string,
  ctx: TokenContext,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<unknown> {
  const baseUrl = 'https://internal';

  // Master-only tools are gated here, at dispatch entry — before any tool
  // implementation runs. MASTER_ONLY_TOOLS (defined below) covers the
  // management tools AND the read tools that have no per-chat scope
  // (address_book exposes every contact incl. phone numbers, stats is
  // account-wide, outbox_status returns full draft text by sequential id).
  if (ctx.token_id !== null && MASTER_ONLY_TOOLS.has(name)) {
    return { error: 'permission_denied', message: 'MASTER_TOKEN required for this tool.' };
  }

  if (name === 'search') {
    const params = new URLSearchParams();
    if (typeof args.query === 'string' && args.query.trim() !== '') params.set('q', args.query);
    if (typeof args.chat_id === 'string') params.set('chat_id', args.chat_id);
    if (typeof args.chat_type === 'string') params.set('chat_type', args.chat_type);
    if (typeof args.sender_username === 'string') params.set('sender_username', args.sender_username);
    if (typeof args.sender_name === 'string' && args.sender_name.trim() !== '') params.set('sender_name', args.sender_name);
    if (typeof args.media_type === 'string') params.set('media_type', args.media_type);
    if (typeof args.forwarded_from_name === 'string' && args.forwarded_from_name.trim() !== '') params.set('forwarded_from_name', args.forwarded_from_name);
    if (args.from !== undefined) params.set('from', String(args.from));
    if (args.to !== undefined) params.set('to', String(args.to));
    const limit = Math.min(typeof args.limit === 'number' ? args.limit : 20, 50);
    params.set('limit', String(limit));
    const decoded = typeof args.cursor === 'string' ? decodeCursor(args.cursor) : null;
    if (decoded) {
      params.set('before_id', String(decoded.id));
      params.set('before_sent_at', String(decoded.sent_at));
    }
    const req = new Request(`${baseUrl}/search?${params.toString()}`);
    const res = await handleSearch(req, env, accountId, ctx.role);
    const data = await res.json() as {
      results?: Array<Record<string, unknown>>;
      total?: number;
      next_before_id?: number | null;
      next_before_sent_at?: number | null;
    };
    const rawMessages = Array.isArray(data.results) ? data.results.map(truncateText) : [];
    const nextId = data.next_before_id ?? null;
    const nextSentAt = data.next_before_sent_at ?? null;
    return {
      messages: rawMessages,
      page: {
        has_more: nextId !== null && nextSentAt !== null,
        next_cursor: nextId !== null && nextSentAt !== null ? encodeCursor(nextId, nextSentAt) : null,
        total: data.total,
      },
    };
  }

  if (name === 'chats') {
    const params = new URLSearchParams();
    if (typeof args.name === 'string') params.set('name', args.name);
    if (typeof args.label === 'string') params.set('label', args.label);
    if (typeof args.chat_type === 'string') params.set('chat_type', args.chat_type);
    if (typeof args.filter === 'string') params.set('filter', args.filter);
    if (typeof args.sort_by === 'string') params.set('sort_by', args.sort_by);
    const req = new Request(`${baseUrl}/chats?${params.toString()}`);
    const res = await handleChats(req, env, accountId, ctx.role);
    return await res.json();
  }

  if (name === 'history') {
    // W-11: ASC ordering with forward keyset cursor; cursor encodes (id, sent_at).
    if (typeof args.chat_id !== 'string') throw new Error('chat_id is required');
    const chatId = args.chat_id;
    const limit = Math.min(typeof args.limit === 'number' ? args.limit : 20, 50);
    const decoded = typeof args.cursor === 'string' ? decodeCursor(args.cursor) : null;
    const afterSentAt = decoded?.sent_at ?? null;
    const afterId = decoded?.id ?? null;

    const baseBinds: unknown[] = [accountId, chatId]; // $1, $2
    const keysetBinds: unknown[] = afterSentAt !== null && afterId !== null
      ? [afterSentAt, afterId] // $3, $4
      : [];
    const keysetClause = keysetBinds.length > 0
      ? `AND (sent_at > $3 OR (sent_at = $3 AND id > $4))`
      : ``;
    // Scope: accountId is $1; starts after base + keyset binds
    const { clause: scopeClause, binds: scopeBinds } = buildReadScopeClause(
      ctx.role, '', baseBinds.length + keysetBinds.length + 1, 1,
    );
    const limitIdx = baseBinds.length + keysetBinds.length + scopeBinds.length + 1;

    const SQL = `
      SELECT m.id, m.tg_message_id, m.tg_chat_id, m.chat_name, m.chat_type,
             m.sender_id,
             COALESCE(m.sender_username, c.username) AS sender_username,
             COALESCE(m.sender_first_name, c.first_name) AS sender_first_name,
             COALESCE(m.sender_last_name, c.last_name) AS sender_last_name,
             m.message_type, m.text, m.media_type,
             m.reply_to_message_id, m.forwarded_from_name, m.sent_at
      FROM messages m
      LEFT JOIN contacts c ON c.account_id = m.account_id AND c.tg_user_id = m.sender_id
      WHERE m.account_id = $1
        AND m.tg_chat_id = $2
        AND m.is_deleted = 0
        ${keysetClause}
        ${scopeClause}
      ORDER BY m.sent_at ASC, m.id ASC
      LIMIT $${limitIdx}
    `.trim();

    const sql = getSql(env);
    const rows = await sql(SQL, [...baseBinds, ...keysetBinds, ...scopeBinds, limit]);
    const typedRows = rows as Array<Record<string, unknown> & { id: number; sent_at: number }>;
    const lastRow = typedRows.length === limit ? typedRows[typedRows.length - 1] : null;

    return {
      messages: typedRows.map(truncateText),
      page: {
        has_more: lastRow !== null,
        next_cursor: lastRow !== null ? encodeCursor(lastRow.id, lastRow.sent_at) : null,
      },
    };
  }

  if (name === 'address_book' || name === 'contacts') {
    // 'contacts' kept as a deprecated alias so existing connectors/prompts
    // keep working. New callers should use 'address_book' — the tools/list
    // schema only advertises the new name.
    const search = typeof args.search === 'string' && args.search.trim() !== ''
      ? `%${args.search.trim().replace(/[%_\\]/g, '\\$&')}%`
      : null;
    const hasMessages = args.has_messages === true;
    const SQL = `
      SELECT
        c.tg_user_id,
        c.phone,
        c.username,
        c.first_name,
        c.last_name,
        c.is_mutual,
        c.is_bot,
        COUNT(m.id) AS message_count,
        MAX(m.sent_at) AS last_seen
      FROM contacts c
      LEFT JOIN messages m ON m.account_id = c.account_id AND m.sender_id = c.tg_user_id
      WHERE c.account_id = $1
        AND ($2::text IS NULL OR c.first_name ILIKE $2 OR c.last_name ILIKE $2 OR c.username ILIKE $2)
      GROUP BY c.tg_user_id, c.phone, c.username, c.first_name, c.last_name, c.is_mutual, c.is_bot
      HAVING ($3::boolean IS NOT TRUE OR COUNT(m.id) > 0)
      ORDER BY last_seen DESC NULLS LAST
    `.trim();
    const rows = await getSql(env)(SQL, [accountId, search, hasMessages || null]) as Array<{
      tg_user_id: string; phone: string | null; username: string | null;
      first_name: string | null; last_name: string | null;
      is_mutual: number; is_bot: number;
      message_count: string; last_seen: string | null;
    }>;
    return rows.map(r => ({
      ...r,
      message_count: parseInt(r.message_count, 10),
      last_seen: r.last_seen !== null ? parseInt(r.last_seen, 10) : null,
    }));
  }

  if (name === 'senders') {
    const params = new URLSearchParams();
    if (typeof args.search === 'string' && args.search.trim() !== '') params.set('search', args.search);
    if (typeof args.chat_id === 'string') params.set('chat_id', args.chat_id);
    const limit = Math.min(typeof args.limit === 'number' ? args.limit : 20, 50);
    params.set('limit', String(limit));
    if (typeof args.offset === 'number') params.set('offset', String(args.offset));
    if (args.include_top_chats === false) params.set('include_top_chats', 'false');
    const req = new Request(`${baseUrl}/senders?${params.toString()}`);
    const res = await handleGetSenders(req, env, accountId, ctx.role);
    return await res.json();
  }

  // 'recent' tool removed — server instructions have pointed to `digest` for this
  // purpose for a while; digest(hours=1) covers the "what's new" case better.

  if (name === 'stats') {
    const req = new Request(`${baseUrl}/stats`);
    const res = await handleStats(req, env, accountId);
    return await res.json();
  }

  if (name === 'digest') {
    const hours = typeof args.hours === 'number' ? Math.min(Math.max(args.hours, 1), 720) : 24;
    const perChat = Math.min(typeof args.per_chat === 'number' ? args.per_chat : 5, 20);
    const labelFilter = typeof args.label === 'string' ? args.label : null;
    const since = Math.floor(Date.now() / 1000) - hours * 3600;

    // Base binds: $1=accountId, $2=since, $3=labelFilter; scope starts at $4; perChat is last
    const { clause: scopeClause, binds: scopeBinds } = buildReadScopeClause(ctx.role, 'm', 4, 1);
    const perChatIdx = 3 + scopeBinds.length + 1;

    const SQL = `
      WITH ranked AS (
        SELECT
          m.tg_chat_id,
          MAX(m.chat_name) OVER (PARTITION BY m.tg_chat_id) AS chat_name,
          MAX(cc.label) OVER (PARTITION BY m.tg_chat_id) AS label,
          m.id, m.tg_message_id, m.sender_username, m.sender_first_name,
          m.text, m.media_type, m.sent_at,
          ROW_NUMBER() OVER (PARTITION BY m.tg_chat_id ORDER BY m.sent_at DESC, m.id DESC) AS rn
        FROM messages m
        LEFT JOIN chat_config cc ON cc.account_id = m.account_id AND cc.tg_chat_id = m.tg_chat_id
        WHERE m.account_id = $1
          AND m.sent_at >= $2
          AND m.is_deleted = 0
          AND ($3::text IS NULL OR cc.label = $3)
          ${scopeClause}
      )
      SELECT tg_chat_id, chat_name, label, id, tg_message_id,
             sender_username, sender_first_name, text, media_type, sent_at
      FROM ranked
      WHERE rn <= $${perChatIdx}
      ORDER BY tg_chat_id, sent_at ASC, id ASC
    `.trim();

    const rows = await getSql(env)(SQL, [accountId, since, labelFilter, ...scopeBinds, perChat]) as Array<Record<string, unknown>>;

    // Group by chat. Per-chat `messages` + `page` mirrors the canonical listy shape
    // so callers get a consistent structure. Digest is pre-truncated to per_chat;
    // if a chat hit that cap there may be more in the window — caller should use
    // `search(chat_id=..., from=since)` to get the rest.
    const chats: Record<string, {
      chat_name: unknown;
      label: unknown;
      messages: Array<Record<string, unknown>>;
      page: { has_more: boolean; next_cursor: null };
    }> = {};
    for (const row of rows) {
      const cid = row.tg_chat_id as string;
      if (!chats[cid]) {
        chats[cid] = {
          chat_name: row.chat_name,
          label: row.label,
          messages: [],
          page: { has_more: false, next_cursor: null },
        };
      }
      const { tg_chat_id: _c, chat_name: _n, label: _l, ...msg } = row;
      chats[cid].messages.push(truncateText(msg));
    }
    for (const entry of Object.values(chats)) {
      entry.page.has_more = entry.messages.length >= perChat;
    }
    return { hours, per_chat: perChat, chats };
  }

  if (name === 'thread') {
    if (typeof args.chat_id !== 'string') throw new Error('chat_id is required');
    if (typeof args.message_id !== 'string') throw new Error('message_id is required');
    const limit = Math.min(typeof args.limit === 'number' ? args.limit : 50, 200);
    // thread uses id-only ordering; cursor still encodes {id, sent_at} for uniform shape.
    const decoded = typeof args.cursor === 'string' ? decodeCursor(args.cursor) : null;
    const afterId = decoded?.id ?? null;

    // Base: $1=accountId, $2=chatId, $3=messageId; keyset: [$4=afterId] if present
    const baseBinds: unknown[] = [accountId, args.chat_id, args.message_id];
    const keysetBinds: unknown[] = afterId !== null ? [afterId] : [];
    const keysetClause = keysetBinds.length > 0 ? `AND id > $4` : ``;
    // Scope: accountId is $1; starts after base + keyset
    const { clause: scopeClause, binds: scopeBinds } = buildReadScopeClause(
      ctx.role, '', baseBinds.length + keysetBinds.length + 1, 1,
    );
    const limitIdx = baseBinds.length + keysetBinds.length + scopeBinds.length + 1;

    const SQL = `
      SELECT id, tg_message_id, sender_username, sender_first_name,
             text, media_type, reply_to_message_id, sent_at
      FROM messages
      WHERE account_id = $1
        AND tg_chat_id = $2
        AND is_deleted = 0
        AND (
          tg_message_id = $3
          OR tg_message_id = (SELECT reply_to_message_id FROM messages WHERE account_id = $1 AND tg_chat_id = $2 AND tg_message_id = $3 LIMIT 1)
          OR reply_to_message_id = $3
        )
        ${keysetClause}
        ${scopeClause}
      ORDER BY sent_at ASC, id ASC
      LIMIT $${limitIdx}
    `.trim();

    const rows = await getSql(env)(SQL, [...baseBinds, ...keysetBinds, ...scopeBinds, limit]) as Array<Record<string, unknown> & { id: number; sent_at: number }>;
    const lastRow = rows.length === limit ? rows[rows.length - 1] : null;
    return {
      chat_id: args.chat_id,
      message_id: args.message_id,
      messages: rows.map(truncateText),
      page: {
        has_more: lastRow !== null,
        next_cursor: lastRow !== null ? encodeCursor(lastRow.id, lastRow.sent_at) : null,
      },
    };
  }

  if (name === 'send' || name === 'draft') {
    if (typeof args.text !== 'string' || !args.text.trim()) throw new Error('text is required');

    // Mass send limits — enforced for both send and draft
    if (Array.isArray(args.recipients) && args.recipients.length > 0) {
      const rawRecipients = args.recipients as Array<Record<string, unknown>>;

      // Read limits from global_config (both in one query)
      const cfgRows = await getSql(env)(
        `SELECT key, value FROM global_config WHERE account_id = 'global' AND key IN ('mass_send_max_recipients', 'mass_send_contacts_only')`,
        [],
      ) as Array<{ key: string; value: string }>;
      const cfgMap = new Map(cfgRows.map(r => [r.key, r.value]));
      const maxRecipients = parseInt(cfgMap.get('mass_send_max_recipients') ?? '25', 10);
      if (!Number.isFinite(maxRecipients) || maxRecipients < 1) {
        throw new Error(`global_config mass_send_max_recipients is invalid ('${cfgMap.get('mass_send_max_recipients')}'). Must be a positive integer.`);
      }
      const contactsOnly = (cfgMap.get('mass_send_contacts_only') ?? '1') !== '0';

      if (rawRecipients.length > maxRecipients) {
        throw new Error(`Mass send capped at ${maxRecipients} recipients (got ${rawRecipients.length}). Adjust mass_send_max_recipients in global_config to change this limit.`);
      }

      // Always require tg_chat_id on every recipient — hallucinated/incomplete data rejected regardless of contactsOnly
      const chatIds = rawRecipients.map(r => r.tg_chat_id as string).filter(Boolean);
      if (chatIds.length < rawRecipients.length) {
        const missing = rawRecipients.length - chatIds.length;
        throw new Error(`${missing} recipient(s) have no tg_chat_id. Every recipient must include a tg_chat_id.`);
      }

      if (contactsOnly) {
        // For DMs tg_chat_id equals the user's Telegram ID, which is what contacts.tg_user_id stores.
        // contacts.account_id must match the account used during contact sync (GramJS getMe()).
        const known = await getSql(env)(
          `SELECT tg_user_id FROM contacts WHERE account_id = $1 AND tg_user_id = ANY($2::text[])`,
          [accountId, chatIds],
        ) as Array<{ tg_user_id: string }>;
        const knownSet = new Set(known.map(c => c.tg_user_id));
        const unknowns = chatIds.filter(id => !knownSet.has(id));
        if (unknowns.length > 0) {
          throw new Error(`mass_send_contacts_only is enabled. Recipients not in contacts: ${unknowns.join(', ')}. Set mass_send_contacts_only=0 in global_config to allow non-contacts.`);
        }
      }
    }

    // Write permission check (send only — drafts are not writes until promoted)
    if (name === 'send') {
      const targetChatId = typeof args.tg_chat_id === 'string' ? args.tg_chat_id : null;
      if (targetChatId) {
        const permErr = await checkAndAuditWrite('send', targetChatId, { queued: true }, ctx, accountId, env, waitUntil);
        if (permErr) return permErr;
      } else if (Array.isArray(args.recipients) && ctx.role !== null) {
        // Mass send: check write permission for each recipient individually
        for (const r of args.recipients as Array<Record<string, unknown>>) {
          const recipChatId = typeof r.tg_chat_id === 'string' ? r.tg_chat_id : null;
          if (recipChatId) {
            const permErr = await checkAndAuditWrite('send', recipChatId, { queued: true }, ctx, accountId, env, waitUntil);
            if (permErr) return permErr;
          }
        }
      }
    }

    let requestedStatus: string;
    if (name === 'draft') {
      requestedStatus = 'draft';
    } else if (typeof args.scheduled_at === 'number') {
      requestedStatus = 'scheduled';
    } else {
      requestedStatus = 'pending';
    }
    const req = new Request(`${baseUrl}/outbox`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...args, status: requestedStatus }),
    });
    const res = await handlePostOutbox(req, env, accountId);
    const data = await res.json() as Record<string, unknown>;
    if (res.status !== 200) throw new Error(String(data.error ?? 'Failed to queue message'));
    const note = name === 'draft'
      ? 'Saved as draft. Use POST /outbox/:id/send to queue it for sending.'
      : requestedStatus === 'scheduled'
        ? `Scheduled. GramJS will send it at the specified time.`
        : 'Message queued. GramJS will send it within 30 seconds.';
    return { ...data, note };
  }

  if (name === 'edit_message') {
    {
      const targetChatId = typeof args.tg_chat_id === 'string' ? args.tg_chat_id : null;
      if (!targetChatId && ctx.role !== null) {
        return { error: 'permission_denied', message: 'tg_chat_id is required for edit_message.' };
      }
      if (targetChatId) {
        const permErr = await checkAndAuditWrite('edit', targetChatId, { msg_id: args.tg_message_id }, ctx, accountId, env, waitUntil);
        if (permErr) return permErr;
      }
    }
    const req = new Request(`${baseUrl}/actions/edit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    const res = await handlePostAction(req, env, accountId, 'edit');
    const data = await res.json() as Record<string, unknown>;
    if (res.status !== 200) throw new Error(String(data.error ?? 'Failed to queue edit'));
    return { ...data, note: 'Edit queued. GramJS will apply it within 30 seconds.' };
  }

  if (name === 'delete_message') {
    {
      const targetChatId = typeof args.tg_chat_id === 'string' ? args.tg_chat_id : null;
      if (!targetChatId && ctx.role !== null) {
        return { error: 'permission_denied', message: 'tg_chat_id is required for delete_message.' };
      }
      if (targetChatId) {
        const permErr = await checkAndAuditWrite('delete', targetChatId, { msg_id: args.tg_message_id }, ctx, accountId, env, waitUntil);
        if (permErr) return permErr;
      }
    }
    const req = new Request(`${baseUrl}/actions/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    const res = await handlePostAction(req, env, accountId, 'delete');
    const data = await res.json() as Record<string, unknown>;
    if (res.status !== 200) throw new Error(String(data.error ?? 'Failed to queue delete'));
    return { ...data, note: 'Delete queued. GramJS will apply it within 30 seconds.' };
  }

  if (name === 'forward_message') {
    {
      // Check that the source chat is within read scope — you can't forward what you can't read
      if (ctx.role && ctx.role.read_mode !== 'all') {
        const sourceChatId = typeof args.tg_chat_id === 'string' ? args.tg_chat_id : null;
        if (sourceChatId) {
          const sqlFn = getSql(env);
          const srcRows = await sqlFn(
            `SELECT MAX(cc.label) AS label FROM messages m
             LEFT JOIN chat_config cc ON cc.account_id = m.account_id AND cc.tg_chat_id = m.tg_chat_id
             WHERE m.account_id = $1 AND m.tg_chat_id = $2`,
            [accountId, sourceChatId],
          ) as Array<{ label: string | null }>;
          const srcLabel = srcRows[0]?.label ?? null;
          const role = ctx.role;
          const denied =
            role.read_mode === 'whitelist'
              ? !(role.read_chat_ids?.includes(sourceChatId) || (srcLabel && role.read_labels?.includes(srcLabel)))
              : role.read_mode === 'blacklist'
              ? (role.read_chat_ids?.includes(sourceChatId) || (srcLabel && role.read_labels?.includes(srcLabel)))
              : false;
          if (denied) {
            return { error: 'permission_denied', message: `This token cannot read from chat ${sourceChatId} (out of read scope).`, action: 'forward' };
          }
        }
      }
      const targetChatId = typeof args.to_chat_id === 'string' ? args.to_chat_id : null;
      if (targetChatId) {
        const permErr = await checkAndAuditWrite('forward', targetChatId, { from_chat: args.tg_chat_id, msg_id: args.tg_message_id }, ctx, accountId, env, waitUntil);
        if (permErr) return permErr;
      }
    }
    const req = new Request(`${baseUrl}/actions/forward`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    const res = await handlePostAction(req, env, accountId, 'forward');
    const data = await res.json() as Record<string, unknown>;
    if (res.status !== 200) throw new Error(String(data.error ?? 'Failed to queue forward'));
    return { ...data, note: 'Forward queued. GramJS will apply it within 30 seconds.' };
  }

  if (name === 'outbox_status') {
    if (typeof args.id !== 'number') throw new Error('id is required');
    const sql = getSql(env);
    const rows = await sql(
      `SELECT id, tg_chat_id, text, status, scheduled_at, error, created_at, updated_at, sent_at
       FROM outbox WHERE account_id = $1 AND id = $2`,
      [accountId, args.id],
    ) as Array<Record<string, unknown>>;
    if (rows.length === 0) throw new Error(`No outbox item with id ${args.id}`);
    return rows[0];
  }

  // ---------------------------------------------------------------------------
  // whoami — available to all authenticated callers
  // ---------------------------------------------------------------------------

  if (name === 'whoami') {
    if (ctx.token_id === null) {
      return { access: 'MASTER_TOKEN', role: null, note: 'Full access — no restrictions.' };
    }
    return {
      access: 'agent_token',
      token_id: ctx.token_id.toString(),
      role: ctx.role?.name ?? null,
      read_mode: ctx.role?.read_mode ?? null,
      read_labels: ctx.role?.read_labels ?? null,
      read_chat_ids: ctx.role?.read_chat_ids ?? null,
      can_send: !!ctx.role?.can_send,
      can_edit: !!ctx.role?.can_edit,
      can_delete: !!ctx.role?.can_delete,
      can_forward: !!ctx.role?.can_forward,
      write_chat_types: ctx.role?.write_chat_types ?? null,
      write_labels: ctx.role?.write_labels ?? null,
      write_chat_ids: ctx.role?.write_chat_ids ?? null,
    };
  }

  // ---------------------------------------------------------------------------
  // MASTER_TOKEN-only tools — role + token management
  // ---------------------------------------------------------------------------

  // Guard applied once here; each tool case below can assume MASTER_TOKEN
  if ([
    'create_role', 'list_roles', 'update_role', 'delete_role',
    'create_token', 'list_tokens', 'revoke_token',
    'create_job', 'list_jobs', 'toggle_job', 'delete_job', 'update_job',
    'get_insights', 'generate_insight', 'upsert_insight',
  ].includes(name)) {
    if (ctx.token_id !== null) {
      return { error: 'permission_denied', message: 'MASTER_TOKEN required for permission management tools.' };
    }
    const sql = getSql(env);
    const now = Math.floor(Date.now() / 1000);

    // ---- Roles ----

    if (name === 'create_role') {
      const roleName = args.name;
      if (typeof roleName !== 'string' || !roleName.trim()) throw new Error('name is required');
      const readMode = (args.read_mode as string) ?? 'all';
      if (!['all', 'whitelist', 'blacklist'].includes(readMode)) throw new Error('read_mode must be all, whitelist, or blacklist');
      const readLabels = Array.isArray(args.read_labels) ? args.read_labels as string[] : null;
      const readChatIds = Array.isArray(args.read_chat_ids) ? args.read_chat_ids as string[] : null;

      // Validate: whitelist/blacklist must have at least one filter; empty arrays are invalid
      if (readMode !== 'all') {
        if ((readLabels !== null && readLabels.length === 0) || (readChatIds !== null && readChatIds.length === 0)) {
          throw new Error('read_labels and read_chat_ids must be non-empty arrays when set');
        }
        if (!readLabels?.length && !readChatIds?.length) {
          throw new Error(`read_mode "${readMode}" requires at least one of read_labels or read_chat_ids`);
        }
      }

      const writeChatTypes = Array.isArray(args.write_chat_types) ? args.write_chat_types as string[] : null;
      const writeLabels = Array.isArray(args.write_labels) ? args.write_labels as string[] : null;
      const writeChatIds = Array.isArray(args.write_chat_ids) ? args.write_chat_ids as string[] : null;

      const rows = await sql(
        `INSERT INTO roles (name, read_mode, read_labels, read_chat_ids, can_send, can_edit, can_delete, can_forward, write_chat_types, write_labels, write_chat_ids)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING id, name, read_mode`,
        [
          roleName.trim(), readMode,
          readLabels ? JSON.stringify(readLabels) : null,
          readChatIds ? JSON.stringify(readChatIds) : null,
          args.can_send ? 1 : 0,
          args.can_edit ? 1 : 0,
          args.can_delete ? 1 : 0,
          args.can_forward ? 1 : 0,
          writeChatTypes ? JSON.stringify(writeChatTypes) : null,
          writeLabels ? JSON.stringify(writeLabels) : null,
          writeChatIds ? JSON.stringify(writeChatIds) : null,
        ],
      ) as Array<{ id: bigint; name: string; read_mode: string }>;
      return { ok: true, role: { id: rows[0].id.toString(), name: rows[0].name, read_mode: rows[0].read_mode } };
    }

    if (name === 'list_roles') {
      const rows = await sql(`
        SELECT r.id, r.name, r.read_mode, r.read_labels, r.read_chat_ids,
               r.can_send, r.can_edit, r.can_delete, r.can_forward,
               r.write_chat_types, r.write_labels, r.write_chat_ids,
               COUNT(tar.token_id) AS token_count
        FROM roles r
        LEFT JOIN token_account_roles tar ON tar.role_id = r.id
        GROUP BY r.id, r.name, r.read_mode, r.read_labels, r.read_chat_ids,
                 r.can_send, r.can_edit, r.can_delete, r.can_forward,
                 r.write_chat_types, r.write_labels, r.write_chat_ids
        ORDER BY r.name
      `) as Array<Record<string, unknown>>;
      return rows.map(r => ({
        id: (r.id as bigint).toString(),
        name: r.name,
        read_mode: r.read_mode,
        read_labels: parseJsonColumn(r.read_labels),
        read_chat_ids: parseJsonColumn(r.read_chat_ids),
        can_send: !!r.can_send, can_edit: !!r.can_edit,
        can_delete: !!r.can_delete, can_forward: !!r.can_forward,
        write_chat_types: parseJsonColumn(r.write_chat_types),
        write_labels: parseJsonColumn(r.write_labels),
        write_chat_ids: parseJsonColumn(r.write_chat_ids),
        token_count: parseInt(r.token_count as string, 10),
      }));
    }

    if (name === 'update_role') {
      if (typeof args.name !== 'string') throw new Error('name is required');
      // Build dynamic SET clause from provided fields
      const updates: string[] = [];
      const binds: unknown[] = [];
      let n = 2; // $1 = name (WHERE clause)

      const fieldMap: Record<string, string> = {
        new_name: 'name', read_mode: 'read_mode',
        can_send: 'can_send', can_edit: 'can_edit', can_delete: 'can_delete', can_forward: 'can_forward',
      };
      for (const [arg, col] of Object.entries(fieldMap)) {
        if (arg in args) {
          if (arg === 'new_name') {
            updates.push(`${col} = $${n}`); binds.push(args[arg]); n++;
          } else if (['can_send','can_edit','can_delete','can_forward'].includes(arg)) {
            updates.push(`${col} = $${n}`); binds.push(args[arg] ? 1 : 0); n++;
          } else {
            updates.push(`${col} = $${n}`); binds.push(args[arg]); n++;
          }
        }
      }
      for (const jsonCol of ['read_labels','read_chat_ids','write_chat_types','write_labels','write_chat_ids']) {
        if (jsonCol in args) {
          const val = args[jsonCol];
          updates.push(`${jsonCol} = $${n}`);
          binds.push(Array.isArray(val) ? JSON.stringify(val) : null);
          n++;
        }
      }
      if (updates.length === 0) throw new Error('No fields to update');
      await sql(`UPDATE roles SET ${updates.join(', ')} WHERE name = $1`, [args.name, ...binds]);
      return { ok: true };
    }

    if (name === 'delete_role') {
      if (typeof args.name !== 'string') throw new Error('name is required');
      // DELETE RESTRICT on token_account_roles — will fail if tokens reference this role
      try {
        const result = await sql(`DELETE FROM roles WHERE name = $1`, [args.name], { fullResults: true }) as { rowCount?: number };
        if ((result.rowCount ?? 0) === 0) throw new Error(`Role "${args.name}" not found`);
      } catch (err) {
        if (err instanceof Error && err.message.includes('violates foreign key')) {
          throw new Error(`Cannot delete role "${args.name}" — tokens still reference it. Revoke those tokens first.`);
        }
        throw err;
      }
      return { ok: true };
    }

    // ---- Tokens ----

    if (name === 'create_token') {
      if (typeof args.role !== 'string') throw new Error('role is required');
      const tokenLabel = typeof args.label === 'string' ? args.label : null;

      // Resolve role_id
      const roleRows = await sql(`SELECT id FROM roles WHERE name = $1`, [args.role]) as Array<{ id: bigint }>;
      if (roleRows.length === 0) throw new Error(`Role "${args.role}" not found`);
      const roleId = roleRows[0].id;

      // Normalize account_ids: accept single string or array
      let accountIds: string[];
      if (typeof args.account_id === 'string') {
        accountIds = [args.account_id];
      } else if (Array.isArray(args.account_ids)) {
        accountIds = args.account_ids as string[];
      } else {
        accountIds = ['primary'];
      }
      if (accountIds.length === 0) throw new Error('account_ids must not be empty');

      // Generate 32 random bytes → 64-char hex raw token
      const rawBytes = new Uint8Array(32);
      crypto.getRandomValues(rawBytes);
      const rawToken = Array.from(rawBytes).map(b => b.toString(16).padStart(2, '0')).join('');
      const hash = await hashToken(rawToken);

      const expiresAt = typeof args.expires_at === 'number' ? args.expires_at : null;

      // Insert agent_token row
      const tokenRows = await sql(
        `INSERT INTO agent_tokens (token_hash, label, expires_at, created_at)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [hash, tokenLabel, expiresAt, now],
      ) as Array<{ id: bigint }>;
      const tokenId = tokenRows[0].id;

      // Insert one token_account_roles row per account_id (single-row inserts per codebase convention)
      for (const aid of accountIds) {
        await sql(
          `INSERT INTO token_account_roles (token_id, account_id, role_id) VALUES ($1, $2, $3)`,
          [tokenId, aid, roleId],
        );
      }

      return {
        ok: true,
        token: rawToken,  // returned once — not stored
        token_id: tokenId.toString(),
        label: args.label,
        role: args.role,
        account_ids: accountIds,
        expires_at: toISO(expiresAt),
        note: 'Save this token now — it cannot be retrieved again.',
      };
    }

    if (name === 'list_tokens') {
      const rows = await sql(`
        SELECT at.id, at.label, at.expires_at, at.last_used_at, at.created_at,
               tar.account_id, r.name AS role_name
        FROM agent_tokens at
        JOIN token_account_roles tar ON tar.token_id = at.id
        JOIN roles r ON r.id = tar.role_id
        ORDER BY at.created_at DESC, at.id, tar.account_id
      `) as Array<Record<string, unknown>>;

      // Group by token_id
      const tokens: Record<string, Record<string, unknown>> = {};
      for (const row of rows) {
        const tid = (row.id as bigint).toString();
        if (!tokens[tid]) {
          tokens[tid] = {
            id: tid,
            label: row.label,
            expires_at: toISO(row.expires_at as number | null),
            last_used_at: toISO(row.last_used_at as number | null),
            created_at: toISO(row.created_at as number),
            accounts: [],
          };
        }
        (tokens[tid].accounts as Array<{ account_id: string; role: string }>).push({
          account_id: row.account_id as string,
          role: row.role_name as string,
        });
      }
      return Object.values(tokens);
    }

    if (name === 'revoke_token') {
      if (typeof args.token_id !== 'string') throw new Error('token_id is required');
      const result = await sql(
        `DELETE FROM agent_tokens WHERE id = $1`,
        [BigInt(args.token_id)],
        { fullResults: true },
      ) as { rowCount?: number };
      if ((result.rowCount ?? 0) === 0) throw new Error('Token not found');
      return { ok: true, note: 'Token revoked. Audit log rows are preserved.' };
    }

    // ---- Jobs ----

    if (name === 'create_job') {
      if (typeof args.name !== 'string') throw new Error('name is required');
      if (typeof args.model_config !== 'object' || !args.model_config) throw new Error('model_config is required');
      if (typeof args.task_prompt !== 'string') throw new Error('task_prompt is required');
      if (!args.schedule && !args.trigger_type) throw new Error('At least one of schedule or trigger_type is required');

      const mc = args.model_config as Record<string, unknown>;
      if (typeof mc.provider !== 'string' || !mc.provider) throw new Error('model_config.provider is required');
      if (typeof mc.model !== 'string' || !mc.model) throw new Error('model_config.model is required');
      if (mc.provider !== 'cloudflare-ai') {
        if (typeof mc.api_key_ref !== 'string' || !mc.api_key_ref) throw new Error('model_config.api_key_ref is required (omit only for cloudflare-ai provider)');
        if (RESERVED_ENV_KEYS.has(mc.api_key_ref)) throw new Error('model_config.api_key_ref cannot reference internal Worker secrets or bindings');
      }

      const modelConfigStr = JSON.stringify(args.model_config);
      const triggerConfigStr = args.trigger_config ? JSON.stringify(args.trigger_config) : null;
      const cooldownSecs = typeof args.cooldown_secs === 'number' ? args.cooldown_secs : 3600;

      // Auto-create a scoped token if a role name is provided
      let tokenId: bigint | null = null;
      let jobRawToken: string | null = null;
      if (typeof args.role === 'string') {
        const roleRows = await sql(`SELECT id FROM roles WHERE name = $1`, [args.role]) as Array<{ id: bigint }>;
        if (roleRows.length === 0) throw new Error(`Role "${args.role}" not found`);
        const rawBytes = new Uint8Array(32);
        crypto.getRandomValues(rawBytes);
        jobRawToken = Array.from(rawBytes).map(b => b.toString(16).padStart(2, '0')).join('');
        const hash = await hashToken(jobRawToken);
        const tokenRows = await sql(
          `INSERT INTO agent_tokens (token_hash, label, created_at) VALUES ($1, $2, $3) RETURNING id`,
          [hash, `job:${args.name}`, now],
        ) as Array<{ id: bigint }>;
        tokenId = tokenRows[0].id;
        await sql(
          `INSERT INTO token_account_roles (token_id, account_id, role_id) VALUES ($1, $2, $3)`,
          [tokenId, accountId, roleRows[0].id],
        );
      }

      const rows = await sql(
        `INSERT INTO jobs (account_id, name, schedule, trigger_type, trigger_config, model_config, task_prompt, token_id, cooldown_secs, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [
          accountId, args.name,
          args.schedule ?? null, args.trigger_type ?? null, triggerConfigStr,
          modelConfigStr, args.task_prompt, tokenId, cooldownSecs, now,
        ],
      ) as Array<{ id: bigint }>;
      const result: Record<string, unknown> = { ok: true, job_id: rows[0].id.toString() };
      await markJobsDirty(env.BACKUP_BUCKET);
      if (jobRawToken) {
        result.token = jobRawToken;
        result.token_note = 'Save this token now — it cannot be retrieved again.';
      }
      return result;
    }

    if (name === 'list_jobs') {
      const rows = await sql(`
        SELECT j.id, j.name, j.enabled, j.schedule, j.trigger_type,
               j.last_run_at, j.cooldown_secs, j.created_at,
               at.label AS token_label
        FROM jobs j
        LEFT JOIN agent_tokens at ON at.id = j.token_id
        WHERE j.account_id = $1
        ORDER BY j.name
      `, [accountId]) as Array<Record<string, unknown>>;
      return rows.map(r => ({
        id: (r.id as bigint).toString(),
        name: r.name, enabled: !!r.enabled,
        schedule: r.schedule ?? null, trigger_type: r.trigger_type ?? null,
        last_run_at: toISO(r.last_run_at as number | null),
        cooldown_secs: r.cooldown_secs,
        created_at: toISO(r.created_at as number),
        token_label: r.token_label ?? null,
      }));
    }

    if (name === 'toggle_job') {
      if (typeof args.name !== 'string') throw new Error('name is required');
      const enabled = args.enabled !== false ? 1 : 0;
      const toggleResult = await sql(
        `UPDATE jobs SET enabled = $1 WHERE account_id = $2 AND name = $3`,
        [enabled, accountId, args.name],
        { fullResults: true },
      ) as { rowCount?: number };
      if ((toggleResult.rowCount ?? 0) === 0) throw new Error(`Job "${args.name}" not found`);
      await markJobsDirty(env.BACKUP_BUCKET);
      return { ok: true };
    }

    if (name === 'delete_job') {
      if (typeof args.name !== 'string') throw new Error('name is required');
      const deleteResult = await sql(
        `DELETE FROM jobs WHERE account_id = $1 AND name = $2`,
        [accountId, args.name],
        { fullResults: true },
      ) as { rowCount?: number };
      if ((deleteResult.rowCount ?? 0) === 0) throw new Error(`Job "${args.name}" not found`);
      await markJobsDirty(env.BACKUP_BUCKET);
      return { ok: true };
    }

    if (name === 'update_job') {
      if (typeof args.name !== 'string') throw new Error('name is required');
      const updates: string[] = [];
      const binds: unknown[] = [accountId, args.name];
      let n = 3;
      if ('task_prompt' in args) { updates.push(`task_prompt = $${n}`); binds.push(args.task_prompt); n++; }
      if ('schedule' in args) { updates.push(`schedule = $${n}`); binds.push(args.schedule ?? null); n++; }
      if ('trigger_type' in args) { updates.push(`trigger_type = $${n}`); binds.push(args.trigger_type ?? null); n++; }
      if ('trigger_config' in args) { updates.push(`trigger_config = $${n}`); binds.push(args.trigger_config ? JSON.stringify(args.trigger_config) : null); n++; }
      if ('model_config' in args) {
        const umc = args.model_config as Record<string, unknown>;
        if (typeof umc.provider !== 'string' || !umc.provider) throw new Error('model_config.provider is required');
        if (typeof umc.model !== 'string' || !umc.model) throw new Error('model_config.model is required');
        if (umc.provider !== 'cloudflare-ai') {
          if (typeof umc.api_key_ref !== 'string' || !umc.api_key_ref) throw new Error('model_config.api_key_ref is required (omit only for cloudflare-ai provider)');
          if (RESERVED_ENV_KEYS.has(umc.api_key_ref)) throw new Error('model_config.api_key_ref cannot reference internal Worker secrets or bindings');
        }
        updates.push(`model_config = $${n}`); binds.push(JSON.stringify(args.model_config)); n++;
      }
      if ('cooldown_secs' in args) { updates.push(`cooldown_secs = $${n}`); binds.push(args.cooldown_secs); n++; }
      if (updates.length === 0) throw new Error('No fields to update');
      await sql(`UPDATE jobs SET ${updates.join(', ')} WHERE account_id = $1 AND name = $2`, binds);
      await markJobsDirty(env.BACKUP_BUCKET);
      return { ok: true };
    }

    // ---- AI Chat Insights ----

    if (name === 'get_insights') {
      if (typeof args.tg_chat_id !== 'string') throw new Error('tg_chat_id is required');
      const rows = await sql(
        `SELECT tg_chat_id, generated_at, last_message_at, model, insight_type, data
         FROM chat_insights WHERE account_id = $1 AND tg_chat_id = $2`,
        [accountId, args.tg_chat_id],
      ) as Array<Record<string, unknown>>;
      if (rows.length === 0) return { insight: null };
      const r = rows[0];
      return {
        insight: {
          tg_chat_id: r.tg_chat_id,
          generated_at: Number(r.generated_at),
          last_message_at: Number(r.last_message_at),
          model: r.model,
          insight_type: r.insight_type,
          data: r.data,
        },
      };
    }

    if (name === 'generate_insight') {
      if (typeof args.tg_chat_id !== 'string') throw new Error('tg_chat_id is required');
      const chatId = args.tg_chat_id;
      const messageLimit = typeof args.message_limit === 'number' ? args.message_limit : 500;
      const localNow = Math.floor(Date.now() / 1000);

      // Delta check: compare current MAX(sent_at) against stored watermark
      const deltaRows = await sql(
        `SELECT ci.last_message_at, MAX(m.sent_at) AS current_last_msg
         FROM messages m
         LEFT JOIN chat_insights ci ON ci.tg_chat_id = m.tg_chat_id AND ci.account_id = m.account_id
         WHERE m.tg_chat_id = $1 AND m.account_id = $2
         GROUP BY ci.last_message_at`,
        [chatId, accountId],
      ) as Array<{ last_message_at: number | null; current_last_msg: number | null }>;

      if (deltaRows.length === 0) return { skipped: true, reason: 'no messages found for this chat' };

      const { last_message_at, current_last_msg } = deltaRows[0];
      if (last_message_at !== null && current_last_msg !== null && current_last_msg <= last_message_at) {
        return { skipped: true, reason: 'no new messages since last insight', last_message_at, current_last_msg };
      }

      // Fetch messages for analysis
      const msgRows = await sql(
        `SELECT text, sent_at, sender_id, sender_username, sender_first_name
         FROM messages
         WHERE tg_chat_id = $1 AND account_id = $2 AND text IS NOT NULL AND text != ''
         ORDER BY sent_at DESC
         LIMIT $3`,
        [chatId, accountId, messageLimit],
      ) as Array<Record<string, unknown>>;

      const lastMsgAt = current_last_msg ?? localNow;

      // Return the messages for the caller (observer job) to pass to the LLM.
      // The observer job calls upsert_insight with the result.
      return {
        skipped: false,
        tg_chat_id: chatId,
        message_count: msgRows.length,
        last_message_at: lastMsgAt,
        messages: msgRows.reverse().map(m => ({
          text: m.text,
          sent_at: Number(m.sent_at),
          sender: m.sender_username ? `@${m.sender_username}` : (m.sender_first_name ?? m.sender_id),
          is_self: m.sender_id === accountId,
        })),
        prompt_hint: 'Analyse this conversation and return a JSON object with fields: tone (warm/neutral/professional/tense), tone_trend (improving/stable/declining, optional), topics (array of strings), relationship_arc (string, optional), initiated_by (me/them/balanced), avg_response_time_hrs (number, optional), unresolved_threads (array of strings, optional), last_active_days_ago (number), summary (2-3 sentences), follow_up (string or null).',
      };
    }

    if (name === 'upsert_insight') {
      if (typeof args.tg_chat_id !== 'string') throw new Error('tg_chat_id is required');
      if (typeof args.model !== 'string') throw new Error('model is required');
      if (typeof args.data !== 'object' || !args.data) throw new Error('data is required');
      const upsertNow = Math.floor(Date.now() / 1000);

      // Get current MAX(sent_at) as watermark
      const wmRows = await sql(
        `SELECT MAX(sent_at) AS last_msg FROM messages WHERE tg_chat_id = $1 AND account_id = $2`,
        [args.tg_chat_id, accountId],
      ) as Array<{ last_msg: number | null }>;
      const lastMessageAt = wmRows[0]?.last_msg ?? upsertNow;

      await sql(
        `INSERT INTO chat_insights (account_id, tg_chat_id, generated_at, last_message_at, model, data)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (account_id, tg_chat_id) DO UPDATE
           SET generated_at = EXCLUDED.generated_at,
               last_message_at = EXCLUDED.last_message_at,
               model = EXCLUDED.model,
               data = EXCLUDED.data`,
        [accountId, args.tg_chat_id, upsertNow, lastMessageAt, args.model, JSON.stringify(args.data)],
      );
      return { ok: true, tg_chat_id: args.tg_chat_id, generated_at: upsertNow };
    }
  }

  throw new Error(`Unknown tool: ${name}`);
}

async function handleMcpMessage(
  msg: Record<string, unknown>,
  env: Env,
  accountId: string,
  ctx: TokenContext,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<object | null> { // null = notification — caller must not send a response
  const { jsonrpc, id, method, params } = msg as {
    jsonrpc: string;
    id: unknown;
    method: string;
    params?: Record<string, unknown>;
  };

  if (jsonrpc !== '2.0' || typeof method !== 'string') {
    return mcpError(id ?? null, -32600, 'Invalid Request');
  }

  if (method === 'initialize') {
    // Scope-aware playbook: scoped agent tokens are denied the address book
    // (contacts/address_book), stats and outbox_status (see MASTER_ONLY_TOOLS),
    // so the instructions must not steer them there — "senders" is the
    // read-scoped people lookup they can always use.
    const master = ctx.role === null;
    const peopleTool = master ? '"contacts" (full address book) or "senders"' : '"senders"';
    const instructions = `You have ${master ? 'full read/write access' : 'scoped access (your token has a role with read/write limits)'} to a Telegram archive. All timestamps are Unix epoch seconds.

TOOL SELECTION — pick the right tool first time:
- User asks about a past conversation, event, person, amount, decision → "search" (always start here)
- User wants a morning briefing or catch-up across chats → "digest" (grouped by chat, supports label filter)
- User asks "what's new" or "latest messages" → "digest(hours=1)" not "recent" (digest groups by chat, recent is a flat dump)
- User wants to browse one chat chronologically → "history" (get chat_id from "chats" first)
- User mentions a specific reply chain or wants context around one message → "thread"
- User asks about a person → ${peopleTool} to find username, then "search" with sender_username
${master ? '- User asks about archive size or date range → "stats"' : '- Note: "contacts", "stats" and "outbox_status" are reserved for the master token — a permission_denied there is expected'}

SEARCH TIPS:
- Multiple words are ANDed — use words likely to appear verbatim
- Always set from/to when the user mentions a time period (ISO 8601 or Unix epoch)
- Omit "query" to list messages by filters alone (e.g., all messages from one sender or chat)
- If 0 results: try fewer/broader terms, remove date range, check spelling

PAGINATION (search, history, thread):
- Response is { messages, page: { has_more, next_cursor, total? } }
- If page.has_more, call again with cursor: page.next_cursor — the cursor is opaque, don't parse it
- history/thread cursors advance forward in time; search cursors advance backward (older)

WRITE TOOLS (GramJS executes within 30 seconds):
- "send" — single chat or mass send with {first_name}/{last_name}/{username} placeholders
- "draft" — save without sending; returns outbox id to review or promote later
- "edit_message" / "delete_message" / "forward_message" — queue actions on already-sent messages
- Always confirm before sending or deleting unless the user explicitly said to proceed

AGENTIC WORKFLOWS:
"Find today's action items":
  1. digest(hours=24, label="work") — scan recent work chats
  2. search(query="need action deadline", from=<today>) — surface task language
  3. draft() a summary or send() a reminder if needed

"Catch up on a person":
  1. ${master ? 'contacts(search="name")' : 'senders(search="name")'} — find their username
  2. search(query="", sender_username="their_username") — all their messages
  3. digest to see recent context in shared chats

"Prepare a mass send":
  1. ${master ? 'contacts()' : 'senders()'} — get recipient list
  2. draft(text="Hi {first_name}...", recipients=[...]) — save draft
  3. Review, then POST /outbox/:id/send to promote

IMPORTANT: The archive is complete — never say data is unavailable. Try broader search terms or a wider date range before giving up.`;
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'tg-reader', version: '1.0.0' },
        instructions,
      },
    };
  }

  if (method === 'notifications/initialized') {
    // W-10: JSON-RPC 2.0 spec — servers MUST NOT send a response to notifications.
    return null;
  }

  if (method === 'tools/list') {
    // Scoped agent tokens (ctx.role !== null) never see admin-only tools.
    // Hiding them keeps the AI caller's surface clean — it won't reach for
    // `create_role` et al. only to get a permission_denied response.
    const tools = ctx.role === null
      ? MCP_TOOL_DEFINITIONS
      : MCP_TOOL_DEFINITIONS.filter(t => !MASTER_ONLY_TOOLS.has(t.name));
    return {
      jsonrpc: '2.0',
      id,
      result: { tools },
    };
  }

  if (method === 'tools/call') {
    const toolName = (params as Record<string, unknown>)?.name;
    const toolArgs = ((params as Record<string, unknown>)?.arguments ?? {}) as Record<string, unknown>;

    if (typeof toolName !== 'string') {
      return mcpError(id, -32602, 'Invalid params: name is required');
    }

    try {
      const data = await dispatchMcpTool(toolName, toolArgs, env, accountId, ctx, waitUntil);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data) }],
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Tool execution failed';
      return mcpError(id, -32603, message);
    }
  }

  return mcpError(id ?? null, -32601, 'Method not found');
}

async function handleMcp(
  request: Request,
  env: Env,
  accountId: string,
  ctx: TokenContext,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return mcpJson(mcpError(null, -32700, 'Parse error'), 400);
  }

  // Batch array
  if (Array.isArray(body)) {
    if (body.length === 0) {
      return mcpJson(mcpError(null, -32600, 'Invalid Request: empty batch'), 400);
    }
    const all = await Promise.all(
      body.map((msg) => handleMcpMessage(msg as Record<string, unknown>, env, accountId, ctx, waitUntil)),
    );
    // W-10: omit null entries (notifications) from batch response per JSON-RPC 2.0
    const responses = all.filter((r): r is object => r !== null);
    if (responses.length === 0) return new Response(null, { status: 204 });
    return mcpJson(responses);
  }

  // Single message
  if (typeof body === 'object' && body !== null) {
    const response = await handleMcpMessage(body as Record<string, unknown>, env, accountId, ctx, waitUntil);
    // W-10: notification — no response body
    if (response === null) return new Response(null, { status: 204, headers: CORS_HEADERS });
    return mcpJson(response);
  }

  return mcpJson(mcpError(null, -32600, 'Invalid Request'), 400);
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

async function route(request: Request, env: Env, accountId: string): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method;

  if (method === 'POST' && pathname === '/ingest') {
    return handleIngest(request, env, accountId);
  }

  if (method === 'GET' && pathname === '/search') {
    return handleSearch(request, env, accountId);
  }

  if (method === 'GET' && pathname === '/history') {
    return handleHistory(request, env, accountId);
  }

  if (method === 'GET' && pathname === '/stats') {
    return handleStats(request, env, accountId);
  }

  if (method === 'GET' && pathname === '/accounts') {
    const sql = getSql(env);
    const rows = await sql(
      `SELECT DISTINCT m.account_id, c.username
       FROM messages m
       LEFT JOIN contacts c ON c.account_id = m.account_id AND c.tg_user_id = m.account_id
       ORDER BY m.account_id`,
    ) as Array<{ account_id: string; username: string | null }>;
    return json({ accounts: rows });
  }

  if (method === 'GET' && pathname === '/contacts') {
    return handleGetContacts(request, env, accountId);
  }

  if (method === 'GET' && pathname === '/senders') {
    return handleGetSenders(request, env, accountId);
  }

  if (method === 'POST' && pathname === '/contacts') {
    return handlePostContacts(request, env, accountId);
  }

  if (method === 'GET' && pathname === '/chats') {
    return handleChats(request, env, accountId);
  }

  if (method === 'GET' && pathname === '/config') {
    return handleGetConfig(request, env, accountId);
  }

  if (method === 'POST' && pathname === '/config') {
    return handlePostConfig(request, env, accountId);
  }

  if (method === 'GET' && pathname === '/chats/config') {
    return handleGetChatsConfig(request, env, accountId);
  }

  if (method === 'POST' && pathname === '/chats/config') {
    return handlePostChatsConfig(request, env, accountId);
  }

  // DELETE /chats/config/:tg_chat_id
  const deleteMatch = pathname.match(/^\/chats\/config\/(.+)$/);
  if (method === 'DELETE' && deleteMatch) {
    const tgChatId = decodeURIComponent(deleteMatch[1]);
    return handleDeleteChatsConfig(tgChatId, env, accountId);
  }

  if (method === 'POST' && pathname === '/deleted') {
    return handleDeleted(request, env, accountId);
  }

  if (method === 'POST' && pathname === '/backfill/seed') {
    return handleBackfillSeed(request, env, accountId);
  }

  if (method === 'GET' && pathname === '/backfill/pending') {
    return handleBackfillPending(request, env, accountId);
  }

  if (method === 'POST' && pathname === '/backfill/progress') {
    return handleBackfillProgress(request, env, accountId);
  }


  // Combined listener poll (outbox + actions + config version)
  if (method === 'GET' && pathname === '/poll') {
    return handlePoll(request, env, accountId);
  }

  // Outbox
  if (method === 'POST' && pathname === '/outbox') {
    return handlePostOutbox(request, env, accountId);
  }
  if (method === 'GET' && pathname === '/outbox') {
    return handleGetOutbox(request, env, accountId);
  }
  if (method === 'GET' && pathname === '/outbox/due') {
    return handleGetOutboxDue(request, env, accountId);
  }
  const outboxItemMatch = pathname.match(/^\/outbox\/(\d+)$/);
  if (outboxItemMatch) {
    const outboxId = parseInt(outboxItemMatch[1], 10);
    if (method === 'PATCH') return handlePatchOutbox(outboxId, request, env, accountId);
    if (method === 'DELETE') return handleDeleteOutbox(outboxId, env, accountId);
  }
  const outboxSendMatch = pathname.match(/^\/outbox\/(\d+)\/send$/);
  if (method === 'POST' && outboxSendMatch) {
    return handleSendOutbox(parseInt(outboxSendMatch[1], 10), request, env, accountId);
  }
  const outboxAckMatch = pathname.match(/^\/outbox\/(\d+)\/ack$/);
  if (method === 'POST' && outboxAckMatch) {
    return handleAckOutbox(parseInt(outboxAckMatch[1], 10), request, env, accountId);
  }

  // Pending actions
  if (method === 'POST' && pathname === '/actions/edit') {
    return handlePostAction(request, env, accountId, 'edit');
  }
  if (method === 'POST' && pathname === '/actions/delete') {
    return handlePostAction(request, env, accountId, 'delete');
  }
  if (method === 'POST' && pathname === '/actions/forward') {
    return handlePostAction(request, env, accountId, 'forward');
  }
  if (method === 'GET' && pathname === '/actions/pending') {
    return handleGetActionsPending(request, env, accountId);
  }
  const actionAckMatch = pathname.match(/^\/actions\/(\d+)\/ack$/);
  if (method === 'POST' && actionAckMatch) {
    return handleAckAction(parseInt(actionAckMatch[1], 10), request, env, accountId);
  }

  if (method === 'GET' && pathname === '/audit-log') {
    const url = new URL(request.url);
    const limit = Math.min(parseInt(url.searchParams.get('limit') ?? '50', 10) || 50, 200);
    const offset = parseInt(url.searchParams.get('offset') ?? '0', 10) || 0;
    const sql = getSql(env);
    const rows = await sql(`
      SELECT al.id, al.action, al.target_chat_id, al.detail, al.created_at,
             at.label AS token_label
      FROM audit_log al
      LEFT JOIN agent_tokens at ON at.id = al.token_id
      WHERE al.account_id = $1
      ORDER BY al.created_at DESC
      LIMIT $2 OFFSET $3
    `, [accountId, limit, offset]) as Array<Record<string, unknown>>;
    return json(rows.map(r => ({
      id: (r.id as bigint).toString(),
      action: r.action,
      target_chat_id: r.target_chat_id ?? null,
      detail: r.detail ?? null,
      token_label: r.token_label ?? null,
      created_at: Number(r.created_at),
    })));
  }

  if (method === 'GET' && pathname === '/jobs') {
    const sql = getSql(env);
    const rows = await sql(`
      SELECT j.id, j.name, j.enabled, j.schedule, j.trigger_type,
             j.last_run_at, j.cooldown_secs, j.created_at,
             at.label AS token_label
      FROM jobs j
      LEFT JOIN agent_tokens at ON at.id = j.token_id
      WHERE j.account_id = $1
      ORDER BY j.name
    `, [accountId]) as Array<Record<string, unknown>>;
    return json(rows.map(r => ({
      id: (r.id as bigint).toString(),
      name: r.name,
      enabled: !!r.enabled,
      schedule: r.schedule ?? null,
      trigger_type: r.trigger_type ?? null,
      last_run_at: r.last_run_at ? Number(r.last_run_at) : null,
      cooldown_secs: r.cooldown_secs,
      token_label: r.token_label ?? null,
    })));
  }

  if (method === 'POST' && pathname === '/jobs') {
    let body: unknown;
    try { body = await request.json(); } catch { return json({ ok: false, error: 'Invalid JSON body' }, 400); }
    const b = body as Record<string, unknown>;
    if (typeof b.name !== 'string' || !b.name.trim()) return json({ ok: false, error: 'name is required' }, 400);
    if (typeof b.task_prompt !== 'string' || !b.task_prompt.trim()) return json({ ok: false, error: 'task_prompt is required' }, 400);
    if (typeof b.model_config !== 'object' || !b.model_config) return json({ ok: false, error: 'model_config is required' }, 400);
    const mc = b.model_config as Record<string, unknown>;
    if (typeof mc.provider !== 'string' || !mc.provider) return json({ ok: false, error: 'model_config.provider is required' }, 400);
    if (typeof mc.model !== 'string' || !mc.model) return json({ ok: false, error: 'model_config.model is required' }, 400);
    if (typeof mc.api_key_ref !== 'string' || !mc.api_key_ref) return json({ ok: false, error: 'model_config.api_key_ref is required' }, 400);
    if (RESERVED_ENV_KEYS.has(mc.api_key_ref)) return json({ ok: false, error: 'api_key_ref cannot reference internal Worker secrets or bindings' }, 400);

    const jobName = b.name.trim();
    const sql = getSql(env);
    const now = Math.floor(Date.now() / 1000);

    // Auto-create or reuse a default read-all+send role and a scoped token for this job
    let roleId: bigint;
    const existingRole = await sql(`SELECT id FROM roles WHERE name = 'job-default'`) as Array<{ id: bigint }>;
    if (existingRole.length > 0) {
      roleId = existingRole[0].id;
    } else {
      const newRole = await sql(
        `INSERT INTO roles (name, read_mode, can_send) VALUES ('job-default', 'all', 1) RETURNING id`,
      ) as Array<{ id: bigint }>;
      roleId = newRole[0].id;
    }

    const rawBytes = new Uint8Array(32);
    crypto.getRandomValues(rawBytes);
    const rawToken = Array.from(rawBytes).map(b2 => b2.toString(16).padStart(2, '0')).join('');
    const hash = await hashToken(rawToken);
    const tokenRows = await sql(
      `INSERT INTO agent_tokens (token_hash, label, created_at) VALUES ($1, $2, $3) RETURNING id`,
      [hash, `job:${jobName}`, now],
    ) as Array<{ id: bigint }>;
    const tokenId = tokenRows[0].id;
    await sql(`INSERT INTO token_account_roles (token_id, account_id, role_id) VALUES ($1, $2, $3)`, [tokenId, accountId, roleId]);

    const rows = await sql(
      `INSERT INTO jobs (account_id, name, schedule, trigger_type, model_config, task_prompt, token_id, cooldown_secs, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [accountId, jobName, b.schedule ?? null, b.trigger_type ?? null, JSON.stringify(b.model_config), b.task_prompt, tokenId, b.cooldown_secs ?? 3600, now],
    ) as Array<{ id: bigint }>;
    await markJobsDirty(env.BACKUP_BUCKET);
    return json({ ok: true, job_id: rows[0].id.toString(), token: rawToken, token_note: 'Save this token — it cannot be retrieved again.' });
  }

  // ── Tokens ────────────────────────────────────────────────────────────────

  if (method === 'GET' && pathname === '/tokens') {
    try {
      const sql = getSql(env);
      const rows = await sql(`
        SELECT at.id, at.label, at.expires_at, at.last_used_at, at.created_at,
               tar.account_id, r.name AS role_name,
               r.read_mode, r.can_send, r.can_edit, r.can_delete, r.can_forward
        FROM agent_tokens at
        JOIN token_account_roles tar ON tar.token_id = at.id
        JOIN roles r ON r.id = tar.role_id
        WHERE tar.account_id = $1
        ORDER BY at.created_at DESC, at.id, tar.account_id
      `, [accountId]) as Array<Record<string, unknown>>;
      const tokens: Record<string, Record<string, unknown>> = {};
      for (const row of rows) {
        const tid = (row.id as bigint).toString();
        if (!tokens[tid]) {
          tokens[tid] = {
            id: tid,
            label: row.label ?? null,
            expires_at: row.expires_at ? Number(row.expires_at) : null,
            last_used_at: row.last_used_at ? Number(row.last_used_at) : null,
            created_at: Number(row.created_at),
            accounts: [],
          };
        }
        (tokens[tid].accounts as Array<Record<string, unknown>>).push({
          account_id: row.account_id,
          role: row.role_name,
          read_mode: row.read_mode,
          can_send: !!row.can_send,
          can_edit: !!row.can_edit,
          can_delete: !!row.can_delete,
          can_forward: !!row.can_forward,
        });
      }
      return json(Object.values(tokens));
    } catch (err) {
      console.error('[GET /tokens] DB error', err);
      return json({ ok: false, error: 'DB error' }, 500);
    }
  }

  const tokenDeleteMatch = pathname.match(/^\/tokens\/(\d+)$/);
  if (method === 'DELETE' && tokenDeleteMatch) {
    try {
      const tokenId = tokenDeleteMatch[1];
      const sql = getSql(env);
      // Verify ownership before deleting
      const owned = await sql(
        `SELECT 1 FROM token_account_roles WHERE token_id = $1 AND account_id = $2`,
        [BigInt(tokenId), accountId],
      ) as unknown[];
      if (owned.length === 0) return json({ ok: false, error: 'Token not found' }, 404);
      await sql(`DELETE FROM agent_tokens WHERE id = $1`, [BigInt(tokenId)]);
      return json({ ok: true });
    } catch (err) {
      console.error('[DELETE /tokens] DB error', err);
      return json({ ok: false, error: 'DB error' }, 500);
    }
  }

  if (method === 'GET' && pathname === '/roles') {
    try {
      const sql = getSql(env);
      const rows = await sql(`
        SELECT id, name, read_mode, can_send, can_edit, can_delete, can_forward,
               read_labels, read_chat_ids, write_labels, write_chat_ids, write_chat_types
        FROM roles ORDER BY name
      `) as Array<Record<string, unknown>>;
      return json(rows.map(r => ({
        id: (r.id as bigint).toString(),
        name: r.name,
        read_mode: r.read_mode,
        can_send: !!r.can_send,
        can_edit: !!r.can_edit,
        can_delete: !!r.can_delete,
        can_forward: !!r.can_forward,
        read_labels: r.read_labels ?? null,
        read_chat_ids: r.read_chat_ids ?? null,
        write_labels: r.write_labels ?? null,
        write_chat_ids: r.write_chat_ids ?? null,
        write_chat_types: r.write_chat_types ?? null,
      })));
    } catch (err) {
      console.error('[GET /roles] DB error', err);
      return json({ ok: false, error: 'DB error' }, 500);
    }
  }

  if (method === 'POST' && pathname === '/tokens') {
    let body: unknown;
    try { body = await request.json(); } catch { return json({ ok: false, error: 'Invalid JSON body' }, 400); }
    const b = body as Record<string, unknown>;
    if (typeof b.role_name !== 'string' || !b.role_name.trim()) return json({ ok: false, error: 'role_name is required' }, 400);
    try {
      const sql = getSql(env);
      const now = Math.floor(Date.now() / 1000);
      const roleRows = await sql(`SELECT id FROM roles WHERE name = $1`, [b.role_name]) as Array<{ id: bigint }>;
      if (roleRows.length === 0) return json({ ok: false, error: `Role "${b.role_name}" not found` }, 404);
      const roleId = roleRows[0].id;
      const tokenLabel = typeof b.label === 'string' && b.label.trim() ? b.label.trim() : null;
      const expiresAt = typeof b.expires_at === 'number' ? b.expires_at : null;
      const rawBytes = new Uint8Array(32);
      crypto.getRandomValues(rawBytes);
      const rawToken = Array.from(rawBytes).map(bv => bv.toString(16).padStart(2, '0')).join('');
      const hash = await hashToken(rawToken);
      const tokenRows = await sql(
        `INSERT INTO agent_tokens (token_hash, label, expires_at, created_at) VALUES ($1, $2, $3, $4) RETURNING id`,
        [hash, tokenLabel, expiresAt, now],
      ) as Array<{ id: bigint }>;
      const tokenId = tokenRows[0].id;
      await sql(`INSERT INTO token_account_roles (token_id, account_id, role_id) VALUES ($1, $2, $3)`, [tokenId, accountId, roleId]);
      return json({ ok: true, token: rawToken, token_id: tokenId.toString(), label: tokenLabel, role: b.role_name, note: 'Save this token now — it cannot be retrieved again.' });
    } catch (err) {
      console.error('[POST /tokens] DB error', err);
      return json({ ok: false, error: 'DB error' }, 500);
    }
  }

  // ── Jobs ──────────────────────────────────────────────────────────────────

  const jobToggleMatch = pathname.match(/^\/jobs\/(.+)\/toggle$/);
  if (method === 'POST' && jobToggleMatch) {
    const jobName = decodeURIComponent(jobToggleMatch[1]);
    let body: unknown;
    try { body = await request.json(); } catch { return json({ ok: false, error: 'Invalid JSON body' }, 400); }
    const enabled = (body as Record<string, unknown>).enabled !== false ? 1 : 0;
    const sql = getSql(env);
    const result = await sql(
      `UPDATE jobs SET enabled = $1 WHERE account_id = $2 AND name = $3`,
      [enabled, accountId, jobName],
      { fullResults: true },
    ) as { rowCount?: number };
    if ((result.rowCount ?? 0) === 0) return json({ ok: false, error: `Job "${jobName}" not found` }, 404);
    await markJobsDirty(env.BACKUP_BUCKET);
    return json({ ok: true, enabled: !!enabled });
  }

  // ── AI Chat Insights ──────────────────────────────────────────────────────

  const insightMatch = pathname.match(/^\/insights\/(.+)$/);
  if (method === 'GET' && insightMatch) {
    try {
      const chatId = decodeURIComponent(insightMatch[1]);
      const sql = getSql(env);
      const rows = await sql(
        `SELECT tg_chat_id, generated_at, last_message_at, model, insight_type, data
         FROM chat_insights WHERE account_id = $1 AND tg_chat_id = $2`,
        [accountId, chatId],
      ) as Array<Record<string, unknown>>;
      if (rows.length === 0) return json({ insight: null });
      const r = rows[0];
      return json({
        insight: {
          tg_chat_id: r.tg_chat_id,
          generated_at: Number(r.generated_at),
          last_message_at: Number(r.last_message_at),
          model: r.model,
          insight_type: r.insight_type,
          data: r.data,
        },
      });
    } catch (err) {
      console.error('[GET /insights] DB error', err);
      return json({ ok: false, error: 'DB error' }, 500);
    }
  }

  return json({ ok: false, error: 'Not Found' }, 404);
}

// ---------------------------------------------------------------------------
// Fetch handler
// ---------------------------------------------------------------------------

// W-2: account ID must be a non-empty alphanumeric slug (letters, digits, hyphens, underscores).
function isValidAccountId(id: string): boolean {
  return /^[\w-]{1,64}$/.test(id);
}

async function fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  // OPTIONS preflight must bypass auth — claude.ai makes cross-origin requests
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const waitUntil = ctx ? (p: Promise<unknown>) => ctx.waitUntil(p) : undefined;
  const url = new URL(request.url);

  // W3 (#110): POST /admin/migrate runs BEFORE every other check — a schema
  // migration may be a prerequisite for the very tables auth reads. Gated by
  // its own ADMIN_MIGRATE_TOKEN secret (unset = endpoint disabled).
  if (request.method === 'POST' && url.pathname === '/admin/migrate') {
    const token = request.headers.get('x-admin-token');
    if (!env.ADMIN_MIGRATE_TOKEN || !token || !(await timingSafeTokenEqual(token, env.ADMIN_MIGRATE_TOKEN))) {
      return json({ ok: false, error: 'Unauthorized' }, 401);
    }
    try {
      const sql = getSql(env);
      const log = await applyMigrations((text: string, params?: unknown[]) => sql(text, (params ?? []) as never[]));
      console.log('[admin/migrate]', log.join(' | '));
      return json({ ok: true, log });
    } catch (err) {
      console.error('[admin/migrate] failed:', err);
      return json({ ok: false, error: 'migration failed', detail: err instanceof Error ? err.message : String(err) }, 500);
    }
  }

  // W4 (#113): POST /admin/backup triggers runBackup with rethrow, so the
  // real failure surfaces as JSON instead of the swallowed catch that made
  // the empty bucket invisible. Same admin token as /admin/migrate.
  if (request.method === 'POST' && url.pathname === '/admin/backup') {
    const token = request.headers.get('x-admin-token');
    if (!env.ADMIN_MIGRATE_TOKEN || !token || !(await timingSafeTokenEqual(token, env.ADMIN_MIGRATE_TOKEN))) {
      return json({ ok: false, error: 'Unauthorized' }, 401);
    }
    try {
      await runBackup(env, true);
      return json({ ok: true });
    } catch (err) {
      return json({ ok: false, error: 'backup failed', detail: err instanceof Error ? `${err.name}: ${err.message}` : String(err) }, 500);
    }
  }

  // For /mcp: the claude.ai connector dialog only supports a URL — no custom headers.
  // Fall back to ?token= and ?account_id= query params so connector URLs keep working.
  const isMcp = url.pathname === '/mcp';
  const tokenOverride = isMcp ? url.searchParams.get('token') : null;
  const accountIdOverride = isMcp ? url.searchParams.get('account_id') : null;

  // W-2: account ID from header; query-string fallback for /mcp connector URLs only
  let accountId = request.headers.get('X-Account-ID') ?? accountIdOverride ?? 'primary';
  if (!isValidAccountId(accountId)) {
    return json({ ok: false, error: 'Invalid X-Account-ID' }, 400);
  }

  // Non-MCP endpoints: verify INGEST_TOKEN BEFORE any Neon lookup so
  // unauthenticated requests with non-numeric X-Account-ID can never wake Neon.
  if (!isMcp) {
    const authError = await authenticate(request, env);
    if (authError) return authError;
  }

  // If account_id is non-numeric (e.g. "d4d0ch"), resolve to numeric_id via contacts self-entry
  if (!/^\d+$/.test(accountId) && accountId !== 'primary') {
    const sql = getSql(env);
    try {
      const rows = await sql(
        `SELECT account_id FROM contacts WHERE username = $1 AND account_id = tg_user_id LIMIT 1`,
        [accountId.toLowerCase()],
      ) as Array<{ account_id: string }>;
      if (rows.length > 0 && isValidAccountId(rows[0].account_id)) {
        accountId = rows[0].account_id;
      }
    } catch {
      // Non-fatal — proceed with original value
    }
  }

  if (isMcp) {
    // MCP endpoint: supports MASTER_TOKEN (full access) and scoped agent tokens (RBAC)
    const authResult = await authenticateMcp(request, env, tokenOverride, accountId, waitUntil);
    if ('error' in authResult) {
      // W-15: add CORS headers to auth errors on /mcp so browser callers see a readable 401
      const errRes = authResult.error;
      return new Response(errRes.body, {
        status: errRes.status,
        headers: { ...Object.fromEntries(errRes.headers.entries()), ...CORS_HEADERS },
      });
    }
    return handleMcp(request, env, accountId, authResult.ctx, waitUntil);
  }

  return route(request, env, accountId);
}

// ---------------------------------------------------------------------------
// Scheduled handler (cron backup)
// ---------------------------------------------------------------------------

// Kept at 2000 so a batch of 4 KB messages stays well under Workers' 128 MB
// isolate memory limit alongside the 10 MiB multipart buffer and gzip stream.
export const BACKUP_BATCH_SIZE = 2000;
export const BACKUP_PART_SIZE = 10 * 1024 * 1024; // 10 MiB uniform R2 multipart part size

export async function* streamMessages(
  sql: NeonQueryFunction<false, false>,
  batchSize = BACKUP_BATCH_SIZE,
): AsyncGenerator<string> {
  // W-12: use keyset pagination (WHERE id > lastId) instead of OFFSET.
  let lastId = 0;
  while (true) {
    const rows = await sql(
      `SELECT id, account_id, tg_message_id, tg_chat_id, chat_name, chat_type,
              sender_id, sender_username, sender_first_name, sender_last_name,
              message_type, text, media_type, media_file_id,
              reply_to_message_id, forwarded_from_id, forwarded_from_name,
              sent_at, edit_date, original_text, is_deleted, deleted_at, indexed_at
       FROM messages WHERE id > $1 ORDER BY id LIMIT $2`,
      [lastId, batchSize],
    );
    if (rows.length === 0) break;
    for (const row of rows) {
      yield JSON.stringify(row) + '\n';
    }
    lastId = (rows[rows.length - 1] as { id: number }).id;
    if (rows.length < batchSize) break;
  }
}

// Stream NDJSON lines through CompressionStream('gzip') into uniform-size R2
// multipart parts. Pull-driven so backpressure is respected without deadlocks
// or unbounded memory growth, and skips uploading when the source has 0 rows.
export async function uploadGzipMultipartBackup(
  bucket: R2Bucket,
  key: string,
  lines: AsyncIterable<string>,
  partSize = BACKUP_PART_SIZE,
): Promise<{ rowCount: number; parts: number; compressedBytes: number }> {
  const iterator = lines[Symbol.asyncIterator]();
  const first = await iterator.next();
  if (first.done) {
    return { rowCount: 0, parts: 0, compressedBytes: 0 };
  }

  const encoder = new TextEncoder();
  const buffer = new Uint8Array(partSize);
  let bufferedBytes = 0;
  let compressedBytes = 0;
  let rowCount = 0;
  const state: { upload: R2MultipartUpload | null } = { upload: null };
  const parts: R2UploadedPart[] = [];
  let partNumber = 1;

  const flushPart = async (): Promise<void> => {
    if (bufferedBytes === 0) return;
    if (!state.upload) {
      state.upload = await bucket.createMultipartUpload(key, {
        httpMetadata: { contentType: 'application/gzip' },
      });
    }
    const part = await state.upload.uploadPart(partNumber, buffer.subarray(0, bufferedBytes));
    parts.push({ partNumber, etag: part.etag });
    partNumber++;
    bufferedBytes = 0;
  };

  const appendBytes = async (bytes: Uint8Array): Promise<void> => {
    compressedBytes += bytes.byteLength;
    let offset = 0;
    while (offset < bytes.byteLength) {
      const take = Math.min(partSize - bufferedBytes, bytes.byteLength - offset);
      buffer.set(bytes.subarray(offset, offset + take), bufferedBytes);
      bufferedBytes += take;
      offset += take;
      if (bufferedBytes === partSize) await flushPart();
    }
  };

  // Coalesce small strings before encoding so CompressionStream receives
  // ~256 KiB chunks instead of thousands of tiny single-line writes.
  const CHUNK_TARGET_CHARS = 256 * 1024;
  let pendingFirst: string | null = first.value;

  const source = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let chunk = '';
      if (pendingFirst !== null) {
        chunk += pendingFirst;
        rowCount++;
        pendingFirst = null;
      }
      while (chunk.length < CHUNK_TARGET_CHARS) {
        const next = await iterator.next();
        if (next.done) break;
        chunk += next.value;
        rowCount++;
      }
      if (chunk.length > 0) {
        controller.enqueue(encoder.encode(chunk));
      } else {
        controller.close();
      }
    },
    async cancel() {
      await iterator.return?.();
    },
  });

  const compressed = source.pipeThrough(new CompressionStream('gzip'));
  const reader = compressed.getReader();

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        await appendBytes(value);
      }
    }
    await flushPart(); // trailing short part

    if (state.upload) {
      await state.upload.complete(parts);
      state.upload = null;
    }
    return { rowCount, parts: parts.length, compressedBytes };
  } catch (err) {
    await reader.cancel(err).catch(() => {});
    await iterator.return?.().catch(() => {});
    if (state.upload) await state.upload.abort().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }
}

export async function runBackup(env: Env, rethrow = false): Promise<{ ok: boolean; error: string }> {
  const date = new Date().toISOString().slice(0, 10);
  const key = `backup-${date}.ndjson.gz`;
  const sql = getSql(env);

  try {
    // W4 (#113): R2 put() rejects unknown-length ReadableStreams, and R2
    // multipart requires all non-trailing parts to be the exact same size
    // (10 MiB). Stream NDJSON through gzip into fixed 10 MiB parts.
    const { rowCount, parts, compressedBytes } = await uploadGzipMultipartBackup(
      env.BACKUP_BUCKET,
      key,
      streamMessages(sql, BACKUP_BATCH_SIZE),
      BACKUP_PART_SIZE,
    );

    if (rowCount === 0) {
      console.log(`[backup] no rows to back up — key=${key} skipped`);
    } else {
      console.log(`[backup] uploaded key=${key} rows=${rowCount} parts=${parts} bytes=${compressedBytes}`);
    }

    // 30-day R2 backup object expiry is enforced by the tg-reader-backup
    // bucket lifecycle rule ("Expire daily backups after 30 days", prefix "backup-"),
    // which matches both legacy .ndjson and .ndjson.gz keys.
    // Prune old audit_log rows per configured retention policy.
    const now = Math.floor(Date.now() / 1000);
    const retentionRows = await sql(
      `SELECT value FROM global_config WHERE account_id = 'global' AND key = 'audit_log_retention_days'`,
    ) as Array<{ value: string }>;
    const days = parseInt(retentionRows[0]?.value ?? '90', 10);
    if (days > 0) {
      await sql(`DELETE FROM audit_log WHERE created_at < $1`, [now - days * 86400]);
      console.log(`[backup] pruned audit_log older than ${days} days`);
    }
  } catch (err) {
    console.error('[backup] failed', err);
    if (rethrow) throw err;
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  return { ok: true, error: '' };
}

async function runStorageCheck(env: Env): Promise<void> {
  const sql = getSql(env);
  try {
    const rows = await sql(
      `SELECT COUNT(*) AS total_messages, SUM(LENGTH(COALESCE(text, ''))) AS text_bytes FROM messages`,
    ) as Array<{ total_messages: string; text_bytes: string }>;

    const row = rows[0];
    if (!row) return;

    const totalMessages = parseInt(row.total_messages, 10);
    const textBytes = parseInt(row.text_bytes ?? '0', 10);

    // Conservative estimate: 1 KB per row overhead
    const estimatedBytes = totalMessages * 1024;
    const estimatedGB = (estimatedBytes / 1_073_741_824).toFixed(2);
    const textGB = (textBytes / 1_073_741_824).toFixed(2);

    const level = estimatedBytes > 50 * 1_073_741_824 ? 'WARNING' : 'INFO';
    console.log(
      `[storage-check] ${level} total_messages=${totalMessages} text_gb=${textGB} estimated_gb=${estimatedGB}`,
    );
    if (level === 'WARNING') {
      console.warn('[storage-check] large dataset — consider archiving old messages');
    }
  } catch (err) {
    console.error('[storage-check] failed', err);
  }
}

// ---------------------------------------------------------------------------
// Observer jobs — AI agent cron runner (BYOM)
// ---------------------------------------------------------------------------

interface JobRow {
  id: bigint;
  account_id: string;
  name: string;
  schedule: string | null;
  trigger_type: string | null;
  trigger_config: string | null;
  model_config: string;
  task_prompt: string;
  token_id: bigint | null;
  last_run_at: number | null;
  cooldown_secs: number;
  role: RoleRow | null;
}

// Internal agent message format — provider-agnostic.
// Converted to the provider wire format inside callModel.
interface AgentMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_call_id?: string;   // tool result messages: the corresponding call ID
  tool_calls?: Array<{ id: string; name: string; args: Record<string, unknown> }>; // assistant turns
}

interface ModelResponse {
  stop_reason: 'end_turn' | 'tool_use';
  content: string;
  tool_calls: Array<{ id: string; name: string; args: Record<string, unknown> }>;
}

async function getDueJobs(env: Env, now: number): Promise<JobRow[]> {
  const sql = getSql(env);
  const rows = await sql(`
    SELECT j.id, j.account_id, j.name, j.schedule, j.trigger_type, j.trigger_config,
           j.model_config, j.task_prompt, j.token_id, j.last_run_at, j.cooldown_secs,
           r.id              AS role_id,
           r.name            AS role_name,
           r.read_mode,
           r.read_labels,    r.read_chat_ids,
           r.can_send,       r.can_edit,  r.can_delete,  r.can_forward,
           r.write_chat_types, r.write_labels, r.write_chat_ids
    FROM jobs j
    LEFT JOIN token_account_roles tar
           ON tar.token_id = j.token_id AND tar.account_id = j.account_id
    LEFT JOIN roles r ON r.id = tar.role_id
    WHERE j.enabled = 1
      AND j.token_id IS NOT NULL
      AND (j.last_run_at IS NULL OR j.last_run_at < $1 - j.cooldown_secs)
  `, [now]) as Array<Record<string, unknown>>;

  return rows.map(row => ({
    id: row.id as bigint,
    account_id: row.account_id as string,
    name: row.name as string,
    schedule: (row.schedule as string | null) ?? null,
    trigger_type: (row.trigger_type as string | null) ?? null,
    trigger_config: (row.trigger_config as string | null) ?? null,
    model_config: row.model_config as string,
    task_prompt: row.task_prompt as string,
    token_id: row.token_id as bigint | null,
    last_run_at: (row.last_run_at as number | null) ?? null,
    cooldown_secs: row.cooldown_secs as number,
    role: row.role_id ? {
      id: row.role_id as bigint,
      name: row.role_name as string,
      read_mode: row.read_mode as RoleRow['read_mode'],
      read_labels: parseJsonColumn(row.read_labels),
      read_chat_ids: parseJsonColumn(row.read_chat_ids),
      can_send: row.can_send as number,
      can_edit: row.can_edit as number,
      can_delete: row.can_delete as number,
      can_forward: row.can_forward as number,
      write_chat_types: parseJsonColumn(row.write_chat_types),
      write_labels: parseJsonColumn(row.write_labels),
      write_chat_ids: parseJsonColumn(row.write_chat_ids),
    } : null,
  }));
}

async function buildContext(job: JobRow, env: Env): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  let prompt = job.task_prompt
    .replace(/\{account_id\}/g, job.account_id)
    .replace(/\{timestamp\}/g, new Date(now * 1000).toISOString());

  if (!job.trigger_type) {
    // Schedule-only job: clear the message-context variables and return
    return prompt
      .replace(/\{chat_name\}/g, '')
      .replace(/\{chat_id\}/g, '')
      .replace(/\{sender\}/g, '')
      .replace(/\{snippet\}/g, '');
  }

  // Trigger-based: find the most recent triggering message
  let triggerConfig: Record<string, unknown> = {};
  try {
    if (job.trigger_config) triggerConfig = JSON.parse(job.trigger_config) as Record<string, unknown>;
  } catch { /* use empty config */ }

  const sql = getSql(env);
  const since = job.last_run_at ?? now - 3600;
  const binds: unknown[] = [job.account_id, since];
  let n = 3;
  let extraWhere = '';

  if (typeof triggerConfig.chat_id === 'string') {
    extraWhere += ` AND m.tg_chat_id = $${n}`;
    binds.push(triggerConfig.chat_id);
    n++;
  }
  if (typeof triggerConfig.label === 'string') {
    extraWhere += ` AND EXISTS (
      SELECT 1 FROM chat_config cc
      WHERE cc.account_id = m.account_id AND cc.tg_chat_id = m.tg_chat_id AND cc.label = $${n}
    )`;
    binds.push(triggerConfig.label);
    n++;
  }
  if (job.trigger_type === 'keyword' && Array.isArray(triggerConfig.keywords)) {
    const kws = (triggerConfig.keywords as unknown[])
      .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
      .map(k => k.trim())
      .join(' & ');
    if (kws) {
      extraWhere += ` AND m.search_vector @@ to_tsquery('simple', $${n})`;
      binds.push(kws);
      n++;
    }
  }

  // Gate the trigger query by the job's read scope — the prompt must not receive
  // content from chats outside the token's allowed scope.
  const { clause: scopeClause, binds: scopeBinds } = buildReadScopeClause(job.role, 'm', n, 1);
  const scopeWhere = scopeClause ? ` ${scopeClause}` : '';
  const allBinds = [...binds, ...scopeBinds];

  let trigMsg: Record<string, unknown> | null = null;
  try {
    const rows = await sql(
      `SELECT m.tg_chat_id, m.chat_name, m.sender_username, m.sender_first_name, m.text, m.sent_at
       FROM messages m
       WHERE m.account_id = $1 AND m.sent_at > $2${extraWhere}${scopeWhere}
       ORDER BY m.sent_at DESC LIMIT 1`,
      allBinds,
    ) as Array<Record<string, unknown>>;
    trigMsg = rows[0] ?? null;
  } catch { /* proceed without trigger context */ }

  return prompt
    .replace(/\{chat_name\}/g, (trigMsg?.chat_name as string | undefined) ?? '')
    .replace(/\{chat_id\}/g, (trigMsg?.tg_chat_id as string | undefined) ?? '')
    .replace(/\{sender\}/g,
      (trigMsg?.sender_username as string | undefined) ??
      (trigMsg?.sender_first_name as string | undefined) ?? '')
    .replace(/\{snippet\}/g, typeof trigMsg?.text === 'string'
      ? `<message_snippet>${trigMsg.text.slice(0, 300)}</message_snippet>`
      : '');
}

async function markJobRun(jobId: bigint, now: number, env: Env): Promise<void> {
  await getSql(env)(`UPDATE jobs SET last_run_at = $1 WHERE id = $2`, [now, jobId]);
}

// Wrapper for outbound HTTP requests from callModel — Cloudflare Workers supports
// string URLs in fetch() at runtime but the type declaration requires RequestInfo.
// Using (globalThis.fetch as ...) sidesteps the union resolution issue cleanly.
const httpFetch: (url: string, init: RequestInit) => Promise<Response> =
  globalThis.fetch.bind(globalThis) as unknown as (url: string, init: RequestInit) => Promise<Response>;

// Convert internal AgentMessage array → Anthropic API messages.
// Anthropic requires strict user/assistant alternation; tool results are
// grouped into a user message with tool_result content blocks.
function toAnthropicMessages(messages: AgentMessage[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];
    if (msg.role === 'user') {
      out.push({ role: 'user', content: msg.content ?? '' });
      i++;
    } else if (msg.role === 'assistant') {
      const content: Array<Record<string, unknown>> = [];
      if (msg.content) content.push({ type: 'text', text: msg.content });
      for (const tc of msg.tool_calls ?? []) {
        content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.args });
      }
      out.push({ role: 'assistant', content: content.length > 0 ? content : '' });
      i++;
      // Collect consecutive tool result messages → one user message
      const toolResults: Array<Record<string, unknown>> = [];
      while (i < messages.length && messages[i].role === 'tool') {
        const tm = messages[i];
        toolResults.push({
          type: 'tool_result',
          tool_use_id: tm.tool_call_id ?? '',
          content: tm.content ?? '',
        });
        i++;
      }
      if (toolResults.length > 0) {
        out.push({ role: 'user', content: toolResults });
      }
    } else {
      // Lone tool message without preceding assistant — skip (shouldn't happen)
      i++;
    }
  }
  return out;
}

// Convert internal AgentMessage array → OpenAI chat completions messages.
function toOpenAIMessages(messages: AgentMessage[]): Array<Record<string, unknown>> {
  return messages.map(msg => {
    if (msg.role === 'tool') {
      return { role: 'tool', tool_call_id: msg.tool_call_id ?? '', content: msg.content ?? '' };
    }
    if (msg.role === 'assistant' && msg.tool_calls?.length) {
      return {
        role: 'assistant',
        content: msg.content ?? null,
        tool_calls: msg.tool_calls.map(tc => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.args) },
        })),
      };
    }
    return { role: msg.role, content: msg.content ?? '' };
  });
}

async function callModel(
  modelConfig: Record<string, unknown>,
  messages: AgentMessage[],
  tools: Array<{ name: string; description: string; inputSchema: unknown }>,
  env: Env,
): Promise<ModelResponse> {
  const provider = typeof modelConfig.provider === 'string' ? modelConfig.provider : 'openai';
  const model = typeof modelConfig.model === 'string' ? modelConfig.model : 'gpt-4o';

  // Cloudflare Workers AI — uses env.AI binding, no API key needed
  if (provider === 'cloudflare-ai') {
    const cfTools = tools.map(t => ({
      type: 'function' as const,
      function: { name: t.name, description: t.description, parameters: t.inputSchema },
    }));
    const res = await env.AI.run(
      model as Parameters<typeof env.AI.run>[0],
      { messages: toOpenAIMessages(messages), tools: cfTools } as AiTextGenerationInput,
    ) as { response?: string | null; tool_calls?: Array<{ name: string; arguments: string | Record<string, unknown> }> };

    const toolCalls = (res.tool_calls ?? []).map((tc, i) => {
      let args: Record<string, unknown> = {};
      if (typeof tc.arguments === 'string') {
        try { args = JSON.parse(tc.arguments) as Record<string, unknown>; } catch { console.warn(`[jobs] cloudflare-ai: failed to parse tool arguments for "${tc.name}":`, tc.arguments); }
      } else if (tc.arguments && typeof tc.arguments === 'object') {
        args = tc.arguments as Record<string, unknown>;
      }
      return { id: `cf-${i}`, name: tc.name, args };
    });
    return {
      stop_reason: toolCalls.length > 0 ? 'tool_use' : 'end_turn',
      content: res.response ?? '',
      tool_calls: toolCalls,
    };
  }

  const apiKeyRef = typeof modelConfig.api_key_ref === 'string' ? modelConfig.api_key_ref : null;
  if (apiKeyRef && RESERVED_ENV_KEYS.has(apiKeyRef)) {
    throw new Error(`api_key_ref "${apiKeyRef}" cannot reference internal Worker secrets or bindings`);
  }
  const rawApiKey = apiKeyRef && Object.hasOwn(env, apiKeyRef)
    ? (env as unknown as Record<string, unknown>)[apiKeyRef]
    : undefined;
  const apiKey = typeof rawApiKey === 'string' ? rawApiKey : '';
  if (!apiKey) throw new Error(`api_key_ref "${apiKeyRef ?? '(none)'}" is not set in Worker environment`);

  if (provider === 'anthropic') {
    const endpoint = typeof modelConfig.endpoint === 'string'
      ? modelConfig.endpoint
      : 'https://api.anthropic.com/v1/messages';

    const res = await httpFetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 4096,
        messages: toAnthropicMessages(messages),
        tools: tools.map(t => ({ name: t.name, description: t.description, input_schema: t.inputSchema })),
      }),
    });
    if (!res.ok) throw new Error(`Anthropic API error: ${res.status} ${await res.text()}`);

    const body = await res.json() as Record<string, unknown>;
    const stopReason = (body.stop_reason as string) ?? 'end_turn';
    const contentArr = (body.content as Array<Record<string, unknown>>) ?? [];
    const textBlock = contentArr.find(c => c.type === 'text');
    const toolBlocks = contentArr.filter(c => c.type === 'tool_use');
    return {
      stop_reason: stopReason === 'tool_use' ? 'tool_use' : 'end_turn',
      content: typeof textBlock?.text === 'string' ? textBlock.text : '',
      tool_calls: toolBlocks.map(b => ({
        id: b.id as string,
        name: b.name as string,
        args: (b.input ?? {}) as Record<string, unknown>,
      })),
    };
  }

  // OpenAI-compatible format (default)
  const endpoint = typeof modelConfig.endpoint === 'string'
    ? modelConfig.endpoint
    : 'https://api.openai.com/v1/chat/completions';

  const res = await httpFetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: toOpenAIMessages(messages),
      tools: tools.map(t => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.inputSchema },
      })),
      tool_choice: 'auto',
    }),
  });
  if (!res.ok) throw new Error(`Model API error: ${res.status} ${await res.text()}`);

  const body = await res.json() as Record<string, unknown>;
  const choice = ((body.choices as Array<Record<string, unknown>>) ?? [])[0];
  const finishReason = (choice?.finish_reason as string) ?? 'stop';
  const assistantMsg = (choice?.message as Record<string, unknown>) ?? {};
  const rawToolCalls = (assistantMsg.tool_calls as Array<Record<string, unknown>>) ?? [];

  return {
    stop_reason: finishReason === 'tool_calls' ? 'tool_use' : 'end_turn',
    content: typeof assistantMsg.content === 'string' ? assistantMsg.content : '',
    tool_calls: rawToolCalls.map(tc => {
      const fn = (tc.function as Record<string, unknown>) ?? {};
      let args: Record<string, unknown> = {};
      try { args = JSON.parse((fn.arguments as string) ?? '{}') as Record<string, unknown>; } catch { /* empty */ }
      return { id: tc.id as string, name: fn.name as string, args };
    }),
  };
}

const JOB_DEADLINE_MS = 60_000; // 60s wall-clock max per job loop

// MASTER_TOKEN-only tools — never exposed to scoped agent tokens or job agents.
// Management tools plus the read tools that cannot be scoped per chat:
// address_book/contacts (every contact incl. phone numbers), stats
// (account-wide aggregates), outbox_status (full draft text by sequential id).
export const MASTER_ONLY_TOOLS = new Set([
  'create_role', 'list_roles', 'update_role', 'delete_role',
  'create_token', 'list_tokens', 'revoke_token',
  'create_job', 'list_jobs', 'toggle_job', 'delete_job', 'update_job',
  'address_book', 'contacts', 'stats', 'outbox_status',
  'get_insights', 'generate_insight', 'upsert_insight',
]);
const JOB_TOOL_DEFINITIONS = MCP_TOOL_DEFINITIONS.filter(t => !MASTER_ONLY_TOOLS.has(t.name));

async function runAgentLoop(
  job: JobRow,
  context: string,
  env: Env,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<void> {
  const ctx: TokenContext = { token_id: job.token_id, role: job.role };
  const messages: AgentMessage[] = [{ role: 'user', content: context }];
  let modelConfig: Record<string, unknown> = {};
  try { modelConfig = JSON.parse(job.model_config) as Record<string, unknown>; } catch { /* use defaults */ }

  const deadline = Date.now() + JOB_DEADLINE_MS;
  const MAX_ITERATIONS = 20;
  for (let iter = 0; iter < MAX_ITERATIONS; iter++) {
    if (Date.now() > deadline) {
      console.warn(`[jobs] job "${job.name}" hit ${JOB_DEADLINE_MS / 1000}s deadline at iteration ${iter} — stopping`);
      break;
    }
    let response: ModelResponse;
    try {
      response = await callModel(
        modelConfig,
        messages,
        JOB_TOOL_DEFINITIONS as Array<{ name: string; description: string; inputSchema: unknown }>,
        env,
      );
    } catch (err) {
      console.error(`[jobs] model call failed for job "${job.name}":`, err);
      return;
    }

    messages.push({
      role: 'assistant',
      content: response.content || null,
      tool_calls: response.tool_calls.length > 0 ? response.tool_calls : undefined,
    });

    // Drive the loop from actual tool calls, not stop_reason — more robust across
    // providers and handles edge cases like Anthropic returning max_tokens with
    // complete tool_use blocks already in the content array.
    if (response.tool_calls.length === 0) break;

    for (const tc of response.tool_calls) {
      let result: unknown;
      try {
        result = await dispatchMcpTool(tc.name, tc.args, env, job.account_id, ctx, waitUntil);
      } catch (err) {
        result = { error: err instanceof Error ? err.message : 'Tool execution failed' };
      }
      messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result) });
    }
  }
}

export async function runJobs(env: Env, waitUntil?: (p: Promise<unknown>) => void): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const jobsRead = await readJobsState(env.BACKUP_BUCKET);
  if (jobsRead !== null && !shouldCheckJobs(jobsRead.data, now)) {
    return;
  }

  let dueJobs: JobRow[];
  try {
    dueJobs = await getDueJobs(env, now);
  } catch (err) {
    console.error('[jobs] failed to fetch due jobs:', err);
    return;
  }

  for (const job of dueJobs) {
    try {
      const context = await buildContext(job, env);
      await runAgentLoop(job, context, env, waitUntil);
    } catch (err) {
      console.error(`[jobs] job "${job.name}" failed:`, err);
      // Continue — one failure must not block others
    } finally {
      // Always advance last_run_at to enforce cooldown, even on failure.
      // Prevents a broken job from hammering the model API every 15 minutes.
      await markJobRun(job.id, now, env).catch(e => console.error(`[jobs] markJobRun failed for "${job.name}":`, e));
    }
  }

  if (jobsRead !== null) {
    try {
      const afterNow = Math.floor(Date.now() / 1000);
      const hint = await computeJobsHint(getSql(env));
      await saveJobsStateCas(
        env.BACKUP_BUCKET,
        {
          v: 1,
          dirty: false,
          hasEnabled: hint.hasEnabled,
          nextDueAt: hint.nextDueAt,
          checkedAt: afterNow,
        },
        jobsRead.etag,
      );
    } catch (err) {
      console.warn('[jobs] failed to update idle-gate hint:', err instanceof Error ? err.message : String(err));
    }
  }
}

// W-13: match all cron expressions explicitly to avoid accidental runs
const CRON_DAILY_BACKUP        = '0 3 * * *';   // matches wrangler.toml
const CRON_MONTHLY_STORAGE_CHK = '0 4 1 * *';   // matches wrangler.toml
const CRON_JOB_RUNNER          = '*/15 * * * *'; // matches wrangler.toml

async function scheduled(
  event: ScheduledEvent,
  env: Env,
  ctx: ExecutionContext,
): Promise<void> {
  if (event.cron === CRON_DAILY_BACKUP) {
    await runBackup(env, true);
  } else if (event.cron === CRON_MONTHLY_STORAGE_CHK) {
    await runStorageCheck(env);
  } else if (event.cron === CRON_JOB_RUNNER) {
    ctx.waitUntil(runJobs(env, (p) => ctx.waitUntil(p)));
  } else {
    console.error(`[scheduled] unknown cron expression: ${event.cron} — no action taken`);
  }
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

export default { fetch, scheduled };
