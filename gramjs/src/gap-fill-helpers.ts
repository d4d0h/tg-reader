import { Api } from 'telegram';
import { resolveSenderId } from './utils';

/** Extracts the bare numeric chat ID string from a Telegram Peer. */
export function extractPeerChatId(peer: Api.TypePeer | null | undefined): string | undefined {
  return resolveSenderId(peer);
}

/** Returns a peer-kind-qualified key so user/group/channel IDs never collide across kinds. */
function peerKindKey(peer: Api.TypePeer | null | undefined): string | undefined {
  if (!peer) return undefined;
  if (peer instanceof Api.PeerUser) return `u:${peer.userId}`;
  if (peer instanceof Api.PeerChat) return `g:${peer.chatId}`;
  if (peer instanceof Api.PeerChannel) return `c:${peer.channelId}`;
  return undefined;
}

/**
 * Finds the Unix timestamp of a dialog's topMessage in a GetDialogs response.
 * Matches message ID, peer kind, and peer ID because Telegram channel message
 * IDs are scoped per-channel and numeric IDs can overlap across peer kinds.
 */
export function findTopMessageDate(
  messages: ReadonlyArray<Api.TypeMessage>,
  peer: Api.TypePeer,
  topMessageId: number,
): number | undefined {
  if (topMessageId <= 0) return undefined;
  const targetKey = peerKindKey(peer);
  if (!targetKey) return undefined;
  for (const m of messages) {
    if (!(m instanceof Api.Message || m instanceof Api.MessageService)) continue;
    if (m.id !== topMessageId) continue;
    if (peerKindKey(m.peerId) !== targetKey) continue;
    return typeof m.date === 'number' ? m.date : undefined;
  }
  return undefined;
}

/**
 * Returns true when a dialog's newest message is already at or before GAP_START_TS,
 * meaning GetHistory would immediately hit `raw.date <= GAP_START_TS` with zero writes.
 * Fail-safe: returns false when topMessageDate is unknown.
 */
export function shouldSkipDialog(topMessageDate: number | undefined, gapStartTs: number): boolean {
  return topMessageDate !== undefined && topMessageDate <= gapStartTs;
}
