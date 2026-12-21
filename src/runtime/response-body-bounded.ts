export type DeclaredContentLengthVerdict = 'ok' | 'invalid' | 'too_large';

/** Validate an optional Content-Length header strictly as a non-negative safe integer within `maxBytes`. */
export function checkDeclaredContentLength(res: Response, maxBytes: number): DeclaredContentLengthVerdict {
  const rawLength = res.headers.get('content-length');
  if (rawLength === null) return 'ok';
  const trimmed = rawLength.trim();
  if (!/^(?:0|[1-9]\d*)$/.test(trimmed)) {
    return 'invalid';
  }
  const declared = Number(trimmed);
  if (!Number.isSafeInteger(declared)) {
    return 'invalid';
  }
  return declared > maxBytes ? 'too_large' : 'ok';
}

/** Byte-budgeted body read for Worker and parent-side HTTP responses. */
export async function readResponseBodyBounded(res: Response, maxBytes: number): Promise<Uint8Array> {
  const lengthVerdict = checkDeclaredContentLength(res, maxBytes);
  if (lengthVerdict !== 'ok') {
    await res.body?.cancel().catch(() => {});
    throw new Error(
      lengthVerdict === 'invalid'
        ? 'aiapp-core: invalid content-length header'
        : `aiapp-core: loader gateway response exceeds the ${String(maxBytes)} byte limit`,
    );
  }
  const reader = res.body?.getReader();
  if (reader === undefined) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const read = await reader.read();
      if (read.done) break;
      total += read.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`aiapp-core: loader gateway response exceeds the ${String(maxBytes)} byte limit`);
      }
      chunks.push(read.value);
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
