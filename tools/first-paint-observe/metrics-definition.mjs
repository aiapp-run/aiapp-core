/**
 * First-Paint & Startup Observation Metric Definitions (SPEC 194-205 / Z506).
 *
 * Hardcoded metric definitions shared between code comments, CLI output JSON,
 * and comparison reports.
 *
 * ============================================================================
 * METRIC DEFINITIONS (SPEC 194-205)
 * ============================================================================
 *
 * 1. T_meaningful_content (ms from navigation start)
 *    First time non-skeleton meaningful content is visibly rendered in DOM:
 *    - label="official":
 *        Official boot splash (`[data-dsh-boot]` / BootHandoff placeholder) is
 *        no longer covering/blocking the viewport (detached or non-visible),
 *        AND real chat/workspace UI component(s) are visibly rendered in DOM
 *        with non-empty meaningful content (not a blank page or spinner-only
 *        skeleton).
 *    - label="aiapp-core":
 *        Static publish-time shell (`#static-shell` with
 *        `data-shell-phase="shell-ready"`) is visibly painted with readable
 *        non-skeleton body text (heading + shell content). Because SPEC 192
 *        requires separating "layout visible earlier" from "interaction ready",
 *        `T_interactive_view_visible` (when `#web-profile-view` /
 *        `[data-view-phase="view-ready"]` mounts) is ALSO recorded separately.
 *
 * 2. T_first_edit (ms from navigation start)
 *    First time an editable draft composer (`[data-lexical-editor="true"]`,
 *    `[contenteditable="true"][role="textbox"]`, editable `[contenteditable]`,
 *    or editable `<textarea>`) can be focused AND accepts a single probe
 *    character typed via real keyboard input, observed in the DOM text value.
 *    Immediately after DOM acceptance is confirmed, the probe character is
 *    undone (Ctrl+Z / Backspace) and revert-to-baseline is verified.
 *    Strict safety invariants:
 *    - NEVER clicks Submit/Send, NEVER presses Enter, NEVER triggers models.
 *    - Verifies 0 mutation HTTP requests (POST/PUT/PATCH/DELETE) and 0
 *      external network requests.
 *    - Measured in its own cold isolated sub-pass so it neither waits for
 *      `T_auto_ready` quiet confirmation nor contaminates the zero-input pass.
 *
 * 3. T_auto_ready (ms from navigation start, ZERO clicks & ZERO keyboard input)
 *    Measured in a strictly unclicked, zero-input cold sub-pass ("打开后不操作").
 *    Time until all auto-start plugins/surfaces that normally boot without user
 *    interaction reach settled readiness OR explicit failure / timeout.
 *    Readiness criteria MUST rely on observable DOM and network evidence, NEVER
 *    on manifest entry count alone:
 *    - label="aiapp-core":
 *        (a) DOM evidence: `#static-shell` visible; `[data-testid="web-profile-inventory"]`
 *            rendered with layer list (`li` count > 0);
 *            `[data-composer-layer="official-dsh-editor"]` visible with mounted
 *            editable Lexical editor; `document.documentElement.dataset.viewPhase`
 *            settled to `"view-ready"` (or explicit failure `"view-error"`).
 *        (b) Network evidence (CDP): client entry script, deferred
 *            `inventory-summary` module, and deferred `web-profile` view module
 *            completed with HTTP 2xx/304; 0 failed/aborted module loads;
 *            0 external requests; 0 `/host/*` dispatches while idle; inflight
 *            request count remains 0 across the quiet confirmation window.
 *    - label="official":
 *        (a) DOM evidence: `[data-dsh-boot]` splash exited; real chat composer
 *            surface visibly mounted & editable; no fatal error boundary / boot
 *            error overlay; zero `pageerror`.
 *        (b) Network evidence (CDP): all initiated client JS/CSS/bootstrap
 *            HTTP requests settled (`inflight === 0`) and stayed quiet across
 *            the confirmation window; any WebSocket/RPC bootstrap activity
 *            settled without fatal error; every HTTP 4xx/5xx or failed resource
 *            is explicitly recorded (never hidden as ready).
 *        (c) `window.__DSH_BOOT__` (if exposed, read-only) is inspected ONLY as
 *            a declared roster reference to cross-check actual completed network
 *            module loads — NEVER used as a standalone readiness proof.
 *    Timestamp semantics:
 *      `T_auto_ready` is recorded at `firstSettledAtMs` (the last observable
 *      DOM/network activity timestamp before the quiet confirmation window
 *      passed), NOT inflated by the confirmation window duration.
 *      Explicit failure or timeout is marked `"explicit_failure"` or `"timeout"`
 *      and is NEVER counted as ready in summary statistics.
 *
 * 4. Explicit lazy-loaded features (recorded in a separate column/list)
 *    Features that are designed to load or activate ONLY upon explicit user
 *    action (or remain disabled/never-opened in the Web profile) are tracked
 *    separately and are NEVER counted as missing from `T_auto_ready`.
 * ============================================================================
 */

