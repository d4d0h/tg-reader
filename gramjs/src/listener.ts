import * as fs from 'fs';
import { randomBytes } from 'crypto';
import bigInt from 'big-integer';
import { TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions';
import { NewMessage, NewMessageEvent } from 'telegram/events';
import { EditedMessage, EditedMessageEvent } from 'telegram/events/EditedMessage';
import { DeletedMessage, DeletedMessageEvent } from 'telegram/events/DeletedMessage';
import { UpdateConnectionState } from 'telegram/network';
import { Api } from 'telegram';
import type { Message } from './types';
import { requireEnv, resolveSenderId, resolveMediaType, resolveMessageType, sleep } from './utils';
import { createPtsStateIo } from './state-io';
import { createBufferStore } from './buffer-store';
import { createCoalescingPersister } from './buffer-persister';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface SyncConfig {
  sync_mode: 'all' | 'blacklist' | 'whitelist' | 'none';
  chatOverrides: ChatOverride[];
}

interface ChatOverride {
  tg_chat_id: string;
  sync: 'include' | 'exclude';
}

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const GRAMJS_SESSION = requireEnv('GRAMJS_SESSION');
const API_ID_STR = requireEnv('API_ID');
const API_HASH = requireEnv('API_HASH');
const INGEST_TOKEN = requireEnv('INGEST_TOKEN');
const WORKER_URL = requireEnv('WORKER_URL');
let ACCOUNT_ID = process.env['ACCOUNT_ID'] ?? '';

const API_ID = parseInt(API_ID_STR, 10);
if (isNaN(API_ID)) {
  throw new Error(`API_ID must be a valid integer, got: ${API_ID_STR}`);
}

// ---------------------------------------------------------------------------
// Peer resolution
// ---------------------------------------------------------------------------

function resolvePeer(peerId: Api.TypePeer): { tg_chat_id: string; chat_type: string } {
  if (peerId instanceof Api.PeerUser) return { tg_chat_id: String(peerId.userId), chat_type: 'user' };
  if (peerId instanceof Api.PeerChat) return { tg_chat_id: String(peerId.chatId), chat_type: 'group' };
  if (peerId instanceof Api.PeerChannel) return { tg_chat_id: String(peerId.channelId), chat_type: 'channel' };
  throw new Error(`Unknown peer type: ${JSON.stringify(peerId)}`);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// floodSleepThreshold:300 makes the SDK auto-sleep for FLOOD_WAIT ≤ 300s.
// Any FloodWait error that escapes to our catch blocks is necessarily >300s.
function isFloodWait(errMsg: string): boolean {
  return errMsg.toUpperCase().includes('FLOOD_WAIT');
}

// ---------------------------------------------------------------------------
// Sync config
// ---------------------------------------------------------------------------

let syncConfig: SyncConfig = { sync_mode: 'all', chatOverrides: [] };
let lastConfigVersion: string | null = null;
let lastConfigFetchedAt = 0;
const CONFIG_FALLBACK_MS = 6 * 60 * 60 * 1000; // 6h safety fallback even if config_version unchanged

interface FetchSyncConfigResult {
  config: SyncConfig;
  configVersion: string | null;
  versionMismatch: boolean;
}

async function fetchSyncConfig(): Promise<FetchSyncConfigResult> {
  const headers = { 'X-Ingest-Token': INGEST_TOKEN, 'X-Account-ID': ACCOUNT_ID };
  const [globalRes, chatsRes] = await Promise.all([
    fetch(`${WORKER_URL}/config`, { headers, signal: AbortSignal.timeout(15_000) }),
    fetch(`${WORKER_URL}/chats/config`, { headers, signal: AbortSignal.timeout(15_000) }),
  ]);

  if (!globalRes.ok) {
    throw new Error(`GET /config failed: HTTP ${globalRes.status}`);
  }
  if (!chatsRes.ok) {
    throw new Error(`GET /chats/config failed: HTTP ${chatsRes.status}`);
  }

  const globalVer = globalRes.headers.get('X-Config-Version');
  const chatsVer = chatsRes.headers.get('X-Config-Version');
  // Only adopt a config version when both endpoints observed the exact same
  // version — if a config write landed between the two fetches, retry on the
  // next poll instead of pairing stale data with the newer version.
  const versionMismatch = globalVer !== chatsVer;
  const configVersion = !versionMismatch ? globalVer : null;

  const { sync_mode } = (await globalRes.json()) as { sync_mode: SyncConfig['sync_mode'] };
  const rawOverrides = (await chatsRes.json()) as ChatOverride[];
  const chatOverrides = rawOverrides.map(o => ({ ...o, tg_chat_id: normalizeChatId(o.tg_chat_id) }));
  return { config: { sync_mode, chatOverrides }, configVersion, versionMismatch };
}

// GramJS returns bare numeric IDs from MTProto (e.g. "1234567890").
// User-configured overrides may use the Bot API -100 prefix (e.g. "-1001234567890").
// Normalize to bare ID so comparisons are always consistent.
function normalizeChatId(id: string): string {
  if (id.startsWith('-100')) return id.slice(4); // supergroup/channel Bot API prefix
  if (id.startsWith('-')) return id.slice(1);    // plain negative basic group ID
  return id;
}

function shouldSync(tgChatId: string, config: SyncConfig): boolean {
  switch (config.sync_mode) {
    case 'none':
      return false;
    case 'all':
      return true;
    case 'blacklist': {
      const override = config.chatOverrides.find(o => o.tg_chat_id === tgChatId);
      return override?.sync !== 'exclude';
    }
    case 'whitelist': {
      const override = config.chatOverrides.find(o => o.tg_chat_id === tgChatId);
      return override?.sync === 'include';
    }
  }
}

// ---------------------------------------------------------------------------
// Ingest buffer — policy lives in buffer-store.ts (unit-tested there, after
// the wave-2 audit found two high-severity bugs in this exact logic).
// ---------------------------------------------------------------------------

let flushTimer: ReturnType<typeof setTimeout> | null = null;
const seenSenderIds = new Set<string>(); // dedup upsertSenderContact within session

// H5 (#104): the in-memory buffer is capped; overflow dead-letters the oldest
// PENDING entries to disk instead of growing until the 256MB Fly machine is
// OOM-killed. A batch the worker keeps rejecting is dead-lettered after
// MAX_FLUSH_FAILURES consecutive attempts so it cannot block newer messages.
const MAX_BUFFER = 5000;
const MAX_FLUSH_FAILURES = 5;

const bufferStore = createBufferStore({
  post: async batch => {
    const res = await fetch(`${WORKER_URL}/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Ingest-Token': INGEST_TOKEN,
        'X-Account-ID': ACCOUNT_ID,
      },
      body: JSON.stringify({ messages: batch }),
    });
    if (res.ok) {
      const { written, noop } = (await res.json()) as { written: number; noop: number };
      console.log(`[ingest] written=${written} noop=${noop} batch=${batch.length}`);
    }
    return res.ok;
  },
  deadLetter: deadLetterBatch,
  onPersist: schedulePersistBuffer,
  onPersistFlush: persistBuffer,
  maxBuffer: MAX_BUFFER,
  maxFlushFailures: MAX_FLUSH_FAILURES,
});

const flushBuffer = () => bufferStore.flush();

// ---------------------------------------------------------------------------
// Message mapping
// ---------------------------------------------------------------------------

function mapMessage(raw: Api.Message): Message {
  const { tg_chat_id, chat_type: rawChatType } = resolvePeer(raw.peerId);
  // Supergroups are PeerChannel with megagroup=true — distinguish from broadcast channels
  const chat_type = (rawChatType === 'channel' && raw.chat instanceof Api.Channel && raw.chat.megagroup)
    ? 'supergroup'
    : rawChatType;
  const sender_id = resolveSenderId(raw.fromId);

  // Resolve chat name and sender details from event entities (populated by GramJS)
  let chat_name: string | undefined;
  let sender_username: string | undefined;
  let sender_first_name: string | undefined;
  let sender_last_name: string | undefined;

  const chatEntity = raw.chat;
  if (chatEntity) {
    if ('title' in chatEntity) {
      chat_name = (chatEntity as { title?: string }).title ?? undefined;
    } else if ('firstName' in chatEntity || 'lastName' in chatEntity) {
      const u = chatEntity as { firstName?: string; lastName?: string; username?: string };
      const fullName = [u.firstName, u.lastName].filter(Boolean).join(' ');
      chat_name = fullName || undefined;
      sender_username = u.username ?? undefined;
      sender_first_name = u.firstName ?? undefined;
      sender_last_name = u.lastName ?? undefined;
    }
  }

  // Sender entity (more specific than chat for direct messages)
  const senderEntity = raw.sender;
  if (senderEntity && 'username' in senderEntity) {
    const s = senderEntity as { username?: string; firstName?: string; lastName?: string };
    sender_username = s.username ?? undefined;
    sender_first_name = s.firstName ?? undefined;
    sender_last_name = s.lastName ?? undefined;
  }

  return {
    tg_message_id: String(raw.id), // S-1: always string — Telegram IDs are 64-bit
    tg_chat_id,
    chat_name,
    chat_type: chat_type as Message['chat_type'],
    sender_id,
    sender_username,
    sender_first_name,
    sender_last_name,
    message_type: resolveMessageType(raw),
    text: raw.message || undefined,
    media_type: resolveMediaType(raw.media ?? undefined),
    media_file_id: undefined,
    reply_to_message_id: raw.replyTo?.replyToMsgId != null ? String(raw.replyTo.replyToMsgId) : undefined,
    forwarded_from_id: raw.fwdFrom?.fromId ? resolveSenderId(raw.fwdFrom.fromId) : undefined,
    forwarded_from_name: raw.fwdFrom?.fromName ?? undefined,
    sent_at: raw.date, // already Unix epoch seconds — DO NOT call new Date()
    edit_date: raw.editDate ?? undefined,
    is_deleted: 0,
    deleted_at: undefined,
  };
}

// ---------------------------------------------------------------------------
// Contacts sync
// ---------------------------------------------------------------------------

async function syncContacts(client: TelegramClient): Promise<void> {
  console.log('[contacts] syncing contacts list...');
  try {
    const result = await client.invoke(new Api.contacts.GetContacts({ hash: bigInt(0) }));

    if (!(result instanceof Api.contacts.Contacts)) {
      console.log('[contacts] no contacts or not modified');
      return;
    }

    const contacts = result.users
      .filter((u): u is Api.User => u instanceof Api.User)
      .map(u => ({
        tg_user_id: String(u.id),
        phone: u.phone ?? undefined,
        username: u.username ?? undefined,
        first_name: u.firstName ?? undefined,
        last_name: u.lastName ?? undefined,
        is_mutual: u.mutualContact ? 1 : 0,
        is_bot: u.bot ? 1 : 0,
      }));

    if (contacts.length === 0) {
      console.log('[contacts] no contacts to sync');
      return;
    }

    // POST in batches of 100
    let upserted = 0;
    for (let i = 0; i < contacts.length; i += 100) {
      const batch = contacts.slice(i, i + 100);
      const res = await fetch(`${WORKER_URL}/contacts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Ingest-Token': INGEST_TOKEN, 'X-Account-ID': ACCOUNT_ID },
        body: JSON.stringify({ contacts: batch }),
      });
      if (res.ok) {
        const data = await res.json() as { upserted: number };
        upserted += data.upserted;
      } else {
        console.error(`[contacts] POST /contacts HTTP ${res.status}`);
      }
    }
    console.log(`[contacts] synced count=${contacts.length} upserted=${upserted}`);
  } catch (err) {
    console.error('[contacts] sync failed:', err instanceof Error ? err.message : String(err));
    // Non-fatal — listener continues without contact data
  }
}

async function upsertSenderContact(msg: Message): Promise<void> {
  if (!msg.sender_id) return;
  if (seenSenderIds.has(msg.sender_id)) return;
  // L-8: add to seenSenderIds AFTER confirmed delivery so failed upserts are retried
  try {
    const res = await fetch(`${WORKER_URL}/contacts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ingest-Token': INGEST_TOKEN, 'X-Account-ID': ACCOUNT_ID },
      body: JSON.stringify({
        contacts: [{
          tg_user_id: msg.sender_id,
          username: msg.sender_username,
          first_name: msg.sender_first_name,
          last_name: msg.sender_last_name,
        }],
      }),
    });
    if (res.ok) seenSenderIds.add(msg.sender_id);
  } catch {
    // Ignore — contact upsert is best-effort; will be retried on next message from this sender
  }
}

// ---------------------------------------------------------------------------
// Gap recovery (pts-based)
// ---------------------------------------------------------------------------

const STATE_FILE = '/data/state.json';
const BUFFER_FILE = '/data/buffer.json';

interface PtsState {
  pts: number;
  qts: number; // L-5: track qts alongside pts for GetDifference
}

const stateIo = createPtsStateIo(STATE_FILE);

async function loadPtsState(): Promise<PtsState | null> {
  const result = await stateIo.load();
  if (result.kind === 'ok') return result.state;
  if (result.kind === 'corrupt') {
    // H6 (#105): a corrupt state file must NOT silently reset the baseline —
    // gap recovery would skip and pts would be overwritten past the hole,
    // permanently discarding everything missed. Fail loudly instead; Fly
    // restarts (with backoff) and the operator restores or deliberately
    // deletes /data/state.json.
    throw new Error(
      `${STATE_FILE} exists but is corrupt — refusing to overwrite the gap baseline. ` +
        'Restore it from the volume or delete it deliberately to accept the data loss, then restart.',
    );
  }
  return null; // missing = first boot, no baseline yet
}

async function savePtsState(state: PtsState, force = false): Promise<void> {
  try {
    await stateIo.saveIfChanged(state, force);
  } catch (err) {
    console.error('[pts] failed to save state:', err instanceof Error ? err.message : String(err));
  }
}

// H4 (#103): persist the undelivered buffer to disk so any non-graceful exit
// (kill, OOM, crash) can restore it on the next boot instead of losing it.
// Writes are SERIALIZED, ATOMIC (tmp + rename), and COALESCED during bursts
// (250ms leading window) so a 100-message burst triggers at most 1 disk write
// instead of 100 queued rewrites.
const bufferPersister = createCoalescingPersister({
  debounceMs: 250,
  write: async () => {
    try {
      const tmp = `${BUFFER_FILE}.tmp`;
      await fs.promises.writeFile(tmp, JSON.stringify(bufferStore.snapshot()), 'utf-8');
      await fs.promises.rename(tmp, BUFFER_FILE);
    } catch (err) {
      console.error('[buffer] failed to persist:', err instanceof Error ? err.message : String(err));
    }
  },
});

function schedulePersistBuffer(): void {
  bufferPersister.schedule();
}

function persistBuffer(): Promise<void> {
  return bufferPersister.flush();
}

// H5 (#104): dead-letter records messages to disk with the reason, so a
// poison batch is never silently dropped. Returns false when the file could
// not be written — callers must then KEEP the messages in memory.
// The filename carries a random suffix and the write uses 'wx': two
// dead-letter writes starting in the same millisecond must NEVER share a
// file (the re-review probe showed a shared name silently overwrites one
// batch while both callers splice).
async function deadLetterBatch(batch: Message[], reason: string): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = `/data/deadletter-${stamp}-${randomBytes(4).toString('hex')}.ndjson`;
    try {
      const lines = batch.map(m => JSON.stringify({ reason, ...m })).join('\n') + '\n';
      await fs.promises.writeFile(file, lines, { encoding: 'utf-8', flag: 'wx' });
      console.error(
        `[ingest] DEAD-LETTERED ${batch.length} message(s) to ${file} (${reason}) — ` +
          'replay with the backfill tool if needed',
      );
      return true;
    } catch (err) {
      if (attempt === 1) {
        console.error(
          `[ingest] could not write dead-letter file:`,
          err instanceof Error ? err.message : String(err),
          '— keeping messages in memory',
        );
        return false;
      }
      // EEXIST (astronomically unlikely with the random suffix) or a
      // transient error — retry once with a fresh name.
    }
  }
  return false;
}

function buildGapMessage(raw: Api.Message, chats: Api.TypeChat[], users: Api.TypeUser[]): Message {
  const { tg_chat_id, chat_type: rawChatType } = resolvePeer(raw.peerId);

  // L-6: resolve chat_name for all peer types, not just channels
  let chat_name: string | undefined;
  let chat_type = rawChatType;
  if (raw.peerId instanceof Api.PeerChannel) {
    const ch = chats.find((c): c is Api.Channel => c instanceof Api.Channel && String(c.id) === tg_chat_id);
    chat_name = ch?.title ?? undefined;
    chat_type = (rawChatType === 'channel' && ch?.megagroup) ? 'supergroup' : rawChatType;
  } else if (raw.peerId instanceof Api.PeerChat) {
    const ch = chats.find(c => 'id' in c && String((c as { id: { toString(): string } }).id) === tg_chat_id);
    chat_name = ch && 'title' in ch ? (ch as { title: string }).title : undefined;
  } else if (raw.peerId instanceof Api.PeerUser) {
    const u = users.find((u): u is Api.User => u instanceof Api.User && String(u.id) === tg_chat_id);
    if (u) chat_name = [u.firstName, u.lastName].filter(Boolean).join(' ') || undefined;
  }

  const senderId = resolveSenderId(raw.fromId);
  const senderUser = users.find((u): u is Api.User => u instanceof Api.User && String(u.id) === senderId);

  return {
    tg_message_id: String(raw.id), // S-1
    tg_chat_id,
    chat_type: chat_type as Message['chat_type'],
    chat_name,
    sender_id: senderId,
    sender_username: senderUser?.username ?? undefined,
    sender_first_name: senderUser?.firstName ?? undefined,
    sender_last_name: senderUser?.lastName ?? undefined,
    message_type: resolveMessageType(raw),
    text: raw.message || undefined,
    media_type: resolveMediaType(raw.media ?? undefined),
    media_file_id: undefined,
    reply_to_message_id: raw.replyTo?.replyToMsgId != null ? String(raw.replyTo.replyToMsgId) : undefined,
    forwarded_from_id: raw.fwdFrom?.fromId ? resolveSenderId(raw.fwdFrom.fromId) : undefined,
    forwarded_from_name: raw.fwdFrom?.fromName ?? undefined,
    sent_at: raw.date,
    edit_date: raw.editDate ?? undefined,
    is_deleted: 0,
    deleted_at: undefined,
  };
}

// Returns true when recovery reached a consistent end (caught up, or the
// baseline was deliberately reset on DifferenceTooLong). Returns false when it
// stopped early (error, stalled pts, iteration cap) — the caller must then NOT
// advance the pts baseline, so the next boot retries the same gap instead of
// silently skipping its unrecovered remainder.
async function runGapRecovery(client: TelegramClient): Promise<boolean> {
  const ptsState = await loadPtsState();
  if (!ptsState) {
    console.log('[gap-recovery] no saved pts, skipping');
    return true;
  }
  console.log(`[gap-recovery] recovering from pts=${ptsState.pts} qts=${ptsState.qts}`);

  let currentPts = ptsState.pts;
  let currentQts = ptsState.qts; // L-5: carry real qts so Telegram returns correct secret-chat updates
  let totalMissed = 0;
  // Safety cap: 1000 iterations covers ~5 days of typical update volume
  const MAX_ITERATIONS = 1000;
  let iterations = 0;
  let completed = false;
  // Deletes observed during the gap are sent AFTER the final flush: a body
  // delivered after its delete notice is upserted with is_deleted=0 and would
  // resurrect the message (wave-2 audit).
  const gapDeletes: Array<{ tgChatId: string; ids: number[] }> = [];

  gapRecoveryRunning = true;
  try {
    while (iterations < MAX_ITERATIONS) {
      iterations++;
      const result = await client.invoke(
        new Api.updates.GetDifference({ pts: currentPts, date: Math.floor(Date.now() / 1000), qts: currentQts }),
      );

      if (result instanceof Api.updates.DifferenceTooLong) {
        console.warn('[gap-recovery] DifferenceTooLong — pts too stale, resetting. Messages during gap are unrecoverable.');
        await flushBuffer(); // L-4: flush partial batch before exiting
        await persistPts(client, true); // deliberate baseline reset
        completed = true;
        break;
      }

      if (result instanceof Api.updates.DifferenceEmpty) {
        console.log('[gap-recovery] up to date (DifferenceEmpty)');
        await flushBuffer(); // L-4
        completed = true;
        break;
      }

      // Both Difference and DifferenceSlice have newMessages
      const messages = result.newMessages;
      totalMissed += messages.length;

      for (const raw of messages) {
        if (!(raw instanceof Api.Message)) continue;
        const gapMsg = buildGapMessage(raw, result.chats, result.users); // L-6: pass users
        // Through the store: same dedupe/in-flight/cap invariants as live traffic.
        await bufferStore.enqueue(gapMsg, shouldSync(gapMsg.tg_chat_id, syncConfig));
      }

      // M16 (#106): edits and deletes that happened while we were down arrive
      // in otherUpdates, not newMessages — without this they are lost forever
      // once pts advances past the gap.
      for (const u of result.otherUpdates ?? []) {
        if (
          (u instanceof Api.UpdateEditMessage || u instanceof Api.UpdateEditChannelMessage) &&
          u.message instanceof Api.Message
        ) {
          const edited = buildGapMessage(u.message, result.chats, result.users);
          await bufferStore.enqueue(edited, shouldSync(edited.tg_chat_id, syncConfig));
        } else if (u instanceof Api.UpdateDeleteChannelMessages) {
          try {
            const { tg_chat_id } = resolvePeer(new Api.PeerChannel({ channelId: u.channelId }));
            gapDeletes.push({ tgChatId: tg_chat_id, ids: u.messages });
          } catch {
            // unresolvable peer — skip this deletion
          }
        }
        // UpdateDeleteMessages (non-channel) carries no chat context — skipped,
        // same limitation as live private-chat deletes.
      }

      if (result instanceof Api.updates.Difference) {
        // Final page — done
        await flushBuffer();
        console.log(`[gap-recovery] complete total_missed=${totalMissed}`);
        completed = true;
        break;
      }

      // DifferenceSlice — more pages, advance pts and loop
      const newPts = result.intermediateState.pts;
      const newQts = result.intermediateState.qts;
      if (newPts === currentPts) {
        // pts didn't advance — Telegram API anomaly, break to avoid infinite loop
        console.error('[gap-recovery] pts stalled, aborting to prevent infinite loop');
        await flushBuffer(); // L-4: flush partial batch before exiting
        await savePtsState({ pts: currentPts, qts: currentQts });
        break;
      }
      currentPts = newPts;
      currentQts = newQts; // L-5: keep qts in sync
      await savePtsState({ pts: currentPts, qts: currentQts });
      console.log(`[gap-recovery] slice batch=${messages.length} next_pts=${currentPts}`);
    }
    if (iterations >= MAX_ITERATIONS) {
      console.error(`[gap-recovery] hit iteration cap (${MAX_ITERATIONS}), gap recovery incomplete`);
      await flushBuffer(); // L-4: flush whatever we collected before giving up
    }
  } catch (err) {
    console.error('[gap-recovery] error:', err instanceof Error ? err.message : String(err));
  } finally {
    // Bodies first, then the deferred delete notices.
    await flushBuffer();
    if (gapDeletes.length > 0) {
      if (bufferStore.pending() > 0) {
        console.warn(
          `[gap-recovery] ${bufferStore.pending()} message(s) still undelivered — sending ${gapDeletes.length} delete notice(s) anyway; a late body may briefly un-delete its message until the next sync`,
        );
      }
      for (const d of gapDeletes) await notifyDeleted(d.tgChatId, d.ids);
    }
    gapRecoveryRunning = false;
  }
  return completed;
}

async function persistPts(client: TelegramClient, force = false): Promise<void> {
  // H4 (#103): never persist pts past undelivered messages — gap recovery on
  // the next boot must replay from before anything still sitting in the
  // buffer. When the buffer drains, the next tick persists the fresh baseline.
  // Also never advance while a gap recovery is mid-flight (its own exits
  // persist deliberately via force); a 60s tick landing mid-recovery would
  // otherwise skip the unrecovered remainder.
  const blocked = () =>
    !force && (bufferStore.pending() > 0 || gapRecoveryRunning || reconnectCheckRunning);
  if (blocked()) return;
  try {
    const state = await client.invoke(new Api.updates.GetState());
    // Re-check after the await: a reconnect check (or new undelivered
    // messages) may have started while GetState was in flight, and saving
    // now would advance the baseline past the gap it is about to recover.
    if (blocked()) return;
    await savePtsState({ pts: state.pts, qts: state.qts }, force); // L-5: persist both (skips write if unchanged unless forced)
  } catch {
    // ignore — state will be persisted on next tick
  }
}

// H3 (#102): GramJS never replays updates missed while disconnected
// (catchUp() is an empty TODO in telegram 2.x), and persistPts would advance
// the baseline past them within 60s. On every connection-ready transition,
// compare the server pts against the saved baseline and recover the drift.
// The 60s persistPts interval still runs between reconnects — for a gap to
// become permanent there, the connection must drop and heal WITHOUT a
// ConnectionStateReady transition, which GramJS emits on every reconnect.
let gapRecoveryRunning = false; // set inside runGapRecovery; gates persistPts
let reconnectCheckRunning = false;
async function checkPtsAndRecover(client: TelegramClient): Promise<void> {
  if (reconnectCheckRunning || gapRecoveryRunning) return;
  reconnectCheckRunning = true;
  try {
    const saved = await stateIo.load();
    if (saved.kind !== 'ok') return;
    const state = await client.invoke(new Api.updates.GetState());
    if (state.pts > saved.state.pts) {
      console.log(
        `[gap-recovery] pts drift after reconnect (saved=${saved.state.pts} server=${state.pts}) — recovering`,
      );
      await runGapRecovery(client);
    }
  } catch (err) {
    console.error('[gap-recovery] reconnect check failed:', err instanceof Error ? err.message : String(err));
  } finally {
    reconnectCheckRunning = false;
  }
}

// Notify the worker about observed deletions. Channel/supergroup deletes
// carry the chat; private-chat deletes have no peer context and are skipped
// (same limitation as the live handler).
async function notifyDeleted(tgChatId: string, ids: number[]): Promise<void> {
  const messages = ids.map(id => ({ tg_chat_id: tgChatId, tg_message_id: String(id) })); // S-1
  try {
    const res = await fetch(`${WORKER_URL}/deleted`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ingest-Token': INGEST_TOKEN, 'X-Account-ID': ACCOUNT_ID },
      body: JSON.stringify({ messages }),
    });
    if (!res.ok) {
      console.error(`[listener] DELETE notify failed: HTTP ${res.status} for ${messages.length} message(s)`);
    }
  } catch (err) {
    console.error('[listener] DELETE notify failed:', err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// Outbox polling — send queued messages
// ---------------------------------------------------------------------------

interface OutboxRecipient {
  id: number;
  tg_chat_id: string;
  first_name?: string;
  last_name?: string;
  username?: string;
  status: string;
}

interface OutboxItem {
  id: number;
  tg_chat_id?: string;
  reply_to_message_id?: number;
  text: string;
  status: string;
  recipients?: OutboxRecipient[];
}

function renderTemplate(text: string, ctx: { first_name?: string; last_name?: string; username?: string }): string {
  const user = ctx.first_name ?? (ctx.username ? `@${ctx.username}` : 'there');
  return text
    .replace(/\{user\}/g, user)
    .replace(/\{first_name\}/g, ctx.first_name ?? '')
    .replace(/\{last_name\}/g, ctx.last_name ?? '')
    .replace(/\{username\}/g, ctx.username ?? '');
}

// W3 (#107/#108): acks carry the delivered Telegram message id — a stuck
// claim that has one is finalized as sent by the worker, never re-sent — and
// are retried (3 attempts) so a transient network blip on the ack can no
// longer leave a delivered send looking unconfirmed.
async function ackOutbox(
  id: number,
  status: 'sent' | 'failed' | 'partial' | 'sending',
  sentAt: number,
  error?: string,
  recipientResults?: Array<{ id: number; status: string; sent_at?: number; error?: string; sent_message_id?: string }>,
  sentMessageId?: string,
): Promise<boolean> {
  const body = JSON.stringify({
    status,
    sent_at: sentAt,
    error: error ?? null,
    results: recipientResults ?? null,
    sent_message_id: sentMessageId ?? null,
  });
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`${WORKER_URL}/outbox/${id}/ack`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Ingest-Token': INGEST_TOKEN, 'X-Account-ID': ACCOUNT_ID },
        body,
      });
      if (res.ok) return true;
      // 409 = the claim was resolved/parked server-side — do not retry.
      if (res.status === 409) {
        console.error(`[outbox] ack for id=${id} rejected (claim already resolved) — giving up`);
        return false;
      }
    } catch (err) {
      if (attempt === 3) {
        console.error('[outbox] ack fetch error:', err instanceof Error ? err.message : String(err));
        return false;
      }
    }
    await sleep(500 * attempt);
  }
  return false;
}

// Resolve a peer for sending. Tries username first (works without entity cache),
// falls back to numeric ID (works if GramJS has interacted with this peer before).
async function resolveEntity(client: TelegramClient, chatId: string, username?: string | null) {
  if (username) {
    try {
      return await client.getEntity(`@${username}`);
    } catch {
      // Fall through to numeric ID
    }
  }
  return await client.getEntity(chatId);
}

async function sendOutboxItem(client: TelegramClient, item: OutboxItem): Promise<void> {
  const sentAt = Math.floor(Date.now() / 1000);
  const replyTo = item.reply_to_message_id ? { replyToMsgId: item.reply_to_message_id } : {};

  // Single-chat send
  if (item.tg_chat_id) {
    try {
      const entity = await resolveEntity(client, item.tg_chat_id);
      const sent = await client.sendMessage(entity, { message: item.text, ...replyTo });
      await ackOutbox(item.id, 'sent', sentAt, undefined, undefined, String(sent.id));
      console.log(`[outbox] sent id=${item.id} chat=${item.tg_chat_id} msg=${sent.id}`);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (isFloodWait(errMsg)) {
        console.error('[outbox] FLOOD_WAIT >300s — stopping. Item will retry after stuck-sends recovery.');
        await persistBuffer(); // H4 (#103): undelivered messages survive the restart
        process.exit(1);
      }
      console.error(`[outbox] failed id=${item.id}:`, errMsg);
      await ackOutbox(item.id, 'failed', sentAt, errMsg);
    }
    return;
  }

  // Mass send — W3 (#108): each delivered recipient is acked immediately as a
  // progress update (status 'sending'), recording its sent id. The worker sees
  // continuous progress, so a loop longer than the 5-minute stuck threshold is
  // never re-claimed mid-flight, and an interrupted mass send never re-sends
  // an already-delivered recipient.
  const recipients = item.recipients ?? [];
  const finalResults: Array<{ id: number; status: string; sent_at?: number; error?: string; sent_message_id?: string }> = [];
  let failCount = 0;

  for (let i = 0; i < recipients.length; i++) {
    const r = recipients[i];
    const text = renderTemplate(item.text, { first_name: r.first_name, last_name: r.last_name, username: r.username });
    try {
      const entity = await resolveEntity(client, r.tg_chat_id, r.username);
      const sent = await client.sendMessage(entity, { message: text });
      const result = { id: r.id, status: 'sent', sent_at: Math.floor(Date.now() / 1000), sent_message_id: String(sent.id) };
      finalResults.push(result);
      await ackOutbox(item.id, 'sending', sentAt, undefined, [result]);
      console.log(`[outbox] mass id=${item.id} sent to ${r.tg_chat_id} msg=${sent.id}`);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (isFloodWait(errMsg)) {
        console.error('[outbox] FLOOD_WAIT >300s during mass send — stopping. Item will retry after stuck-sends recovery.');
        await persistBuffer(); // H4 (#103): undelivered messages survive the restart
        process.exit(1);
      }
      console.error(`[outbox] mass id=${item.id} failed for ${r.tg_chat_id}:`, errMsg);
      const result = { id: r.id, status: 'failed', error: errMsg };
      finalResults.push(result);
      await ackOutbox(item.id, 'sending', sentAt, undefined, [result]);
      failCount++;
    }
    // 2–5s jitter between recipients to avoid flood
    if (i < recipients.length - 1) {
      await new Promise(resolve => setTimeout(resolve, Math.random() * 3000 + 2000));
    }
  }

  const finalStatus = failCount === 0 ? 'sent' : failCount === recipients.length ? 'failed' : 'partial';
  await ackOutbox(item.id, finalStatus, sentAt, undefined, finalResults);
}

// W3 (#108): the 30s interval must never overlap itself — a slow mass send
// in one tick must not trigger a second claim loop on the next.
let outboxPollRunning = false;

async function pollOutbox(client: TelegramClient): Promise<void> {
  if (outboxPollRunning) {
    console.warn('[outbox] previous poll still running — skipping this tick');
    return;
  }
  outboxPollRunning = true;
  try {
    await pollOutboxInner(client);
  } finally {
    outboxPollRunning = false;
  }
}

async function pollOutboxInner(client: TelegramClient): Promise<void> {
  try {
    const res = await fetch(`${WORKER_URL}/outbox/due`, {
      headers: { 'X-Ingest-Token': INGEST_TOKEN, 'X-Account-ID': ACCOUNT_ID },
    });
    if (!res.ok) { console.error(`[outbox] poll failed: HTTP ${res.status}`); return; }
    const items = (await res.json()) as OutboxItem[];
    if (items.length === 0) return;
    console.log(`[outbox] claimed ${items.length} item(s)`);
    for (const item of items) {
      await sendOutboxItem(client, item);
    }
  } catch (err) {
    console.error('[outbox] poll error:', err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// Pending actions — edit / delete / forward
// ---------------------------------------------------------------------------

interface PendingAction {
  id: number;
  action: 'edit' | 'delete' | 'forward';
  tg_chat_id: string;
  tg_message_id: string;
  text?: string;
  to_chat_id?: string;
}

async function ackAction(id: number, status: 'done' | 'failed', error?: string): Promise<void> {
  // W3 (#109): with claim-based handout, a silently failed ack would leave the
  // row stuck in 'sending' until it parks — retry so the usual path settles it.
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`${WORKER_URL}/actions/${id}/ack`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Ingest-Token': INGEST_TOKEN, 'X-Account-ID': ACCOUNT_ID },
        body: JSON.stringify({ status, error: error ?? null }),
      });
      if (res.ok || res.status === 409) return; // 409 = already resolved/parked
    } catch (err) {
      if (attempt === 3) console.error('[actions] ack fetch error:', err instanceof Error ? err.message : String(err));
    }
    await sleep(500 * attempt);
  }
}

async function processAction(client: TelegramClient, action: PendingAction): Promise<void> {
  const msgId = parseInt(action.tg_message_id, 10);
  try {
    if (action.action === 'edit') {
      // High-level editMessage resolves the entity string internally
      await client.editMessage(action.tg_chat_id, {
        message: msgId,
        text: action.text ?? '',
      });
      // EditedMessage event fires naturally → archive updated with correct sent_at
      console.log(`[actions] edited msg=${msgId} chat=${action.tg_chat_id}`);
    } else if (action.action === 'delete') {
      // High-level deleteMessages handles both regular chats and channels
      await client.deleteMessages(action.tg_chat_id, [msgId], { revoke: true });
      // Notify worker to mark as deleted
      await fetch(`${WORKER_URL}/deleted`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Ingest-Token': INGEST_TOKEN, 'X-Account-ID': ACCOUNT_ID },
        body: JSON.stringify({ messages: [{ tg_chat_id: action.tg_chat_id, tg_message_id: action.tg_message_id }] }),
      });
      console.log(`[actions] deleted msg=${msgId} chat=${action.tg_chat_id}`);
    } else if (action.action === 'forward') {
      // Low-level ForwardMessages requires InputPeer — resolve via getInputEntity first
      const fromPeer = await client.getInputEntity(action.tg_chat_id);
      const toPeer = await client.getInputEntity(action.to_chat_id!);
      await client.invoke(new Api.messages.ForwardMessages({
        fromPeer,
        id: [msgId],
        toPeer,
        randomId: [bigInt(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER))],
      }));
      console.log(`[actions] forwarded msg=${msgId} from=${action.tg_chat_id} to=${action.to_chat_id}`);
    }
    await ackAction(action.id, 'done');
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (isFloodWait(errMsg)) {
      console.error('[actions] FLOOD_WAIT >300s — stopping. Action will be retried on restart.');
      await persistBuffer(); // H4 (#103): undelivered messages survive the restart
      process.exit(1);
    }
    console.error(`[actions] ${action.action} failed id=${action.id}:`, errMsg);
    await ackAction(action.id, 'failed', errMsg);
  }
}

// W3 (#109 audit): same re-entrancy guard as pollOutbox — a slow action batch
// (FLOOD_WAIT sleeps up to 300s) must not overlap the next 30s tick.
let actionsPollRunning = false;

async function pollActions(client: TelegramClient): Promise<void> {
  if (actionsPollRunning) {
    console.warn('[actions] previous poll still running — skipping this tick');
    return;
  }
  actionsPollRunning = true;
  try {
    await pollActionsInner(client);
  } finally {
    actionsPollRunning = false;
  }
}

async function pollActionsInner(client: TelegramClient): Promise<void> {
  try {
    const res = await fetch(`${WORKER_URL}/actions/pending`, {
      headers: { 'X-Ingest-Token': INGEST_TOKEN, 'X-Account-ID': ACCOUNT_ID },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) { console.error(`[actions] poll failed: HTTP ${res.status}`); return; }
    const actions = (await res.json()) as PendingAction[];
    if (actions.length === 0) return;
    console.log(`[actions] processing ${actions.length} pending action(s)`);
    for (const action of actions) {
      await processAction(client, action);
    }
  } catch (err) {
    console.error('[actions] poll error:', err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// Combined poll — outbox + pending actions + config version (lets Neon sleep)
// ---------------------------------------------------------------------------

interface PollResponse {
  outbox: OutboxItem[];
  actions: PendingAction[];
  config_version: string | null;
  config_changed: boolean;
}

let pollRunning = false;
const LEGACY_CONFIG_REFRESH_MS = 5 * 60 * 1000;

async function refreshSyncConfigIfNeeded(fallbackVersion: string | null): Promise<void> {
  try {
    const fetched = await fetchSyncConfig();
    syncConfig = fetched.config;
    if (!fetched.versionMismatch) {
      lastConfigVersion = fetched.configVersion ?? fallbackVersion;
      lastConfigFetchedAt = Date.now();
    }
    console.log(`[config] refreshed sync_mode=${syncConfig.sync_mode} overrides=${syncConfig.chatOverrides.length}`);
  } catch (err) {
    console.error(
      '[config] refresh failed:',
      err instanceof Error ? err.message : String(err),
    );
  }
}

async function pollWorker(client: TelegramClient): Promise<void> {
  if (pollRunning) {
    console.warn('[poll] previous poll still running — skipping this tick');
    return;
  }
  pollRunning = true;
  try {
    const qs = lastConfigVersion !== null
      ? `?config_version=${encodeURIComponent(lastConfigVersion)}`
      : '';
    const res = await fetch(`${WORKER_URL}/poll${qs}`, {
      headers: { 'X-Ingest-Token': INGEST_TOKEN, 'X-Account-ID': ACCOUNT_ID },
      signal: AbortSignal.timeout(15_000),
    });

    // Backward-compatible fallback if listener deploys before Worker has /poll.
    if (res.status === 404) {
      await pollOutbox(client);
      await pollActions(client);
      if (Date.now() - lastConfigFetchedAt >= LEGACY_CONFIG_REFRESH_MS) {
        await refreshSyncConfigIfNeeded(null);
      }
      return;
    }

    if (!res.ok) {
      console.error(`[poll] failed: HTTP ${res.status}`);
      return;
    }

    const data = (await res.json()) as PollResponse;

    // Dispatch already-claimed work before any config refresh so a slow/failing
    // config fetch never delays or strands claimed work. Run fast single-RPC
    // actions before outbox sends so a multi-minute mass send (or FLOOD_WAIT
    // exit mid-batch) cannot stall claimed actions past the 300s park timeout.
    if (data.actions.length > 0) {
      console.log(`[actions] processing ${data.actions.length} pending action(s)`);
      for (const action of data.actions) {
        await processAction(client, action);
      }
    }

    if (data.outbox.length > 0) {
      console.log(`[outbox] claimed ${data.outbox.length} item(s)`);
      for (const item of data.outbox) {
        await sendOutboxItem(client, item);
      }
    }

    // Refresh on version change, on first adoption after cold boot / upgrade
    // (guarantees syncConfig matches the adopted version), or on 6h fallback.
    if (
      data.config_changed ||
      (lastConfigVersion === null && data.config_version !== null) ||
      Date.now() - lastConfigFetchedAt >= CONFIG_FALLBACK_MS
    ) {
      await refreshSyncConfigIfNeeded(data.config_version);
    }
  } catch (err) {
    console.error('[poll] error:', err instanceof Error ? err.message : String(err));
  } finally {
    pollRunning = false;
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  // 1. Initialise client with existing StringSession (no interactive auth)
  const session = new StringSession(GRAMJS_SESSION);
  const client = new TelegramClient(session, API_ID, API_HASH, {
    floodSleepThreshold: 300,
    autoReconnect: true,
    connectionRetries: 5, // per connect cycle
    // M15 (#106): the default is effectively unbounded reconnects; a finite
    // cap lets a permanently dead connection end deliberately so the
    // watchdog/Fly restart takes over instead of parking for ~25 minutes.
    reconnectRetries: 10,
    deviceModel: 'MacBook Pro',
    systemVersion: 'macOS 26.3',
    appVersion: '12.4.2',
    langCode: 'en',
  });

  // 2. Connect (session already exists — do not use client.start())
  // connect() resolves FALSE (does not throw) when retries are exhausted —
  // treat that as fatal so Fly restarts and gap recovery picks up the slack
  // instead of proceeding half-connected.
  const connected = await client.connect();
  if (connected === false) {
    throw new Error('connect() failed after retries — exiting so Fly restarts and gap recovery replays');
  }
  console.log('[listener] connected to Telegram');

  // 2b. Derive account ID — always numeric Telegram user ID, never username
  if (!ACCOUNT_ID) {
    const me = await client.getMe();
    if (!(me instanceof Api.User)) throw new Error('getMe() returned UserEmpty — session is invalid');
    ACCOUNT_ID = String(me.id);
    // Upsert self into contacts so the worker can resolve username → account_id
    try {
      await fetch(`${WORKER_URL}/contacts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Ingest-Token': INGEST_TOKEN, 'X-Account-ID': ACCOUNT_ID },
        body: JSON.stringify({ contacts: [{
          tg_user_id: ACCOUNT_ID,
          username: me.username ?? undefined,
          first_name: me.firstName ?? undefined,
          last_name: me.lastName ?? undefined,
          phone: me.phone ?? undefined,
          is_mutual: 0,
          is_bot: 0,
        }] }),
      });
    } catch {
      // Non-fatal
    }
  }
  console.log(`[listener] account_id=${ACCOUNT_ID}`);

  // 3. Fetch sync config from Worker
  try {
    const fetched = await fetchSyncConfig();
    syncConfig = fetched.config;
    lastConfigVersion = fetched.configVersion;
    lastConfigFetchedAt = Date.now();
    console.log(`[config] sync_mode=${syncConfig.sync_mode} overrides=${syncConfig.chatOverrides.length}`);
  } catch (err) {
    console.error(
      '[config] failed to fetch on startup:',
      err instanceof Error ? err.message : String(err),
    );
    // Continue with default 'all' — better to over-capture than drop messages
  }

  // 3b. H4 (#103): restore undelivered messages persisted by the previous run
  // BEFORE gap recovery, so the pts baseline is only established after they
  // are attempted. (Gap refetch + restored buffer may overlap; the worker's
  // upsert makes that harmless.) A CORRUPT buffer file is moved aside loudly —
  // never silently discarded — and the file is only unlinked once everything
  // restored has been delivered.
  try {
    const raw = await fs.promises.readFile(BUFFER_FILE, 'utf-8');
    try {
      const restored = JSON.parse(raw) as Message[];
      if (Array.isArray(restored) && restored.length > 0) {
        bufferStore.restore(restored);
        console.log(`[buffer] restored ${restored.length} undelivered message(s) from disk`);
        await flushBuffer();
        // Delete the on-disk copy only when nothing is left undelivered;
        // otherwise the flush's persist has just rewritten the remaining
        // backlog and the file must keep standing in for a crash.
        if (bufferStore.pending() === 0) {
          await fs.promises.unlink(BUFFER_FILE).catch(() => {});
        }
      } else {
        await fs.promises.unlink(BUFFER_FILE).catch(() => {});
      }
    } catch (parseErr) {
      const aside = `${BUFFER_FILE}.corrupt-${Date.now()}`;
      await fs.promises.rename(BUFFER_FILE, aside).catch(() => {});
      console.error(
        `[buffer] persisted buffer file is corrupt — moved to ${aside}. ` +
          'Undelivered messages it held are recoverable from there manually (or via gap replay from the saved pts); ' +
          'continuing boot. Original error:',
        parseErr instanceof Error ? parseErr.message : String(parseErr),
      );
    }
  } catch (err) {
    // ENOENT = no buffer file, normal after a clean shutdown. Anything else
    // (EACCES, EIO on the volume) means a backlog may exist but was NOT
    // restored — say so loudly instead of looking like a clean boot.
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') {
      console.error(
        `[buffer] could not read ${BUFFER_FILE} (${code ?? 'unknown error'}) — any persisted backlog was NOT restored; ` +
          'the file is left in place for manual recovery:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  // 4. Gap recovery — advance the pts baseline only when recovery ended clean
  const recovered = await runGapRecovery(client);
  if (recovered) {
    await persistPts(client); // establish baseline before first 60s interval
  } else {
    console.error(
      '[gap-recovery] incomplete — pts baseline NOT advanced; the next boot retries this gap. ' +
        'If this repeats, check the errors above.',
    );
  }

  // 5. Sync contacts (non-fatal if it fails)
  await syncContacts(client);

  // Enqueue through the buffer store: duplicate/edited messages collapse to
  // the newest pending version, edits of in-flight entries append, and the
  // cap/persist/flush policy is the unit-tested one in buffer-store.ts.
  async function enqueue(msg: Message): Promise<void> {
    await bufferStore.enqueue(msg, shouldSync(msg.tg_chat_id, syncConfig));
    if (bufferStore.pending() >= 100) {
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      await flushBuffer();
    } else {
      if (flushTimer) clearTimeout(flushTimer);
      flushTimer = setTimeout(() => { void flushBuffer(); }, 2000);
    }
  }

  // 6. Register message event handlers
  client.addEventHandler(async (event: NewMessageEvent) => {
    const raw = event.message;
    if (!(raw instanceof Api.Message)) return;
    const msg = mapMessage(raw);
    if (msg.sender_id) void upsertSenderContact(msg);
    await enqueue(msg);
  }, new NewMessage({}));

  // EditedMessage: re-ingest with edit_date set; Worker ON CONFLICT preserves original_text
  client.addEventHandler(async (event: EditedMessageEvent) => {
    const raw = event.message;
    if (!(raw instanceof Api.Message)) return;
    await enqueue(mapMessage(raw));
  }, new EditedMessage({}));

  console.log('[listener] NewMessage + EditedMessage handlers registered');

  // H3 (#102): GramJS auto-reconnects silently but never replays the updates
  // missed while disconnected — check pts drift on every (re)connection.
  // Connection-state changes are dispatched as UpdateConnectionState (from
  // telegram/network, not a TL Api class). A handler registered WITHOUT an
  // event builder receives the update instance ITSELF as its argument (Raw
  // .build() is the identity) — NOT wrapped in `{ update }`; the first cut of
  // this handler read `event.update` and never fired (wave-2 audit, proven
  // with a runtime probe against telegram 2.26.22).
  client.addEventHandler((event: unknown) => {
    if (event instanceof UpdateConnectionState && event.state === UpdateConnectionState.connected) {
      void checkPtsAndRecover(client);
    }
  });

  // DeletedMessage: mark as deleted in D1 — peer available for channels/supergroups only
  client.addEventHandler(async (event: DeletedMessageEvent) => {
    const peer = (event as unknown as { peer?: Api.TypePeer }).peer;
    if (!peer || event.deletedIds.length === 0) return; // private chat deletes have no peer context

    let tg_chat_id: string;
    try {
      ({ tg_chat_id } = resolvePeer(peer));
    } catch {
      return;
    }
    await notifyDeleted(tg_chat_id, event.deletedIds);
  }, new DeletedMessage({}));

  // Persist pts every minute (skips disk write when pts/qts haven't changed)
  const ptsInterval = setInterval(() => {
    void persistPts(client);
  }, 60_000);

  // Combined 30s poll (outbox + actions + config version); Worker skips Neon
  // when idle so Neon can scale to zero. Config refreshes only on version
  // change (or 6h safety fallback).
  const pollInterval = setInterval(() => { void pollWorker(client); }, 30_000);

  // Watchdog: probe Telegram every 5 min. If the response is stale for >20 min,
  // force exit so Fly restarts the machine. Guards against a zombie state where
  // GramJS's internal ping loop hangs on an unresolved Promise and autoReconnect
  // never fires (April 2026 incident — 9-day silent gap).
  let watchdogLastOkAt = Date.now();
  let shuttingDown = false;
  const watchdogInterval = setInterval(async () => {
    if (shuttingDown) return;
    let probeTimer: NodeJS.Timeout | undefined;
    // Attach a handler so the loser of the race (a late-rejecting invoke)
    // never becomes an unhandledRejection.
    const probe = client.invoke(new Api.updates.GetState());
    probe.catch(() => {});
    try {
      await Promise.race([
        probe,
        new Promise((_, rej) => { probeTimer = setTimeout(() => rej(new Error('probe timeout')), 30_000); }),
      ]);
      watchdogLastOkAt = Date.now();
    } catch (err) {
      console.error('[watchdog] probe failed:', err instanceof Error ? err.message : String(err));
    } finally {
      if (probeTimer) clearTimeout(probeTimer);
    }
    if (shuttingDown) return;
    const staleMin = Math.round((Date.now() - watchdogLastOkAt) / 60_000);
    if (staleMin > 20) {
      console.error(`[watchdog] Telegram silent ${staleMin}min — exiting for Fly restart`);
      await persistBuffer(); // H4 (#103): keep undelivered messages for the next boot
      process.exit(1);
    }
  }, 5 * 60 * 1000);

  // 6. Graceful shutdown on SIGTERM (Fly sends this before killing the container)
  process.on('SIGTERM', () => {
    console.log('[listener] SIGTERM received, flushing buffer and exiting');
    shuttingDown = true;
    if (flushTimer) clearTimeout(flushTimer);
    clearInterval(ptsInterval);
    clearInterval(pollInterval);
    clearInterval(watchdogInterval);
    // Drain entire buffer (flushBuffer only takes 100 at a time), with a 25s
    // deadline — fly.toml sets kill_timeout=30 so Fly actually waits for this
    // (its default 5s used to cut the old 4s drain painfully close).
    const drainAndExit = async () => {
      const deadline = new Promise<void>(resolve => setTimeout(resolve, 25_000));
      const drain = async () => { while (bufferStore.pending() > 0) await flushBuffer(); };
      await Promise.race([drain(), deadline]);
      await persistBuffer(); // H4 (#103): anything undelivered survives the restart
      await client.disconnect().catch(() => {});
      process.exit(0);
    };
    void drainAndExit();
  });

  // 7. Keep process alive indefinitely
  await new Promise<never>(() => {});
}

// Only run as the entry point — keeps the module importable (its pure parts
// are tested via buffer-store.ts / state-io.ts; #106).
if (require.main === module) {
  main().catch((err: unknown) => {
    console.error('[listener] fatal error:', err instanceof Error ? err.message : String(err));
    // H4 (#103): best-effort — persist undelivered messages before exiting.
    // Only when there IS something to persist: a fatal error before the boot
    // restore would otherwise clobber the previous run's pending buffer file
    // with '[]' (wave-2 audit).
    if (bufferStore.pending() > 0) {
      try {
        fs.writeFileSync(BUFFER_FILE, JSON.stringify(bufferStore.snapshot()));
      } catch {
        // nothing more we can do from a fatal path
      }
    }
    process.exit(1);
  });
}

