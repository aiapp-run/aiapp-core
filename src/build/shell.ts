// Static shell HTML constraints, static local CSS & small PNG inlining,
// closed-source assembled shell verification, and index.html assembly for the
// build layer.
//
// The shell is the only HTML a plugin may contribute and it must stay fully
// static: no script execution, no inline event handlers, no javascript: URLs,
// no external resources, no author-handwritten data: URLs, and no undeliverable
// local file references.
//
// Supported local static asset subset (shell exports only, never verbatim
// public-detail exports):
// 1. Local stylesheets (`<link rel="stylesheet" href="*.css">`) pointing to
//    UTF-8 `.css` files inside the plugin directory (static CSS subset — no
//    `@import`, `url(...)`, `image-set(...)`, `src(...)`, dynamic expressions,
//    or HTML breakout tokens), statically inlined into `<style>` blocks.
// 2. Small local brand PNGs via `<img src="*.png" ...>` and/or
//    `<link rel="icon" [type="image/png"] [sizes="WxH"] href="*.png">`, both
//    sharing one PNG resolver/validator (8-byte magic signature, IHDR/chunk/CRC
//    integrity, no trailing bytes after IEND, max 64 KiB per PNG, max 512x512
//    pixels, max 8 embedded PNGs and 128 KiB total raw PNG bytes per shell).
//    Validated PNGs are rewritten at build time into builder-controlled
//    `data:image/png;base64,...` URLs while preserving safe display attributes
//    (`alt`, `width`, `height`, `class`, `style`, `sizes`, etc.).
//
// Source vs. closed-source export (`buildPackageExport`) distinction:
// - Author source files NEVER allow `data:` URLs (not even `data:image/png`)
//   and NEVER allow the `exported-shell-png` marker comment.
// - When `buildPackageExport` inlines >= 1 PNG into a closed-source shell
//   export, it attaches a deterministic content-addressed marker comment
//   (`<!-- aiapp-core exported-shell-png source=sha256:... assets=sha256:... count=N -->`).
// - When `buildApp` reassembles a closed-source shell via `assembledExports`,
//   `validateAssembledShellHtml` verifies every static HTML rule, requires the
//   marker for any embedded `data:image/png;base64,...`, re-validates every
//   decoded PNG against the same limits, and checks exact count + digest match.
import { Buffer } from 'node:buffer';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { inflateSync } from 'node:zlib';

import { canonicalJson, ContractError, digestOf } from '../contracts/index.js';
import type { AppServiceRef, Digest } from '../contracts/index.js';
import { redactHostPaths } from './artifact-hygiene.js';

/** Conservative single-PNG raw byte limit (64 KiB). */
export const SHELL_PNG_MAX_BYTES = 64 * 1024;
/** Conservative total raw PNG byte budget across all embedded PNGs in one shell (128 KiB). */
export const SHELL_PNG_MAX_TOTAL_BYTES = 128 * 1024;
/** Maximum number of embedded PNG references (`<img>` + `<link rel="icon">`) in one shell. */
export const SHELL_PNG_MAX_COUNT = 8;
/** Conservative maximum PNG width in pixels (IHDR). */
export const SHELL_PNG_MAX_WIDTH = 512;
/** Conservative maximum PNG height in pixels (IHDR). */
export const SHELL_PNG_MAX_HEIGHT = 512;

/** Identifies the shell export being validated/assembled, for error messages. */
export interface ShellSourceContext {
  pluginId: string;
  pluginVersion: string;
  exportName: string;
  /** Absolute path of the shell source file (or `published:<key>` for assembled exports). */
  sourcePath: string;
}

export interface ShellValidationContext extends ShellSourceContext {
  /** Absolute path of the directory containing plugin.json. */
  pluginDir: string;
}

export interface ShellValidationOptions {
  /**
   * When true, valid local `<link rel="stylesheet" href="*.css">` references are
   * accepted (and inlined by `assembleShellAssets` / `assembleShellStylesheets`).
   * When false (default, used for verbatim exports like `public-detail`),
   * stylesheet links are rejected because no rewriting occurs and they would
   * otherwise 404 at runtime.
   */
  allowLocalStylesheets?: boolean;
  /**
   * When true, valid small local `<img src="*.png">` and `<link rel="icon" href="*.png">`
   * references are accepted (and inlined as builder-controlled `data:image/png;base64,...`
   * URLs by `assembleShellAssets` / `assembleShellStylesheets`). When false (default,
   * used for verbatim exports like `public-detail`), local PNG references are rejected
   * because no rewriting occurs and they would otherwise 404 at runtime.
   */
  allowLocalPngs?: boolean;
  /**
   * Optional set of declared same-origin route paths (e.g. `"/"`, `"/detail"`,
   * `"/guide/start"`) that `<a href="...">` navigation links (with optional
   * `#fragment`, no query string) may target. Resource-loading tags (`<link>`,
   * `<img>`, `<script>`, etc.) and undeclared routes remain strictly rejected.
   */
  allowedNavigationPaths?: ReadonlySet<string>;
}

/** Portable summary of a local stylesheet statically inlined during shell assembly. */
export interface InlinedStylesheet {
  /** Raw `href` value from the `<link>` tag. */
  href: string;
  /** POSIX path relative to `pluginDir` (never a machine-local absolute path). */
  relPath: string;
  /** Exact byte size of the inlined UTF-8 CSS file. */
  byteSize: number;
}

/** Portable summary of a validated small local PNG statically inlined during shell assembly. */
export interface InlinedPngAsset {
  /** HTML declaration kind (`'img'` for `<img src>`, `'link-icon'` for `<link rel="icon" href>`). */
  kind: 'img' | 'link-icon';
  /** Raw `src` or `href` attribute value from the source shell HTML. */
  sourceRef: string;
  /** POSIX path relative to `pluginDir` (never a machine-local absolute path). */
  relPath: string;
  /** Exact raw byte size of the validated PNG file. */
  byteSize: number;
  /** Validated PNG pixel width from IHDR. */
  width: number;
  /** Validated PNG pixel height from IHDR. */
  height: number;
  /** SHA-256 content digest (`sha256:<hex>`) of the raw PNG bytes. */
  digest: Digest;
}

/** Decoded metadata from a validated PNG binary payload. */
export interface ValidatedPngInfo {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  byteSize: number;
}

export type PngValidationResult =
  | { ok: true; info: ValidatedPngInfo }
  | { ok: false; error: string };

export interface PngValidationLimits {
  maxBytes?: number;
  maxWidth?: number;
  maxHeight?: number;
}

export interface AssembledShellStyles {
  html: string;
  inlinedStylesheets: InlinedStylesheet[];
  inlinedPngs: InlinedPngAsset[];
}

export type AssembledShellAssets = AssembledShellStyles;

/** Public view manifest injected into index.html when `app.views` is declared. */
export interface PublicViewManifestItem {
  id: string;
  label: string;
  url: string;
}

export interface PublicViewManifest {
  default: string;
  items: PublicViewManifestItem[];
}

/** One violation of the shell constraints, located in the source text. */
interface Violation {
  index: number;
  length: number;
  message: string;
}

interface AttrInfo {
  name: string;
  lowerName: string;
  /** True when the attribute has an `=`-assigned value. */
  assigned: boolean;
  /** Raw assigned value ("" when unassigned). */
  value: string;
  /** Span of the whole attribute (`name="value"`), for reports. */
  index: number;
  length: number;
}

interface TagInfo {
  name: string;
  start: number;
  end: number;
  wellFormed: boolean;
  attrs: AttrInfo[];
}

interface InlineStyleBlock {
  content: string;
  contentStart: number;
}

interface CommentInfo {
  text: string;
  start: number;
  end: number;
}

interface HtmlReplacement {
  start: number;
  end: number;
  replacement: string;
  stylesheet?: InlinedStylesheet;
  png?: InlinedPngAsset;
}

interface PngBudgetState {
  count: number;
  totalBytes: number;
}

interface ExportedShellPngMarker {
  sourceDigest: Digest;
  assetsDigest: Digest;
  count: number;
  index: number;
  length: number;
}

const SCRIPT_LIKE_RE = /<\/?script/gi;
const INLINE_EVENT_RAW_RE = /\son([a-z]+)\s*=/gi;
const INLINE_EVENT_NAME_RE = /^on[a-z]+$/i;
const JS_OR_VBS_URL_RE = /^(?:javascript|vbscript):/i;
const EXTERNAL_PREFIXES = ['http://', 'https://', '//'] as const;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const SAFE_NAV_SCHEME_RE = /^(?:mailto|tel):/i;
const CLIENT_HEX_RE = /^[0-9a-f]{64}$/;
const SNIPPET_MAX = 80;

const ALLOWED_STYLESHEET_LINK_ATTRS = new Set(['rel', 'href', 'type', 'media']);
const ALLOWED_ICON_LINK_ATTRS = new Set(['rel', 'href', 'type', 'sizes']);
const ALLOWED_CANONICAL_LINK_ATTRS = new Set(['rel', 'href']);
const CANONICAL_LINK_PATH_RE = /^\/(?:[A-Za-z0-9._~:@!$&'()*+,;=-]+(?:\/[A-Za-z0-9._~:@!$&'()*+,;=-]+)*)?$/;
const ALLOWED_IMG_ATTRS = new Set([
  'src',
  'alt',
  'width',
  'height',
  'title',
  'class',
  'id',
  'style',
  'decoding',
  'loading',
  'role',
  'hidden',
  'dir',
  'lang',
  'draggable',
  'tabindex',
  'slot',
  'part',
]);
const ALLOWED_IMG_DECODING = new Set(['async', 'sync', 'auto']);
const ALLOWED_IMG_LOADING = new Set(['eager', 'lazy']);
const ALLOWED_IMG_DRAGGABLE = new Set(['true', 'false']);
const ARIA_ATTR_RE = /^aria-[a-z][a-z0-9-]*$/;
const DATA_ATTR_RE = /^data-[a-z0-9_-]+$/;
const NON_NEG_INT_RE = /^\d+$/;
const ICON_SIZES_RE = /^(?:\d+x\d+)(?:\s+\d+x\d+)*$/i;
const MAX_IMG_ATTR_DIMENSION = 65_535;

