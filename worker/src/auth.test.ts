import { afterEach, describe, expect, it, vi } from 'vitest';
import { authenticate, authenticateMcp, timingSafeTokenEqual } from './auth';
import * as helpers from './helpers';
import type { Env } from './types';

function envWithToken(token: string): Env {
  return { INGEST_TOKEN: token } as unknown as Env;
}

function requestWithToken(token: string | null): Request {
  const headers = new Headers();
  if (token !== null) headers.set('X-Ingest-Token', token);
  return new Request('https://worker.test/search?q=hi', { headers });
}

describe('timingSafeTokenEqual()', () => {
  it('accepts equal strings', async () => {
    await expect(timingSafeTokenEqual('a'.repeat(64), 'a'.repeat(64))).resolves.toBe(true);
  });

  it('rejects different strings of equal length', async () => {
    await expect(timingSafeTokenEqual('a'.repeat(64), 'b'.repeat(64))).resolves.toBe(false);
  });

  it('rejects different lengths without comparing', async () => {
    await expect(timingSafeTokenEqual('short', 'short-but-longer')).resolves.toBe(false);
  });

  it('accepts two empty strings', async () => {
    await expect(timingSafeTokenEqual('', '')).resolves.toBe(true);
  });
});

describe('authenticate() (non-MCP routes)', () => {
  const TOKEN = 't'.repeat(64);

  it('returns null for the correct X-Ingest-Token', async () => {
    await expect(authenticate(requestWithToken(TOKEN), envWithToken(TOKEN))).resolves.toBeNull();
  });

  it('returns a 401 JSON response for a wrong token', async () => {
    const res = await authenticate(requestWithToken('wrong-token'), envWithToken(TOKEN));
    expect(res).not.toBeNull();
    expect(res!.status).toBe(401);
    expect(await res!.json()).toEqual({ ok: false, error: 'Unauthorized' });
  });

  it('returns a 401 when the header is missing', async () => {
    const res = await authenticate(requestWithToken(null), envWithToken(TOKEN));
    expect(res).not.toBeNull();
    expect(res!.status).toBe(401);
  });
});

describe('authenticateMcp() (agent token expiry + waitUntil)', () => {
  const MASTER = 'm'.repeat(64);
  const AGENT_RAW = 'agent-secret-token';

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function mcpRequest(token: string): Request {
    return new Request('https://worker.test/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
  }

  function makeEnv(): Env {
    return { MASTER_TOKEN: MASTER, DATABASE_URL: 'postgres://unused' } as unknown as Env;
  }

  function mockTokenRow(expiresAt: string | number | null) {
    const updatePromise = Promise.resolve([]);
    const sqlMock = vi.fn()
      .mockResolvedValueOnce([
        {
          id: 7n,
          expires_at: expiresAt,
          last_used_at: null,
          role_id: 3n,
          name: 'reader',
          read_mode: 'all',
          read_labels: null,
          read_chat_ids: null,
          can_send: 0,
          can_edit: 0,
          can_delete: 0,
          can_forward: 0,
          write_chat_types: null,
          write_labels: null,
          write_chat_ids: null,
        },
      ])
      .mockReturnValueOnce(updatePromise);

    vi.spyOn(helpers, 'getSql').mockReturnValue(sqlMock as unknown as ReturnType<typeof helpers.getSql>);
    return { sqlMock, updatePromise };
  }

  it('rejects an expired agent token when expires_at is a BIGINT numeric string', async () => {
    const pastEpochStr = String(Math.floor(Date.now() / 1000) - 60);
    mockTokenRow(pastEpochStr);
    const waitUntil = vi.fn();

    const res = await authenticateMcp(mcpRequest(AGENT_RAW), makeEnv(), null, 'primary', waitUntil);
    expect('error' in res).toBe(true);
    if ('error' in res) {
      expect(res.error.status).toBe(401);
      expect(await res.error.json()).toEqual({ ok: false, error: 'Token expired' });
    }
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it('accepts an unexpired token (string expires_at) and registers last_used_at via waitUntil', async () => {
    const futureEpochStr = String(Math.floor(Date.now() / 1000) + 3600);
    const { sqlMock } = mockTokenRow(futureEpochStr);
    const waitUntil = vi.fn();

    const res = await authenticateMcp(mcpRequest(AGENT_RAW), makeEnv(), null, 'primary', waitUntil);
    expect('ctx' in res).toBe(true);
    if ('ctx' in res) {
      expect(res.ctx.token_id).toBe(7n);
      expect(res.ctx.role?.name).toBe('reader');
    }
    expect(sqlMock).toHaveBeenCalledTimes(2);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    await waitUntil.mock.calls[0][0];
  });

  it('accepts a non-expiring token (expires_at: null) and registers last_used_at via waitUntil', async () => {
    mockTokenRow(null);
    const waitUntil = vi.fn();

    const res = await authenticateMcp(mcpRequest(AGENT_RAW), makeEnv(), null, 'primary', waitUntil);
    expect('ctx' in res).toBe(true);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    await waitUntil.mock.calls[0][0];
  });

  it('fails closed when expires_at is a non-finite string', async () => {
    mockTokenRow('not-a-timestamp');
    const waitUntil = vi.fn();

    const res = await authenticateMcp(mcpRequest(AGENT_RAW), makeEnv(), null, 'primary', waitUntil);
    expect('error' in res).toBe(true);
    if ('error' in res) {
      expect(res.error.status).toBe(401);
      expect(await res.error.json()).toEqual({ ok: false, error: 'Token expired' });
    }
    expect(waitUntil).not.toHaveBeenCalled();
  });
});
