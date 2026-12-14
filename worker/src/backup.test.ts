import { describe, expect, it, vi } from 'vitest';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { BACKUP_BATCH_SIZE, streamMessages, uploadGzipMultipartBackup } from './index';

function createFakeMultipartBucket() {
  const uploads: Array<{
    key: string;
    contentType?: string;
    parts: Array<{ partNumber: number; bytes: Uint8Array }>;
    completed: boolean;
    aborted: boolean;
  }> = [];

  const bucket = {
    async createMultipartUpload(key: string, opts?: R2MultipartOptions) {
      const record = {
        key,
        contentType: (opts?.httpMetadata as R2HTTPMetadata | undefined)?.contentType,
        parts: [] as Array<{ partNumber: number; bytes: Uint8Array }>,
        completed: false,
        aborted: false,
      };
      uploads.push(record);
      return {
        async uploadPart(partNumber: number, value: Uint8Array) {
          // Copy because caller reuses its fixed part buffer after awaiting uploadPart
          record.parts.push({ partNumber, bytes: new Uint8Array(value) });
          return { partNumber, etag: `etag-${partNumber}` };
        },
        async complete() {
          record.completed = true;
          return {} as R2Object;
        },
        async abort() {
          record.aborted = true;
        },
      };
    },
  } as unknown as R2Bucket;

  return { bucket, uploads };
}

async function gunzipParts(parts: Array<{ bytes: Uint8Array }>): Promise<string> {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const p of parts) controller.enqueue(p.bytes);
      controller.close();
    },
  }).pipeThrough(new DecompressionStream('gzip'));

  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(out);
}

