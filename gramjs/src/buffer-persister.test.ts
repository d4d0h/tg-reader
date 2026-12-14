import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCoalescingPersister } from './buffer-persister';

describe('createCoalescingPersister', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('coalesces a burst of 100 schedule() calls into a single disk write', async () => {
    let snapshot = 0;
    const written: number[] = [];
    const persister = createCoalescingPersister({
      debounceMs: 250,
      write: async () => {
        written.push(snapshot);
      },
    });

    for (let i = 1; i <= 100; i++) {
      snapshot = i;
      persister.schedule();
    }

    expect(written).toEqual([]);
    await vi.advanceTimersByTimeAsync(250);
    expect(written).toEqual([100]);
  });

  it('uses a non-resetting window so sustained traffic cannot starve disk persistence', async () => {
    let snapshot = 0;
    const written: number[] = [];
    const persister = createCoalescingPersister({
      debounceMs: 250,
      write: async () => {
        written.push(snapshot);
      },
    });

    // 10 messages spaced 50ms apart (total 450ms) -> must write at t=250ms, not wait forever
    for (let i = 1; i <= 10; i++) {
      snapshot = i;
      persister.schedule();
      if (i < 10) await vi.advanceTimersByTimeAsync(50);
    }

    expect(written.length).toBeGreaterThanOrEqual(1);
    expect(written[0]).toBeLessThan(10);

    await vi.advanceTimersByTimeAsync(300);
    expect(written[written.length - 1]).toBe(10);
  });

  it('flush() cancels pending debounce timer and writes immediately', async () => {
    let snapshot = 0;
    const written: number[] = [];
    const persister = createCoalescingPersister({
      debounceMs: 250,
      write: async () => {
        written.push(snapshot);
      },
    });

    for (let i = 1; i <= 50; i++) {
      snapshot = i;
      persister.schedule();
    }
    expect(written).toEqual([]);

    // Buffer emptied by flush -> flush() cancels debounce and writes once immediately
    snapshot = 0;
    await persister.flush();
    expect(written).toEqual([0]);

    // Advancing past the old 250ms timer does NOT trigger a redundant write
    await vi.advanceTimersByTimeAsync(500);
    expect(written).toEqual([0]);
  });

  it('serializes writes and waits for a follow-up write when flush() arrives mid-write', async () => {
    let inFlightCount = 0;
    let maxConcurrent = 0;
    let snapshot = 'v1';
    const written: string[] = [];
    let releaseFirst!: () => void;

    const persister = createCoalescingPersister({
      debounceMs: 100,
      write: async () => {
        inFlightCount++;
        maxConcurrent = Math.max(maxConcurrent, inFlightCount);
        const snap = snapshot;
        if (written.length === 0) {
          await new Promise<void>(resolve => { releaseFirst = resolve; });
        }
        written.push(snap);
        inFlightCount--;
      },
    });

    persister.schedule();
    await vi.advanceTimersByTimeAsync(100); // write #1 starts with 'v1'
    expect(inFlightCount).toBe(1);

    // State changes to 'v2' and flush() is called while write #1 is still in flight
    snapshot = 'v2';
    let flushResolved = false;
    const flushPromise = persister.flush().then(() => { flushResolved = true; });

    await Promise.resolve();
    expect(flushResolved).toBe(false);

    releaseFirst();
    await flushPromise;

    expect(flushResolved).toBe(true);
    expect(maxConcurrent).toBe(1);
    expect(written).toEqual(['v1', 'v2']);
  });

  it('resolves flush() promptly even when a new schedule() arrives during flush write', async () => {
    let snapshot = 'flushed';
    const written: string[] = [];
    let releaseWrite!: () => void;

    const persister = createCoalescingPersister({
      debounceMs: 250,
      write: async () => {
        const snap = snapshot;
        if (written.length === 0) {
          await new Promise<void>(resolve => { releaseWrite = resolve; });
        }
        written.push(snap);
      },
    });

    const flushPromise = persister.flush();
    // New message arrives while flush write is in flight
    snapshot = 'after-flush';
    persister.schedule();

    releaseWrite();
    await flushPromise; // Must resolve without waiting 250ms for 'after-flush'
    expect(written).toEqual(['flushed']);

    // Coalesced follow-up write runs after 250ms
    await vi.advanceTimersByTimeAsync(250);
    expect(written).toEqual(['flushed', 'after-flush']);
  });

  it('recovers cleanly if write() throws', async () => {
    let calls = 0;
    const persister = createCoalescingPersister({
      debounceMs: 50,
      write: async () => {
        calls++;
        if (calls === 1) throw new Error('ENOSPC');
      },
    });

    await persister.flush();
    await persister.flush();
    expect(calls).toBe(2);
  });

  it('cancel() cancels a pending debounced write', async () => {
    const writes: number[] = [];
    const persister = createCoalescingPersister({
      debounceMs: 100,
      write: async () => { writes.push(1); },
    });

    persister.schedule();
    persister.cancel();
    await vi.advanceTimersByTimeAsync(500);
    expect(writes).toEqual([]);
  });

  it('serializes concurrent flush() calls and resolves both after latest state is written', async () => {
    let snapshot = 'a';
    let inFlight = 0;
    let maxConcurrent = 0;
    const written: string[] = [];
    let releaseFirst!: () => void;

    const persister = createCoalescingPersister({
      debounceMs: 100,
      write: async () => {
        inFlight++;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        const snap = snapshot;
        if (written.length === 0) {
          await new Promise<void>(resolve => { releaseFirst = resolve; });
        }
        written.push(snap);
        inFlight--;
      },
    });

    const p1 = persister.flush();
    snapshot = 'b';
    const p2 = persister.flush();

    releaseFirst();
    await Promise.all([p1, p2]);
    expect(maxConcurrent).toBe(1);
    expect(written).toEqual(['a', 'b']);
  });
});
