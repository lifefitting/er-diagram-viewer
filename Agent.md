# Agent.md

This file provides repository architecture, invariants, commands, and engineering guidelines for AI coding agents working in this codebase.

Current release baseline: `0.4.0`. Release evidence and entry criteria live in [docs/release-readiness.md](docs/release-readiness.md); the ELK layout migration record lives in [docs/elk-layout-upgrade.md](docs/elk-layout-upgrade.md).

## Project

Pure-frontend SPA that parses pasted/uploaded SQL DDL into an interactive ER diagram for DB design review. Core differentiator: it heuristically infers FK relationships when the DDL does not declare them, supports multi-workspace `.erreview` archives (plaintext/encrypted/merge), and exports SVG/PNG/DDL/review reports/spec docs — including a zero-server offline single-file HTML build.

## Commands

Runtime: **Bun** (`packageManager: bun@1.3.10`). `bun install` reads `bun.lock`. Vite, Vitest, and Playwright remain the underlying tools — Bun acts as package manager and script runner.

```bash
bun install              # install deps from bun.lock
bun run dev              # Vite dev server (HMR; see "HMR caveats" below)
bun run build            # tsc -b && vite build → ./dist
bun run build:site       # build + assemble landing + app → ./site
bun run build:single     # tsc -b && vite build --mode singlefile → ./dist-single/er-diagram-viewer.html
bun run preview          # serve ./dist (use this when verifying end-to-end)
bun run test             # vitest run (one-shot; 59 test files / 438 tests)
bun run test:watch       # vitest watch mode
bun run test:e2e         # playwright test (45 E2E tests incl. elk-layout.spec.ts & file:// singlefile)
bun run perf:smoke       # quick small-scenario browser perf check
bun run perf:baseline    # 7-scenario browser perf benchmark (small/medium/large/wide/hub/dense/incremental)
bun run perf:check       # verify perf benchmark report against hard gates (idleAnimations=0, p95<=34ms)
bun run typecheck        # tsc -b --noEmit
bun run lint             # eslint "src/**/*.{ts,tsx}"
bun run format           # prettier --write "src/**/*.{ts,tsx,css,json}"
bun run format:check     # prettier --check "src/**/*.{ts,tsx,css,json}"

# Single test file or pattern:
bunx vitest run src/parser/parser.test.ts
bunx vitest run -t "matches user_id"
```

**Gotcha:** bare `bun test` invokes Bun's NATIVE test runner and ignores the `test` script. Always use `bun run test` (or `bunx vitest run`) to go through Vitest.

## Architecture

Pipeline: **SQL text → `Schema` → `InferredFK[]` → Cytoscape graph + React overlay**. Each stage is one directory under `src/`.

### `src/parser/`

Hand-written, dialect-generic. Entry: `parseSql(text)` in [index.ts](src/parser/index.ts).

- [tokenize.ts](src/parser/tokenize.ts) — statement splitter tracking string/identifier/comment state so semicolons inside `'...'`, `` `...` ``, or `/* */` don't break statements. Also exports `splitTopLevel` (paren-aware comma split, used to split column defs) and `unquoteIdent`.
- [parseCreateTable.ts](src/parser/parseCreateTable.ts) — `CREATE TABLE` body parser. Extracts columns, table-level PK/UNIQUE/INDEX/FOREIGN KEY, MySQL trailing `COMMENT='...'`, and inline column `REFERENCES`. **`detectInlineColumnRef` must skip lines whose first token is a constraint keyword** (`CONSTRAINT`/`FOREIGN`/etc.) or it will synthesize bogus FKs from table-level FK clauses.
- [parseAlterTable.ts](src/parser/parseAlterTable.ts) — `ALTER TABLE ADD CONSTRAINT FK / ADD INDEX` and standalone `CREATE INDEX`.
- [normalizeType.ts](src/parser/normalizeType.ts) — maps raw types to `int | float | string | date | bool | blob | json | uuid | unknown`. `unknown` is treated as compatible with everything in the FK inference engine.