export const PINNED_UPSTREAM = Object.freeze({
  tag: 'dsh-v0.2.2-rc.4',
  version: '0.2.2-rc.4',
  commit: '3f321d32bfe382212a8ed8785c1d47a5a300aa23',
});

export const WEB_PROFILE_DENOMINATOR = Object.freeze({
  profile: 'web',
  offline: true,
  layerCount: 6,
  layers: [
    'base',
    'web-app',
    'presets/standard',
    'presets/ptc',
    'presets/minimal',
    'presets/cordis',
  ],
  totalEffectiveRows: 202,
  counts: {
    active: 10,
    deferred: 163,
    disabled: 29,
    offlineExcluded: 36,
  },
  sessionQuerySqliteTag: 'mounted-index-never',
});

export const METRIC_DEFINITIONS = Object.freeze({
  specReference: 'SPEC 194-205 (aiapp-specs/specs/aiapp-core/SPEC.md)',
  noSingleRunSpeedupClaim:
    'Distributions over >=5 rounds (min/median/max) are reported; single-run speedup percentage claims are prohibited.',
  T_meaningful_content: {
    unit: 'ms',
    origin: 'navigationStart (performance.now immediately before page.goto)',
    officialCriteria:
      'Official boot splash ([data-dsh-boot]) detached or non-visible AND real chat/workspace UI component visibly rendered with non-skeleton readable content.',
    aiappCoreCriteria:
      'Static publish-time shell (#static-shell[data-shell-phase="shell-ready"]) visibly painted with non-skeleton readable text; T_interactive_view_visible (#web-profile-view[data-view-phase="view-ready"]) is also reported separately per SPEC 192.',
  },
  T_first_edit: {
    unit: 'ms',
    origin: 'navigationStart (fresh cold isolated sub-pass)',
    criteria:
      'Editable draft editor focused, 1 probe character typed via real keyboard input, DOM text change observed, then immediately undone (Ctrl+Z / Backspace) and verified reverted; zero submit/Enter/POST/external requests.',
  },
  T_auto_ready: {
    unit: 'ms',
    origin: 'navigationStart (strictly zero-click, zero-input cold sub-pass)',
    criteria:
      'All auto-start surfaces/plugins settled with observable DOM + CDP network evidence (never manifest entry count alone), confirmed across a quiet window without inflating the timestamp; failures and timeouts are reported explicitly and never counted as ready.',
  },
});

export const EXPLICIT_LAZY_PLUGINS = Object.freeze({
  'aiapp-core': [
    {
      id: 'dsh-official-composer-host',
      kind: 'host-workerd-dispatch',
      trigger: 'Explicit user click on Submit or Enter in composer (POST /host/analyzeComposerDraft)',
      verificationRule: 'Must have 0 /host/* network requests during zero-input pass.',
    },
    {
      id: 'session-query-sqlite',
      kind: 'profile-index-never',
      trigger: 'openAt: never in official Web profile (index never opens at startup)',
      verificationRule: 'DOM attribute data-session-query-sqlite="mounted-index-never".',
    },
    {
      id: 'offline-excluded-and-disabled-web-profile-rows',
      kind: 'profile-excluded-by-policy',
      trigger: 'Excluded/disabled in offline no-account no-model Web profile (29 disabled, 36 offline-excluded in 6-layer denominator)',
      verificationRule: 'Must produce 0 external network requests during zero-input pass.',
    },
  ],
  official: [
    {
      id: 'session-query-sqlite',
      kind: 'profile-index-never',
      trigger: 'openAt: never in web-app.cordis.patch.yml (defers SQLite FTS index; never opens unless overridden to first-search)',
      verificationRule: 'No search index open required during zero-input boot.',
    },
    {
      id: 'session-log-download',
      kind: 'on-demand-command',
      trigger: 'Explicit user /export command or export dialog trigger',
      verificationRule: 'On-demand feature; not counted as missing from zero-input auto-ready.',
    },
    {
      id: 'settings-and-plugin-inventory-surfaces',
      kind: 'on-demand-surface',
      trigger: 'Explicit user navigation into Settings / Plugins panels (ui-settings-*, ui-settings-plugin-inventory)',
      verificationRule: 'On-demand panels; not opened during zero-input pass.',
    },
    {
      id: 'llm-turn-submission-and-model-invocation',
      kind: 'explicit-user-submit',
      trigger: 'Explicit user send/Enter action (prohibited in observation)',
      verificationRule: 'Must produce 0 mutation/LLM requests and 0 external requests during observation.',
    },
    {
      id: 'offline-excluded-and-disabled-web-profile-rows',
      kind: 'profile-excluded-by-policy',
      trigger: 'Excluded/disabled by offline-safety patch and web profile rules (29 disabled, 36 offline-excluded in 6-layer denominator)',
      verificationRule: 'Must produce 0 external network requests during zero-input pass.',
    },
  ],
});