const FORBIDDEN_RESOURCE_ATTRS = new Set(['srcset', 'poster', 'ping']);
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const PNG_CRITICAL_CHUNKS = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND']);
const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';
const BASE64_CANONICAL_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const EXPORTED_SHELL_PNG_MARKER_ANY_RE = /<!--\s*aiapp-core\s+exported-shell-png\b[\s\S]*?-->/gi;
const EXPORTED_SHELL_PNG_MARKER_EXACT_RE =
  /^<!-- aiapp-core exported-shell-png source=(sha256:[0-9a-f]{64}) assets=(sha256:[0-9a-f]{64}) count=([1-9][0-9]*) -->$/;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i += 1) {
    c = CRC32_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function isLegalPngColorBitDepth(colorType: number, bitDepth: number): boolean {
  switch (colorType) {
    case 0:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16;
    case 2:
    case 4:
    case 6:
      return bitDepth === 8 || bitDepth === 16;
    case 3:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8;
    default:
      return false;
  }
}

function expectedPngRawByteLength(
  width: number,
  height: number,
  colorType: number,
  bitDepth: number,
  interlace: number,
): number {
  const channels =
    colorType === 0
      ? 1
      : colorType === 2
        ? 3
        : colorType === 3
          ? 1
          : colorType === 4
            ? 2
            : 4;
  const bitsPerPixel = channels * bitDepth;
  if (interlace === 0) {
    return height * (1 + Math.ceil((width * bitsPerPixel) / 8));
  }
  // Adam7 interlace passes (ISO/IEC 15948 Section 8.2)
  const x0 = [0, 4, 0, 2, 0, 1, 0] as const;
  const dx = [8, 8, 4, 4, 2, 2, 1] as const;
  const y0 = [0, 0, 4, 0, 2, 0, 1] as const;
  const dy = [8, 8, 8, 4, 4, 2, 2] as const;
  let total = 0;
  for (let pass = 0; pass < 7; pass += 1) {
    const passW = width > x0[pass]! ? Math.floor((width - x0[pass]! - 1) / dx[pass]!) + 1 : 0;
    const passH = height > y0[pass]! ? Math.floor((height - y0[pass]! - 1) / dy[pass]!) + 1 : 0;
    if (passW > 0 && passH > 0) {
      total += passH * (1 + Math.ceil((passW * bitsPerPixel) / 8));
    }
  }
  return total;
}

/**
 * Strictly validate a PNG binary payload against ISO/IEC 15948 structure,
 * magic signature, chunk CRCs, IHDR metadata, zlib-inflatable IDAT scanlines,
 * trailing-byte absence, and conservative byte/dimension limits.
 */
export function validatePngBytes(
  bytes: Uint8Array,
  limits?: PngValidationLimits,
): PngValidationResult {
  const maxBytes = limits?.maxBytes ?? SHELL_PNG_MAX_BYTES;
  const maxWidth = limits?.maxWidth ?? SHELL_PNG_MAX_WIDTH;
  const maxHeight = limits?.maxHeight ?? SHELL_PNG_MAX_HEIGHT;

  if (bytes.byteLength === 0) {
    return { ok: false, error: 'PNG file is empty' };
  }
  if (bytes.byteLength > maxBytes) {
    return {
      ok: false,
      error: `PNG exceeds maximum byte size (${bytes.byteLength} bytes > ${maxBytes} bytes)`,
    };
  }
  if (bytes.byteLength < PNG_SIGNATURE.length) {
    return {
      ok: false,
      error: 'invalid PNG magic signature (expected 8-byte PNG header 89 50 4E 47 0D 0A 1A 0A)',
    };
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) {
      return {
        ok: false,
        error: 'invalid PNG magic signature (expected 8-byte PNG header 89 50 4E 47 0D 0A 1A 0A)',
      };
    }
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset: number = PNG_SIGNATURE.length;
  let chunkIndex = 0;
  let seenIhdr = false;
  let seenPlte = false;
  let seenIdat = false;
  let idatEnded = false;
  const idatSlices: Uint8Array[] = [];
  let totalIdatBytes = 0;
  let seenIend = false;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;

  while (offset < bytes.byteLength) {
    if (offset + 12 > bytes.byteLength) {
      return { ok: false, error: 'truncated PNG chunk header' };
    }
    const chunkLen = view.getUint32(offset, false);
    if (chunkLen > 0x7fffffff) {
      return { ok: false, error: 'invalid PNG chunk length' };
    }
    const typeStart = offset + 4;
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLen;
    const crcOffset = dataEnd;
    const nextOffset = crcOffset + 4;
    if (nextOffset > bytes.byteLength) {
      return { ok: false, error: 'truncated PNG chunk data' };
    }

    let chunkType = '';
    for (let i = 0; i < 4; i += 1) {
      const code = bytes[typeStart + i]!;
      if (!((code >= 65 && code <= 90) || (code >= 97 && code <= 122))) {
        return { ok: false, error: 'invalid non-ASCII PNG chunk type' };
      }
      chunkType += String.fromCharCode(code);
    }

    const expectedCrc = crc32(bytes, typeStart, dataEnd);
    const actualCrc = view.getUint32(crcOffset, false);
    if (expectedCrc !== actualCrc) {
      return { ok: false, error: `corrupted PNG chunk "${chunkType}" CRC` };
    }

    // Uppercase first byte indicates a critical chunk per PNG spec.
    if (bytes[typeStart]! < 97 && !PNG_CRITICAL_CHUNKS.has(chunkType)) {
      return { ok: false, error: `unsupported critical PNG chunk "${chunkType}"` };
    }

    if (chunkIndex === 0) {
      if (chunkType !== 'IHDR' || chunkLen !== 13) {
        return { ok: false, error: 'first PNG chunk must be a 13-byte IHDR' };
      }
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = bytes[dataStart + 8]!;
      colorType = bytes[dataStart + 9]!;
      const compression = bytes[dataStart + 10]!;
      const filter = bytes[dataStart + 11]!;
      interlace = bytes[dataStart + 12]!;

      if (width === 0 || height === 0) {
        return { ok: false, error: `PNG dimensions must be positive (got ${width}x${height})` };
      }
      if (width > maxWidth || height > maxHeight) {
        return {
          ok: false,
          error: `PNG dimensions ${width}x${height} exceed maximum allowed ${maxWidth}x${maxHeight}`,
        };
      }
      if (!isLegalPngColorBitDepth(colorType, bitDepth)) {
        return {
          ok: false,
          error: `invalid PNG colorType/bitDepth combination (${colorType}/${bitDepth})`,
        };
      }
      if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
        return { ok: false, error: 'invalid PNG IHDR compression/filter/interlace parameters' };
      }
      seenIhdr = true;
    } else if (chunkType === 'IHDR') {
      return { ok: false, error: 'duplicate PNG IHDR chunk' };
    } else if (chunkType === 'PLTE') {
      if (seenIdat) {
        return { ok: false, error: 'PNG PLTE chunk must appear before IDAT' };
      }
      if (chunkLen === 0 || chunkLen % 3 !== 0 || chunkLen > 768) {
        return { ok: false, error: 'invalid PNG PLTE chunk length' };
      }
      if (colorType === 0 || colorType === 4) {
        return { ok: false, error: 'PNG PLTE chunk is forbidden for grayscale color types' };
      }
      seenPlte = true;
    } else if (chunkType === 'IDAT') {
      if (idatEnded) {
        return { ok: false, error: 'PNG IDAT chunks must be consecutive' };
      }
      seenIdat = true;
      totalIdatBytes += chunkLen;
      if (chunkLen > 0) {
        idatSlices.push(bytes.subarray(dataStart, dataEnd));
      }
    } else if (chunkType === 'IEND') {
      if (chunkLen !== 0) {
        return { ok: false, error: 'PNG IEND chunk must have zero length' };
      }
      if (nextOffset !== bytes.byteLength) {
        return {
          ok: false,
          error: `PNG has ${bytes.byteLength - nextOffset} unexpected trailing byte(s) after IEND`,
        };
      }
      seenIend = true;
      offset = nextOffset;
      break;
    } else if (seenIdat) {
      idatEnded = true;
    }

    offset = nextOffset;
    chunkIndex += 1;
  }

  if (!seenIhdr) {
    return { ok: false, error: 'missing PNG IHDR chunk' };
  }
  if (colorType === 3 && !seenPlte) {
    return { ok: false, error: 'indexed-color PNG is missing required PLTE chunk' };
  }
  if (!seenIdat || totalIdatBytes === 0) {
    return { ok: false, error: 'PNG is missing image data (IDAT chunk)' };
  }
  if (!seenIend) {
    return { ok: false, error: 'PNG is missing terminating IEND chunk' };
  }

  // Verify the concatenated IDAT zlib stream decompresses cleanly to the exact
  // expected raw scanline length (rejects forged headers wrapping garbage or
  // decompression bombs).
  const expectedRawLen = expectedPngRawByteLength(width, height, colorType, bitDepth, interlace);
  const idatBuf = idatSlices.length === 1 ? idatSlices[0]! : Buffer.concat(idatSlices, totalIdatBytes);
  let inflated: Buffer;
  try {
    inflated = inflateSync(idatBuf, { maxOutputLength: expectedRawLen + 1 });
  } catch {
    return { ok: false, error: 'corrupted or undecodable PNG IDAT zlib image stream' };
  }
  if (inflated.byteLength !== expectedRawLen) {
    return {
      ok: false,
      error: `PNG IDAT decoded length (${inflated.byteLength}) does not match IHDR dimensions (${width}x${height}, expected ${expectedRawLen})`,
    };
  }

  return {
    ok: true,
    info: {
      width,
      height,
      bitDepth,
      colorType,
      byteSize: bytes.byteLength,
    },
  };
}

/** Compute the canonical digest over the ordered embedded PNG assets of a shell export. */
function computeExportedShellPngAssetsDigest(
  assets: readonly { kind: 'img' | 'link-icon'; digest: Digest }[],
): Digest {
  const manifest = assets.map((a) => `${a.kind}:${a.digest}`).join('\n');
  return digestOf(Buffer.from(manifest, 'utf8'));
}

/**
 * Attach the deterministic closed-source export provenance marker to an assembled
 * shell HTML containing >= 1 builder-inlined PNG. Distinguishes closed-source
 * `buildPackageExport` output unambiguously from author source files while
 * allowing `buildApp({ assembledExports })` to verify and reassemble without
 * provider source files.
 */
export function insertExportedShellPngMarker(
  html: string,
  rawShellDigest: Digest,
  inlinedPngs: readonly InlinedPngAsset[],
): string {
  if (inlinedPngs.length === 0) {
    return html;
  }
  const assetsDigest = computeExportedShellPngAssetsDigest(inlinedPngs);
  const marker = `<!-- aiapp-core exported-shell-png source=${rawShellDigest} assets=${assetsDigest} count=${inlinedPngs.length} -->`;
  return insertAssembledMarker(html, marker);
}

/** True when an HTML document carries a well-formed closed-source PNG export marker. */
export function hasExportedShellPngMarker(html: string): boolean {
  const { comments } = scanHtml(html);
  const matches = comments.filter((c) => /^<!--\s*aiapp-core\s+exported-shell-png\b/i.test(c.text));
  return matches.length === 1 && EXPORTED_SHELL_PNG_MARKER_EXACT_RE.test(matches[0]!.text);
}

/**
 * Validate static HTML against the build-time constraints.
 * Collects every violation and throws a single ContractError listing them all
 * with 1-based line/column positions and the offending text.
 */
export async function validateShellHtml(
  html: string,
  ctx: ShellValidationContext,
  options?: ShellValidationOptions,
): Promise<void> {
  await inspectShellHtml(html, ctx, {
    allowLocalStylesheets: options?.allowLocalStylesheets ?? false,
    allowLocalPngs: options?.allowLocalPngs ?? false,
    allowedNavigationPaths: options?.allowedNavigationPaths,
  });
}

/**
 * Validate shell HTML against the build-time static constraints and inline all
 * validated local `<link rel="stylesheet" href="*.css">` stylesheets and small
 * local PNGs (`<img src="*.png">` and `<link rel="icon" href="*.png">`) in
 * exact source order.
 *
 * When the shell contains no local stylesheets and no local PNGs, the returned
 * `html` string is bit-for-bit identical to the input.
 */
export async function assembleShellAssets(
  html: string,
  ctx: ShellValidationContext,
  options?: Pick<ShellValidationOptions, 'allowedNavigationPaths'>,
): Promise<AssembledShellAssets> {
  const replacements = await inspectShellHtml(html, ctx, {
    allowLocalStylesheets: true,
    allowLocalPngs: true,
    allowedNavigationPaths: options?.allowedNavigationPaths,
  });
  if (replacements.length === 0) {
    return { html, inlinedStylesheets: [], inlinedPngs: [] };
  }

  let cursor = 0;
  let out = '';
  const inlinedStylesheets: InlinedStylesheet[] = [];
  const inlinedPngs: InlinedPngAsset[] = [];
  for (const r of replacements) {
    out += html.slice(cursor, r.start);
    out += r.replacement;
    cursor = r.end;
    if (r.stylesheet !== undefined) {
      inlinedStylesheets.push(r.stylesheet);
    }
    if (r.png !== undefined) {
      inlinedPngs.push(r.png);
    }
  }
  out += html.slice(cursor);
  return { html: out, inlinedStylesheets, inlinedPngs };
}

