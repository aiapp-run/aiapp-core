// Pure Web API helper (zero Node builtins) for resolving root-relative
// `<link rel="canonical" href="/..." />` metadata tags in static HTML artifacts
// against the serving entry's canonical or public origin.

const CANONICAL_LINK_REL_FIRST_RE =
  /<link\s+rel=(["'])canonical\1\s+href=(["'])(\/(?:[A-Za-z0-9._~:@!$&'()*+,;=-]+(?:\/[A-Za-z0-9._~:@!$&'()*+,;=-]+)*)?)\2\s*\/?>/gi;
const CANONICAL_LINK_HREF_FIRST_RE =
  /<link\s+href=(["'])(\/(?:[A-Za-z0-9._~:@!$&'()*+,;=-]+(?:\/[A-Za-z0-9._~:@!$&'()*+,;=-]+)*)?)\1\s+rel=(["'])canonical\3\s*\/?>/gi;
const CANONICAL_NEEDLE = new TextEncoder().encode('canonical');
const ROBOTS_NEEDLE = new TextEncoder().encode('robots');
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const HEAD_CLOSE_RE = /<\/head\s*>/i;
const META_TAG_RE = /<meta\b[^>]*>/gi;
const META_ATTR_RE = /([A-Za-z_:][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
const NOINDEX_DIRECTIVE_RE = /(?:^|[\s,])(?:noindex|none)(?:$|[\s,])/i;

function containsAsciiNeedle(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (needle.length === 0 || haystack.length < needle.length) return false;
  outer: for (let i = 0; i <= haystack.length - needle.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) {
      const b = haystack[i + j];
      const lowered = b !== undefined && b >= 65 && b <= 90 ? b + 32 : b;
      if (lowered !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

function normalizeSafeCanonicalBase(canonicalBase: string | null): string | null {
  if (canonicalBase === null) return null;
  const trimmed = canonicalBase.trim().replace(/\/+$/, '');
  if (trimmed.length === 0 || !/^[\x21-\x7E]+$/.test(trimmed) || /[<>"']/.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin !== trimmed) {
      return null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

/**
 * Resolve any root-relative `<link rel="canonical" href="/..." />` tags inside
 * a static HTML artifact against the entry's canonical/public origin.
 * Documents without a root-relative canonical link tag are returned untouched
 * (same byte reference) so existing artifact bytes remain byte-identical.
 */
export function resolveRelativeCanonicalLink(
  body: Uint8Array,
  canonicalBase: string | null,
): Uint8Array {
  const base = normalizeSafeCanonicalBase(canonicalBase);
  if (base === null || !containsAsciiNeedle(body, CANONICAL_NEEDLE)) {
    return body;
  }
  const html = new TextDecoder().decode(body);
  let replaced = false;
  const step1 = html.replace(
    CANONICAL_LINK_REL_FIRST_RE,
    (_full, _q1: string, _q2: string, path: string) => {
      replaced = true;
      return `<link rel="canonical" href="${base}${path}" />`;
    },
  );
  const step2 = step1.replace(
    CANONICAL_LINK_HREF_FIRST_RE,
    (_full, _q1: string, path: string) => {
      replaced = true;
      return `<link rel="canonical" href="${base}${path}" />`;
    },
  );
  if (!replaced) {
    return body;
  }
  return new TextEncoder().encode(step2);
}

/**
 * Return true when an HTML document's `<head>` declares a robots meta directive
 * that prohibits indexing (`noindex` or `none`). Comments and body text are
 * ignored so normal content mentioning "noindex" is never misclassified.
 */
export function htmlDeclaresNoIndex(body: Uint8Array): boolean {
  if (!containsAsciiNeedle(body, ROBOTS_NEEDLE)) {
    return false;
  }
  const html = new TextDecoder().decode(body);
  const headEnd = html.search(HEAD_CLOSE_RE);
  const region = (headEnd === -1 ? html : html.slice(0, headEnd)).replace(HTML_COMMENT_RE, '');
  for (const tagMatch of region.matchAll(META_TAG_RE)) {
    let name: string | undefined;
    let content: string | undefined;
    for (const attrMatch of tagMatch[0].matchAll(META_ATTR_RE)) {
      const attrName = attrMatch[1]?.toLowerCase();
      const attrValue = (attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '').trim();
      if (attrName === 'name') {
        name = attrValue.toLowerCase();
      } else if (attrName === 'content') {
        content = attrValue;
      }
    }
    if (name === 'robots' && content !== undefined && NOINDEX_DIRECTIVE_RE.test(content)) {
      return true;
    }
  }
  return false;
}