Parser scope today: MySQL/PG/SQLite **public** DDL subset. **Not handled:** PG `COMMENT ON TABLE/COLUMN ... IS '...'` (silently dropped — no warning). Anything outside `CREATE TABLE / ALTER TABLE / CREATE INDEX` falls into a silent skip branch in `parseSql`; if you add a new statement kind, also add a warning path for unrecognized variants.

**Type-detection gotcha:** the column-def regex matches a single type word followed by optional `(...)`. Multi-word types (`DOUBLE PRECISION`, `CHARACTER VARYING`, `TIMESTAMP WITH TIME ZONE`) are handled by explicit continuations inside `parseColumnDef`. Do **not** widen the initial regex to two words — that broke `BIGINT NOT NULL` detection (it ate `NOT` as the second type word).

### `src/infer/`

Entry: `inferForeignKeys(schema)` in [inferForeignKeys.ts](src/infer/inferForeignKeys.ts).

Rules, in priority order, all enabled by default:
1. **Name suffix**: column ending in `_id` / `Id` **or `_ref` / `Ref`** (`stripFkSuffix`). Strip the suffix to get a base. [nameMatching.ts](src/infer/nameMatching.ts) generates candidate target names by varying singular/plural and stripping `t_`/`tbl_`/`tb_` prefixes. If the bare base finds nothing, a **same-namespace prefix retry** (`tablePrefixes`) prepends the *source table's* leading namespace segment(s) and looks again — so `credential_ref` in `iam_credential_device` resolves to `iam_credential` (medium confidence). The camelCase forms require a lowercase char before the capital, so `href`/`XRef` aren't mis-split.
2. **Type compatibility**: source column's normalized type must match target PK's. `unknown` matches anything.
3. **Index priority**: when multiple targets tie, prefer the one where the source column is indexed/unique.
4. **Confidence tiers**: `high` (exact name + type + source indexed) / `medium` (name+type only, or prefix normalization needed) / `low` (compound-prefix fallback like `parent_user_id → users`). `low` is hidden from the canvas unless the user toggles `showLowConfidence` or accepts the FK explicitly.

Explicit FKs from the parser are merged with inferred ones via `effectiveForeignKeys` in [store/selectors.ts](src/store/selectors.ts); `decisions[fkKey]` overrides confidence-based visibility (`accept` = always show; `reject` = always hide). A third FK source is **manual** (`source: 'manual'`, stored in `decisionsSlice.manualFks`): user-added relations created either by dragging a field-row connect dot onto another field (`DiagramCanvas` `onConnectStart` — immediate creation on drop, with `kind` defaulted from the target: PK/unique column → `'fk'`, else `'logical'`; grab side persists as `ForeignKey.drawSide` so same-table loops bulge out that side) or via the form inside 「用表单添加…」 in [ManualFkPanel.tsx](src/ui/sidebar/ManualFkPanel.tsx), which also lists every manual relation with a per-row 物理/逻辑 toggle (`decisionsSlice.setManualFkKind` — endpoints keep the drawn direction and re-check key collisions since `kind` participates in key normalization). Both paths share [store/manualFkValidate.ts](src/store/manualFkValidate.ts), which refuses any draft whose `canonicalFkKey` collides with an explicit/inferred/manual FK — even a hidden one — because `buildGraph`'s route-key disambiguation relies on collision counts never changing after routes are persisted. Manual FKs render solid, carry the same layout weight as explicit FKs in ELK (and the dagre fallback), and are included in DDL export. Manual edges are click-selectable on the canvas (Shift/⌘/Ctrl+click batches; marquee uses ONE-KIND-PER-MARQUEE semantics via `polylineIntersectsRect` in `selection/marquee.ts` — touching any card selects tables, touching only edges selects manual edges; Delete/Backspace deletes selected manual edges and never recycle-bins tables). Whole-category visibility toggles (`display.showLogicalLinks` / `showManualLinks`) filter inside `effectiveForeignKeys` so canvas and exports stay in sync. Self-loop edges are hidden in Cytoscape (`edge:loop` is `display:none`, because `segments` cannot render loops); the DOM `SelfLoopLayer` in `DiagramCanvas` draws the orthogonal U-bracket from `routePoints` docked at the field rows on `loopSide`.