/**
 * Backward-compatible alias for `assembleShellAssets`: validates shell HTML and
 * inlines validated local static `.css` stylesheets and small local `.png` assets.
 */
export async function assembleShellStylesheets(
  html: string,
  ctx: ShellValidationContext,
): Promise<AssembledShellStyles> {
  return assembleShellAssets(html, ctx);
}

/**
 * Validate an already-exported closed-source shell HTML (consumed via
 * `app.assembledExports` without provider source directories).
 *
 * Enforces every static HTML / CSS rule, rejects any un-inlined local file
 * paths or external URLs, and allows `data:image/png;base64,...` ONLY when:
 * 1. The document carries a single valid `exported-shell-png` marker emitted by
 *    `buildPackageExport`.
 * 2. Every embedded data URL sits on an allowed `<img src>` or `<link rel="icon" href>`
 *    with allowed attributes only.
 * 3. Every decoded PNG passes canonical base64 + `validatePngBytes` + shell
 *    count/total-byte budgets, and the ordered digest + count exactly match the marker.
 */
export function validateAssembledShellHtml(
  html: string,
  ctx: ShellSourceContext,
  options?: Pick<ShellValidationOptions, 'allowedNavigationPaths'>,
): void {
  const violations: Violation[] = [];

  // 1. No <script / </script anywhere in the document.
  for (const m of html.matchAll(SCRIPT_LIKE_RE)) {
    violations.push({
      index: m.index,
      length: m[0]?.length ?? 0,
      message: 'shell must not contain a <script> tag (scripts are injected by the kernel only)',
    });
  }

  // 2. Scan opening tags, inline <style> blocks, and top-level HTML comments.
  const { tags, styleBlocks, comments } = scanHtml(html);

  const markerComments = comments.filter((c) =>
    /^<!--\s*aiapp-core\s+exported-shell-png\b/i.test(c.text),
  );
  let marker: ExportedShellPngMarker | null = null;
  if (markerComments.length > 1) {
    const second = markerComments[1]!;
    violations.push({
      index: second.start,
      length: second.end - second.start,
      message: 'assembled shell contains multiple exported-shell-png markers',
    });
  } else if (markerComments.length === 1) {
    const c = markerComments[0]!;
    const match = EXPORTED_SHELL_PNG_MARKER_EXACT_RE.exec(c.text);
    if (match === null) {
      violations.push({
        index: c.start,
        length: c.end - c.start,
        message: 'malformed exported-shell-png marker in assembled shell',
      });
    } else {
      const count = Number.parseInt(match[3]!, 10);
      if (!Number.isSafeInteger(count) || count < 1 || count > SHELL_PNG_MAX_COUNT) {
        violations.push({
          index: c.start,
          length: c.end - c.start,
          message: `exported-shell-png marker count ${match[3]} is out of allowed range (1..${SHELL_PNG_MAX_COUNT})`,
        });
      } else {
        marker = {
          sourceDigest: match[1]!,
          assetsDigest: match[2]!,
          count,
          index: c.start,
          length: c.end - c.start,
        };
      }
    }
  }

  const budget: PngBudgetState = { count: 0, totalBytes: 0 };
  const embeddedPngs: { kind: 'img' | 'link-icon'; digest: Digest }[] = [];

  for (const tag of tags) {
    checkUniversalTagAttrs(tag, violations);

    if (tag.name === 'link') {
      inspectAssembledLinkTag(tag, marker !== null, budget, embeddedPngs, violations);
      continue;
    }

    if (tag.name === 'img') {
      inspectAssembledImgTag(tag, marker !== null, budget, embeddedPngs, violations);
      continue;
    }

    if (tag.name === 'base') {
      const hrefAttr = tag.attrs.find((a) => a.lowerName === 'href' && a.assigned);
      if (hrefAttr !== undefined) {
        violations.push({
          index: hrefAttr.index,
          length: hrefAttr.length,
          message: '<base href="..."> is not allowed in static shell HTML',
        });
      }
      continue;
    }

    for (const attr of tag.attrs) {
      if (!attr.assigned) {
        continue;
      }
      if (FORBIDDEN_RESOURCE_ATTRS.has(attr.lowerName)) {
        violations.push({
          index: attr.index,
          length: attr.length,
          message: `attribute "${attr.name}" on <${tag.name}> references a resource that cannot be delivered by static shell assembly`,
        });
        continue;
      }
      if (tag.name === 'object' && attr.lowerName === 'data') {
        violations.push({
          index: attr.index,
          length: attr.length,
          message: `<object data="${attr.value}"> cannot be delivered by static shell assembly`,
        });
        continue;
      }
      if (attr.lowerName === 'src') {
        inspectUnsupportedSrcAttrNoFs(tag.name, attr, violations);
        continue;
      }
      if (attr.lowerName === 'href' || attr.lowerName === 'xlink:href') {
        inspectNonLinkHrefAttrNoFs(tag.name, attr, violations, options?.allowedNavigationPaths);
      }
    }
  }

  // 3. Inline <style> blocks must obey the static CSS subset.
  for (const block of styleBlocks) {
    const cssErr = validateStaticCss(block.content);
    if (cssErr !== null) {
      violations.push({
        index: block.contentStart,
        length: Math.min(block.content.length, SNIPPET_MAX),
        message: `inline <style> rejected: ${cssErr}`,
      });
    }
  }

  // 4. Raw inline-event regex catch-all.
  for (const m of html.matchAll(INLINE_EVENT_RAW_RE)) {
    violations.push({
      index: m.index,
      length: m[0]?.length ?? 0,
      message: `inline event handler attribute "on${m[1] ?? ''}" is not allowed`,
    });
  }

  // 5. Verify marker provenance consistency against every embedded PNG found.
  if (marker !== null) {
    if (embeddedPngs.length !== marker.count) {
      violations.push({
        index: marker.index,
        length: marker.length,
        message: `exported-shell-png marker declares count=${marker.count} but assembled shell contains ${embeddedPngs.length} valid embedded PNG(s)`,
      });
    } else {
      const actualAssetsDigest = computeExportedShellPngAssetsDigest(embeddedPngs);
      if (actualAssetsDigest !== marker.assetsDigest) {
        violations.push({
          index: marker.index,
          length: marker.length,
          message: `exported-shell-png marker assets digest (${marker.assetsDigest}) does not match embedded PNG bytes (${actualAssetsDigest})`,
        });
      }
    }
  }

  throwIfViolations(html, ctx, violations);
}

async function inspectShellHtml(
  html: string,
  ctx: ShellValidationContext,
  opts: {
    allowLocalStylesheets: boolean;
    allowLocalPngs: boolean;
    allowedNavigationPaths?: ReadonlySet<string>;
  },
): Promise<HtmlReplacement[]> {
  const violations: Violation[] = [];
  const replacements: HtmlReplacement[] = [];

  // 1. No <script / </script anywhere in the document (case-insensitive),
  //    including inside comments and attribute values.
  for (const m of html.matchAll(SCRIPT_LIKE_RE)) {
    violations.push({
      index: m.index,
      length: m[0]?.length ?? 0,
      message: 'shell must not contain a <script> tag (scripts are injected by the kernel only)',
    });
  }

  // 1b. Source shells must never contain a builder-emitted closed-source PNG
  //     export marker (prevents confusing exported artifacts with source files).
  for (const m of html.matchAll(EXPORTED_SHELL_PNG_MARKER_ANY_RE)) {
    violations.push({
      index: m.index,
      length: m[0]?.length ?? 0,
      message:
        'source shell HTML must not contain an exported-shell-png marker (source files and closed-source buildPackageExport outputs are distinct; consume exported shells via assembledExports)',
    });
  }

  const pluginDirAbs = path.resolve(ctx.pluginDir);
  const pluginDirReal = await realpath(pluginDirAbs).catch(() => pluginDirAbs);
  const sourceDirAbs = path.dirname(path.resolve(ctx.sourcePath));
  const baseDir = isInsideOrEqual(pluginDirAbs, sourceDirAbs) ? sourceDirAbs : pluginDirAbs;
  const pngBudget: PngBudgetState = { count: 0, totalBytes: 0 };

  // 2. Scan opening tags (skipping HTML comments and raw text inside <style>/<title>/<textarea>)
  //    plus collect inline <style> blocks.
  const { tags, styleBlocks } = scanHtml(html);

  for (const tag of tags) {
    // 2a. Universal attribute checks (inline events, javascript:/vbscript: URLs, inline style=).
    checkUniversalTagAttrs(tag, violations);

    // 2b. <link ...> handling: explicit static local `<link rel="stylesheet" href="*.css">`
    //     and `<link rel="icon" [type="image/png"] [sizes="WxH"] href="*.png">`; every
    //     other link resource is explicitly rejected so builds never emit broken runtime links.
    if (tag.name === 'link') {
      const replacement = await inspectLinkTag(
        tag,
        opts,
        pluginDirAbs,
        pluginDirReal,
        baseDir,
        pngBudget,
        violations,
      );
      if (replacement !== null) {
        replacements.push(replacement);
      }
      continue;
    }

    // 2c. <img ...> handling: small local PNG brand images only (when `allowLocalPngs` is true).
    if (tag.name === 'img') {
      const replacement = await inspectImgTag(
        tag,
        opts.allowLocalPngs,
        pluginDirAbs,
        pluginDirReal,
        baseDir,
        pngBudget,
        violations,
      );
      if (replacement !== null) {
        replacements.push(replacement);
      }
      continue;
    }

    // 2d. <base href="..."> changes relative resolution and is disallowed.
    if (tag.name === 'base') {
      const hrefAttr = tag.attrs.find((a) => a.lowerName === 'href' && a.assigned);
      if (hrefAttr !== undefined) {
        violations.push({
          index: hrefAttr.index,
          length: hrefAttr.length,
          message: '<base href="..."> is not allowed in static shell HTML',
        });
      }
      continue;
    }

    // 2e. Resource-referencing attributes on all other tags.
    for (const attr of tag.attrs) {
      if (!attr.assigned) {
        continue;
      }
      if (FORBIDDEN_RESOURCE_ATTRS.has(attr.lowerName)) {
        violations.push({
          index: attr.index,
          length: attr.length,
          message: `attribute "${attr.name}" on <${tag.name}> references a resource that cannot be delivered by static shell assembly`,
        });
        continue;
      }
      if (tag.name === 'object' && attr.lowerName === 'data') {
        violations.push({
          index: attr.index,
          length: attr.length,
          message: `<object data="${attr.value}"> cannot be delivered by static shell assembly`,
        });
        continue;
      }
      if (attr.lowerName === 'src') {
        inspectUnsupportedSrcAttr(tag.name, attr, pluginDirAbs, baseDir, violations);
        continue;
      }
      if (attr.lowerName === 'href' || attr.lowerName === 'xlink:href') {
        inspectNonLinkHrefAttr(
          tag.name,
          attr,
          pluginDirAbs,
          baseDir,
          violations,
          opts.allowedNavigationPaths,
        );
      }
    }
  }

  // 3. Inline <style>...</style> blocks must obey the same static CSS subset.
  for (const block of styleBlocks) {
    const cssErr = validateStaticCss(block.content);
    if (cssErr !== null) {
      violations.push({
        index: block.contentStart,
        length: Math.min(block.content.length, SNIPPET_MAX),
        message: `inline <style> rejected: ${cssErr}`,
      });
    }
  }

  // 4. Raw inline-event regex: also catches malformed/unterminated tags that
  //    the attribute walk cannot see. Overlapping duplicates are dropped.
  for (const m of html.matchAll(INLINE_EVENT_RAW_RE)) {
    violations.push({
      index: m.index,
      length: m[0]?.length ?? 0,
      message: `inline event handler attribute "on${m[1] ?? ''}" is not allowed`,
    });
  }

  throwIfViolations(html, ctx, violations);
  return replacements;
}

