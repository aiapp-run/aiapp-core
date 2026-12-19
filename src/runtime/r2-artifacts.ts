import type { HostedArtifactFace } from './hosted-entry.js';

const SHA256_DIGEST_RE = /^sha256:([0-9a-f]{64})$/;
const ARTIFACT_PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

export interface R2ArtifactOptions {
  readonly prefix?: string;
}

export interface PutVerifiedR2ArtifactOptions extends R2ArtifactOptions {
  readonly expectedByteSize?: number;
  readonly contentType?: string;
}

export interface R2ObjectBodyLike {
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface R2PutOptionsLike {
  readonly httpMetadata?: {
    readonly contentType?: string;
  };
  readonly customMetadata?: Record<string, string>;
}

export interface R2BucketLike {
  get(key: string): Promise<R2ObjectBodyLike | null>;
  put(key: string, value: Uint8Array, options?: R2PutOptionsLike): Promise<unknown>;
  head(key: string): Promise<unknown | null>;
}

function digestHex(digest: string): string {
  if (typeof digest !== 'string') {
    throw new TypeError('Expected a lowercase sha256 digest');
  }
  const match = SHA256_DIGEST_RE.exec(digest);
  const hex = match?.[1];
  if (hex === undefined) {
    throw new TypeError('Expected a lowercase sha256 digest');
  }
  return hex;
}

function artifactPrefix(prefix: string | undefined): string {
  const resolved = prefix === undefined ? 'artifacts' : prefix;
  if (typeof resolved !== 'string' || !ARTIFACT_PREFIX_RE.test(resolved)) {
    throw new TypeError('Expected a safe R2 artifact prefix');
  }
  return resolved;
}

export function r2ArtifactKey(digest: string, prefix?: string): string {
  const hex = digestHex(digest);
  return `${artifactPrefix(prefix)}/${hex}`;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  return bytesToHex(new Uint8Array(digest));
}

export function createR2ArtifactFace(
  bucket: R2BucketLike,
  options: R2ArtifactOptions = {},
): HostedArtifactFace {
  return {
    async loadArtifact(digest: string): Promise<Uint8Array | null> {
      let key: string;
      try {
        key = r2ArtifactKey(digest, options.prefix);
      } catch {
        return null;
      }

      try {
        const object = await bucket.get(key);
        if (object === null) return null;
        const bytes = new Uint8Array(await object.arrayBuffer());
        const actualDigest = `sha256:${await sha256Hex(bytes)}`;
        return actualDigest === digest ? bytes : null;
      } catch {
        return null;
      }
    },
  };
}

export async function putVerifiedR2Artifact(
  bucket: R2BucketLike,
  expectedDigest: string,
  bytes: Uint8Array,
  options: PutVerifiedR2ArtifactOptions = {},
): Promise<void> {
  const key = r2ArtifactKey(expectedDigest, options.prefix);
  const snapshot = new Uint8Array(bytes);
  if (
    options.expectedByteSize !== undefined &&
    (!Number.isSafeInteger(options.expectedByteSize) || options.expectedByteSize < 0)
  ) {
    throw new RangeError('Expected byte size must be a nonnegative safe integer');
  }
  if (options.expectedByteSize !== undefined && snapshot.byteLength !== options.expectedByteSize) {
    throw new TypeError('Artifact byte size does not match the expected size');
  }

  const actualDigest = `sha256:${await sha256Hex(snapshot)}`;
  if (actualDigest !== expectedDigest) {
    throw new TypeError('Artifact bytes do not match the expected digest');
  }

  await bucket.put(key, snapshot, {
    httpMetadata: { contentType: options.contentType ?? 'application/octet-stream' },
    customMetadata: { digest: expectedDigest },
  });
}
