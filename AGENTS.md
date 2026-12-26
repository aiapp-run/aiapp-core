> **架构宪法（最高约束 / Architecture Constitution）**：动手改代码或拆任务前，必读 `../aiapp-specs/ARCHITECTURE-CONSTITUTION.md`（中文：`../aiapp-specs/zh-CN/ARCHITECTURE-CONSTITUTION.md`，在线：https://github.com/aiapp-run/aiapp-specs/blob/main/ARCHITECTURE-CONSTITUTION.md）。
> 任何实现不得违反其中的插件交付、DSH 双向兼容、共享后端边界与测试卫生棘轮。

# Engineering Principles & Standards

> Curated from [`cursor/plugins/pstack`](https://github.com/cursor/plugins/tree/main/pstack) @ `2c2c4f1991c216e7e861971c072ce52c1fb5a8e0` (MIT License; see `.agents/skills/LICENSE-pstack.txt`).

## Core Engineering Principles

1. **Prove It Works (`principle-prove-it-works`)**
   Verify every output against the real artifact—run the feature, read the actual value, inspect the diff. Proxies (file mtimes, self-reports, cached output, "it compiles") do not count. Script deterministic checks when possible.
2. **Fix Root Causes (`principle-fix-root-causes`)**
   Reproduce first and trace the fault back to the first wrong decision in code with runtime evidence. Do not ship speculative belt-and-suspenders patches, swallowed errors, or workarounds that hide invalid states. Fix the pattern, not just the instance.
3. **Subtract Before You Add & Delete Legacy APIs (`principle-subtract-before-you-add`, `principle-migrate-callers-then-delete-legacy-apis`)**
   Delete dead code, one-caller wrappers, and redundant validators before building. When replacing an internal API, migrate every caller and delete the old API in the same wave—no compatibility shims or parallel old-and-new paths.
4. **Type-System & Boundary Discipline (`principle-type-system-discipline`, `principle-boundary-discipline`)**
   External data (JSON, HTTP/RPC payloads, CLI args, env vars, config, DB rows) is `unknown` until parsed once at the boundary into a named domain type. Use discriminated unions and branded primitives; avoid unsafe `as` casts; enforce exhaustiveness with `const _exhaustive: never = x;`; derive types from authoritative schemas. See `.agents/skills/typescript-best-practices/SKILL.md`.
5. **Model the Domain & Minimize Reader Load (`principle-model-the-domain`, `principle-minimize-reader-load`)**
   Prefer explicit state machines or lookup tables over scattered booleans and branching. Collapse pass-through layers and shrink mutable state scope. Keep changes small and clear; strip narrative or workaround slop comments (`.agents/skills/no-comments/SKILL.md`).
6. **Test Behavior, Not Implementation (`principle-test-behavior-not-implementation`)**
   Assert observable outputs, errors, persisted state, and external effects through public interfaces using real primitives over brittle mocks. Pin the behavior contract before refactoring; write a failing repro test before fixing when a cheap local test path exists (`.agents/skills/tdd/SKILL.md`).
7. **Sequence Verifiable Units & Idempotency (`principle-sequence-verifiable-units`, `principle-make-operations-idempotent`)**
   Break multi-step work into small verifiable units that each end in a green state. Design commands, migrations, and lifecycle steps to converge idempotently from observed state across restarts or partial failures.
8. **Encode Lessons in Structure (`principle-encode-lessons-in-structure`)**
   When a mistake happens twice, fix it at the highest layer that prevents recurrence: architecture → types → lint → test → docs last (`.agents/skills/correct/SKILL.md`).

## Repository Boundaries (`aiapp-core`)

- `aiapp-core` is the composable-app kernel (plugin contracts, static assembly, release catalog, host dispatch runtime). Keep app-specific business logic out of core.
- Never depend on frozen `laimon-comfy` or external upstream `cf-gitea` at runtime or in tests (read-only reference during development is permitted); do not mutate `laimon-comfy` or `cf-gitea`.
- Never push to remote unless explicitly requested by the user.

## Local Engineering Skills (`.agents/skills/`)

`.claude/skills` is symlinked to `.agents/skills` so Antigravity, Codex, Claude Code, and Cursor share one source of truth:

- `typescript-best-practices`: TypeScript type-system discipline (`SKILL.md` + `references/patterns.md`).
- `engineering-playbooks`: Bug-fix, feature, and refactoring execution playbooks (`SKILL.md` + `playbooks/`).
- `architect`: Sketch two candidate shapes (types, signatures, module boundaries) before cross-boundary edits.
- `blast-radius`: Non-grep breakage analysis proven by running real code.
- `tdd`: Pragmatic failing-test-first workflow for bugs with cheap local test paths.
- `create-verification-skill` / `maintain-verification-skill`: Build and maintain a project-local `verify-<app>` end-to-end verification skill.
- `no-comments`: Remove narrative/workaround slop comments (`references/comment-sicko.md`), keeping only genuine external-invariant notes.
- `correct`: Turn recurring agent mistakes into structural/type/lint/test guardrails.
- `benchmark-checklist`: Vet performance/speedup measurements before reporting.
- `unslop`: Remove AI-slop phrasing from docs, PRs, and summaries.