function checkUniversalTagAttrs(tag: TagInfo, violations: Violation[]): void {
  for (const attr of tag.attrs) {
    if (INLINE_EVENT_NAME_RE.test(attr.name)) {
      if (attr.assigned) {
        violations.push({
          index: attr.index,
          length: attr.length,
          message: `inline event handler attribute "${attr.name}" is not allowed`,
        });
      }
      continue;
    }
    const normalizedUrl = attr.value.replace(/[\t\r\n]/g, '').trim();
    if (JS_OR_VBS_URL_RE.test(normalizedUrl)) {
      violations.push({
        index: attr.index,
        length: attr.length,
        message: `attribute "${attr.name}" uses a forbidden script URL scheme`,
      });
    }
    if (attr.lowerName === 'style' && attr.assigned) {
      const cssErr = validateStaticCss(attr.value);
      if (cssErr !== null) {
        violations.push({
          index: attr.index,
          length: attr.length,
          message: `inline style attribute rejected: ${cssErr}`,
        });
      }
    }
  }
}

function throwIfViolations(html: string, ctx: ShellSourceContext, violations: Violation[]): void {
  const unique = dedupeOverlaps(violations);
  if (unique.length > 0) {
    const where = `plugin "${ctx.pluginId}" (version ${ctx.pluginVersion}) export "${ctx.exportName}" (${redactHostPaths(ctx.sourcePath)})`;
    const details = unique.map((v, i) => {
      const { line, col } = lineColOf(html, v.index);
      return `  [${i + 1}] line ${line}, column ${col}: ${v.message} (text: ${JSON.stringify(snippetOf(html, v))})`;
    });
    throw new ContractError(
      redactHostPaths(
        `shell static constraints violated for ${where}: ${unique.length} violation(s)\n${details.join('\n')}`,
      ),
    );
  }
}

function checkDuplicateAttrs(tag: TagInfo, violations: Violation[]): boolean {
  const seen = new Set<string>();
  let hasDuplicate = false;
  for (const attr of tag.attrs) {
    if (seen.has(attr.lowerName)) {
      hasDuplicate = true;
      violations.push({
        index: attr.index,
        length: attr.length,
        message: `<${tag.name}> has duplicate attribute "${attr.name}"`,
      });
    }
    seen.add(attr.lowerName);
  }
  return hasDuplicate;
}

function parseRelTokens(relAttr: AttrInfo | undefined): string[] {
  if (relAttr === undefined || !relAttr.assigned) {
    return [];
  }
  return relAttr.value
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);
}

/**
 * Shared validation for `<link rel="canonical" href="/...">` metadata tags,
 * reused by both source assembly and assembled-export verification.
 * Only root-relative canonical paths (resolved at request time against the
 * entry's origin) are permitted; external URLs and resource-loading attributes
 * are rejected fail-closed.
 */
function validateCanonicalLinkTag(
  tag: TagInfo,
  hasDuplicate: boolean,
  violations: Violation[],
): void {
  if (!tag.wellFormed) {
    violations.push({
      index: tag.start,
      length: tag.end - tag.start,
      message: 'malformed/unterminated <link rel="canonical"> tag',
    });
    return;
  }
  for (const attr of tag.attrs) {
    if (!ALLOWED_CANONICAL_LINK_ATTRS.has(attr.lowerName)) {
      violations.push({
        index: attr.index,
        length: attr.length,
        message: `unsupported attribute "${attr.name}" on static <link rel="canonical"> (only rel and href are supported)`,
      });
    }
  }
  if (hasDuplicate) {
    return;
  }
  const hrefAttr = tag.attrs.find((a) => a.lowerName === 'href');
  if (hrefAttr === undefined || !hrefAttr.assigned || hrefAttr.value.trim().length === 0) {
    violations.push({
      index: tag.start,
      length: Math.min(tag.end - tag.start, 5),
      message: '<link rel="canonical"> must specify a non-empty root-relative "href" path',
    });
    return;
  }
  const value = hrefAttr.value.trim();
  const external = findExternalPrefix(value);
  if (external !== undefined) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `attribute "href" on <link rel="canonical"> references an absolute/external URL via "${external}" (use a root-relative path like "/" or "/detail")`,
    });
    return;
  }
  const hasDotSegment = value.split('/').some((seg) => seg === '.' || seg === '..');
  if (!CANONICAL_LINK_PATH_RE.test(value) || hasDotSegment) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `invalid root-relative path "${value}" on <link rel="canonical"> (expected a normalized path starting with "/" without query, fragment, or dot segments)`,
    });
  }
}

/**
 * Shared validation for `<link rel="icon" ...>` attributes (excluding `href`
 * resolution), reused by both source-shell assembly and assembled-export
 * verification.
 */
function validateIconLinkAttrs(
  tag: TagInfo,
  hasDuplicate: boolean,
  violations: Violation[],
): { valid: boolean; sizesValue: string | undefined; hrefAttr: AttrInfo | undefined } {
  let valid = !hasDuplicate;
  for (const attr of tag.attrs) {
    if (!ALLOWED_ICON_LINK_ATTRS.has(attr.lowerName)) {
      valid = false;
      violations.push({
        index: attr.index,
        length: attr.length,
        message: `unsupported attribute "${attr.name}" on static <link rel="icon"> (only rel, href, optional type="image/png", and optional sizes are supported)`,
      });
    }
  }

  const typeAttr = tag.attrs.find((a) => a.lowerName === 'type');
  if (typeAttr !== undefined) {
    const typeVal = typeAttr.value.trim().toLowerCase();
    if (!typeAttr.assigned || (typeVal !== '' && typeVal !== 'image/png')) {
      valid = false;
      violations.push({
        index: typeAttr.index,
        length: typeAttr.length,
        message: `unsupported icon type "${typeAttr.value}" on <link rel="icon"> cannot be delivered (only "image/png" is supported)`,
      });
    }
  }

  let sizesValue: string | undefined;
  const sizesAttr = tag.attrs.find((a) => a.lowerName === 'sizes');
  if (sizesAttr !== undefined) {
    const trimmed = sizesAttr.value.trim();
    if (!sizesAttr.assigned || trimmed.length === 0 || !ICON_SIZES_RE.test(trimmed)) {
      valid = false;
      violations.push({
        index: sizesAttr.index,
        length: sizesAttr.length,
        message: `invalid "sizes" attribute "${sizesAttr.value}" on <link rel="icon"> (expected pixel dimensions like "32x32")`,
      });
    } else {
      sizesValue = trimmed;
    }
  }

  const hrefAttr = tag.attrs.find((a) => a.lowerName === 'href');
  if (hrefAttr === undefined || !hrefAttr.assigned || hrefAttr.value.trim().length === 0) {
    valid = false;
    violations.push({
      index: tag.start,
      length: Math.min(tag.end - tag.start, 5),
      message: '<link rel="icon"> must specify a non-empty "href" attribute',
    });
  }

  return { valid, sizesValue, hrefAttr };
}

function isAllowedImgAttrName(lowerName: string): boolean {
  return (
    ALLOWED_IMG_ATTRS.has(lowerName) ||
    ARIA_ATTR_RE.test(lowerName) ||
    DATA_ATTR_RE.test(lowerName)
  );
}

/**
 * Shared validation for `<img ...>` attributes (excluding `src` resolution),
 * preserving necessary display & accessibility attributes (`alt`, `width`,
 * `height`, `class`, `style`, `title`, `id`, `decoding`, `loading`, `role`,
 * `aria-*`, `data-*`, etc.) while rejecting network/resource/unknown attributes.
 */
function validateImgAttrs(
  tag: TagInfo,
  hasDuplicate: boolean,
  violations: Violation[],
): { valid: boolean; srcAttr: AttrInfo | undefined } {
  let valid = !hasDuplicate;
  for (const attr of tag.attrs) {
    if (INLINE_EVENT_NAME_RE.test(attr.name)) {
      valid = false;
      continue;
    }
    if (FORBIDDEN_RESOURCE_ATTRS.has(attr.lowerName)) {
      valid = false;
      violations.push({
        index: attr.index,
        length: attr.length,
        message: `attribute "${attr.name}" on <img> references a resource that cannot be delivered by static shell assembly`,
      });
      continue;
    }
    if (!isAllowedImgAttrName(attr.lowerName)) {
      valid = false;
      violations.push({
        index: attr.index,
        length: attr.length,
        message: `unsupported attribute "${attr.name}" on static <img> (cannot be delivered or is outside the allowed display attribute subset)`,
      });
      continue;
    }
    if (attr.lowerName === 'width' || attr.lowerName === 'height') {
      const trimmed = attr.value.trim();
      const parsed = NON_NEG_INT_RE.test(trimmed) ? Number(trimmed) : -1;
      if (!attr.assigned || !Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_IMG_ATTR_DIMENSION) {
        valid = false;
        violations.push({
          index: attr.index,
          length: attr.length,
          message: `invalid "${attr.name}" attribute "${attr.value}" on <img> (expected integer pixel dimension 0..${MAX_IMG_ATTR_DIMENSION})`,
        });
      }
      continue;
    }
    if (attr.lowerName === 'decoding') {
      const val = attr.value.trim().toLowerCase();
      if (!attr.assigned || !ALLOWED_IMG_DECODING.has(val)) {
        valid = false;
        violations.push({
          index: attr.index,
          length: attr.length,
          message: `invalid "decoding" attribute "${attr.value}" on <img> (expected "async", "sync", or "auto")`,
        });
      }
      continue;
    }
    if (attr.lowerName === 'loading') {
      const val = attr.value.trim().toLowerCase();
      if (!attr.assigned || !ALLOWED_IMG_LOADING.has(val)) {
        valid = false;
        violations.push({
          index: attr.index,
          length: attr.length,
          message: `invalid "loading" attribute "${attr.value}" on <img> (expected "eager" or "lazy")`,
        });
      }
      continue;
    }
    if (attr.lowerName === 'draggable') {
      const val = attr.value.trim().toLowerCase();
      if (!attr.assigned || !ALLOWED_IMG_DRAGGABLE.has(val)) {
        valid = false;
        violations.push({
          index: attr.index,
          length: attr.length,
          message: `invalid "draggable" attribute "${attr.value}" on <img> (expected "true" or "false")`,
        });
      }
    }
  }

  const srcAttr = tag.attrs.find((a) => a.lowerName === 'src');
  if (srcAttr === undefined || !srcAttr.assigned || srcAttr.value.trim().length === 0) {
    valid = false;
    violations.push({
      index: tag.start,
      length: Math.min(tag.end - tag.start, 4),
      message: '<img> must specify a non-empty local "src" attribute pointing to a small .png file',
    });
  }

  return { valid, srcAttr };
}

/**
 * Shared local-path resolver and validator for a small `.png` inside `pluginDir`.
 * Reused by both `<img src="./mark.png">` and `<link rel="icon" href="./mark.png">`
 * so visible brand images and favicons always traverse one trusted pipeline.
 */