describe('uploadGzipMultipartBackup', () => {
  it('streams NDJSON through gzip into uniform parts and round-trips losslessly', async () => {
    const { bucket, uploads } = createFakeMultipartBucket();

    // Build enough semi-random lines so compressed output spans multiple uniform parts
    const lines: string[] = [];
    for (let i = 0; i < 400; i++) {
      lines.push(
        JSON.stringify({
          id: i + 1,
          tg_chat_id: String(100000 + (i % 7)),
          text: `msg-${i}-${(i * 2654435761).toString(36)}-${((i + 17) * 2246822519).toString(36)}`,
        }) + '\n',
      );
    }

    async function* gen() {
      for (const line of lines) yield line;
    }

    const partSize = 1024;
    const res = await uploadGzipMultipartBackup(bucket, 'backup-2026-12-14.ndjson.gz', gen(), partSize);

    expect(res.rowCount).toBe(lines.length);
    expect(res.parts).toBeGreaterThan(2);
    expect(uploads).toHaveLength(1);

    const up = uploads[0]!;
    expect(up.key).toBe('backup-2026-12-14.ndjson.gz');
    expect(up.contentType).toBe('application/gzip');
    expect(up.completed).toBe(true);
    expect(up.aborted).toBe(false);

    // Every non-trailing part MUST be strictly equal to partSize (R2 uniform-part invariant)
    for (let i = 0; i < up.parts.length - 1; i++) {
      expect(up.parts[i]!.partNumber).toBe(i + 1);
      expect(up.parts[i]!.bytes.byteLength).toBe(partSize);
    }
    const lastPart = up.parts[up.parts.length - 1]!;
    expect(lastPart.bytes.byteLength).toBeGreaterThan(0);
    expect(lastPart.bytes.byteLength).toBeLessThanOrEqual(partSize);

    // Decompressing concatenated parts reproduces the exact NDJSON byte-for-byte
    const restored = await gunzipParts(up.parts);
    expect(restored).toBe(lines.join(''));
  });

  it('skips creating a multipart upload when the archive has zero rows', async () => {
    const { bucket, uploads } = createFakeMultipartBucket();
    async function* empty() {
      // yields nothing
    }

    const res = await uploadGzipMultipartBackup(bucket, 'backup-2026-12-14.ndjson.gz', empty(), 1024);
    expect(res).toEqual({ rowCount: 0, parts: 0, compressedBytes: 0 });
    expect(uploads).toHaveLength(0);
  });

  it('aborts the multipart upload if the source throws mid-stream', async () => {
    const { bucket, uploads } = createFakeMultipartBucket();
    async function* failing() {
      // Yield >512 KiB of low-compressibility payload across multiple 256 KiB
      // pull chunks so gzip flushes >= 1 multipart part before the error hits.
      for (let i = 0; i < 6000; i++) {
        yield JSON.stringify({
          id: i,
          text: `payload-${i}-${(i * 2654435761).toString(36)}-${((i + 31) * 2246822519).toString(36)}-${((i + 97) * 3266489917).toString(36)}`,
        }) + '\n';
      }
      throw new Error('Neon connection lost');
    }

    await expect(
      uploadGzipMultipartBackup(bucket, 'backup-2026-12-14.ndjson.gz', failing(), 512),
    ).rejects.toThrow('Neon connection lost');

    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.parts.length).toBeGreaterThanOrEqual(1);
    expect(uploads[0]!.completed).toBe(false);
    expect(uploads[0]!.aborted).toBe(true);
  });

  it('does not upload an empty trailing part when compressed output is an exact multiple of partSize', async () => {
    const sampleLines = [
      JSON.stringify({ id: 1, text: 'exact-boundary-check-line-1' }) + '\n',
      JSON.stringify({ id: 2, text: 'exact-boundary-check-line-2' }) + '\n',
    ];
    async function* makeGen() {
      for (const l of sampleLines) yield l;
    }

    // Measure compressed size first using a large partSize
    const probe = createFakeMultipartBucket();
    const measured = await uploadGzipMultipartBackup(probe.bucket, 'probe.gz', makeGen(), 65536);
    expect(measured.compressedBytes).toBeGreaterThan(0);

    // Now set partSize === compressedBytes (exact multiple: 1 full part, 0 remainder)
    const { bucket, uploads } = createFakeMultipartBucket();
    const res = await uploadGzipMultipartBackup(bucket, 'exact.gz', makeGen(), measured.compressedBytes);
    expect(res.parts).toBe(1);
    expect(uploads[0]!.parts).toHaveLength(1);
    expect(uploads[0]!.parts[0]!.bytes.byteLength).toBe(measured.compressedBytes);
    expect(await gunzipParts(uploads[0]!.parts)).toBe(sampleLines.join(''));
  });

  it('aborts upload and cancels source iterator when uploadPart fails mid-upload', async () => {
    let iteratorClosed = false;
    let aborted = false;
    let partCalls = 0;

    const bucket = {
      async createMultipartUpload() {
        return {
          async uploadPart(partNumber: number) {
            partCalls++;
            if (partCalls === 2) throw new Error('R2 503');
            return { partNumber, etag: `e-${partNumber}` };
          },
          async complete() { return {} as R2Object; },
          async abort() { aborted = true; },
        };
      },
    } as unknown as R2Bucket;

    async function* infiniteSource() {
      try {
        for (let i = 0; i < 20000; i++) {
          yield JSON.stringify({
            id: i,
            text: `msg-${i}-${(i * 2654435761).toString(36)}-${((i + 13) * 2246822519).toString(36)}`,
          }) + '\n';
        }
      } finally {
        iteratorClosed = true;
      }
    }

    await expect(
      uploadGzipMultipartBackup(bucket, 'fail-upload.gz', infiniteSource(), 512),
    ).rejects.toThrow('R2 503');

    expect(aborted).toBe(true);
    expect(iteratorClosed).toBe(true);
  });
});

describe('streamMessages', () => {
  it('uses batchSize 5000 by default and paginates with keyset id > lastId', async () => {
    expect(BACKUP_BATCH_SIZE).toBe(5000);

    const calls: unknown[][] = [];
    const fakeSql = vi.fn(async (_query: string, params: unknown[]) => {
      calls.push(params);
      if (params[0] === 0) {
        return Array.from({ length: 5000 }, (_, i) => ({ id: i + 1, text: `m${i + 1}` }));
      }
      if (params[0] === 5000) {
        return [{ id: 5001, text: 'last' }];
      }
      return [];
    }) as unknown as NeonQueryFunction<false, false>;

    const out: string[] = [];
    for await (const line of streamMessages(fakeSql)) {
      out.push(line);
    }

    expect(out).toHaveLength(5001);
    expect(calls).toEqual([
      [0, 5000],
      [5000, 5000],
    ]);
  });
});
