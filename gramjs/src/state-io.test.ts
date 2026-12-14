import { beforeEach, describe, expect, it } from 'vitest';
import { createPtsStateIo, type FsLike } from './state-io';
import type * as Fs from 'fs';

// In-memory fs double: only the surface state-io uses.
function fakeFs(initial: Record<string, string> = {}): FsLike & { files: Map<string, string> } {
  const files = new Map<string, string>(Object.entries(initial));
  const fsLike = {
    promises: {
      async readFile(path: string): Promise<string> {
        if (!files.has(path)) {
          const e = new Error('ENOENT: no such file') as NodeJS.ErrnoException;
          e.code = 'ENOENT';
          throw e;
        }
        return files.get(path)!;
      },
      async writeFile(path: string, data: string): Promise<void> {
        files.set(path, data);
      },
      async rename(from: string, to: string): Promise<void> {
        if (!files.has(from)) {
          const e = new Error('ENOENT: no such file') as NodeJS.ErrnoException;
          e.code = 'ENOENT';
          throw e;
        }
        files.set(to, files.get(from)!);
        files.delete(from);
      },
    },
  } as unknown as FsLike;
  return Object.assign(fsLike, { files });
}

function fsWithReadError(code: string): FsLike {
  const fsLike = {
    promises: {
      async readFile(): Promise<string> {
        const e = new Error(code) as NodeJS.ErrnoException;
        e.code = code;
        throw e;
      },
      async writeFile(): Promise<void> { /* unused in this test */ },
      async rename(): Promise<void> { /* unused in this test */ },
    },
  } as unknown as FsLike;
  return fsLike;
}

describe('createPtsStateIo', () => {
  let fs: ReturnType<typeof fakeFs>;
  beforeEach(() => {
    fs = fakeFs();
  });

  it('reports missing for a first boot', async () => {
    const io = createPtsStateIo('/data/state.json', fs);
    expect(await io.load()).toEqual({ kind: 'missing' });
  });

  it('round-trips a saved state and defaults qts to 0 for old files', async () => {
    const io = createPtsStateIo('/data/state.json', fs);
    await io.save({ pts: 100, qts: 7 });
    expect(await io.load()).toEqual({ kind: 'ok', state: { pts: 100, qts: 7 } });

    fs.files.set('/data/state.json', JSON.stringify({ pts: 200 }));
    expect(await io.load()).toEqual({ kind: 'ok', state: { pts: 200, qts: 0 } });
  });

  it('writes atomically — no .tmp left behind and the target is never partial', async () => {
    const io = createPtsStateIo('/data/state.json', fs);
    await io.save({ pts: 5, qts: 1 });
    expect([...fs.files.keys()].filter(k => k.endsWith('.tmp'))).toEqual([]);
    expect(fs.files.get('/data/state.json')).toBe(JSON.stringify({ pts: 5, qts: 1 }));
  });

  it('concurrent saves do not lose each other to a shared tmp file (re-review)', async () => {
    const io = createPtsStateIo('/data/state.json', fs);
    await Promise.all(Array.from({ length: 20 }, (_, i) => io.save({ pts: 100 + i, qts: i })));
    expect([...fs.files.keys()].filter(k => k.endsWith('.tmp'))).toEqual([]);
    const loaded = await io.load();
    expect(loaded.kind).toBe('ok');
  });

  it('reports corrupt for truncated JSON', async () => {
    const fs2 = fakeFs({ '/data/state.json': '{"pts": 12' });
    const io = createPtsStateIo('/data/state.json', fs2);
    expect(await io.load()).toEqual({ kind: 'corrupt' });
  });

  it('reports corrupt for structurally invalid payloads', async () => {
    for (const bad of ['{}', '{"pts": "123"}', '{"pts": 0}', '["pts"]', 'null']) {
      const fs2 = fakeFs({ '/data/state.json': bad });
      const io = createPtsStateIo('/data/state.json', fs2);
      expect(await io.load()).toEqual({ kind: 'corrupt' });
    }
  });

  it('only ENOENT is a first boot — EACCES/EISDIR are corrupt, not missing (wave-2 audit)', async () => {
    for (const code of ['EACCES', 'EISDIR', 'EROFS']) {
      const io = createPtsStateIo('/data/state.json', fsWithReadError(code));
      expect(await io.load()).toEqual({ kind: 'corrupt' });
    }
  });

  it('saveIfChanged skips rewriting state.json when pts and qts are unchanged', async () => {
    let writes = 0;
    const base = fakeFs({ '/data/state.json': JSON.stringify({ pts: 500, qts: 12 }) });
    const countingFs = {
      promises: {
        readFile: base.promises.readFile,
        async writeFile(p: string, data: string) {
          writes++;
          return base.promises.writeFile(p, data);
        },
        rename: base.promises.rename,
      },
    } as unknown as FsLike;

    const io = createPtsStateIo('/data/state.json', countingFs);
    expect(await io.load()).toEqual({ kind: 'ok', state: { pts: 500, qts: 12 } });

    // Unchanged after load -> skip write
    expect(await io.saveIfChanged({ pts: 500, qts: 12 })).toBe(false);
    expect(writes).toBe(0);

    // pts changed -> writes once
    expect(await io.saveIfChanged({ pts: 501, qts: 12 })).toBe(true);
    expect(writes).toBe(1);

    // Unchanged after save -> skip write
    expect(await io.saveIfChanged({ pts: 501, qts: 12 })).toBe(false);
    expect(writes).toBe(1);

    // qts changed -> writes once
    expect(await io.saveIfChanged({ pts: 501, qts: 13 })).toBe(true);
    expect(writes).toBe(2);

    // force=true writes even when unchanged
    expect(await io.saveIfChanged({ pts: 501, qts: 13 }, true)).toBe(true);
    expect(writes).toBe(3);
  });

  it('saveIfChanged retries on the next call if a write fails', async () => {
    let attempts = 0;
    const base = fakeFs();
    const flakyFs = {
      promises: {
        readFile: base.promises.readFile,
        async writeFile(p: string, data: string) {
          attempts++;
          if (attempts === 1) throw new Error('EIO');
          return base.promises.writeFile(p, data);
        },
        rename: base.promises.rename,
      },
    } as unknown as FsLike;

    const io = createPtsStateIo('/data/state.json', flakyFs);
    await expect(io.saveIfChanged({ pts: 10, qts: 1 })).rejects.toThrow('EIO');
    // Cached state must NOT have advanced on failure, so retry actually writes
    expect(await io.saveIfChanged({ pts: 10, qts: 1 })).toBe(true);
    expect(attempts).toBe(2);
    expect(await io.load()).toEqual({ kind: 'ok', state: { pts: 10, qts: 1 } });
  });
});