const MAX_SHELL_REF_DECODE_ROUNDS = 4;

export function decodeShellRefIteratively(
  raw: string,
): { ok: true; value: string } | { ok: false; kind: 'malformed' | 'forbidden' } {
  let current = raw;
  for (let round = 0; round < MAX_SHELL_REF_DECODE_ROUNDS; round += 1) {
    if (!current.includes('%')) return { ok: true, value: current };
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return { ok: false, kind: 'malformed' };
    }
    if (next.includes('\0') || next.includes('\\')) {
      return { ok: false, kind: 'forbidden' };
    }
    if (next === current) return { ok: true, value: current };
    current = next;
  }
  if (current.includes('%')) {
    return { ok: false, kind: 'malformed' };
  }
  return { ok: true, value: current };
}

async function resolveAndInlineLocalPng(params: {
  kind: 'img' | 'link-icon';
  attr: AttrInfo;
  pluginDirAbs: string;
  pluginDirReal: string;
  baseDir: string;
  budget: PngBudgetState;
  violations: Violation[];
}): Promise<{ dataUrl: string; meta: InlinedPngAsset } | null> {
  const { kind, attr, pluginDirAbs, pluginDirReal, baseDir, budget, violations } = params;
  const rawRef = attr.value.trim();
  const attrLabel = attr.lowerName;

  const external = findExternalPrefix(rawRef);
  if (external !== undefined) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "${attrLabel}" references an absolute/external resource via "${external}" (shells may only inline small local .png files inside the plugin directory)`,
    });
    return null;
  }

  if (SCHEME_RE.test(rawRef)) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "${attrLabel}" value "${rawRef}" uses a non-local URI scheme (author-supplied data: or other URI schemes are not allowed in source shell HTML; reference a small local .png file inside the plugin directory)`,
    });
    return null;
  }

  if (rawRef.includes('?') || rawRef.includes('#')) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "${attrLabel}" value "${rawRef}" must not contain a query string or fragment (only plain local .png file paths are supported)`,
    });
    return null;
  }

  if (rawRef.includes('\0') || /%00/i.test(rawRef) || rawRef.includes('\\')) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "${attrLabel}" value "${rawRef}" contains forbidden path characters`,
    });
    return null;
  }

  const decodedResult = decodeShellRefIteratively(rawRef);
  if (!decodedResult.ok) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message:
        decodedResult.kind === 'forbidden'
          ? `attribute "${attrLabel}" value "${rawRef}" contains forbidden path characters`
          : `attribute "${attrLabel}" value "${rawRef}" contains malformed percent-encoding`,
    });
    return null;
  }
  const decoded = decodedResult.value;

  if (decoded.includes('\0') || decoded.includes('\\')) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "${attrLabel}" value "${rawRef}" contains forbidden path characters`,
    });
    return null;
  }

  if (decoded.startsWith('/') || path.isAbsolute(decoded)) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "${attrLabel}" value "${rawRef}" must be a relative path inside the plugin directory (root-relative or absolute paths are not supported)`,
    });
    return null;
  }

  if (!decoded.toLowerCase().endsWith('.png')) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "${attrLabel}" value "${rawRef}" cannot be delivered: not a ".png" file (only small local .png brand images/icons are supported; SVG, JPEG, WebP, GIF, ICO, fonts, and other formats are not supported)`,
    });
    return null;
  }

  const resolved = path.resolve(baseDir, decoded);
  const relLex = path.relative(pluginDirAbs, resolved);
  if (!isStrictlyInside(relLex)) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "${attrLabel}" value "${rawRef}" escapes the plugin directory (resolves to ${resolved})`,
    });
    return null;
  }

  const st = await stat(resolved).catch(() => undefined);
  if (st === undefined || !st.isFile()) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "${attrLabel}" value "${rawRef}" does not resolve to an existing file inside the plugin directory (resolved: ${resolved})`,
    });
    return null;
  }

  const realResolved = await realpath(resolved).catch(() => undefined);
  if (realResolved === undefined) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "${attrLabel}" value "${rawRef}" could not be resolved on disk`,
    });
    return null;
  }
  const relReal = path.relative(pluginDirReal, realResolved);
  if (!isStrictlyInside(relReal)) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "${attrLabel}" value "${rawRef}" escapes the plugin directory via symlink`,
    });
    return null;
  }

  if (st.size > SHELL_PNG_MAX_BYTES) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `local PNG "${rawRef}" cannot be delivered: exceeds maximum byte size (${st.size} bytes > ${SHELL_PNG_MAX_BYTES} bytes)`,
    });
    return null;
  }

  const pngBytes = await readFile(realResolved);
  const check = validatePngBytes(pngBytes);
  if (!check.ok) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `local PNG "${rawRef}" cannot be delivered: ${check.error}`,
    });
    return null;
  }

  if (budget.count + 1 > SHELL_PNG_MAX_COUNT) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `local PNG "${rawRef}" cannot be delivered: shell exceeds maximum embedded PNG count (${SHELL_PNG_MAX_COUNT})`,
    });
    return null;
  }
  if (budget.totalBytes + pngBytes.byteLength > SHELL_PNG_MAX_TOTAL_BYTES) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `local PNG "${rawRef}" cannot be delivered: total embedded PNG bytes (${budget.totalBytes + pngBytes.byteLength}) exceed shell budget (${SHELL_PNG_MAX_TOTAL_BYTES} bytes)`,
    });
    return null;
  }

  budget.count += 1;
  budget.totalBytes += pngBytes.byteLength;

  const base64 = pngBytes.toString('base64');
  return {
    dataUrl: `${PNG_DATA_URL_PREFIX}${base64}`,
    meta: {
      kind,
      sourceRef: rawRef,
      relPath: relReal.split(path.sep).join('/'),
      byteSize: pngBytes.byteLength,
      width: check.info.width,
      height: check.info.height,
      digest: digestOf(pngBytes),
    },
  };
}

/**
 * Validate a builder-controlled embedded `data:image/png;base64,...` attribute
 * inside a closed-source assembled shell (`validateAssembledShellHtml`).
 */
function validateAssembledPngDataUrl(params: {
  kind: 'img' | 'link-icon';
  tagName: string;
  attr: AttrInfo;
  hasMarker: boolean;
  budget: PngBudgetState;
  embeddedPngs: { kind: 'img' | 'link-icon'; digest: Digest }[];
  violations: Violation[];
}): void {
  const { kind, tagName, attr, hasMarker, budget, embeddedPngs, violations } = params;
  const raw = attr.value.trim();

  const external = findExternalPrefix(raw);
  if (external !== undefined) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "${attr.name}" on <${tagName}> references an absolute/external resource via "${external}"`,
    });
    return;
  }

  if (!raw.startsWith(PNG_DATA_URL_PREFIX)) {
    if (SCHEME_RE.test(raw)) {
      violations.push({
        index: attr.index,
        length: attr.length,
        message: `attribute "${attr.name}" on <${tagName}> in assembled shell uses unsupported URI scheme "${raw.slice(0, 48)}" (only builder-generated data:image/png;base64,... is permitted)`,
      });
    } else {
      violations.push({
        index: attr.index,
        length: attr.length,
        message: `attribute "${attr.name}" on <${tagName}> references un-inlined local resource "${raw}" which cannot be delivered in an assembled shell export`,
      });
    }
    return;
  }

  if (!hasMarker) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `assembled shell contains data:image/png on <${tagName}> without a valid buildPackageExport exported-shell-png marker`,
    });
    return;
  }

  const payload = raw.slice(PNG_DATA_URL_PREFIX.length);
  const maxBase64Len = Math.ceil(SHELL_PNG_MAX_BYTES / 3) * 4;
  if (
    payload.length === 0 ||
    payload.length % 4 !== 0 ||
    payload.length > maxBase64Len ||
    !BASE64_CANONICAL_RE.test(payload)
  ) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `embedded PNG data URL on <${tagName}> cannot be delivered: invalid or oversized base64 payload`,
    });
    return;
  }

  const decoded = Buffer.from(payload, 'base64');
  if (decoded.toString('base64') !== payload) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `embedded PNG data URL on <${tagName}> cannot be delivered: non-canonical base64 encoding`,
    });
    return;
  }

  const check = validatePngBytes(decoded);
  if (!check.ok) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `embedded PNG data URL on <${tagName}> cannot be delivered: ${check.error}`,
    });
    return;
  }

  if (budget.count + 1 > SHELL_PNG_MAX_COUNT) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `assembled shell exceeds maximum embedded PNG count (${SHELL_PNG_MAX_COUNT})`,
    });
    return;
  }
  if (budget.totalBytes + decoded.byteLength > SHELL_PNG_MAX_TOTAL_BYTES) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `assembled shell total embedded PNG bytes (${budget.totalBytes + decoded.byteLength}) exceed budget (${SHELL_PNG_MAX_TOTAL_BYTES} bytes)`,
    });
    return;
  }

  budget.count += 1;
  budget.totalBytes += decoded.byteLength;
  embeddedPngs.push({ kind, digest: digestOf(decoded) });
}

async function inspectImgTag(
  tag: TagInfo,
  allowLocalPngs: boolean,
  pluginDirAbs: string,
  pluginDirReal: string,
  baseDir: string,
  pngBudget: PngBudgetState,
  violations: Violation[],
): Promise<HtmlReplacement | null> {
  const hasDuplicate = checkDuplicateAttrs(tag, violations);

  if (!tag.wellFormed) {
    violations.push({
      index: tag.start,
      length: tag.end - tag.start,
      message: 'malformed/unterminated <img> tag cannot be statically assembled',
    });
    return null;
  }

  if (!allowLocalPngs) {
    const srcAttr = tag.attrs.find((a) => a.lowerName === 'src' && a.assigned);
    const rawSrc = srcAttr?.value.trim() ?? '';
    const external = findExternalPrefix(rawSrc);
    if (external !== undefined && srcAttr !== undefined) {
      violations.push({
        index: srcAttr.index,
        length: srcAttr.length,
        message: `attribute "src" on <img> references an absolute/external resource via "${external}"`,
      });
    } else {
      violations.push({
        index: tag.start,
        length: tag.end - tag.start,
        message: `<img src="${rawSrc}"> cannot be delivered in this verbatim static HTML export (only shell exports inline validated small local .png images)`,
      });
    }
    return null;
  }

  const { valid, srcAttr } = validateImgAttrs(tag, hasDuplicate, violations);
  if (srcAttr === undefined || !srcAttr.assigned || srcAttr.value.trim().length === 0) {
    return null;
  }

  const inlined = await resolveAndInlineLocalPng({
    kind: 'img',
    attr: srcAttr,
    pluginDirAbs,
    pluginDirReal,
    baseDir,
    budget: pngBudget,
    violations,
  });
  if (inlined === null || !valid) {
    return null;
  }

  // Replace only the `src` attribute span so every other validated attribute
  // (`alt`, `width`, `height`, `class`, `style`, `aria-*`, `data-*`, etc.) stays
  // intact in exact author order.
  return {
    start: srcAttr.index,
    end: srcAttr.index + srcAttr.length,
    replacement: `src="${inlined.dataUrl}"`,
    png: inlined.meta,
  };
}