Orthogonal to `source` is **`ForeignKey.kind`** (`'fk'` default | `'logical'`): a business-key association (no physical FK). Logical inference is **user-triggered, never automatic**: `runPipeline` only runs [inferLogicalLinks.ts](src/infer/inferLogicalLinks.ts) for `store.logicalKeys` picked in [LogicalPanel.tsx](src/ui/sidebar/LogicalPanel.tsx) (backed by `discoverBusinessKeys`). `logicalKeys` is persisted, cleared on `setSql`, and re-runs the pipeline on change. Clustering groups same-named non-PK columns (38-name blacklist, type-compat; unique-side → star at medium confidence, else pairwise mesh at low; no-hub clusters >4 tables are unselectable / emit `schema.notices`; FK-consumed columns and existing FK keys are excluded via `collectFkExclusions`). `canonicalFkKey` order-normalizes the key for `kind: 'logical'` while stored endpoints keep direction (manual links preserve drawn direction). Logical links render dotted with circle endpoints (`~` separator), are **excluded from module clustering** (`recomputeModules`) and FK badges, get minimal layout weight even when manual, export as `-- LOGICAL:` comments in DDL (never `ALTER TABLE`), and appear in 评审报告 ([exports/toReport.ts](src/exports/toReport.ts)).

### `src/diagram/`

Cytoscape manages graph state + edges only. **Nodes are invisible**: [DiagramCanvas.tsx](src/diagram/DiagramCanvas.tsx) renders each table as an absolutely-positioned HTML overlay synced to the cy node's `renderedBoundingBox` via `pan zoom resize position layoutstop add remove` events (giving exact HTML/CSS layout and crisp rendering across zooms). After auto-layout, `runLayout`'s `fitWithZoomClamp` fits the whole diagram and floors zoom at `MIN_FIT_ZOOM = 0.2` so large schemas stay framed as an overview; the user can wheel-zoom continuously within 15%–100% or step `ZOOM_STOPS` (`15 / 20 / 33 / 50 / 75 / 100`) via `CyView.zoomStep`.