export const RUNTIME_PLUGIN_SET_DECLARATION = Object.freeze({
  'aiapp-core': {
    appId: 'official-web-profile-standard-consumer',
    surfacePath: 'examples/official-web-profile/standard-consumer',
    adapterBoundary: 'reference-harness',
    officialCompatibilityClaim: false,
    sharedDenominator: WEB_PROFILE_DENOMINATOR,
    declaredAppPlugins: [
      { id: 'official-web-profile-adapter', version: '1.0.0', exports: ['shell', 'client', 'view'], mode: 'shell+auto-deferred-view' },
      { id: 'web-profile-standard-consumer-inventory', version: '1.0.0', exports: ['summary'], mode: 'auto-deferred-config' },
      { id: 'dsh-official-composer-host', version: '1.0.0', exports: ['host'], mode: 'explicit-lazy-on-submit' },
    ],
    upstreamPackagesInBrowserBundle: [
      '@deepseek-ai/cordis',
      '@deepseek-ai/cosmokit',
      '@deepseek-ai/dsh-client-ui-renderer',
      '@deepseek-ai/dsh-client-ui-slots',
      '@deepseek-ai/dsh-client-ui-primitives',
      '@deepseek-ai/dsh-client-ui-conversation',
      'lexical',
      'react',
      'react-dom',
    ],
    scopeNote:
      'Assembles the static shell, deferred public inventory summary, and official DSH DraftEditor/ui-renderer/Cordis view on the pinned dsh-v0.2.2-rc.4 kernel; does NOT run the full 173 enabled upstream DSH web plugins in-browser.',
  },
  official: {
    appId: 'dsh-official-web-profile',
    surfacePath: 'dsh --profile web --no-open (via Z501/Z502 offline-safe launcher)',
    adapterBoundary: 'official-upstream',
    officialCompatibilityClaim: true,
    sharedDenominator: WEB_PROFILE_DENOMINATOR,
    declaredAppPlugins: [
      {
        id: 'official-6-layer-web-profile-plus-offline-safety-patch',
        version: PINNED_UPSTREAM.version,
        exports: ['host', 'browser-roster'],
        mode: 'official-boot-handoff',
      },
    ],
    scopeNote:
      'Runs the pinned upstream dsh-v0.2.2-rc.4 Web profile with offline-safety patch; exact loaded client module roster is captured passively from network/DOM each round.',
  },
});

/**
 * Compute distribution summary statistics over numeric samples.
 * Returns null fields when no valid numeric samples exist.
 */
export function computeDistribution(values) {
  const valid = values
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
    .map((v) => Number(v.toFixed(2)))
    .sort((a, b) => a - b);

  if (valid.length === 0) {
    return {
      totalRounds: values.length,
      validCount: 0,
      min: null,
      p25: null,
      median: null,
      p75: null,
      max: null,
      mean: null,
      values: [],
    };
  }

  const quantile = (sorted, q) => {
    if (sorted.length === 1) return sorted[0];
    const pos = (sorted.length - 1) * q;
    const base = Math.floor(pos);
    const rest = pos - base;
    const lower = sorted[base];
    const upper = sorted[Math.min(base + 1, sorted.length - 1)];
    return Number((lower + rest * (upper - lower)).toFixed(2));
  };

  const sum = valid.reduce((acc, v) => acc + v, 0);

  return {
    totalRounds: values.length,
    validCount: valid.length,
    min: valid[0],
    p25: quantile(valid, 0.25),
    median: quantile(valid, 0.5),
    p75: quantile(valid, 0.75),
    max: valid[valid.length - 1],
    mean: Number((sum / valid.length).toFixed(2)),
    values: valid,
  };
}