function inspectAssembledImgTag(
  tag: TagInfo,
  hasMarker: boolean,
  budget: PngBudgetState,
  embeddedPngs: { kind: 'img' | 'link-icon'; digest: Digest }[],
  violations: Violation[],
): void {
  const hasDuplicate = checkDuplicateAttrs(tag, violations);
  if (!tag.wellFormed) {
    violations.push({
      index: tag.start,
      length: tag.end - tag.start,
      message: 'malformed/unterminated <img> tag in assembled shell',
    });
    return;
  }

  const { srcAttr } = validateImgAttrs(tag, hasDuplicate, violations);
  if (srcAttr === undefined || !srcAttr.assigned || srcAttr.value.trim().length === 0) {
    return;
  }

  validateAssembledPngDataUrl({
    kind: 'img',
    tagName: 'img',
    attr: srcAttr,
    hasMarker,
    budget,
    embeddedPngs,
    violations,
  });
}

function inspectAssembledLinkTag(
  tag: TagInfo,
  hasMarker: boolean,
  budget: PngBudgetState,
  embeddedPngs: { kind: 'img' | 'link-icon'; digest: Digest }[],
  violations: Violation[],
): void {
  const hasDuplicate = checkDuplicateAttrs(tag, violations);
  const relAttr = tag.attrs.find((a) => a.lowerName === 'rel');
  const hrefAttr = tag.attrs.find((a) => a.lowerName === 'href');
  const relTokens = parseRelTokens(relAttr);
  const isStrictCanonical = relTokens.length === 1 && relTokens[0] === 'canonical';
  const isStrictIcon = relTokens.length === 1 && relTokens[0] === 'icon';

  if (isStrictCanonical) {
    validateCanonicalLinkTag(tag, hasDuplicate, violations);
    return;
  }

  if (isStrictIcon) {
    if (!tag.wellFormed) {
      violations.push({
        index: tag.start,
        length: tag.end - tag.start,
        message: 'malformed/unterminated <link rel="icon"> tag in assembled shell',
      });
      return;
    }
    const { hrefAttr: iconHref } = validateIconLinkAttrs(tag, hasDuplicate, violations);
    if (iconHref === undefined || !iconHref.assigned || iconHref.value.trim().length === 0) {
      return;
    }
    validateAssembledPngDataUrl({
      kind: 'link-icon',
      tagName: 'link',
      attr: iconHref,
      hasMarker,
      budget,
      embeddedPngs,
      violations,
    });
    return;
  }

  if (hrefAttr !== undefined && hrefAttr.assigned) {
    const value = hrefAttr.value.trim();
    const external = findExternalPrefix(value);
    if (external !== undefined) {
      violations.push({
        index: hrefAttr.index,
        length: hrefAttr.length,
        message: `attribute "href" on <link> references an absolute/external resource via "${external}"`,
      });
    } else {
      violations.push({
        index: tag.start,
        length: tag.end - tag.start,
        message: `<link rel="${relAttr?.value ?? ''}" href="${value}"> cannot be delivered in an assembled shell export`,
      });
    }
  } else if (tag.attrs.some((a) => a.lowerName === 'imagesrcset')) {
    violations.push({
      index: tag.start,
      length: tag.end - tag.start,
      message: '<link> with "imagesrcset" cannot be delivered by static shell assembly',
    });
  }
}

async function inspectLinkTag(
  tag: TagInfo,
  opts: { allowLocalStylesheets: boolean; allowLocalPngs: boolean },
  pluginDirAbs: string,
  pluginDirReal: string,
  baseDir: string,
  pngBudget: PngBudgetState,
  violations: Violation[],
): Promise<HtmlReplacement | null> {
  const hasDuplicate = checkDuplicateAttrs(tag, violations);

  const relAttr = tag.attrs.find((a) => a.lowerName === 'rel');
  const hrefAttr = tag.attrs.find((a) => a.lowerName === 'href');
  const relTokens = parseRelTokens(relAttr);
  const isStrictCanonical = relTokens.length === 1 && relTokens[0] === 'canonical';
  const isStrictStylesheet = relTokens.length === 1 && relTokens[0] === 'stylesheet';
  const isStrictIcon = relTokens.length === 1 && relTokens[0] === 'icon';

  if (isStrictCanonical) {
    validateCanonicalLinkTag(tag, hasDuplicate, violations);
    return null;
  }

  if (isStrictIcon) {
    if (!tag.wellFormed) {
      violations.push({
        index: tag.start,
        length: tag.end - tag.start,
        message: 'malformed/unterminated <link rel="icon"> tag cannot be statically inlined',
      });
      return null;
    }

    if (!opts.allowLocalPngs) {
      const rawHref = hrefAttr?.value.trim() ?? '';
      const external = findExternalPrefix(rawHref);
      if (external !== undefined && hrefAttr !== undefined) {
        violations.push({
          index: hrefAttr.index,
          length: hrefAttr.length,
          message: `attribute "href" references an absolute/external resource via "${external}"`,
        });
      } else {
        violations.push({
          index: tag.start,
          length: tag.end - tag.start,
          message: `<link rel="icon" href="${rawHref}"> cannot be delivered in this verbatim static HTML export (only shell exports inline validated small local .png icons)`,
        });
      }
      return null;
    }

    const { valid, sizesValue, hrefAttr: iconHref } = validateIconLinkAttrs(
      tag,
      hasDuplicate,
      violations,
    );
    if (iconHref === undefined || !iconHref.assigned || iconHref.value.trim().length === 0) {
      return null;
    }

    const inlined = await resolveAndInlineLocalPng({
      kind: 'link-icon',
      attr: iconHref,
      pluginDirAbs,
      pluginDirReal,
      baseDir,
      budget: pngBudget,
      violations,
    });
    if (inlined === null || !valid) {
      return null;
    }

    const sizesPart =
      sizesValue !== undefined ? ` sizes="${escapeHtmlAttr(sizesValue)}"` : '';
    return {
      start: tag.start,
      end: tag.end,
      replacement: `<link rel="icon" type="image/png"${sizesPart} href="${inlined.dataUrl}">`,
      png: inlined.meta,
    };
  }

  if (!isStrictStylesheet) {
    // Reject any other non-stylesheet/non-icon <link> (preload, alternate stylesheet, manifest, etc.)
    // when it references a resource or external URL.
    if (hrefAttr !== undefined && hrefAttr.assigned) {
      const value = hrefAttr.value.trim();
      const external = findExternalPrefix(value);
      if (external !== undefined) {
        violations.push({
          index: hrefAttr.index,
          length: hrefAttr.length,
          message: `attribute "href" on <link> references an absolute/external resource via "${external}" (shells may only inline local static .css stylesheets or small local .png icons inside the plugin directory)`,
        });
      } else {
        violations.push({
          index: tag.start,
          length: tag.end - tag.start,
          message: `<link rel="${relAttr?.value ?? ''}" href="${value}"> cannot be delivered by static shell assembly (only <link rel="stylesheet" href="*.css"> and <link rel="icon" type="image/png" href="*.png"> are supported)`,
        });
      }
    } else if (tag.attrs.some((a) => a.lowerName === 'imagesrcset')) {
      violations.push({
        index: tag.start,
        length: tag.end - tag.start,
        message: `<link> with "imagesrcset" cannot be delivered by static shell assembly`,
      });
    }
    return null;
  }

  // Strict `<link rel="stylesheet" ...>`:
  if (!tag.wellFormed) {
    violations.push({
      index: tag.start,
      length: tag.end - tag.start,
      message: 'malformed/unterminated <link rel="stylesheet"> tag cannot be statically inlined',
    });
    return null;
  }

  if (!opts.allowLocalStylesheets) {
    const rawHref = hrefAttr?.value.trim() ?? '';
    const external = findExternalPrefix(rawHref);
    if (external !== undefined && hrefAttr !== undefined) {
      violations.push({
        index: hrefAttr.index,
        length: hrefAttr.length,
        message: `attribute "href" references an absolute/external resource via "${external}"`,
      });
    } else {
      violations.push({
        index: tag.start,
        length: tag.end - tag.start,
        message: `<link rel="stylesheet" href="${rawHref}"> cannot be delivered in this verbatim static HTML export (inline styles directly in <style> or use a shell export)`,
      });
    }
    return null;
  }

  let linkValid = !hasDuplicate;
  for (const attr of tag.attrs) {
    if (!ALLOWED_STYLESHEET_LINK_ATTRS.has(attr.lowerName)) {
      linkValid = false;
      violations.push({
        index: attr.index,
        length: attr.length,
        message: `unsupported attribute "${attr.name}" on static <link rel="stylesheet"> (only rel, href, optional type="text/css", and optional media are supported)`,
      });
    }
  }

  const typeAttr = tag.attrs.find((a) => a.lowerName === 'type');
  if (typeAttr !== undefined) {
    const typeVal = typeAttr.value.trim().toLowerCase();
    if (!typeAttr.assigned || (typeVal !== '' && typeVal !== 'text/css')) {
      linkValid = false;
      violations.push({
        index: typeAttr.index,
        length: typeAttr.length,
        message: `unsupported stylesheet type "${typeAttr.value}" on <link rel="stylesheet"> (only "text/css" is supported)`,
      });
    }
  }

  let mediaValue: string | undefined;
  const mediaAttr = tag.attrs.find((a) => a.lowerName === 'media');
  if (mediaAttr !== undefined) {
    const trimmed = mediaAttr.value.trim();
    if (!mediaAttr.assigned || trimmed.length === 0 || /[<>]/.test(trimmed)) {
      linkValid = false;
      violations.push({
        index: mediaAttr.index,
        length: mediaAttr.length,
        message: `invalid "media" attribute "${mediaAttr.value}" on <link rel="stylesheet">`,
      });
    } else {
      mediaValue = trimmed;
    }
  }

  if (hrefAttr === undefined || !hrefAttr.assigned || hrefAttr.value.trim().length === 0) {
    violations.push({
      index: tag.start,
      length: tag.end - tag.start,
      message: '<link rel="stylesheet"> must specify a non-empty local "href" attribute',
    });
    return null;
  }

  const rawHref = hrefAttr.value.trim();
  const external = findExternalPrefix(rawHref);
  if (external !== undefined) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `attribute "href" references an absolute/external resource via "${external}" (shells may only inline local static .css files inside the plugin directory)`,
    });
    return null;
  }

  if (SCHEME_RE.test(rawHref)) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `attribute "href" value "${rawHref}" uses a non-local URI scheme (static <link rel="stylesheet"> only supports local .css files inside the plugin directory)`,
    });
    return null;
  }

  if (rawHref.includes('?') || rawHref.includes('#')) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `attribute "href" value "${rawHref}" must not contain a query string or fragment (only plain static .css file paths are supported)`,
    });
    return null;
  }

  if (rawHref.includes('\0') || /%00/i.test(rawHref) || rawHref.includes('\\')) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `attribute "href" value "${rawHref}" contains forbidden path characters`,
    });
    return null;
  }

  const decodedResult = decodeShellRefIteratively(rawHref);
  if (!decodedResult.ok) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message:
        decodedResult.kind === 'forbidden'
          ? `attribute "href" value "${rawHref}" contains forbidden path characters`
          : `attribute "href" value "${rawHref}" contains malformed percent-encoding`,
    });
    return null;
  }
  const decoded = decodedResult.value;

  if (decoded.includes('\0') || decoded.includes('\\')) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `attribute "href" value "${rawHref}" contains forbidden path characters`,
    });
    return null;
  }

  if (decoded.startsWith('/') || path.isAbsolute(decoded)) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `attribute "href" value "${rawHref}" must be a relative path inside the plugin directory (root-relative or absolute paths are not supported)`,
    });
    return null;
  }

  if (!decoded.toLowerCase().endsWith('.css')) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `attribute "href" value "${rawHref}" is not a ".css" file (only static local .css stylesheets are supported)`,
    });
    return null;
  }

  const resolved = path.resolve(baseDir, decoded);
  const relLex = path.relative(pluginDirAbs, resolved);
  if (!isStrictlyInside(relLex)) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `attribute "href" value "${rawHref}" escapes the plugin directory (resolves to ${resolved})`,
    });
    return null;
  }

  const st = await stat(resolved).catch(() => undefined);
  if (st === undefined || !st.isFile()) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `attribute "href" value "${rawHref}" does not resolve to an existing file inside the plugin directory (resolved: ${resolved})`,
    });
    return null;
  }

  const realResolved = await realpath(resolved).catch(() => undefined);
  if (realResolved === undefined) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `attribute "href" value "${rawHref}" could not be resolved on disk`,
    });
    return null;
  }
  const relReal = path.relative(pluginDirReal, realResolved);
  if (!isStrictlyInside(relReal)) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `attribute "href" value "${rawHref}" escapes the plugin directory via symlink`,
    });
    return null;
  }

  const cssBytes = await readFile(realResolved);
  let cssText: string;
  try {
    cssText = UTF8_FATAL_DECODER.decode(cssBytes);
  } catch {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `local stylesheet "${rawHref}" is not valid UTF-8 text (binary files are not supported)`,
    });
    return null;
  }

  const cssErr = validateStaticCss(cssText);
  if (cssErr !== null) {
    violations.push({
      index: hrefAttr.index,
      length: hrefAttr.length,
      message: `local stylesheet "${rawHref}" violates static CSS subset: ${cssErr}`,
    });
    return null;
  }

  if (!linkValid) {
    return null;
  }

  const openTag =
    mediaValue !== undefined ? `<style media="${escapeHtmlAttr(mediaValue)}">` : '<style>';
  return {
    start: tag.start,
    end: tag.end,
    replacement: `${openTag}${cssText}</style>`,
    stylesheet: {
      href: rawHref,
      relPath: relReal.split(path.sep).join('/'),
      byteSize: cssBytes.byteLength,
    },
  };
}