**Layout engine (`layout/`):**
- **Default async ELK kernel**: [runLayout.ts](src/diagram/layout/runLayout.ts) (`runLayout(cy, options): Promise<boolean>`) invokes `computeElkLayout` / `applyElkLayout` in [arrangeWithElk.ts](src/diagram/layout/arrangeWithElk.ts), using worker-free `elkjs/lib/elk.bundled.js` (so `build:single` works offline over `file://` without Worker `SecurityError`s, and Node Vitest runs directly). If ELK throws unexpectedly, `runLayout` falls back automatically to [arrangeForPublication.ts](src/diagram/layout/arrangeForPublication.ts) (`dagre`) so the canvas never blanks out.
- **ELK Layer-1 algorithm upgrades**:
  - *Native compound module grouping*: multi-table non-hub modules are wrapped in ELK compound containers `mod::<moduleKey>` (`elk.hierarchyHandling: 'INCLUDE_CHILDREN'`, `padding: 20`, `hierarchicalSweepiness: 0.9`, `greedySwitchHierarchical.type: 'TWO_SIDED'`; single-module graphs stay flat with zero compound overhead). `extractElkLayout` recursively accumulates container offsets to transform both child node `(x, y)` and container-relative edge sections (`edge.container ?? ownerNode.id`) into global Cytoscape coordinates.
  - *Cross-module hub isolation*: [hubDetection.ts](src/diagram/layout/hubDetection.ts) (`detectHubTables`, default `inDegree >= 6 && distinctSourceModules >= 3`, excluding single-module stars) identifies shared infrastructure hubs; `arrangeWithElk` places them at top-level (never trapped inside a `mod::*` box) and de-weights their cross-module `shortness` / `straightness` to `1` while keeping semantic left→right `direction`.
  - *Port ordering & 2-cycle polish*: small/medium graphs with shared column ports (`<= 120` nodes, `<= 200` edges, `maxGroupSize <= 40`) run a 2-pass unbiased port refinement (Pass 1 collapses shared rows onto one unbiased port; Pass 2 fans ports sorted by Pass 1's peer row Y), followed by post-extraction `reorderSharedPortSlots`. Large/dense/giant-star stress graphs stay 1-pass with adaptive `thoroughness` / `BRANDES_KOEPF`. Direct bidirectional 2-cycles (`A <-> B`) orient the weaker back-edge onto facing inner ports (`detectBidirectionalBackEdges`) to avoid outer wraparound loops.
  - *Isolated grid*: tables with no cross-table FK (including self-loop-only tables) stay outside ELK and are packed below the main diagram by [placeIsolatedGrid.ts](src/diagram/layout/placeIsolatedGrid.ts), sorted by `moduleKey` → `rawName` and width-aligned to `[minX, maxX]`.
- **Async lifecycle & cancellation**: `DiagramCanvas.tsx` guards async full auto-layout and `relayout()` (`CyView.relayout: () => void | Promise<void>` in [cyHandle.ts](src/diagram/cyHandle.ts)) with a monotonic `layoutRunIdRef` cancellation token (`isStale`) so superseded runs or unmounts never mutate a stale/destroyed `cy`. Session restore, `.erreview` import/merge, incremental SQL additions (`placeIncrementalNodes` in [incrementalLayout.ts](src/diagram/layout/incrementalLayout.ts)), and FK decision toggles remain **100% synchronous**.

**Connector routing (`routing/`):**
- Edges are strict orthogonal polylines encoded as `routePoints` (shared by the canvas and SVG export).
- [elkRoute.ts](src/diagram/routing/elkRoute.ts) + [updateEdgeEndpoints.ts](src/diagram/routing/updateEdgeEndpoints.ts): when `!liveRoute` and an edge carries an `elkRoute` whose endpoints and field-row offsets still match live card geometry (`isElkRouteValid`), `updateEdgeEndpoints` uses ELK's global orthogonal route verbatim (`movable = false`, `spreadDock = false`), bypassing `directOrthogonalRoute` and `assignTracks`.
- Interactive drag, card resize, collapse, display option toggles, `manualRoutes`, restored `.erreview` archives (which carry no `elkRoute`), and self-loops automatically fall back to the live cascade in [channelRoute.ts](src/diagram/routing/channelRoute.ts) (direct 2-bend H-V-H, endpoint-aware Dijkstra **detour** with 18px horizontal port stubs and endpoint keep-outs, or **side-bracket** for `gapX < 0`) + `spreadSharedDocks` + `assignTracks`. Dragging a card clears its edges' manual overrides and re-routes live. [overlay/RouteHandles.tsx](src/diagram/overlay/RouteHandles.tsx) saves hand-edited paths into `manualRoutes`.

**Colors & palettes**: each edge is colored by its source table's module color (`data(color)` for light canvas, `data(colorDark)` in dark mode via `applyEdgeTheme` and dark SVG/PNG exports, using hand-stepped `ModuleColor.headerDark` or lightness-floored fallback from [edgeColor.ts](src/diagram/edgeColor.ts)). Eight built-in palettes (`professional` default, `qingci`, `twilight`, `contrast`, `vibrant`, `pastel`, `earth`, `mono`) are registered in [infer/paletteCatalog.ts](src/infer/paletteCatalog.ts) (`PALETTE_OPTIONS` / `PALETTE_IDS`) and [infer/inferModules.ts](src/infer/inferModules.ts) (`MODULE_PALETTES`; design records in [docs/palette-professional.md](docs/palette-professional.md) and [docs/palette-readability.md](docs/palette-readability.md)).

**Tri-state selection & search**: a single `Selection = { matches, neighborhood } | null` ([selection/deriveSelection.ts](src/diagram/selection/deriveSelection.ts) + [closedNeighborhood.ts](src/diagram/selection/closedNeighborhood.ts)) drives cy edge classes (`highlight` / `dimmed`) and overlay rings/opacity. Search matches table/column names & comments (`<mark>` via [overlay/highlight.tsx](src/diagram/overlay/highlight.tsx)); clicking a card sets `focusId` overriding search. Find-style match navigation publishes sorted `searchMatchIds` and steps `searchActiveIndex` (`store/searchNav.ts`, transient).

**Field review notes, canvas interaction, recycle bin**:
- Clicking a field row opens `FieldNoteBubble` → `{ text, updatedAt, severity, status }` stored per `table::column` in `notesSlice.fieldNotes` (persisted; cleared on `setSql`; `setFieldNoteStatus` flips status without touching `updatedAt`). `ReviewNotesOverlay` (`ui/overlays/ReviewNotes.tsx`) sorts open-first → severity → newest and locates via `flashTable`.
- `canvasMode` is `'select'` or `'pan'` (Space-drag / middle-mouse pan in either mode). [cyHandle.ts](src/diagram/cyHandle.ts) holds the bound `CyView` without static-importing Cytoscape (preserving `React.lazy` code-splitting) plus a session-only undo/redo stack of `LayoutSnapshot`s (cap 50, never persisted).
- Delete/Backspace marks tables in `deletedTables`; `visibleSchema` filters them from canvas and view exports; `RecycleBin` restores them without touching SQL.

### `src/store/`

Zustand slices assembled in [index.ts](src/store/index.ts): `schemaSlice`, `decisionsSlice`, `displaySlice` (no layout-kind field), `canvasSlice`, `notesSlice`, `historySlice`, plus `selectors.ts` (`effectiveForeignKeys`, `visibleSchema`). [pipeline.ts](src/store/pipeline.ts) runs `parseSql → mergeShardedTables → inferForeignKeys → inferModules`.

`setSql(sql)` resets layout/overrides/deleted tables for a fresh import; `reparse()` re-derives schema from persisted `rawSql` on reload while keeping layout.

Persistence: `sessionStorage` (key `er-viewer:state:v1`, `PERSIST_VERSION = 2` in [store/persistMigrate.ts](src/store/persistMigrate.ts)) using a **denylist** (`DERIVED_OR_TRANSIENT_FIELDS`). Derived data (`schema`/`inferred`/`modules`) and transient UI state (`search`, `canvasMode`, `canUndo`/`canRedo`, `flashTables`/`flashTick`, `searchMatchIds`/`searchActiveIndex`) are excluded. `viewport` (pan/zoom) is saved debounced and restored one-shot via `clampPan`. Using `sessionStorage` (not `localStorage`) is deliberate so imported production DDL never lingers on disk past the tab. **Never break `PERSIST_VERSION = 2` or `ARCHIVE_VERSION = 1` without an explicit migration plan.**

### `src/ui/` & `src/exports/`

- **`src/ui/overlays/`** — `Toolbar`, `CanvasControls`, `RecycleBin`, `ReviewNotes`, `ExportMenu`, `SqlInputDialog`, `CanvasContextMenu`, `icons.tsx`.
- **`src/ui/sidebar/`** — `Sidebar`, `DisplayControls`, `InferencePanel`, `LogicalPanel`, `ManualFkPanel`, `ModulesPanel`, `AccordionSection`, `icons.tsx`.
- **`src/ui/empty/`** — `EmptyWorkspace` / `WorkspaceRecovery` startup views.
- **`src/ui/theme/`** — `useApplyTheme` toggling `.dark` on `<html>`.

Exports (`src/exports/`) run against `visibleSchema` (excluding recycle-binned tables): PNG (`cy.png`), SVG (`toSvg.ts`, reusing `routePoints`), DDL (`toDdl.ts`), 评审报告 (`toReport.ts`), and 数据库说明文档 (`toSpecDoc.ts`).

**Workspace archive** ([exports/archive.ts](src/exports/archive.ts), `ARCHIVE_VERSION = 1`, multi-archive merge in [exports/mergeArchives.ts](src/exports/mergeArchives.ts)): full persisted snapshot (`getPersistedSnapshot()`, NOT filtered by `visibleSchema`), supporting optional password encryption (PBKDF2-SHA-256 + AES-GCM) alongside plaintext archives. Dropping/uploading a file routes by content (`looksLikeArchive`), validates via `sanitizePersisted`/`migratePersisted` + `parseSql` pre-flight, and bumps `workspaceEpoch` so `<DiagramCanvas>` remounts cleanly into the synchronous restore path.

## Build & Chunk Split

Configured in [vite.config.ts](vite.config.ts) (Terser minification, `mangle.properties` OFF because React + Cytoscape rely on reflective property names):
- **Standard build (`bun run build` → `dist/`)**: `manualChunks` isolates `elkjs` into its own async lazy chunk `elk` (~449 KB gzip, loaded only when auto-layout runs), keeping `index` (~71 KB gzip), `react-vendor` (~45 KB gzip), and `cytoscape` separate.
- **Single-file build (`bun run build:single` → `dist-single/er-diagram-viewer.html`)**: `vite-plugin-singlefile` inlines all JS/CSS including `elk.bundled.js` (~2.4 MB / ~758 KB gzip) for zero-server offline `file://` execution. Do **not** add post-rollup string obfuscation (breaks inlined `React.lazy` dynamic imports).
- **Site build (`bun run build:site` → `site/`)**: `scripts/assemble-site.mjs` combines `landing/` + `dist/` (`app/` + `assets/`).

## HMR Caveats

Vite + React Fast Refresh can preserve React state across HMR without re-running `useEffect([])`. When verifying Cytoscape/layout behavior, **don't trust HMR** — run `bun run build && bun run preview`. `<React.StrictMode>` is intentionally disabled in `src/main.tsx` to avoid double-mount lifecycle issues with Cytoscape.

## Don't Regenerate `.js` Next to `.ts`

Keep `tsc` checks on `--noEmit` (or build via `vite build`); never emit stray `.js` files alongside `.ts` sources under `src/`.

## Docs Conventions

- [docs/roadmap.md](docs/roadmap.md) — product & engineering roadmap
- [docs/release-readiness.md](docs/release-readiness.md) — release evidence, smoke checks, entry criteria
- [docs/elk-layout-upgrade.md](docs/elk-layout-upgrade.md) — ELK layout engine migration & Layer-1 upgrade record
- [docs/SQL_PARSER.md](docs/SQL_PARSER.md) — SQL parser scope & edge cases
- [docs/palette-professional.md](docs/palette-professional.md) / [docs/palette-readability.md](docs/palette-readability.md) — palette design & contrast records

Per-turn handoff logs are not maintained as repo docs: historical changes go into `CHANGELOG.md`, and architectural/invariant changes stay synced in this file (`Agent.md`).

## Samples

[src/samples.ts](src/samples.ts) ships `SAMPLE_ECOMMERCE` (no explicit FKs, MySQL table/column comments, sharded `account_detail_*` tables) and `SAMPLE_BLOG`. On a fresh tab with no persisted `rawSql`, [App.tsx](src/App.tsx) renders `EmptyWorkspace` with an explicit launcher rather than auto-loading a sample. Extend a sample whenever adding new comment-rendering or inference rules.
