import { describe, expect, it } from 'vitest';
import { Api } from 'telegram';
import bigInt from 'big-integer';
import { extractPeerChatId, findTopMessageDate, shouldSkipDialog } from './gap-fill-helpers';

describe('extractPeerChatId()', () => {
  it('extracts user, chat, and channel peer IDs as strings', () => {
    expect(extractPeerChatId(new Api.PeerUser({ userId: bigInt(111) }))).toBe('111');
    expect(extractPeerChatId(new Api.PeerChat({ chatId: bigInt(222) }))).toBe('222');
    expect(extractPeerChatId(new Api.PeerChannel({ channelId: bigInt(333) }))).toBe('333');
  });

  it('returns undefined for nullish peers', () => {
    expect(extractPeerChatId(null)).toBeUndefined();
    expect(extractPeerChatId(undefined)).toBeUndefined();
  });
});

describe('findTopMessageDate()', () => {
  it('matches message id, peer kind, and peer id so channel/user IDs never collide', () => {
    const chA = new Api.PeerChannel({ channelId: bigInt(1001) });
    const chB = new Api.PeerChannel({ channelId: bigInt(2002) });
    const userSameId = new Api.PeerUser({ userId: bigInt(1001) });
    const msgChannelA = new Api.Message({
      id: 42,
      peerId: chA,
      date: 1700000100,
      message: '',
    });
    const msgChannelB = new Api.Message({
      id: 42,
      peerId: chB,
      date: 1700000999,
      message: '',
    });

    expect(findTopMessageDate([msgChannelA, msgChannelB], chA, 42)).toBe(1700000100);
    expect(findTopMessageDate([msgChannelA, msgChannelB], chB, 42)).toBe(1700000999);
    expect(findTopMessageDate([msgChannelA, msgChannelB], userSameId, 42)).toBeUndefined();
  });

  it('supports Api.MessageService top messages and ignores MessageEmpty', () => {
    const chatPeer = new Api.PeerChat({ chatId: bigInt(555) });
    const empty = new Api.MessageEmpty({ id: 10 });
    const service = new Api.MessageService({
      id: 11,
      peerId: chatPeer,
      date: 1700000500,
      action: new Api.MessageActionChatDeleteUser({ userId: bigInt(1) }),
    });

    expect(findTopMessageDate([empty, service], chatPeer, 10)).toBeUndefined();
    expect(findTopMessageDate([empty, service], chatPeer, 11)).toBe(1700000500);
    expect(findTopMessageDate([empty, service], chatPeer, 0)).toBeUndefined();
  });
});

describe('shouldSkipDialog()', () => {
  const GAP_START = 1795046400;

  it('skips dialogs whose top message is at or before GAP_START_TS', () => {
    expect(shouldSkipDialog(GAP_START - 1, GAP_START)).toBe(true);
    expect(shouldSkipDialog(GAP_START, GAP_START)).toBe(true);
  });

  it('keeps dialogs whose top message is newer than GAP_START_TS or unknown', () => {
    expect(shouldSkipDialog(GAP_START + 1, GAP_START)).toBe(false);
    expect(shouldSkipDialog(undefined, GAP_START)).toBe(false);
  });
});