function inspectUnsupportedSrcAttr(
  tagName: string,
  attr: AttrInfo,
  pluginDirAbs: string,
  baseDir: string,
  violations: Violation[],
): void {
  const value = attr.value.trim();
  const external = findExternalPrefix(value);
  if (external !== undefined) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "src" on <${tagName}> references an absolute/external resource via "${external}" (shells may not load external resources)`,
    });
    return;
  }
  if (SCHEME_RE.test(value)) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "src" on <${tagName}> uses unsupported scheme "${value}" (only static local .css stylesheets and small local .png files on <img>/<link rel="icon"> are supported)`,
    });
    return;
  }
  const cleaned = stripFragmentAndQuery(value);
  if (cleaned.length > 0) {
    const decoded = decodeShellRefIteratively(cleaned);
    if (!decoded.ok) {
      violations.push({
        index: attr.index,
        length: attr.length,
        message:
          decoded.kind === 'malformed'
            ? `attribute "src" value "${value}" has malformed or over-encoded percent escapes`
            : `attribute "src" value "${value}" contains forbidden path characters`,
      });
      return;
    }
    const resolved = path.resolve(baseDir, decoded.value);
    const rel = path.relative(pluginDirAbs, resolved);
    if (!isStrictlyInside(rel)) {
      violations.push({
        index: attr.index,
        length: attr.length,
        message: `attribute "src" value "${value}" escapes the plugin directory (resolves to ${resolved})`,
      });
      return;
    }
  }
  violations.push({
    index: attr.index,
    length: attr.length,
    message: `attribute "src" on <${tagName}> references local resource "${value}" which cannot be delivered by static shell assembly (only static local .css stylesheets and small local .png files on <img>/<link rel="icon"> are supported)`,
  });
}

function inspectUnsupportedSrcAttrNoFs(
  tagName: string,
  attr: AttrInfo,
  violations: Violation[],
): void {
  const value = attr.value.trim();
  const external = findExternalPrefix(value);
  if (external !== undefined) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "src" on <${tagName}> references an absolute/external resource via "${external}" (shells may not load external resources)`,
    });
    return;
  }
  if (SCHEME_RE.test(value)) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "src" on <${tagName}> uses unsupported scheme "${value}"`,
    });
    return;
  }
  violations.push({
    index: attr.index,
    length: attr.length,
    message: `attribute "src" on <${tagName}> references local resource "${value}" which cannot be delivered by static shell assembly`,
  });
}

function isAllowedSameOriginNavigationHref(
  tagName: string,
  attr: AttrInfo,
  value: string,
  allowedNavigationPaths: ReadonlySet<string> | undefined,
): boolean {
  if (allowedNavigationPaths === undefined || tagName !== 'a' || attr.lowerName !== 'href') {
    return false;
  }
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('?')) {
    return false;
  }
  const hashIdx = value.indexOf('#');
  const routePath = hashIdx === -1 ? value : value.slice(0, hashIdx);
  return allowedNavigationPaths.has(routePath);
}

function inspectNonLinkHrefAttr(
  tagName: string,
  attr: AttrInfo,
  pluginDirAbs: string,
  baseDir: string,
  violations: Violation[],
  allowedNavigationPaths?: ReadonlySet<string>,
): void {
  const value = attr.value.trim();
  const external = findExternalPrefix(value);
  if (external !== undefined) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "${attr.name}" on <${tagName}> references an absolute/external resource via "${external}" (shells may not reference external resources)`,
    });
    return;
  }
  // Pure same-document fragments (e.g. `#overview`) and empty hrefs do not
  // request an external or local file.
  if (value.length === 0 || value.startsWith('#')) {
    return;
  }
  // Navigation schemes `mailto:` and `tel:` are allowed on standard `href`.
  if (attr.lowerName === 'href' && SAFE_NAV_SCHEME_RE.test(value)) {
    return;
  }
  // Declared same-origin app route navigation links on `<a href="...">`.
  if (isAllowedSameOriginNavigationHref(tagName, attr, value, allowedNavigationPaths)) {
    return;
  }
  if (SCHEME_RE.test(value)) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "${attr.name}" on <${tagName}> uses unsupported URI scheme "${value}"`,
    });
    return;
  }
  const cleaned = stripFragmentAndQuery(value);
  if (cleaned.length === 0) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "${attr.name}" on <${tagName}> value "${value}" cannot be delivered by static shell assembly`,
    });
    return;
  }
  const decoded = decodeShellRefIteratively(cleaned);
  if (!decoded.ok) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message:
        decoded.kind === 'malformed'
          ? `attribute "${attr.name}" value "${value}" has malformed or over-encoded percent escapes`
          : `attribute "${attr.name}" value "${value}" contains forbidden path characters`,
    });
    return;
  }
  const resolved = path.resolve(baseDir, decoded.value);
  const rel = path.relative(pluginDirAbs, resolved);
  if (!isStrictlyInside(rel)) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "${attr.name}" value "${value}" escapes the plugin directory (resolves to ${resolved})`,
    });
    return;
  }
  violations.push({
    index: attr.index,
    length: attr.length,
    message: `attribute "${attr.name}" on <${tagName}> references local resource "${value}" which cannot be delivered by static shell assembly (only static local <link rel="stylesheet" href="*.css"> stylesheets and small local .png files on <img>/<link rel="icon"> are supported)`,
  });
}

function inspectNonLinkHrefAttrNoFs(
  tagName: string,
  attr: AttrInfo,
  violations: Violation[],
  allowedNavigationPaths?: ReadonlySet<string>,
): void {
  const value = attr.value.trim();
  const external = findExternalPrefix(value);
  if (external !== undefined) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "${attr.name}" on <${tagName}> references an absolute/external resource via "${external}" (shells may not reference external resources)`,
    });
    return;
  }
  if (value.length === 0 || value.startsWith('#')) {
    return;
  }
  if (attr.lowerName === 'href' && SAFE_NAV_SCHEME_RE.test(value)) {
    return;
  }
  if (isAllowedSameOriginNavigationHref(tagName, attr, value, allowedNavigationPaths)) {
    return;
  }
  if (SCHEME_RE.test(value)) {
    violations.push({
      index: attr.index,
      length: attr.length,
      message: `attribute "${attr.name}" on <${tagName}> uses unsupported URI scheme "${value}"`,
    });
    return;
  }
  violations.push({
    index: attr.index,
    length: attr.length,
    message: `attribute "${attr.name}" on <${tagName}> references local resource "${value}" which cannot be delivered by static shell assembly`,
  });
}

/**
 * Validate CSS text against the safe static subset:
 * - No NUL bytes, no `</style` breakout, no `<script`/`</script`
 * - Balanced comments and string literals
 * - No `@import`, `url(...)`, `image-set(...)`, `src(...)`, `expression(...)`,
 *   `behavior:`, or `-moz-binding:` (even when obfuscated via CSS backslash escapes)
 */
