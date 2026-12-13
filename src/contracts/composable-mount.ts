import type { ComposableTrustTier } from './types.js';

export interface ComposableMountInput {
  readonly packageId: string;
  readonly trustTier?: ComposableTrustTier | string | null;
  readonly digestVerified: boolean;
}

export type ComposableMountDecision =
  | {
      readonly mode: 'inline-error-boundary';
      readonly trustTier: 'verified-composable';
      readonly requireErrorBoundary: true;
      readonly storagePrefix: string;
      readonly cssScopePrefix: string;
    }
  | {
      readonly mode: 'iframe-sandbox';
      readonly trustTier: 'sandboxed-only';
      readonly sandboxFlags: readonly ['allow-scripts'];
      readonly reason: 'digest_unverified' | 'trust_tier_not_verified_composable' | 'invalid_package_id';
    };

const SAFE_PACKAGE_ID_RE = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,63}$/;

function normalizeCssScopePrefix(packageId: string): string {
  const normalized = packageId.replace(/^@/, '').replaceAll(/[^a-z0-9_-]+/gi, '-');
  return `aiapp-pkg-${normalized}`;
}

/**
 * Resolve the §4.2 / §1.6 mount isolation policy for an L2 composable module:
 * only modules with a valid packageId, verified SHA-256 digest, and Store
 * `verified-composable` trust tier may mount inline (wrapped in an Error
 * Boundary with namespaced storage and CSS scope); all others fail closed to
 * `iframe-sandbox`.
 */
export function resolveComposableMountPolicy(input: ComposableMountInput): ComposableMountDecision {
  if (typeof input.packageId !== 'string' || !SAFE_PACKAGE_ID_RE.test(input.packageId)) {
    return {
      mode: 'iframe-sandbox',
      trustTier: 'sandboxed-only',
      sandboxFlags: ['allow-scripts'],
      reason: 'invalid_package_id',
    };
  }
  if (input.digestVerified !== true) {
    return {
      mode: 'iframe-sandbox',
      trustTier: 'sandboxed-only',
      sandboxFlags: ['allow-scripts'],
      reason: 'digest_unverified',
    };
  }
  if (input.trustTier !== 'verified-composable') {
    return {
      mode: 'iframe-sandbox',
      trustTier: 'sandboxed-only',
      sandboxFlags: ['allow-scripts'],
      reason: 'trust_tier_not_verified_composable',
    };
  }
  return {
    mode: 'inline-error-boundary',
    trustTier: 'verified-composable',
    requireErrorBoundary: true,
    storagePrefix: `aiapp:pkg:${input.packageId}:`,
    cssScopePrefix: normalizeCssScopePrefix(input.packageId),
  };
}
