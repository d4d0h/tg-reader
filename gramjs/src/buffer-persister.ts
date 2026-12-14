// ---------------------------------------------------------------------------
// Coalescing buffer persister
//
// Replaces the unbounded Promise chain in listener.ts that queued one full
// JSON.stringify + writeFile + rename per incoming message during bursts.
//
// Guarantees:
//  1. At most one write() is in flight at any time (serialized — preserves
//     H4 #103 atomic tmp+rename safety).
//  2. Rapid schedule() bursts coalesce into a single write within debounceMs
//     (non-resetting leading window so sustained traffic cannot starve disk
//     persistence).
//  3. Explicit flush() cancels any pending timer and resolves ONLY after a
//     write that started at or after the flush() call has finished — used by
//     bufferStore.flush(), SIGTERM, watchdog, and FLOOD_WAIT exits.
// ---------------------------------------------------------------------------

export interface CoalescingPersisterOptions {
  write: () => Promise<void>;
  debounceMs?: number;
}

export interface CoalescingPersister {
  /** Schedule a coalesced persistence write (fire-and-forget safe). */
  schedule: () => void;
  /** Flush immediately, resolving once the latest state is written to disk. */
  flush: () => Promise<void>;
  /** Cancel any pending timer (does not abort an in-flight write). */
  cancel: () => void;
}

export function createCoalescingPersister(options: CoalescingPersisterOptions): CoalescingPersister {
  const debounceMs = options.debounceMs ?? 250;

  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;
  let dirty = false;
  let immediate = false;
  let generation = 0;
  let persistedGen = 0;
  let waiters: Array<{ targetGen: number; resolve: () => void }> = [];

  function resolveSatisfied(upToGen: number): void {
    if (waiters.length === 0) return;
    const remaining: Array<{ targetGen: number; resolve: () => void }> = [];
    for (const w of waiters) {
      if (w.targetGen <= upToGen) {
        w.resolve();
      } else {
        remaining.push(w);
      }
    }
    waiters = remaining;
  }

  function armTimer(): void {
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      void pump();
    }, debounceMs);
  }

  async function pump(): Promise<void> {
    if (inFlight) return;
    inFlight = true;
    try {
      while (dirty) {
        const startedGen = generation;
        dirty = false;
        immediate = false;
        try {
          await options.write();
        } catch {
          // Caller's write() is expected to log errors; never jam the pump or
          // leave flush() waiters hanging on a failed disk write.
        }
        persistedGen = startedGen;
        resolveSatisfied(persistedGen);

        if (dirty && !immediate) {
          // New schedule() calls arrived while write() was in flight; coalesce
          // them into one timer tick instead of spinning tightly on disk.
          armTimer();
          break;
        }
      }
    } finally {
      inFlight = false;
      // Defensive: if a flush() raced right as the loop exited, re-enter once.
      if (dirty && immediate) {
        void pump();
      } else if (!dirty) {
        resolveSatisfied(generation);
      }
    }
  }

  function schedule(): void {
    generation++;
    dirty = true;
    if (!inFlight && timer === null) {
      armTimer();
    }
  }

  function flush(): Promise<void> {
    generation++;
    const targetGen = generation;
    dirty = true;
    immediate = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    return new Promise<void>(resolve => {
      waiters.push({ targetGen, resolve });
      if (!inFlight) {
        void pump();
      }
    });
  }

  function cancel(): void {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  return { schedule, flush, cancel };
}