export function validateStaticCss(rawCss: string): string | null {
  if (rawCss.includes('\0')) {
    return 'CSS must not contain NUL bytes';
  }
  if (/<\/style/i.test(rawCss)) {
    return 'CSS must not contain "</style" (would break out of an inline <style> element)';
  }
  if (/<\/?script/i.test(rawCss)) {
    return 'CSS must not contain "<script" or "</script"';
  }

  let normalized = '';
  let i = 0;
  const len = rawCss.length;
  while (i < len) {
    const ch = rawCss[i]!;
    // Block comment /* ... */
    if (ch === '/' && rawCss[i + 1] === '*') {
      const end = rawCss.indexOf('*/', i + 2);
      if (end === -1) {
        return 'CSS contains an unclosed "/*" comment';
      }
      normalized += ' ';
      i = end + 2;
      continue;
    }
    // String literal "..." or '...'
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let closed = false;
      while (i < len) {
        const sc = rawCss[i]!;
        if (sc === '\\') {
          if (rawCss[i + 1] === '\r' && rawCss[i + 2] === '\n') {
            i += 3;
          } else {
            i += 2;
          }
          continue;
        }
        if (sc === '\n' || sc === '\r') {
          break;
        }
        if (sc === quote) {
          closed = true;
          i += 1;
          break;
        }
        i += 1;
      }
      if (!closed) {
        return 'CSS contains an unterminated string literal';
      }
      normalized += '""';
      continue;
    }
    // CSS escape sequence outside strings/comments (defeats `@\69 mport` / `\75rl(` obfuscation)
    if (ch === '\\') {
      if (i + 1 >= len || rawCss[i + 1] === '\n' || rawCss[i + 1] === '\r') {
        return 'CSS contains an invalid escape sequence';
      }
      const hexMatch = /^[0-9a-fA-F]{1,6}/.exec(rawCss.slice(i + 1, i + 7));
      if (hexMatch !== null) {
        const hex = hexMatch[0];
        const cp = Number.parseInt(hex, 16);
        i += 1 + hex.length;
        // Consume optional single whitespace after hex escape per CSS Syntax Level 3.
        if (rawCss[i] === '\r' && rawCss[i + 1] === '\n') {
          i += 2;
        } else if (
          rawCss[i] === ' ' ||
          rawCss[i] === '\t' ||
          rawCss[i] === '\n' ||
          rawCss[i] === '\r' ||
          rawCss[i] === '\f'
        ) {
          i += 1;
        }
        if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
          normalized += '\uFFFD';
        } else {
          normalized += String.fromCodePoint(cp);
        }
      } else {
        normalized += rawCss[i + 1]!;
        i += 2;
      }
      continue;
    }
    normalized += ch;
    i += 1;
  }

  if (/@import(?![a-zA-Z0-9_-])/i.test(normalized)) {
    return 'CSS "@import" is not supported in static shell stylesheets (external or chained stylesheets are rejected)';
  }
  if (/(?<![a-zA-Z0-9_-])url\s*\(/i.test(normalized)) {
    return 'CSS "url(...)" is not supported in static shell stylesheets (images, fonts, data URIs, and external CSS resources are not delivered)';
  }
  if (/(?<![a-zA-Z0-9_-])(?:-webkit-)?image-set\s*\(/i.test(normalized)) {
    return 'CSS "image-set(...)" is not supported in static shell stylesheets (image resources are not delivered)';
  }
  if (/(?<![a-zA-Z0-9_-])src\s*\(/i.test(normalized)) {
    return 'CSS "src(...)" is not supported in static shell stylesheets';
  }
  if (/(?<![a-zA-Z0-9_-])expression\s*\(/i.test(normalized)) {
    return 'dynamic CSS "expression(...)" is not allowed';
  }
  if (/(?<![a-zA-Z0-9_-])behavior\s*:/i.test(normalized)) {
    return 'dynamic CSS "behavior:" is not allowed';
  }
  if (/(?<![a-zA-Z0-9_-])-moz-binding\s*:/i.test(normalized)) {
    return 'dynamic CSS "-moz-binding:" is not allowed';
  }
  return null;
}

/**
 * Inject the public views manifest `<script id="aiapp-views" type="application/json">...</script>`
 * before the last `</body>` (must be called before `injectClientScript` so it appears
 * before the `<script type="module">` client entry).
 */
export function injectViewsManifest(
  html: string,
  manifest: PublicViewManifest,
  ctx: ShellSourceContext,
): string {
  return injectJsonManifestScript(html, 'aiapp-views', manifest, 'views manifest', ctx);
}

/**
 * Inject the public service refs manifest `<script id="aiapp-services" type="application/json">[...]</script>`
 * before the last `</body>` (must be called before `injectClientScript` so it appears
 * before the `<script type="module">` client entry).
 */
export function injectServicesManifest(
  html: string,
  services: AppServiceRef[],
  ctx: ShellSourceContext,
): string {
  const publicItems = services.map((s) => ({
    alias: s.alias,
    providerAppId: s.providerAppId,
    exportName: s.exportName,
    interfaceVersion: s.interfaceVersion,
  }));
  return injectJsonManifestScript(html, 'aiapp-services', publicItems, 'services manifest', ctx);
}

function injectJsonManifestScript(
  html: string,
  id: string,
  payload: unknown,
  label: string,
  ctx: ShellSourceContext,
): string {
  const closes = [...html.matchAll(/<\/body\s*>/gi)];
  const last = closes[closes.length - 1];
  if (last === undefined || last.index === undefined) {
    throw new ContractError(
      `cannot assemble index.html for plugin "${ctx.pluginId}" (version ${ctx.pluginVersion}) ` +
        `export "${ctx.exportName}" (${redactHostPaths(ctx.sourcePath)}): the shell has no </body> tag to inject the ${label} before`,
    );
  }
  const json = canonicalJson(payload)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  const tag = `<script id="${id}" type="application/json">${json}</script>`;
  return `${html.slice(0, last.index)}${tag}${html.slice(last.index)}`;
}

/**
 * Assemble the index.html artifact: the shell HTML with exactly one
 * `<script type="module" src="/assets/<clientHex>.js" integrity="sha256-<b64>"></script>`
 * injected before the last `</body>` (case-insensitive, whitespace tolerated).
 * The integrity attribute binds the reference to the exact client artifact
 * bytes (the sha256 digest hex named by the URL), so any byte divergence is
 * refused by the browser instead of executed.
 */
export function injectClientScript(html: string, clientHex: string, ctx: ShellSourceContext): string {
  if (!CLIENT_HEX_RE.test(clientHex)) {
    throw new ContractError(
      `internal error: client artifact digest hex "${clientHex}" is not 64 lowercase hex characters`,
    );
  }
  const closes = [...html.matchAll(/<\/body\s*>/gi)];
  const last = closes[closes.length - 1];
  if (last === undefined || last.index === undefined) {
    throw new ContractError(
      `cannot assemble index.html for plugin "${ctx.pluginId}" (version ${ctx.pluginVersion}) ` +
        `export "${ctx.exportName}" (${redactHostPaths(ctx.sourcePath)}): the shell has no </body> tag to inject the client module script before`,
    );
  }
  const integrity = `sha256-${Buffer.from(clientHex, 'hex').toString('base64')}`;
  const tag = `<script type="module" src="/assets/${clientHex}.js" integrity="${integrity}"></script>`;
  return `${html.slice(0, last.index)}${tag}${html.slice(last.index)}`;
}

/**
 * Insert the deterministic assembled-marker comment into the shell HTML:
 * `<!-- aiapp-core assembled from shell sha256:<hex> (kernel <version>) -->`
 * on its own line directly after `<!doctype ...>` (prepended when the shell
 * has no doctype). The marker names the shell-source digest, so the assembled
 * index.html can never be byte-identical to the shell source: a shell that
 * contained its own digest line would change its own digest (a fixed point
 * does not exist). It deliberately carries no releaseId, which would make the
 * lock digest circular.
 */
export function insertAssembledMarker(html: string, marker: string): string {
  const doctype = /<!doctype[^>]*>/i.exec(html);
  if (doctype === null || doctype.index === undefined) {
    return `${marker}\n${html}`;
  }
  const at = doctype.index + doctype[0].length;
  return `${html.slice(0, at)}\n${marker}${html.slice(at)}`;
}

/**
 * Linear O(n) HTML scanner that records top-level HTML comments (`<!-- ... -->`),
 * skips declarations and closing tags, parses opening tags with quote-aware
 * attribute scanning, and extracts inline `<style>...</style>` raw text blocks.
 */
function scanHtml(html: string): {
  tags: TagInfo[];
  styleBlocks: InlineStyleBlock[];
  comments: CommentInfo[];
} {
  const tags: TagInfo[] = [];
  const styleBlocks: InlineStyleBlock[] = [];
  const comments: CommentInfo[] = [];
  const len = html.length;
  let pos = 0;

  while (pos < len) {
    const lt = html.indexOf('<', pos);
    if (lt === -1) {
      break;
    }
    if (html.startsWith('<!--', lt)) {
      const endComment = html.indexOf('-->', lt + 4);
      const end = endComment === -1 ? len : endComment + 3;
      comments.push({
        text: html.slice(lt, end),
        start: lt,
        end,
      });
      pos = end;
      continue;
    }
    const next = html[lt + 1];
    if (next === '!' || next === '?' || next === '/') {
      const gt = html.indexOf('>', lt + 2);
      pos = gt === -1 ? len : gt + 1;
      continue;
    }
    if (next === undefined || !isAsciiLetter(next)) {
      pos = lt + 1;
      continue;
    }

    let i = lt + 1;
    while (i < len && !isWhitespace(html[i]!) && html[i] !== '>' && html[i] !== '/') {
      i += 1;
    }
    const tagName = html.slice(lt + 1, i).toLowerCase();
    const attrs: AttrInfo[] = [];
    let selfClosing = false;
    let wellFormed = false;

    while (i < len) {
      while (i < len && isWhitespace(html[i]!)) {
        i += 1;
      }
      if (i >= len) {
        break;
      }
      if (html[i] === '>') {
        wellFormed = true;
        i += 1;
        break;
      }
      if (html[i] === '/') {
        if (html[i + 1] === '>') {
          selfClosing = true;
          wellFormed = true;
          i += 2;
          break;
        }
        i += 1;
        continue;
      }

      const attrStart = i;
      while (
        i < len &&
        !isWhitespace(html[i]!) &&
        html[i] !== '=' &&
        html[i] !== '>' &&
        html[i] !== '/'
      ) {
        i += 1;
      }
      if (i === attrStart) {
        i += 1;
        continue;
      }
      const attrName = html.slice(attrStart, i);
      const nameEnd = i;
      while (i < len && isWhitespace(html[i]!)) {
        i += 1;
      }

      let assigned = false;
      let value = '';
      let attrEnd = nameEnd;

      if (html[i] === '=') {
        assigned = true;
        i += 1;
        while (i < len && isWhitespace(html[i]!)) {
          i += 1;
        }
        if (i < len && (html[i] === '"' || html[i] === "'")) {
          const quote = html[i]!;
          i += 1;
          const valStart = i;
          const closeIdx = html.indexOf(quote, i);
          if (closeIdx === -1) {
            value = html.slice(valStart);
            i = len;
            attrEnd = len;
          } else {
            value = html.slice(valStart, closeIdx);
            i = closeIdx + 1;
            attrEnd = i;
          }
        } else {
          const valStart = i;
          while (i < len && !isWhitespace(html[i]!) && html[i] !== '>') {
            i += 1;
          }
          value = html.slice(valStart, i);
          attrEnd = i;
        }
      }

      attrs.push({
        name: attrName,
        lowerName: attrName.toLowerCase(),
        assigned,
        value,
        index: attrStart,
        length: attrEnd - attrStart,
      });
    }

    const tag: TagInfo = {
      name: tagName,
      start: lt,
      end: i,
      wellFormed,
      attrs,
    };
    tags.push(tag);
    pos = i;

    if (wellFormed && !selfClosing && (tagName === 'style' || tagName === 'title' || tagName === 'textarea')) {
      const closeRe = new RegExp(`</${tagName}(?:\\s[^>]*)?>`, 'gi');
      closeRe.lastIndex = pos;
      const closeMatch = closeRe.exec(html);
      const contentEnd = closeMatch?.index ?? len;
      if (tagName === 'style') {
        styleBlocks.push({
          content: html.slice(pos, contentEnd),
          contentStart: pos,
        });
      }
      pos = closeMatch !== null ? closeMatch.index + closeMatch[0].length : len;
    }
  }

  return { tags, styleBlocks, comments };
}

function findExternalPrefix(value: string): string | undefined {
  const lower = value.toLowerCase();
  return EXTERNAL_PREFIXES.find((prefix) => lower.startsWith(prefix));
}

function isStrictlyInside(rel: string): boolean {
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isInsideOrEqual(parentDir: string, candidateDir: string): boolean {
  const rel = path.relative(parentDir, candidateDir);
  return rel === '' || isStrictlyInside(rel);
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function isAsciiLetter(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

/** Sort by position and drop violations that overlap an already-reported span. */
function dedupeOverlaps(violations: Violation[]): Violation[] {
  const sorted = [...violations].sort((a, b) => a.index - b.index || b.length - a.length);
  const kept: Violation[] = [];
  for (const v of sorted) {
    const end = v.index + v.length;
    const overlaps = kept.some((k) => {
      const kEnd = k.index + k.length;
      return v.index < kEnd && k.index < end;
    });
    if (!overlaps) {
      kept.push(v);
    }
  }
  return kept;
}

function stripFragmentAndQuery(value: string): string {
  let cleaned = value;
  const hash = cleaned.indexOf('#');
  if (hash !== -1) {
    cleaned = cleaned.slice(0, hash);
  }
  const q = cleaned.indexOf('?');
  if (q !== -1) {
    cleaned = cleaned.slice(0, q);
  }
  return cleaned;
}

function lineColOf(text: string, index: number): { line: number; col: number } {
  const upto = text.slice(0, index);
  let line = 1;
  let pos = upto.indexOf('\n');
  while (pos !== -1) {
    line += 1;
    pos = upto.indexOf('\n', pos + 1);
  }
  const lastNl = upto.lastIndexOf('\n');
  return { line, col: index - lastNl };
}

function snippetOf(text: string, v: Violation): string {
  return text
    .slice(v.index, v.index + v.length)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SNIPPET_MAX);
}
