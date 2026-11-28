import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import cytoscape, { type Core, type EdgeCollection, type EdgeSingular } from 'cytoscape';
import {
  buildElements,
  buildFkSourceColumns,
  nodeId,
  tableBoxSize,
  MIN_WIDTH,
  DRAG_MAX_WIDTH,
} from './buildGraph';
import { buildStylesheet } from './style';
import { useApp, effectiveForeignKeys, visibleSchema } from '../store';
import { manualFkFromDraft, validateManualFk, type ManualFkDraft } from '../store/manualFkValidate';
import { fieldNoteKey, formatNoteTime, NOTE_SEVERITIES, NOTE_STATUSES } from '../store/notesSlice';
import type { FieldNote, NoteSeverity, NoteStatus } from '../store/types';
import type { Table } from '../parser/types';
import { colorForTableModule, moduleDisplayLabel, type ModulesResult } from '../infer/inferModules';
import { SelectionModuleControl } from './selection/SelectionModuleControl';
import {
  bindView,
  unbindView,
  bindHistory,
  seedHistory,
  resetHistory,
  pushHistory,
  getIsApplying,
  getView,
  type LayoutSnapshot,
} from './cyHandle';
import type { NodePos, OverlayState, Selection } from './types';
import { TableOverlay } from './overlay/TableOverlay';
import { applyOverlayGeometry } from './overlay/overlayGeometry';
import { InteractionFpsHud, type InteractionFpsHudHandle } from './overlay/InteractionFpsHud';
import { createViewportFpsTracker } from './overlay/viewportFps';
import { RouteHandles } from './overlay/RouteHandles';
import { runLayout } from './layout/runLayout';
import { placeIncrementalNodes } from './layout/incrementalLayout';
import { clampPanAxis } from './clampPan';
import { updateEdgeEndpoints } from './routing/updateEdgeEndpoints';
import { nodeInfluenceRect, routeMayBeAffected } from './routing/affectedRoutes';
import {
  dragSegment,
  segmentsFromPoints,
  pointsToRoute,
  routeToPoints,
  type Pt,
} from './routing/channelRoute';
import { deriveFocusSelection, deriveSearchSelection } from './selection/deriveSelection';
import { resolveDragGroup, toggleSelected } from './selection/dragGroup';
import { constrainDragDelta, snapVerticalDelta } from './selection/constrainedDrag';
import { arrangeSelection, type SelectionArrangement } from './selection/arrangeSelection';
import { SelectionArrangementIcon } from './selection/SelectionArrangementIcon';
import {
  normalizeRect,
  nodesInMarquee,
  polylineIntersectsRect,
  type Rect,
} from './selection/marquee';
import { TrashIcon } from '../ui/overlays/icons';
import { useResolvedTheme } from '../ui/theme/useApplyTheme';
import { nextZoomStop } from './zoom';
import { reconcileElements } from './reconcileElements';

/**
 * On the dark canvas, dark palette edge colors (mono, earth, darker vibrant)
 * are nearly invisible, so swap each edge's stroke to its precomputed
 * `colorDark` bypass; in light mode remove the bypass so it falls back to the
 * stylesheet `data(color)`. Bypass beats the stylesheet but leaves the
 * highlight/dimmed opacity+width classes untouched.
 */
function applyEdgeTheme(cy: Core, isDark: boolean): void {
  cy.batch(() => {
    cy.edges().forEach((e) => {
      if (isDark) {
        const c = (e.data('colorDark') as string) || (e.data('color') as string);
        // source-arrow too: logical (undirected) edges draw circle endpoints
        // on BOTH ends — leaving the source at data(color) kept the light-
        // canvas hue on the dark canvas.
        e.style({ 'line-color': c, 'target-arrow-color': c, 'source-arrow-color': c });
      } else {
        e.removeStyle('line-color target-arrow-color source-arrow-color');
      }
    });
  });
}

/** Stable prop identity with live behavior, so memoized overlays never retain
 * a stale selection or store closure. */
function useLatestCallback<T extends (...args: never[]) => unknown>(callback: T): T {
  const callbackRef = useRef(callback);
  callbackRef.current = callback;
  const stableRef = useRef<T>();
  if (!stableRef.current) {
    stableRef.current = ((...args: Parameters<T>) => callbackRef.current(...args)) as T;
  }
  return stableRef.current;
}

/**
 * Snapshot the editable layout: MODEL-space card positions (n.position(), NOT
 * renderedBoundingBox — the latter is zoom/pan dependent and would restore
 * wrong) plus a clone of the current width overrides. `manualMove` records the
 * routing mode so undo can restore it (a pristine baseline re-routes statically,
 * not via the live detour).
 */
function capturePositions(cy: Core): Record<string, { x: number; y: number }> {
  const positions: Record<string, { x: number; y: number }> = {};
  cy.nodes('[type = "table"]').forEach((n) => {
    const p = n.position();
    positions[n.id()] = { x: p.x, y: p.y };
  });
  return positions;
}

function captureSnapshot(
  cy: Core,
  widths: Record<string, number>,
  manualMove = false,
): LayoutSnapshot {
  return {
    positions: capturePositions(cy),
    widths: { ...widths },
    routes: { ...useApp.getState().manualRoutes },
    manualMove,
  };
}

/** Write the current card positions into the store so a page refresh restores
 *  this arrangement (only the 重置布局 button / a new import re-layouts). */
function persistLayout(cy: Core): void {
  useApp.getState().setNodePositions(capturePositions(cy));
}

/**
 * Mark the given tables 建议删除 and hide them: drop the manual-route overrides
 * for every edge touching them (so a restore gets a fresh auto-route, never a
 * stale re-dock), then store an audited decision timestamp. SQL is untouched.
 */
function hideTables(cy: Core, ids: string[]): void {
  if (ids.length === 0) return;
  const idSet = new Set(ids);
  const fkKeys: string[] = [];
  cy.edges().forEach((e) => {
    if (idSet.has(e.source().id()) || idSet.has(e.target().id())) {
      const k = e.data('fkKey') as string | undefined;
      if (k) fkKeys.push(k);
    }
  });
  if (fkKeys.length) useApp.getState().clearManualRoutesForNode(fkKeys);
  useApp.getState().deleteTables(ids);
}

/**
 * Clamp a desired pan so the content's bounding box can never be dragged fully
 * off-screen — at least `PAN_MARGIN` px of it always stays in view. Without this
 * a single fast drag flings the whole diagram into the void ("content vanished,
 * can't find it"). Returns the pan unchanged when there are no elements. The
 * per-axis math lives in the pure, unit-tested `clampPanAxis`.
 */
function clampPan(cy: Core, pan: { x: number; y: number }): { x: number; y: number } {
  const els = cy.elements();
  if (els.empty()) return pan;
  const bb = els.boundingBox();
  const z = cy.zoom();
  return {
    x: clampPanAxis(pan.x, bb.x1, bb.x2, cy.width(), z),
    y: clampPanAxis(pan.y, bb.y1, bb.y2, cy.height(), z),
  };
}

export function DiagramCanvas() {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const cyRef = useRef<Core | null>(null);
  const fpsHudRef = useRef<InteractionFpsHudHandle | null>(null);

  const rawSchema = useApp((s) => s.schema);
  const inferred = useApp((s) => s.inferred);
  const decisions = useApp((s) => s.decisions);
  const manualFks = useApp((s) => s.manualFks);
  const fieldNotes = useApp((s) => s.fieldNotes);
  const setFieldNote = useApp((s) => s.setFieldNote);
  const display = useApp((s) => s.display);
  const search = useApp((s) => s.search);
  const searchScope = useApp((s) => s.searchScope);
  const modules = useApp((s) => s.modules);
  const collapsed = useApp((s) => s.collapsed);
  const tableWidths = useApp((s) => s.tableWidths);
  const flashTables = useApp((s) => s.flashTables);
  const flashTick = useApp((s) => s.flashTick);
  const clearFlash = useApp((s) => s.clearFlash);
  const toggleCollapsed = useApp((s) => s.toggleCollapsed);
  const setTableWidth = useApp((s) => s.setTableWidth);
  const setTableWidths = useApp((s) => s.setTableWidths);
  const setColumnOrder = useApp((s) => s.setColumnOrder);
  const canvasMode = useApp((s) => s.canvasMode);
  const deletedTables = useApp((s) => s.deletedTables);
  // NB: `manualRoutes` is intentionally NOT subscribed here — nothing in render
  // reads it; the cy event handlers read it fresh via `useApp.getState()` at
  // call time. Subscribing would force a full re-render on every route edit.
  const setSearchMatches = useApp((s) => s.setSearchMatches);
  const searchMatchIds = useApp((s) => s.searchMatchIds);
  const searchActiveIndex = useApp((s) => s.searchActiveIndex);
  const isDark = useResolvedTheme() === 'dark';

  // The schema actually drawn: recycle-bin'd tables (+ their edges) filtered out.
  // Everything downstream keys off this, never the raw `schema`.
  const schema = useMemo(() => visibleSchema(rawSchema, deletedTables), [rawSchema, deletedTables]);

  const [positions, setPositions] = useState<NodePos[]>([]);
  // React owns low-frequency table CONTENT. Camera/drag geometry is mirrored
  // into refs and written to the registered roots once per animation frame.
  const positionsRef = useRef<NodePos[]>([]);
  const overlayElementsRef = useRef(new Map<string, HTMLDivElement>());
  const overlayGeometryRef = useRef(new Map<string, Pick<NodePos, 'x' | 'y' | 'w' | 'h'>>());
  const syncOverlaysRef = useRef<((publishModels?: boolean) => void) | null>(null);
  const [positionRevision, setPositionRevision] = useState(0);
  const registerOverlayElement = useCallback((id: string, element: HTMLDivElement | null) => {
    if (!element) {
      overlayElementsRef.current.delete(id);
      return;
    }
    overlayElementsRef.current.set(id, element);
    const geometry = overlayGeometryRef.current.get(id);
    if (geometry) applyOverlayGeometry(element, geometry);
  }, []);
  const [tooltip, setTooltip] = useState<{ x: number; y: number; text: string } | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  // Explicit multi-select group for manual layout: the set of cards that drag
  // together. Separate from `focusId` (which drives the FK-neighborhood
  // highlight) so additive selection never moves the camera or re-dims edges.
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [selectionArrangeMenu, setSelectionArrangeMenu] = useState<'align' | 'distribute' | null>(
    null,
  );
  useEffect(() => {
    if (selectedIds.size < 2) setSelectionArrangeMenu(null);
  }, [selectedIds]);
  // Rubber-band selection box (viewport px) while the user drags on empty
  // canvas; null when no marquee is in progress.
  const [marquee, setMarquee] = useState<Rect | null>(null);
  // True while Space is held — turns an empty-canvas drag into a pan instead of
  // a marquee, and swaps the cursor to a grab hand.
  const [spaceHeld, setSpaceHeld] = useState(false);
  // True for the duration of an active pan drag (grabbing cursor).
  const [panning, setPanning] = useState(false);
  // The edge currently showing route-edit handles (hover, or held during a
  // segment drag). At most one edge's handles are ever shown.
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  // In-flight drag-to-connect gesture (started from a field row's connect dot):
  // a smooth rubber curve from the source port to the cursor, plus the hovered
  // drop row (with live validity). Container-relative px. `dir` is the
  // horizontal exit direction of the grabbed dot (left dot = -1, right = +1)
  // so the curve leaves the card naturally. Null when idle.
  const [connectDrag, setConnectDrag] = useState<null | {
    from: { table: string; col: string };
    dir: 1 | -1;
    start: { x: number; y: number };
    cursor: { x: number; y: number };
    /** `sameTable` = hovered row belongs to the source table — the rubber
     *  curve then bends into a same-side U instead of cutting across the card. */
    target: {
      x: number;
      y: number;
      w: number;
      h: number;
      valid: boolean;
      sameTable: boolean;
    } | null;
  }>(null);
  // Transient result pill after a connect drop (success or why it was refused).
  const [connectNotice, setConnectNotice] = useState<null | { text: string; tone: 'ok' | 'err' }>(
    null,
  );
  const connectNoticeTimer = useRef<number | null>(null);
  const showConnectNotice = useCallback((text: string, tone: 'ok' | 'err') => {
    if (connectNoticeTimer.current !== null) clearTimeout(connectNoticeTimer.current);
    setConnectNotice({ text, tone });
    connectNoticeTimer.current = window.setTimeout(() => {
      connectNoticeTimer.current = null;
      setConnectNotice(null);
    }, 2400);
  }, []);
  // Field-note bubble (评审批注): opened by clicking a field row; anchored
  // below the row, container-relative. Null when closed.
  const [noteEditor, setNoteEditor] = useState<null | {
    table: string;
    col: string;
    x: number;
    y: number;
  }>(null);
  // Manual relations currently selected on the canvas (fkKey → path label).
  // Click a hand-drawn edge to select; Shift/⌘/Ctrl+click toggles membership
  // for BATCH deletion — same modifier convention as table multi-select.
  // Delete/Backspace (or the pill button) removes them all; Esc / background
  // click clears. Only manual edges are selectable — inferred candidates are
  // decided in the panel, explicit FKs live in the DDL.
  const [selectedEdges, setSelectedEdges] = useState<Map<string, string>>(new Map());
  const selectedEdgesRef = useRef(selectedEdges);
  selectedEdgesRef.current = selectedEdges;
  /** Single-click = replace selection; modifier click = toggle membership. */
  const pickEdge = (fkKey: string, label: string, additive: boolean) => {
    setSelectedEdges((prev) => {
      const next = additive ? new Map(prev) : new Map<string, string>();
      if (additive && prev.has(fkKey)) next.delete(fkKey);
      else next.set(fkKey, label);
      return next;
    });
  };
  const deleteSelectedEdges = () => {
    const s = useApp.getState();
    for (const fkKey of selectedEdgesRef.current.keys()) {
      s.removeManualFk(fkKey.split('#')[0]);
    }
    setSelectedEdges(new Map());
  };
  const equalizeSelectedWidths = () => {
    const cy = cyRef.current;
    if (!cy || selectedIds.size < 2) return;
    setSelectionArrangeMenu(null);
    const nodes = [...selectedIds]
      .map((id) => cy.getElementById(id))
      .filter((node) => node && !node.empty());
    if (nodes.length < 2) return;
    const maxWidth = Math.max(...nodes.map((node) => (node.data('boxWidth') as number) ?? 0));
    if (!Number.isFinite(maxWidth) || maxWidth <= 0) return;
    const updates: Record<string, number> = {};
    const fkKeys = new Set<string>();
    for (const node of nodes) {
      const table = tableByIdRef.current.get(node.id());
      if (table) updates[table.name] = maxWidth;
      node.connectedEdges().forEach((edge) => {
        fkKeys.add(edge.data('fkKey') as string);
      });
    }
    if (fkKeys.size > 0) useApp.getState().clearManualRoutesForNode([...fkKeys]);
    setTableWidths(updates);
    const nextWidths = { ...tableWidthsRef.current, ...updates };
    if (!getIsApplying()) pushHistory(captureSnapshot(cy, nextWidths, manualMoveRef.current));
    showConnectNotice(`已按最宽表统一 ${nodes.length} 张表的宽度`, 'ok');
  };
  const arrangeSelectedTables = (operation: SelectionArrangement) => {
    const cy = cyRef.current;
    if (!cy || selectedIds.size < 2) return;
    const nodes = [...selectedIds]
      .map((id) => cy.getElementById(id))
      .filter((node) => node && !node.empty());
    if (nodes.length < 2) return;
    if (operation.startsWith('distribute-') && nodes.length < 3) {
      showConnectNotice('均匀分布至少需要选择 3 张表', 'err');
      return;
    }
    const arranged = arrangeSelection(
      nodes.map((node) => {
        const position = node.position();
        return {
          id: node.id(),
          x: position.x,
          y: position.y,
          width: (node.data('boxWidth') as number) ?? 0,
          height: (node.data('boxHeight') as number) ?? 0,
        };
      }),
      operation,
    );
    const moved = nodes.filter((node) => {
      const current = node.position();
      const next = arranged[node.id()];
      return next && (Math.abs(next.x - current.x) > 0.01 || Math.abs(next.y - current.y) > 0.01);
    });
    const label = SELECTION_ARRANGEMENT_LABELS[operation];
    setSelectionArrangeMenu(null);
    if (moved.length === 0) {
      showConnectNotice(`所选表已满足${label}`, 'ok');
      return;
    }

    const fkKeys = new Set<string>();
    for (const node of moved) {
      node.connectedEdges().forEach((edge) => {
        const key = edge.data('fkKey') as string | undefined;
        if (key) fkKeys.add(key);
      });
    }
    if (fkKeys.size > 0) useApp.getState().clearManualRoutesForNode([...fkKeys]);
    manualMoveRef.current = true;
    cy.batch(() => {
      for (const node of moved) node.position(arranged[node.id()]);
    });
    updateEdgeEndpoints(
      cy,
      cy.edges(),
      collapsedRef.current,
      tableByIdRef.current,
      displayRef.current,
      manualMoveRef.current,
      useApp.getState().manualRoutes,
    );
    if (!getIsApplying()) {
      const snapshot = captureSnapshot(cy, tableWidthsRef.current, manualMoveRef.current);
      pushHistory(snapshot);
      useApp.getState().setNodePositions(snapshot.positions);
    }
    showConnectNotice(`已完成${label}`, 'ok');
  };
  // Bumped during a segment drag to re-render the handles from the live route.
  const [, bumpRouteTick] = useState(0);
  const draggingEdgeRef = useRef(false);
  // True only while a user header-drag is actively moving cards. The live
  // per-frame reroute (flushDrag) skips manual overrides while this is set so a
  // hand-edited route can't re-dock (and flip its port side) under the moving
  // card. Programmatic moves (undo / relayout / restore) leave it false.
  const nodeDraggingRef = useRef(false);
  // Delayed-hide timer so moving the cursor from the thin edge onto a handle
  // dot doesn't drop the handles mid-reach.
  const hideHandlesTimer = useRef<number | null>(null);
  // Teardown fns for in-flight window drag listeners (see beginDrag). Called by
  // the mount-effect cleanup so a mid-drag unmount can't leak a listener or fire
  // one against a destroyed cy.
  const dragCleanups = useRef<Set<() => void>>(new Set());

  const tableById = useMemo(() => {
    const m = new Map<string, Table>();
    if (schema) for (const t of schema.tables) m.set(nodeId(t.name), t);
    return m;
  }, [schema]);

  /** Current effective module shared by the selected tables. An empty value
   *  means the selection spans multiple modules, which is exactly when the
   *  batch picker is most useful. */
  const selectedModuleKey = useMemo(() => {
    const keys = new Set<string>();
    for (const id of selectedIds) {
      const table = tableById.get(id);
      const key = table ? modules.byTable.get(table.name) : undefined;
      if (key) keys.add(key);
    }
    return keys.size === 1 ? [...keys][0] : '';
  }, [selectedIds, tableById, modules]);

  const effectiveFks = useMemo(
    () =>
      schema
        ? effectiveForeignKeys(
            schema,
            inferred,
            decisions,
            display.showLowConfidence,
            deletedTables,
            manualFks,
            display,
          )
        : [],
    [schema, inferred, decisions, display, deletedTables, manualFks],
  );

  /** table.name → Set of column names that act as FK source. Drives the FK badge. */
  const fkSourceColumns = useMemo(() => buildFkSourceColumns(effectiveFks), [effectiveFks]);

  /** table.name → column → note severity. Drives the row-marker dot (colored
   *  by 级别: 建议 amber / 警告 orange / 阻塞 rose). */
  const noteColumnsByTable = useMemo(() => {
    const m = new Map<string, Map<string, NoteSeverity>>();
    for (const [key, note] of Object.entries(fieldNotes)) {
      const i = key.indexOf('::');
      if (i < 0) continue;
      const t = key.slice(0, i);
      let cols = m.get(t);
      if (!cols) {
        cols = new Map();
        m.set(t, cols);
      }
      cols.set(key.slice(i + 2), note.severity ?? 'suggest');
    }
    return m;
  }, [fieldNotes]);

  // Reflect the manual-edge selection as a cy class. Rebuilds wipe classes and
  // `positions` changes on every rebuild/pan, so it doubles as the re-apply
  // trigger; selections whose edges vanished (deleted) are pruned.
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy) return;
    cy.edges('.manual-selected').removeClass('manual-selected');
    if (selectedEdges.size === 0) return;
    const found = new Set<string>();
    cy.edges()
      .filter((e) => selectedEdges.has(e.data('fkKey') as string))
      .forEach((e) => {
        found.add(e.data('fkKey') as string);
        e.addClass('manual-selected');
      });
    if (found.size !== selectedEdges.size) {
      setSelectedEdges((prev) => {
        const next = new Map([...prev].filter(([k]) => found.has(k)));
        return next.size === prev.size ? prev : next;
      });
    }
  }, [selectedEdges, positionRevision]);

  /** Row click → open the review-note bubble anchored under that row. */
  const onOpenNote = (table: string, col: string, e: React.MouseEvent) => {
    const containerEl = containerRef.current;
    if (!containerEl) return;
    const rect = containerEl.getBoundingClientRect();
    const rr = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setNoteEditor({
      table,
      col,
      x: Math.min(
        Math.max(rr.left - rect.left + Math.min(150, rr.width / 2), 156),
        rect.width - 156,
      ),
      y: Math.max(8, Math.min(rr.bottom - rect.top + 6, rect.height - 280)),
    });
  };

  const searchSelection = useMemo<Selection>(
    () => deriveSearchSelection(schema, effectiveFks, search, searchScope),
    [schema, effectiveFks, search, searchScope],
  );

  const focusSelection = useMemo<Selection>(
    () => deriveFocusSelection(schema, effectiveFks, focusId),
    [schema, effectiveFks, focusId],
  );

  // Focus takes precedence over search when both are active.
  const selection: Selection = focusSelection ?? searchSelection;

  // Publish the ordered list of search matches for find-style navigation. Sort
  // by on-canvas reading order (top→bottom, then left→right) so pressing Enter
  // walks the diagram naturally; the toolbar reads this list for its "n / m"
  // counter. `positions` is a dependency (a re-run trigger, not read here) so
  // the order is re-derived after a drag/layout — and once cy becomes ready on
  // cold start, when the first run sorted nothing. setSearchMatches keeps the
  // active cursor on the same node across a pure reorder, so re-publishing
  // never disrupts an in-progress find.
  useEffect(() => {
    const matches = searchSelection?.matches;
    if (!matches || matches.size === 0) {
      setSearchMatches([]);
      return;
    }
    const ids = Array.from(matches);
    const cy = cyRef.current;
    if (cy) {
      // Read each node's position ONCE into a map, then sort against it —
      // cy.getElementById(...).position() inside the comparator would re-look-up
      // O(n log n) times. A match can reference a node not yet in cy (this
      // effect runs before the rebuild effect in the same commit, e.g. on
      // recycle-bin restore or re-import with an active search); park those at
      // a huge finite coordinate (finite so two missing nodes compare to 0,
      // not NaN) so they sort last instead of crashing the comparator — the
      // rebuild re-runs this effect (via `positions`) with real coordinates.
      const FAR = Number.MAX_SAFE_INTEGER;
      const pos = new Map(
        ids.map((id) => {
          const n = cy.getElementById(id);
          return [id, n.length > 0 ? n.position() : { x: FAR, y: FAR }] as const;
        }),
      );
      ids.sort((a, b) => {
        const pa = pos.get(a)!;
        const pb = pos.get(b)!;
        return pa.y - pb.y || pa.x - pb.x;
      });
    }
    setSearchMatches(ids);
  }, [searchSelection, setSearchMatches, positionRevision]);

  // Follow the active match: pan (keeping zoom) so it's centered. Only fires
  // once the user steps into the results (Enter / nav buttons → index ≥ 0), so
  // the camera never jumps around while typing. The ref guard means a re-publish
  // that merely reorders the list (e.g. dragging a matched card) keeps the
  // cursor on the same node WITHOUT re-centering — only an actual change of the
  // active match node pans the camera.
  const lastCenteredMatchRef = useRef<string | null>(null);
  useEffect(() => {
    if (searchActiveIndex < 0) {
      lastCenteredMatchRef.current = null;
      return;
    }
    const id = searchMatchIds[searchActiveIndex];
    if (id && id !== lastCenteredMatchRef.current) {
      lastCenteredMatchRef.current = id;
      getView()?.centerOnNode(id);
    }
  }, [searchActiveIndex, searchMatchIds]);

  const activeMatchId = searchActiveIndex >= 0 ? (searchMatchIds[searchActiveIndex] ?? null) : null;

  // Recolor edges when the theme flips (no element rebuild). Dark mode swaps to
  // the visible `colorDark`; light mode reverts to the stylesheet `color`.
  useEffect(() => {
    const cy = cyRef.current;
    if (cy) applyEdgeTheme(cy, isDark);
  }, [isDark]);

  // Refs for use inside cy event handlers (which are bound once on mount).
  const tableByIdRef = useRef(tableById);
  tableByIdRef.current = tableById;
  const modulesRef = useRef<ModulesResult>(modules);
  modulesRef.current = modules;
  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;
  const displayRef = useRef(display);
  displayRef.current = display;
  // Mirror so the rebuild effect can theme freshly-built edges without taking
  // `isDark` as a dep (a theme toggle must not trigger a full element rebuild).
  const isDarkRef = useRef(isDark);
  isDarkRef.current = isDark;
  // True once the user has manually moved a card. Flips edge routing from the
  // static dagre channels to a live obstacle-avoiding detour so dragged
  // connectors follow the nodes instead of snapping to frozen layout-time
  // waypoints; reset to false whenever a fresh layout runs (so the pristine
  // publication look + SVG export stay byte-stable until something is moved).
  const manualMoveRef = useRef(false);
  // Mirrors for the mount-bound view/history closures (zoom-to-selection,
  // snapshot capture/apply) so they read live state without re-binding.
  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;
  const tableWidthsRef = useRef(tableWidths);
  tableWidthsRef.current = tableWidths;
  // Whether the persisted camera has already been applied for THIS cy instance.
  // A fresh mount (refresh / remount) re-arms it; mid-session rebuilds must not
  // snap the camera back.
  const viewportRestoredRef = useRef(false);
  // Signature of the node set the undo history was last baselined against. The
  // rebuild effect resets history only when this changes (a real structural
  // change), so a visibility-only rebuild (FK accept/reject, showLowConfidence)
  // preserves the user's card-move undo stack.
  const historyNodeSetRef = useRef<string>('');
  // Monotonic cancellation token for async ELK layout runs. Bumped on every
  // rebuild, relayout, and unmount so a slow/superseded layout Promise can
  // never overwrite newer state or touch a destroyed cytoscape instance.
  const layoutRunIdRef = useRef(0);

  // Mount cytoscape once.
  useEffect(() => {
    if (!containerRef.current) return;
    const cy = cytoscape({
      container: containerRef.current,
      // Edges use `curve-style: segments` with the bend points hand-placed by
      // updateEdgeEndpoints. The bends come from arrangeForPublication's
      // dagre channel waypoints (orthogonalised through node-free gutters),
      // so no connector crosses a card body.
      style: buildStylesheet(),
      wheelSensitivity: 0.2,
      minZoom: 0.15,
      maxZoom: 1,
      boxSelectionEnabled: false,
      // Empty-canvas drag is reserved for marquee selection (handled by our own
      // mousedown below), so cytoscape's drag-to-pan is off. Wheel input is
      // likewise intercepted (pan on scroll, zoom on pinch) by the `wheel`
      // listener wired up in this effect, so cytoscape's own wheel-zoom is off
      // too. Panning/zooming still happen programmatically (CanvasControls,
      // module flash, fit) — those flags only gate *user* input, not the API.
      userPanningEnabled: false,
      userZoomingEnabled: false,
    });
    cyRef.current = cy;
    viewportRestoredRef.current = false; // fresh instance → re-arm the camera restore

    // Persist the camera (pan + zoom) so a refresh restores the exact on-screen
    // view, not just node positions. Debounced + reads LIVE cy.pan()/cy.zoom()
    // at fire time, so transient values during mount/restore/animation coalesce
    // to a single write of the settled camera. Captures every change uniformly:
    // the initial fit, 重置布局, fit/zoom-to-selection/center-on-node, and user
    // wheel/drag pan.
    let saveTimer: number | undefined;
    const saveViewport = () => {
      if (saveTimer !== undefined) clearTimeout(saveTimer);
      saveTimer = window.setTimeout(() => {
        saveTimer = undefined;
        const p = cy.pan();
        useApp.getState().setViewport({ x: p.x, y: p.y, zoom: cy.zoom() });
      }, 200);
    };

    // Each mount supplies its OWN cy-bound relayout closure. The closure
    // captures `cy` directly so it cannot drift to a stale instance even if
    // the canvas remounts. This is the React-idiomatic alternative to a
    // module-level cytoscape singleton (see review P2): the toolbar still
    // reaches in via `cyHandle.relayoutCurrent()` for one-line ergonomics,
    // but the bind/unbind lifecycle is now strictly tied to mount/unmount.
    // Imperative view + history closures, bound into cyHandle so CanvasControls
    // and the keyboard shortcuts drive the canvas without importing cytoscape.
    const fitImpl = () => cy.fit(undefined, 60);
    const resetZoomImpl = () =>
      cy.zoom({ level: 1, renderedPosition: { x: cy.width() / 2, y: cy.height() / 2 } });
    const zoomStepImpl = (direction: 1 | -1) =>
      cy.zoom({
        level: nextZoomStop(cy.zoom(), direction),
        renderedPosition: { x: cy.width() / 2, y: cy.height() / 2 },
      });
    const zoomToSelectionImpl = () => {
      const ids = selectedIdsRef.current;
      if (ids.size === 0) return; // no-op when nothing is multi-selected
      const eles = cy.nodes().filter((n) => ids.has(n.id()));
      if (eles.empty()) return;
      cy.animate({ fit: { eles, padding: 80 } }, { duration: 250, easing: 'ease-in-out' });
    };
    const fitNodesImpl = (ids: string[]) => {
      const wanted = new Set(ids);
      const eles = cy.nodes().filter((node) => wanted.has(node.id()));
      if (eles.empty()) return;
      cy.animate({ fit: { eles, padding: 80 } }, { duration: 350, easing: 'ease-in-out' });
    };
    const centerOnNodeImpl = (id: string) => {
      const n = cy.getElementById(id);
      if (!n || n.empty()) return; // matched node may have been deleted/rebuilt
      cy.animate({ center: { eles: n } }, { duration: 250, easing: 'ease-in-out' });
    };
    const applySnapshot = (snap: LayoutSnapshot) => {
      cy.batch(() => {
        cy.nodes().forEach((n) => {
          const p = snap.positions[n.id()];
          if (p) n.position(p);
        });
      });
      // Restore the snapshot's routing mode so undoing back to a pristine
      // baseline re-routes via the static dagre channels it was captured with,
      // not the live detour. (`?? current` keeps the flag for pre-field snapshots.)
      manualMoveRef.current = snap.manualMove ?? manualMoveRef.current;
      // Restore the hand-edited connector routes too, so undo/redo of a route
      // edit works. Pass snap.routes straight into the reroute (the ref mirror
      // won't reflect the store update synchronously within this closure).
      useApp.getState().replaceManualRoutes(snap.routes);
      // Reconcile width overrides: clear any absent from the snapshot, set the
      // rest. setTableWidth drives the resize effect (re-applies boxWidth +
      // reroutes); the immediate reroute below covers the position-only case.
      // Reached via getState() so this once-bound closure has no stale dep.
      const setWidth = useApp.getState().setTableWidth;
      for (const name of Object.keys(tableWidthsRef.current)) {
        if (!(name in snap.widths)) setWidth(name, null);
      }
      for (const name of Object.keys(snap.widths)) {
        setWidth(name, snap.widths[name]);
      }
      updateEdgeEndpoints(
        cy,
        cy.edges(),
        collapsedRef.current,
        tableByIdRef.current,
        displayRef.current,
        manualMoveRef.current,
        snap.routes,
      );
      cy.trigger('resize');
      // The restored layout is now current — persist it so a refresh keeps it.
      useApp.getState().setNodePositions(snap.positions);
    };
    const relayout = () => {
      if (cy.nodes().length === 0) return;
      const runId = ++layoutRunIdRef.current;
      return runLayout(cy, {
        collapsed: collapsedRef.current,
        tableById: tableByIdRef.current,
        display: displayRef.current,
        isStale: () => runId !== layoutRunIdRef.current || cy.destroyed(),
        onBeforeCommit: () => {
          // A fresh layout re-canonicalises positions → static ELK channels again,
          // and clears hand-edited routes before layoutstop runs updateEdgeEndpoints.
          manualMoveRef.current = false;
          useApp.getState().clearAllManualRoutes();
        },
      }).then((applied) => {
        if (!applied || runId !== layoutRunIdRef.current || cy.destroyed()) return;
        persistLayout(cy); // 重置布局 saves the new auto-layout so refresh keeps it
        resetHistory();
        seedHistory(captureSnapshot(cy, tableWidthsRef.current, manualMoveRef.current));
      });
    };
    bindView({
      cy,
      relayout,
      fit: fitImpl,
      resetZoom: resetZoomImpl,
      zoomStep: zoomStepImpl,
      zoomToSelection: zoomToSelectionImpl,
      fitNodes: fitNodesImpl,
      centerOnNode: centerOnNodeImpl,
      getZoom: () => cy.zoom(),
      onZoomChange: (cb) => {
        cy.on('zoom', cb);
        return () => cy.off('zoom', cb);
      },
    });
    bindHistory(applySnapshot, (u, r) => useApp.getState().setHistoryFlags(u, r));

    const syncNodeGeometry = (ids: Iterable<string>) => {
      for (const id of ids) {
        const node = cy.getElementById(id);
        if (node.empty()) continue;
        const bb = node.renderedBoundingBox({ includeLabels: false });
        const geometry = { x: bb.x1, y: bb.y1, w: bb.w, h: bb.h };
        overlayGeometryRef.current.set(id, geometry);
        const element = overlayElementsRef.current.get(id);
        if (element) applyOverlayGeometry(element, geometry);
      }
    };

    const syncPositions = (publishModels = false) => {
      const pos: NodePos[] = [];
      const liveIds = new Set<string>();
      cy.nodes().forEach((n) => {
        const bb = n.renderedBoundingBox({ includeLabels: false });
        const t = tableByIdRef.current.get(n.id());
        if (!t) return;
        const mods = modulesRef.current;
        const moduleColor = colorForTableModule(t.name, mods.byTable, mods.modules);
        const moduleKey = mods.byTable.get(t.name) ?? '';
        const next = {
          id: n.id(),
          table: t,
          x: bb.x1,
          y: bb.y1,
          w: bb.w,
          h: bb.h,
          moduleColor,
          moduleKey: moduleDisplayLabel(moduleKey, mods.modules),
        };
        pos.push(next);
        liveIds.add(next.id);
        const geometry = { x: next.x, y: next.y, w: next.w, h: next.h };
        overlayGeometryRef.current.set(next.id, geometry);
        const element = overlayElementsRef.current.get(next.id);
        if (element) applyOverlayGeometry(element, geometry);
      });
      for (const id of overlayGeometryRef.current.keys()) {
        if (!liveIds.has(id)) overlayGeometryRef.current.delete(id);
      }
      positionsRef.current = pos;
      if (publishModels) setPositions(pos);
    };
    syncOverlaysRef.current = syncPositions;
    const readViewport = () => ({ ...cy.pan(), zoom: cy.zoom() });
    const viewportFps = createViewportFpsTracker(
      readViewport(),
      () => fpsHudRef.current?.start('pan'),
      () => fpsHudRef.current?.stop('pan'),
    );
    // Search navigation, module locate, fit, zoom controls and pointer input all
    // reach these camera events. Sampling stays at the actual geometry flush.
    cy.on('pan zoom', () => viewportFps.update(readViewport(), !nodeDraggingRef.current));
    let geometryRafId: number | undefined;
    const scheduleGeometry = () => {
      if (geometryRafId !== undefined) return;
      geometryRafId = requestAnimationFrame((timestamp) => {
        geometryRafId = undefined;
        if (!cy.destroyed()) {
          syncPositions(false);
          fpsHudRef.current?.frame(timestamp);
        }
      });
    };
    // Camera changes only mutate registered root styles. No table/column React
    // subtree is reconciled while the user pans, zooms, drags or resizes.
    cy.on('pan zoom resize', scheduleGeometry);
    // Moving a window between monitors (or changing browser zoom) can change
    // DPR without a camera event. Re-snap the display origin to the new screen.
    let resolutionQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    const onResolutionChange = () => {
      resolutionQuery.removeEventListener('change', onResolutionChange);
      resolutionQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      resolutionQuery.addEventListener('change', onResolutionChange);
      scheduleGeometry();
    };
    resolutionQuery.addEventListener('change', onResolutionChange);
    cy.on('layoutstop', () => {
      scheduleGeometry();
      setPositionRevision((revision) => revision + 1);
    });
    // Persist the camera on any pan/zoom (not resize — a container resize must
    // not rewrite the stored camera).
    cy.on('pan zoom', saveViewport);

    // Node `position` events are the HOT path: a group drag of k cards fires k
    // events per frame (cy.batch defers only renderer notifications, not these
    // user events). Coalesce them to one rAF flush per frame — one overlay-array
    // rebuild + one reroute over the union of incident edges (which builds the
    // obstacle map once), instead of k of each.
    let posRafId: number | undefined;
    let pendingEdges: EdgeCollection | null = null;
    const pendingNodeIds = new Set<string>();
    const flushDrag = (timestamp: number) => {
      posRafId = undefined;
      if (cy.destroyed()) return;
      syncNodeGeometry(pendingNodeIds);
      pendingNodeIds.clear();
      if (pendingEdges && pendingEdges.length > 0) {
        updateEdgeEndpoints(
          cy,
          pendingEdges,
          collapsedRef.current,
          tableByIdRef.current,
          displayRef.current,
          manualMoveRef.current,
          // During a user card drag, ignore overrides so the dragged card's edges
          // follow a fresh auto-route instead of re-docking a stale hand-tuned
          // path (whose port side would flip as the card center crosses the old
          // port-x). Cleared on mouseup, which then clears the moved overrides.
          nodeDraggingRef.current ? {} : useApp.getState().manualRoutes,
          { quality: nodeDraggingRef.current ? 'preview' : 'full' },
        );
      }
      pendingEdges = null;
      fpsHudRef.current?.frame(timestamp);
    };
    cy.on('position', 'node', (evt) => {
      pendingNodeIds.add(evt.target.id());
      const inc = evt.target.connectedEdges();
      pendingEdges = pendingEdges ? pendingEdges.union(inc) : inc;
      if (posRafId === undefined) posRafId = requestAnimationFrame(flushDrag);
    });
    // Fresh layout / nodes added: reroute every edge once (synchronous — these
    // are one-shot, infrequent events, and deferring would flash stale routes
    // for a frame after 重置布局).
    cy.on('layoutstop', () => {
      updateEdgeEndpoints(
        cy,
        cy.edges(),
        collapsedRef.current,
        tableByIdRef.current,
        displayRef.current,
        manualMoveRef.current,
        useApp.getState().manualRoutes,
      );
    });

    cy.on('mouseover', 'edge', (evt) => {
      // Show route-edit handles for the hovered edge (never self-loops).
      if (evt.target.source().id() !== evt.target.target().id()) {
        // Compare against null, not truthiness — a setTimeout id of 0 is falsy
        // but a real timer, and skipping clearTimeout would drop handles mid-reach.
        if (hideHandlesTimer.current !== null) {
          clearTimeout(hideHandlesTimer.current);
          hideHandlesTimer.current = null;
        }
        setHoveredEdgeId(evt.target.id());
      }
      const meta = evt.target.data('meta');
      const pos = evt.renderedPosition ?? { x: 0, y: 0 };
      const isLogical = meta.kind === 'logical';
      const head = isLogical
        ? meta.source === 'manual'
          ? '手动逻辑关联（业务键）'
          : `推断逻辑关联 · ${evt.target.data('confidence')}`
        : meta.source === 'explicit'
          ? '显式 FK'
          : meta.source === 'manual'
            ? '手动添加 FK'
            : `推断 FK · ${evt.target.data('confidence')}`;
      setTooltip({
        x: pos.x + 12,
        y: pos.y + 12,
        text:
          head +
          `\n${meta.fromColumns.join(', ')} ${isLogical ? '~' : '→'} ${meta.toColumns.join(', ')}` +
          (meta.reason ? `\n${meta.reason}` : ''),
      });
    });
    cy.on('mousemove', 'edge', (evt) => {
      const pos = evt.renderedPosition ?? { x: 0, y: 0 };
      setTooltip((t) => (t ? { ...t, x: pos.x + 12, y: pos.y + 12 } : null));
    });
    cy.on('mouseout', 'edge', () => {
      setTooltip(null);
      if (hideHandlesTimer.current !== null) clearTimeout(hideHandlesTimer.current);
      hideHandlesTimer.current = window.setTimeout(() => {
        if (!draggingEdgeRef.current) setHoveredEdgeId(null);
      }, 160);
    });

    cy.on('tap', (evt) => {
      if (evt.target === cy) {
        setFocusId(null);
        setSelectedIds(new Set());
        setSelectedEdges(new Map());
      }
    });

    // Click a hand-drawn edge to select it; Shift/⌘/Ctrl+click toggles it in
    // the batch (Delete removes them all; see the keyboard effect + the
    // bottom pill). Plain-clicking a non-manual edge clears the selection.
    cy.on('tap', 'edge', (evt) => {
      const meta = evt.target.data('meta');
      const oe = evt.originalEvent as MouseEvent | undefined;
      const additive = !!oe && (oe.shiftKey || oe.metaKey || oe.ctrlKey);
      if (meta?.source === 'manual') {
        const srcName = (evt.target.source().data('rawName') as string) ?? '';
        const tgtName = (evt.target.target().data('rawName') as string) ?? '';
        const sep = meta.kind === 'logical' ? '~' : '→';
        pickEdge(
          evt.target.data('fkKey') as string,
          `${srcName}.${meta.fromColumns.join(',')} ${sep} ${tgtName}.${meta.toColumns.join(',')}`,
          additive,
        );
      } else if (!additive) {
        setSelectedEdges(new Map());
      }
    });

    // Wheel/trackpad: plain scroll (and two-finger swipe) pans; a pinch — which
    // the browser reports as a wheel event with ctrlKey — zooms around the
    // pointer. Registered natively with { passive: false } because React's
    // synthetic onWheel is passive and can't preventDefault the page scroll.
    const container = containerRef.current;
    // Listen on the wrapper, not the cy container: card overlays sit *above*
    // the canvas (as siblings), so a wheel over a card would never reach a
    // container-level listener. The wrapper holds both, so pan/zoom works
    // everywhere in the canvas area. The zoom focal point still uses the cy
    // container's rect (that's the viewport cytoscape's renderedPosition is in).
    const wheelTarget = container.parentElement ?? container;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (e.ctrlKey) {
        const rect = container.getBoundingClientRect();
        const rendered = { x: e.clientX - rect.left, y: e.clientY - rect.top };
        // Clamp the per-event factor: trackpad pinch sends tiny deltas (smooth),
        // but a discrete mouse wheel + ctrl sends ±100+ which would otherwise
        // jump 3–7× in a single notch. Cap each step at ±20%.
        const factor = Math.min(1.2, Math.max(0.8, Math.exp(-e.deltaY * 0.01)));
        const next = Math.min(cy.maxZoom(), Math.max(cy.minZoom(), cy.zoom() * factor));
        if (Math.abs(next - cy.zoom()) < 0.000_001) return;
        cy.zoom({ level: next, renderedPosition: rendered });
      } else {
        const cur = cy.pan();
        const next = clampPan(cy, { x: cur.x - e.deltaX, y: cur.y - e.deltaY });
        if (next.x === cur.x && next.y === cur.y) return;
        cy.pan(next);
      }
    };
    wheelTarget.addEventListener('wheel', onWheel, { passive: false });

    // Capture the (stable) teardown set so the cleanup doesn't read the ref in
    // its own closure — the Set object never changes, only its members do.
    const cleanups = dragCleanups.current;
    return () => {
      // Invalidate any in-flight async layout before destroying cy.
      layoutRunIdRef.current += 1;
      // Tear down any in-flight drag's window listeners first, so a mid-drag
      // unmount can't fire onMove against the destroyed cy (snapshot the set —
      // each teardown deletes itself).
      [...cleanups].forEach((fn) => fn());
      // Cancel a pending drag-flush rAF so it can't fire against the destroyed cy.
      if (posRafId !== undefined) cancelAnimationFrame(posRafId);
      if (geometryRafId !== undefined) cancelAnimationFrame(geometryRafId);
      resolutionQuery.removeEventListener('change', onResolutionChange);
      syncOverlaysRef.current = null;
      wheelTarget.removeEventListener('wheel', onWheel);
      viewportFps.dispose();
      if (saveTimer !== undefined) clearTimeout(saveTimer);
      // Cancel a pending hide-handles timer too, so its setHoveredEdgeId(null)
      // can't fire after the component is gone (and leak the timer).
      if (hideHandlesTimer.current !== null) clearTimeout(hideHandlesTimer.current);
      // Same for the connect-notice dismiss timer.
      if (connectNoticeTimer.current !== null) clearTimeout(connectNoticeTimer.current);
      cy.destroy();
      cyRef.current = null;
      unbindView(); // also clears + unbinds the history machinery
    };
  }, []);

  // Canvas keyboard shortcuts. All are ignored while the user is typing in an
  // input/textarea (search box, SQL dialog) or focused on a control, so we never
  // hijack a key from a text field or button:
  //   Space (hold) → pan · Esc → clear selection · ⌘/Ctrl+Z → undo ·
  //   ⌘/Ctrl+Shift+Z or ⌘/Ctrl+Y → redo · ⌘/Ctrl+0 → 100% · Shift+1 → fit all ·
  //   Shift+2 → zoom to selection. (Shift+digit matched via e.code since e.key
  //   is '!'/'@' when Shift is held.)
  useEffect(() => {
    const fromControl = (t: EventTarget | null) =>
      t instanceof HTMLElement &&
      !!t.closest('input, textarea, select, button, a, [contenteditable="true"]');
    const onKeyDown = (e: KeyboardEvent) => {
      if (fromControl(e.target)) return;
      const meta = e.metaKey || e.ctrlKey;
      if (e.code === 'Space' && !e.repeat) {
        setSpaceHeld(true);
        e.preventDefault(); // stop the page from scrolling
      } else if (e.key === 'Escape') {
        setFocusId(null);
        setSelectedIds(new Set());
        setSelectedEdges(new Map());
      } else if (meta && e.key.toLowerCase() === 'z') {
        e.preventDefault(); // stop native page undo
        if (e.shiftKey) useApp.getState().redo();
        else useApp.getState().undo();
      } else if (meta && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        useApp.getState().redo();
      } else if (meta && e.key === '0') {
        e.preventDefault(); // stop the browser resetting PAGE zoom
        getView()?.resetZoom();
      } else if (!meta && e.shiftKey && e.code === 'Digit1') {
        e.preventDefault();
        getView()?.fit();
      } else if (!meta && e.shiftKey && e.code === 'Digit2') {
        e.preventDefault();
        getView()?.zoomToSelection();
      } else if (!meta && (e.key === 'Delete' || e.key === 'Backspace')) {
        // preventDefault unconditionally so Backspace never navigates back.
        // A selected manual edge takes priority: Delete removes the relation.
        // Otherwise recycle-bin the selected tables (hide; SQL untouched),
        // clearing the selection synchronously so the pill doesn't go stale.
        e.preventDefault();
        // Edge selection takes strict priority: deleting relations must never
        // recycle-bin tables (and table deletion hides its relations anyway,
        // so the two selections are separate behaviours by design).
        if (selectedEdgesRef.current.size > 0) {
          const s = useApp.getState();
          for (const fkKey of selectedEdgesRef.current.keys()) {
            s.removeManualFk(fkKey.split('#')[0]);
          }
          setSelectedEdges(new Map());
          return;
        }
        const cy = cyRef.current;
        const ids = [...selectedIdsRef.current];
        if (cy && ids.length) {
          hideTables(cy, ids);
          setSelectedIds(new Set());
          setFocusId(null);
        }
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpaceHeld(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, []);

  // Incrementally reconcile graph elements when schema / fks / modules change.
  // Stable ids retain their Cytoscape instance, position and runtime route data.
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy) return;
    const runId = ++layoutRunIdRef.current;
    if (!schema) {
      cy.elements().remove();
      positionsRef.current = [];
      overlayGeometryRef.current.clear();
      setPositions([]);
      return;
    }
    const { elements } = buildElements(schema, effectiveFks, {
      modules,
      collapsed,
      tableWidths,
      display,
      decisions,
    });
    const saved = useApp.getState().nodePositions;
    const freshImport = Object.keys(saved).length === 0 && cy.nodes().length > 0;
    const reconciled = reconcileElements(cy, elements, freshImport);

    // Drop any multi-select members whose table no longer exists, so a removed
    // table can't leave a phantom sky ring. Returns the same Set when unchanged
    // to avoid a needless re-render.
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const live = new Set<string>();
      cy.nodes().forEach((n) => {
        if (prev.has(n.id())) live.add(n.id());
      });
      return live.size === prev.size ? prev : live;
    });

    // Drop a stale focus too: if the focused table is gone after the rebuild,
    // clear focusId so deriveFocusSelection doesn't dim the whole canvas around a
    // dead node (matches = {deadId}, empty neighborhood → everything else dims).
    setFocusId((cur) => (cur && cy.getElementById(cur).empty() ? null : cur));

    // Restore positions: an in-session position first, then the PERSISTED layout
    // (so a page refresh keeps the arrangement). Only auto-layout when no node
    // has any known position (true first load, or an all-new schema).
    //
    // Fresh-import detection: `setSql` clears `nodePositions` (import = fresh
    // start), while every other mid-session rebuild has a persisted layout
    // (persistLayout runs after each structural rebuild and drag). So an empty
    // store while cy still holds the previous diagram means the user just
    // imported — discard the stale in-session positions too, or surviving
    // tables get pinned in place and previously-deleted tables (absent from
    // both maps) pile up in the `maxX + 220` stack below.
    const newlyAdded: cytoscape.NodeSingular[] = [];
    cy.nodes().forEach((n) => {
      if (!reconciled.addedNodeIds.has(n.id())) return;
      const p = freshImport ? undefined : saved[n.id()];
      if (p) n.position(p);
      else newlyAdded.push(n);
    });
    const finalizeRebuild = (routingAlreadyUpdated = false) => {
      // One-shot camera restore: only on the first build after a (re)mount. On a
      // refresh the saved viewport is non-null → reproduce the exact prior screen
      // (instant, no animation). On a fresh import `setSql` nulled it → skip and
      // keep the auto-fit. The guard flips regardless so later mid-session
      // rebuilds never re-snap the camera. The saved pan is applied VERBATIM (no
      // clampPan): it was a legal camera when saved, and clamping it here can
      // shift it a few px off the saved view (defeating the "exact prior screen"
      // guarantee). The pan/zoom this fires re-persists the same value (idempotent).
      if (!viewportRestoredRef.current) {
        viewportRestoredRef.current = true;
        const v = useApp.getState().viewport;
        if (v) {
          cy.zoom(v.zoom);
          cy.pan({ x: v.x, y: v.y });
        } else if (useApp.getState().workspaceGroups.length > 1) {
          // A merged import deliberately has no single winning camera. Start at
          // an overview; the view menu exposes one-click focus for every source.
          cy.fit(undefined, 60);
        }
      }
      // After (re)building the elements, force a full endpoint refresh so the
      // new edges aren't stuck on the placeholder `outside-to-node` value. Skip
      // when `runLayout` just emitted `layoutstop` (which already routed all
      // edges in the same pass).
      if (!routingAlreadyUpdated) {
        updateEdgeEndpoints(
          cy,
          cy.edges(),
          collapsedRef.current,
          tableByIdRef.current,
          displayRef.current,
          manualMoveRef.current,
          useApp.getState().manualRoutes,
        );
      }
      syncOverlaysRef.current?.(true);
      setPositionRevision((revision) => revision + 1);
      // Color the freshly-built edges for the current theme (no flash of the
      // light/invisible color before the theme effect below would run).
      applyEdgeTheme(cy, isDarkRef.current);
      // Drop route overrides whose edge no longer exists (edited SQL etc.). Safe
      // to prune against the live cy edges only because deleting a table already
      // clears its edges' overrides (see hideTables).
      useApp.getState().pruneManualRoutes(cy.edges().map((e) => e.data('fkKey') as string));
      // Reset history only when the node SET actually changed. Undo snapshots
      // reference node ids, so they stay valid across a visibility-only rebuild
      // (FK accept/reject, showLowConfidence toggle) — the user keeps their
      // card-move undo stack. A schema edit / table delete changes the set →
      // reset + re-baseline to the freshly built layout.
      const nodeSetKey = cy
        .nodes()
        .map((n) => n.id())
        .sort()
        .join('|');
      if (nodeSetKey !== historyNodeSetRef.current) {
        historyNodeSetRef.current = nodeSetKey;
        resetHistory();
        seedHistory(captureSnapshot(cy, tableWidthsRef.current, manualMoveRef.current));
      }
    };

    if (newlyAdded.length === cy.nodes().length) {
      // Nothing to restore → fresh auto-layout (static ELK orthogonal channels).
      manualMoveRef.current = false;
      if (cy.nodes().length > 0) {
        if (freshImport) {
          // Drop overlays of the replaced schema while ELK computes the fresh
          // positions so stale cards can't linger or receive clicks mid-layout.
          positionsRef.current = [];
          overlayGeometryRef.current.clear();
          setPositions([]);
        }
        void runLayout(cy, {
          collapsed: collapsedRef.current,
          tableById: tableByIdRef.current,
          display: displayRef.current,
          isStale: () => runId !== layoutRunIdRef.current || cy.destroyed(),
        }).then((applied) => {
          if (!applied || runId !== layoutRunIdRef.current || cy.destroyed()) return;
          persistLayout(cy);
          finalizeRebuild(true);
        });
        return;
      }
      // 0 nodes (everything recycle-binned): skip persistLayout — it would
      // overwrite `nodePositions` with {}, losing the arrangement that restore
      // relies on AND making the store look like a fresh import (see above).
    } else {
      // Some positions restored — treat as a manual layout so blocked edges use
      // the live obstacle-avoiding detour (a restored layout has no ELK/dagre
      // channels baked on its edges).
      manualMoveRef.current = true;
      if (newlyAdded.length > 0) {
        // Keep every restored card pinned. Only additions are packed into a
        // collision-free column to the right, vertically near related tables.
        const addedIds = new Set(newlyAdded.map((node) => node.id()));
        const fixedNodes: Array<{
          id: string;
          x: number;
          y: number;
          width: number;
          height: number;
        }> = [];
        cy.nodes().forEach((node) => {
          if (addedIds.has(node.id())) return;
          fixedNodes.push({
            id: node.id(),
            x: node.position('x'),
            y: node.position('y'),
            width: (node.data('boxWidth') as number) ?? 240,
            height: (node.data('boxHeight') as number) ?? 80,
          });
        });
        const placements = placeIncrementalNodes(
          fixedNodes,
          newlyAdded.map((node) => ({
            id: node.id(),
            width: (node.data('boxWidth') as number) ?? 240,
            height: (node.data('boxHeight') as number) ?? 80,
            neighborIds: node
              .connectedEdges()
              .connectedNodes()
              .map((neighbor) => neighbor.id())
              .filter((id) => id !== node.id()),
          })),
        );
        cy.batch(() => {
          newlyAdded.forEach((node) => node.position(placements[node.id()]));
        });
        persistLayout(cy);
        showConnectNotice(`已保留现有布局，${newlyAdded.length} 张新增表已放到右侧`, 'ok');
      }
    }
    finalizeRebuild(false);
    // NB: tableWidths intentionally not in deps — width drags are committed
    // via direct cy mutation in `onTableResize` to avoid a full element
    // rebuild (which would reset edge classes/positions). The next schema
    // change picks up the persisted overrides from the store.
  }, [schema, effectiveFks, modules, showConnectNotice]);

  // Resize every node when collapsed / display options / width overrides
  // change. Position is preserved; we just push new boxWidth/boxHeight and
  // recompute edges.
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy) return;
    cy.batch(() => {
      cy.nodes().forEach((n) => {
        const t = tableByIdRef.current.get(n.id());
        if (!t) return;
        const isCollapsed = !!collapsed[t.name];
        const moduleKey =
          (n.data('moduleLabel') as string) ?? (n.data('moduleKey') as string) ?? '';
        const { width, height } = tableBoxSize(
          t,
          isCollapsed,
          display,
          moduleKey,
          tableWidths[t.name],
        );
        n.data('boxWidth', width);
        n.data('boxHeight', height);
      });
    });
    // Sizes changed → recompute every edge endpoint (the y offsets depend on
    // boxHeight and on whether the source/target rows are still visible). Keep
    // routing live if the user has already hand-arranged the cards, so a
    // collapse/display toggle after a drag doesn't snap edges back to stale
    // dagre channels.
    updateEdgeEndpoints(
      cy,
      cy.edges(),
      collapsed,
      tableByIdRef.current,
      display,
      manualMoveRef.current,
      useApp.getState().manualRoutes,
    );
    // Force overlay re-sync after data mutation.
    cy.trigger('resize');
  }, [collapsed, display, tableWidths]);

  // Apply tri-state classes from the search/focus selection.
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy) return;
    cy.elements().removeClass('highlight').removeClass('dimmed');

    if (selection) {
      const { matches, neighborhood } = selection;
      cy.edges().forEach((e) => {
        const s = e.source().id();
        const t = e.target().id();
        const sInHood = neighborhood.has(s);
        const tInHood = neighborhood.has(t);
        if (matches.has(s) || matches.has(t)) {
          e.removeClass('dimmed').addClass('highlight');
        } else if (!sInHood || !tInHood) {
          e.addClass('dimmed');
        }
      });
      // Center only for a click-FOCUS selection (jump to the clicked card +
      // neighborhood). A SEARCH selection must NOT center here — that yanked the
      // camera on every keystroke; find-navigation centers on the active match
      // only after Enter (the follow effect above).
      if (selection === focusSelection && matches.size > 0) {
        const matchNodes = cy.nodes().filter((n) => matches.has(n.id()));
        if (matchNodes.length > 0) cy.animate({ center: { eles: matchNodes }, duration: 200 });
      }
    }
  }, [selection, focusSelection]);

  // Flash-highlight when the user clicks a module chip in ModulesPanel. Pans
  // the canvas to center the module's tables in the viewport, paints them
  // with the same amber "match" ring as the search highlight, then auto-clears
  // after ~1.2s.
  //
  // NB: this used to call `cy.animate({ fit: ... })`, which also adjusted the
  // zoom level — a compact module would scale up, a spread-out module would
  // scale down. That made every click feel inconsistent. The user only wants
  // to LOCATE the module, not re-frame the entire canvas, so we compute the
  // model-space bbox center of the matched nodes and pan to put it under the
  // viewport center, leaving the current zoom untouched.
  useEffect(() => {
    if (flashTables.length === 0) return;
    const cy = cyRef.current;
    if (!cy) return;
    const ids = new Set(flashTables.map(nodeId));
    const eles = cy.nodes().filter((n) => ids.has(n.id()));
    if (eles.length === 0) return;
    const bb = eles.boundingBox({ includeLabels: false });
    const modelCx = (bb.x1 + bb.x2) / 2;
    const modelCy = (bb.y1 + bb.y2) / 2;
    const z = cy.zoom();
    const targetPan = { x: cy.width() / 2 - modelCx * z, y: cy.height() / 2 - modelCy * z };
    cy.animate({ pan: targetPan }, { duration: 600, easing: 'ease-in-out' });
    const timer = window.setTimeout(() => clearFlash(), 1200);
    return () => window.clearTimeout(timer);
    // flashTick guarantees re-running even when the table list is identical to
    // last time.
  }, [flashTables, flashTick, clearFlash]);

  /**
   * Attach window mousemove/mouseup listeners for a drag and register a teardown
   * so an unmount mid-drag (e.g. the schema is cleared and App unmounts the
   * canvas) removes them — otherwise the captured `cy` is used after cy.destroy()
   * on the next mouse move, which throws and leaks the listener. The teardown
   * runs on a normal mouseup too (wrapping the caller's onUp), so each drag
   * registers and removes exactly once.
   */
  const beginDrag = (onMove: (e: MouseEvent) => void, onUp: () => void) => {
    const teardown = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', wrappedUp);
      dragCleanups.current.delete(teardown);
    };
    const wrappedUp = () => {
      teardown();
      onUp();
    };
    dragCleanups.current.add(teardown);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', wrappedUp);
  };

  /**
   * Begin a header drag. Three behaviors, decided on mouseup by whether the
   * pointer actually moved and whether a multi-select modifier was held:
   *   - moved  → drag the whole group (all `selectedIds` if this card is one of
   *     them, else just this card) by a single model-space delta, then re-route.
   *   - click (no move), modifier held → toggle this card's group membership
   *     (focus/highlight untouched, so the camera doesn't jump).
   *   - click (no move), plain → focus toggle (as before) and collapse the
   *     group to this card.
   * This closure is recreated each render (the overlay passes a fresh arrow), so
   * it always reads the current `selectedIds` — no ref needed.
   */
  const onTableDragStart = (e: React.MouseEvent, id: string) => {
    const cy = cyRef.current;
    if (!cy) return;
    const node = cy.getElementById(id);
    if (!node || node.empty()) return;

    // Modifiers must be read here (mousedown) — the window mouseup event is a
    // different object and won't carry them.
    const additive = e.shiftKey || e.metaKey || e.ctrlKey;
    const sel = selectedIds;
    const groupIds = resolveDragGroup(sel, id);
    const starts = groupIds
      .map((gid) => cy.getElementById(gid))
      .filter((n) => n && !n.empty())
      .map((n) => ({
        node: n,
        start: { ...n.position() },
        width: (n.data('boxWidth') as number) ?? 240,
        height: (n.data('boxHeight') as number) ?? 80,
      }));

    // Candidate group deltas that would align one moved field port exactly
    // with a stationary peer. Internal group edges are excluded because both
    // endpoints move together and their relative Y cannot change.
    const movingIds = new Set(groupIds);
    const straightSnapTargets: number[] = [];
    for (const start of starts) {
      start.node.connectedEdges().forEach((edge) => {
        const sourceMoved = movingIds.has(edge.source().id());
        const targetMoved = movingIds.has(edge.target().id());
        if (sourceMoved === targetMoved) return;
        const other = sourceMoved ? edge.target() : edge.source();
        const movingWidth = (start.node.data('boxWidth') as number) ?? 0;
        const otherWidth = (other.data('boxWidth') as number) ?? 0;
        const horizontalGap =
          Math.abs(start.start.x - other.position('x')) - (movingWidth + otherWidth) / 2;
        if (horizontalGap < 0) return;
        const points = routeToPoints(edge.data('routePoints') as string | undefined);
        if (points.length < 2) return;
        const movingEndpoint = sourceMoved ? points[0] : points[points.length - 1];
        const fixedEndpoint = sourceMoved ? points[points.length - 1] : points[0];
        straightSnapTargets.push(fixedEndpoint.y - movingEndpoint.y);
      });
    }

    const startMouse = { x: e.clientX, y: e.clientY };
    let moved = false;
    let snapFeedbackShown = false;
    const onMove = (mv: MouseEvent) => {
      const zoom = cy.zoom();
      const screenDx = mv.clientX - startMouse.x;
      const screenDy = mv.clientY - startMouse.y;
      const constrained = constrainDragDelta(screenDx, screenDy, zoom, mv);
      const dx = constrained.dx;
      let dy = constrained.dy;
      let snapped = false;
      if (constrained.axis === 'vertical') {
        const result = snapVerticalDelta(dy, straightSnapTargets, 7 / Math.max(zoom, 0.01));
        dy = result.dy;
        snapped = result.snapped;
      }
      if (!moved && Math.abs(screenDx) + Math.abs(screenDy) > 3) {
        moved = true;
        fpsHudRef.current?.start('table');
        // First real movement → route edges live (detour from current ports)
        // for the rest of this session, until a relayout re-canonicalises.
        manualMoveRef.current = true;
        // Suppress override re-dock for the duration of this drag (see ref decl).
        nodeDraggingRef.current = true;
      }
      if (!moved) return;
      // One batch so the per-node reroute handler coalesces into a bounded
      // number of passes per frame instead of one per moved card.
      cy.batch(() => {
        for (const s of starts) s.node.position({ x: s.start.x + dx, y: s.start.y + dy });
      });
      if (snapped && !snapFeedbackShown) {
        snapFeedbackShown = true;
        showConnectNotice('✓ 连接端口已水平对齐，折线已拉直', 'ok');
      }
    };
    const onUp = () => {
      nodeDraggingRef.current = false;
      if (!moved) {
        if (additive) {
          // Toggle group membership only; leave the focus highlight alone.
          setSelectedIds((prev) => toggleSelected(prev, id));
        } else {
          setFocusId((cur) => (cur === id ? null : id));
          setSelectedIds((cur) => (cur.size === 1 && cur.has(id) ? new Set() : new Set([id])));
        }
        return;
      }
      fpsHudRef.current?.stop('table');
      // Moving a node tears its connector ports away from any hand-edited bends,
      // so drop the overrides for every edge touching a moved card — those edges
      // re-auto-route. (Only here + onTableResize; never on the cy 'position'
      // event, which also fires during programmatic restore/undo/relayout.)
      if (!getIsApplying()) {
        const movedFkKeys = starts.flatMap((s) =>
          s.node.connectedEdges().map((ed) => ed.data('fkKey') as string),
        );
        if (movedFkKeys.length) useApp.getState().clearManualRoutesForNode(movedFkKeys);
      }
      // Refine incident edges plus routes whose current bounds overlap the old
      // or new card neighborhood. This catches both newly blocked and newly
      // unblocked lanes without paying for an unconditional whole-graph pass.
      // Large affected sets deliberately fall back to the full pass.
      const influenceAreas = starts.flatMap((start) => [
        nodeInfluenceRect(start.start, start.width, start.height),
        nodeInfluenceRect(start.node.position(), start.width, start.height),
      ]);
      const incidentIds = new Set(
        starts.flatMap((start) => start.node.connectedEdges().map((edge) => edge.id())),
      );
      const affected = cy.edges().filter((edge) => {
        if (incidentIds.has(edge.id())) return true;
        return routeMayBeAffected(
          routeToPoints(edge.data('routePoints') as string | undefined),
          influenceAreas,
        );
      });
      const finalEdges =
        starts.length > 20 || affected.length > cy.edges().length * 0.6 ? cy.edges() : affected;
      updateEdgeEndpoints(
        cy,
        finalEdges,
        collapsedRef.current,
        tableByIdRef.current,
        displayRef.current,
        manualMoveRef.current,
        useApp.getState().manualRoutes,
      );
      // Record this layout state for undo/redo + persist it so a refresh keeps
      // the arrangement (skip if we're mid-apply).
      if (!getIsApplying()) {
        const snap = captureSnapshot(cy, tableWidthsRef.current, manualMoveRef.current);
        pushHistory(snap);
        useApp.getState().setNodePositions(snap.positions);
      }
      setPositionRevision((revision) => revision + 1);
      // A plain drag of an unselected card shouldn't leave a stale group.
      if (!additive && !(sel.has(id) && sel.size > 1)) setSelectedIds(new Set([id]));
    };
    beginDrag(onMove, onUp);
    e.preventDefault();
    e.stopPropagation();
  };

  /**
   * Begin a right-edge resize drag on a card. Updates `boxWidth` live on every
   * mousemove (so the React overlay re-renders at the new width and FK edge
   * endpoints stay glued to columns), then persists the final width to the
   * store on mouseup. We bypass the store during the drag for perf —
   * committing on every pixel would re-run effectiveForeignKeys and friends.
   */
  const onTableResize = (e: React.MouseEvent, tableName: string, id: string) => {
    const cy = cyRef.current;
    if (!cy) return;
    const node = cy.getElementById(id);
    if (!node || node.empty()) return;
    const startMouse = { x: e.clientX, y: e.clientY };
    const startWidth = (node.data('boxWidth') as number) ?? MIN_WIDTH;
    let lastWidth = startWidth;
    const onMove = (mv: MouseEvent) => {
      const zoom = cy.zoom();
      const dx = (mv.clientX - startMouse.x) / zoom;
      const next = Math.max(MIN_WIDTH, Math.min(DRAG_MAX_WIDTH, Math.round(startWidth + dx)));
      if (next === lastWidth) return;
      lastWidth = next;
      // Push the new width directly into cytoscape; height stays as-is, the
      // overlay reads it from `pos.w` via the next `position`/`resize` event.
      node.data('boxWidth', next);
      // Manually trigger a sync so the React overlay picks the new width up
      // without waiting for any other cytoscape event.
      cy.trigger('resize');
      updateEdgeEndpoints(
        cy,
        node.connectedEdges(),
        collapsedRef.current,
        tableByIdRef.current,
        displayRef.current,
        manualMoveRef.current,
        useApp.getState().manualRoutes,
        { quality: 'preview' },
      );
    };
    const onUp = () => {
      if (lastWidth !== startWidth) {
        setTableWidth(tableName, lastWidth);
        // Record for undo. Build widths from a CLONE of the current overrides
        // with this table's new width — don't re-read the store, the set() above
        // may not have flushed synchronously yet.
        if (!getIsApplying()) {
          // Resizing moves this card's ports → drop overrides on its edges so
          // they re-auto-route (the resize effect reroutes them).
          const fkKeys = node.connectedEdges().map((ed) => ed.data('fkKey') as string);
          if (fkKeys.length) useApp.getState().clearManualRoutesForNode(fkKeys);
          const widths = { ...tableWidthsRef.current, [tableName]: lastWidth };
          pushHistory(captureSnapshot(cy, widths, manualMoveRef.current));
        }
      }
    };
    beginDrag(onMove, onUp);
    e.preventDefault();
    e.stopPropagation();
  };

  /**
   * Mousedown on the empty canvas. Card overlays are siblings that handle their
   * own drags, so anything reaching the cy container is background. Space-held
   * or middle-button drag pans the viewport; a plain left drag rubber-band
   * selects the cards it touches (Shift/⌘/Ctrl unions with the current
   * selection). A sub-threshold drag is left to cytoscape's background `tap`,
   * which clears the selection — so a plain click still deselects.
   */
  const onCanvasMouseDown = (e: React.MouseEvent) => {
    const cy = cyRef.current;
    const containerEl = containerRef.current;
    if (!cy || !containerEl) return;
    const startClient = { x: e.clientX, y: e.clientY };

    // Pan: Space-held drag, middle mouse button, or a left drag while the hand
    // (pan) tool is active. SELECT mode left-drag falls through to the marquee.
    if (spaceHeld || e.button === 1 || (canvasMode === 'pan' && e.button === 0)) {
      // COPY — cy.pan() returns a LIVE reference to the internal pan object, so
      // capturing it directly would make `startPan.x` mutate as we pan and the
      // delta accumulate (the drag would fly off-screen). Spread to snapshot it.
      const startPan = { ...cy.pan() };
      setPanning(true);
      const onMove = (mv: MouseEvent) => {
        cy.pan(
          clampPan(cy, {
            x: startPan.x + (mv.clientX - startClient.x),
            y: startPan.y + (mv.clientY - startClient.y),
          }),
        );
      };
      const onUp = () => {
        setPanning(false);
      };
      beginDrag(onMove, onUp);
      e.preventDefault();
      return;
    }

    if (e.button !== 0) return; // only the left button marquees

    const rect = containerEl.getBoundingClientRect();
    const anchor = { x: startClient.x - rect.left, y: startClient.y - rect.top };
    const additive = e.shiftKey || e.metaKey || e.ctrlKey;
    const base = additive ? new Set(selectedIds) : new Set<string>();
    const baseEdges = additive ? new Map(selectedEdgesRef.current) : new Map<string, string>();
    // `positions` is stable for the duration of a marquee (no pan/zoom/node move
    // happens while the button is down), so the captured array is safe to read.
    const snapshot = positionsRef.current.map((position) => ({
      ...position,
      ...(overlayGeometryRef.current.get(position.id) ?? {}),
    }));
    // Manual edges snapshotted as viewport-space polylines — the marquee
    // rubber-bands them with the SAME touch-= -selected semantics as cards.
    const pan = cy.pan();
    const zoom = cy.zoom();
    const edgeSnapshot: Array<{ fkKey: string; label: string; pts: Pt[] }> = [];
    cy.edges().forEach((ed) => {
      const meta = ed.data('meta');
      if (meta?.source !== 'manual') return;
      const pts = routeToPoints(ed.data('routePoints') as string).map((p) => ({
        x: p.x * zoom + pan.x,
        y: p.y * zoom + pan.y,
      }));
      if (pts.length < 2) return;
      const srcName = (ed.source().data('rawName') as string) ?? '';
      const tgtName = (ed.target().data('rawName') as string) ?? '';
      const sep = meta.kind === 'logical' ? '~' : '→';
      edgeSnapshot.push({
        fkKey: ed.data('fkKey') as string,
        label: `${srcName}.${meta.fromColumns.join(',')} ${sep} ${tgtName}.${meta.toColumns.join(',')}`,
        pts,
      });
    });
    let started = false;
    let lastKey = '';
    let lastEdgeKey = '';

    const onMove = (mv: MouseEvent) => {
      const box = normalizeRect(anchor, { x: mv.clientX - rect.left, y: mv.clientY - rect.top });
      // The 6px threshold must exceed cytoscape's 4px desktopTapThreshold so a
      // started marquee is never also counted as a background tap (which clears).
      if (!started && box.w + box.h < 6) return;
      if (!started) {
        started = true;
        // Drop any focus highlight so amber/dimming doesn't fight the sky rings.
        setFocusId(null);
      }
      setMarquee(box);
      // ONE marquee produces ONE kind of selection: touching any card makes it
      // a TABLE selection (deleting tables hides their relations anyway);
      // only a marquee that touches no card at all rubber-bands the
      // hand-drawn relations — same touch-=-selected feel, no ambiguity.
      const hit = nodesInMarquee(snapshot, box);
      if (hit.length > 0) {
        const key = hit.join(',');
        if (key !== lastKey) {
          lastKey = key;
          const next = new Set(base);
          for (const id of hit) next.add(id);
          setSelectedIds(next);
        }
        if (lastEdgeKey !== '') {
          lastEdgeKey = '';
          setSelectedEdges(new Map(baseEdges));
        }
        return;
      }
      if (lastKey !== '') {
        lastKey = '';
        setSelectedIds(new Set(base));
      }
      const hitEdges = edgeSnapshot.filter((en) => polylineIntersectsRect(en.pts, box));
      const edgeKey = hitEdges.map((en) => en.fkKey).join(',');
      if (edgeKey !== lastEdgeKey) {
        lastEdgeKey = edgeKey;
        const next = new Map(baseEdges);
        for (const en of hitEdges) next.set(en.fkKey, en.label);
        setSelectedEdges(next);
      }
    };
    const onUp = () => {
      setMarquee(null);
    };
    beginDrag(onMove, onUp);
    e.preventDefault(); // suppress native text selection across the drag
  };

  const cancelHideHandles = () => {
    if (hideHandlesTimer.current !== null) {
      clearTimeout(hideHandlesTimer.current);
      hideHandlesTimer.current = null;
    }
  };
  const scheduleHideHandles = () => {
    cancelHideHandles();
    hideHandlesTimer.current = window.setTimeout(() => {
      if (!draggingEdgeRef.current) setHoveredEdgeId(null);
    }, 160);
  };

  /**
   * Drag one interior orthogonal segment of an edge to fine-tune its route. The
   * ports stay pinned; only the dragged segment + its two bends move (along its
   * normal). On release the edited polyline is committed as a persisted manual
   * override (re-docked to live ports by updateEdgeEndpoints thereafter).
   */
  const onSegmentDragStart = (edgeId: string, segIndex: number, ev: React.MouseEvent) => {
    const cy = cyRef.current;
    if (!cy) return;
    const edge = cy.getElementById(edgeId);
    if (!edge || edge.empty()) return;
    const startPoly: Pt[] = routeToPoints(edge.data('routePoints') as string);
    const startMouse = { x: ev.clientX, y: ev.clientY };
    draggingEdgeRef.current = true;
    cancelHideHandles();
    let moved = false;
    let lastRoute = startPoly;
    const onMove = (mv: MouseEvent) => {
      const zoom = cy.zoom();
      if (zoom === 0) return;
      const dModel = {
        x: (mv.clientX - startMouse.x) / zoom,
        y: (mv.clientY - startMouse.y) / zoom,
      };
      if (!moved && Math.abs(dModel.x) + Math.abs(dModel.y) > 1) moved = true;
      if (!moved) return;
      const next = dragSegment(startPoly, segIndex, dModel);
      // Skip a degenerate (non-finite) frame entirely: don't update lastRoute or
      // write it to the edge. Otherwise the bad route would be drawn live while
      // setManualRoute rejects it on mouseup, leaving the on-screen and persisted
      // routes divergent. lastRoute therefore always holds the last good route.
      if (!next.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))) return;
      lastRoute = next;
      // Write live: ports (srcEndpoint/tgtEndpoint) are unchanged; just re-encode
      // the bends + routePoints so the canvas updates while dragging.
      const { weights, distances } = segmentsFromPoints(lastRoute);
      edge.data('segWeights', weights);
      edge.data('segDistances', distances);
      edge.data('routePoints', pointsToRoute(lastRoute));
      bumpRouteTick((t) => t + 1); // re-render the handle to follow the segment
    };
    const onUp = () => {
      draggingEdgeRef.current = false;
      if (moved) {
        manualMoveRef.current = true;
        useApp.getState().setManualRoute(edge.data('fkKey') as string, lastRoute);
        if (!getIsApplying())
          pushHistory(captureSnapshot(cy, tableWidthsRef.current, manualMoveRef.current));
      }
      scheduleHideHandles();
    };
    beginDrag(onMove, onUp);
    ev.preventDefault();
    ev.stopPropagation();
  };

  /**
   * Drag-to-connect: mousedown on a field row's connect dot starts a rubber
   * curve; dropping on another field row (found via elementFromPoint +
   * `[data-fk-col]`) creates the relation IMMEDIATELY — 连完即所得, no per-drop
   * confirmation. The relation kind defaults from what the drop target IS: a
   * PK/unique column can be referenced by a physical FK; anything else can
   * only be a business-key (logical) association. The 手动连线 panel is where
   * types are reviewed and batch-edited afterwards. Esc or dropping on empty
   * canvas cancels.
   */
  const onConnectStart = (
    fromTable: string,
    fromCol: string,
    side: 'left' | 'right',
    e: React.MouseEvent,
  ) => {
    const containerEl = containerRef.current;
    if (!containerEl) return;
    const rect = containerEl.getBoundingClientRect();
    const start = { x: e.clientX - rect.left, y: e.clientY - rect.top };
    const dir: 1 | -1 = side === 'right' ? 1 : -1;
    let cancelled = false;
    let last = { x: e.clientX, y: e.clientY };

    const findDropRow = (cx: number, cyPx: number) => {
      const el = document.elementFromPoint(cx, cyPx) as HTMLElement | null;
      const rowEl = el?.closest?.('[data-fk-col]') as HTMLElement | null;
      if (!rowEl) return null;
      return { el: rowEl, table: rowEl.dataset.fkTable ?? '', col: rowEl.dataset.fkCol ?? '' };
    };
    // Default relation kind for a drop target: referencing a PK/unique column
    // is a physical FK; a non-unique column can only be a business-key link.
    const kindFor = (toTable: string, toCol: string): 'fk' | 'logical' => {
      const t = useApp.getState().schema?.tables.find((x) => x.name === toTable);
      const c = t?.columns.find((x) => x.name === toCol);
      if (!t || !c) return 'fk';
      return c.isPrimaryKey || t.primaryKey.includes(c.name) || c.isUnique ? 'fk' : 'logical';
    };
    const validate = (toTable: string, toCol: string) => {
      const s = useApp.getState();
      return validateManualFk(
        {
          fromTable,
          fromColumn: fromCol,
          toTable,
          toColumn: toCol,
          kind: kindFor(toTable, toCol),
        },
        s.schema,
        s.inferred,
        s.manualFks,
      );
    };

    const onKey = (ke: KeyboardEvent) => {
      if (ke.key === 'Escape') {
        cancelled = true;
        setConnectDrag(null);
      }
    };
    window.addEventListener('keydown', onKey);
    setConnectDrag({
      from: { table: fromTable, col: fromCol },
      dir,
      start,
      cursor: start,
      target: null,
    });

    const onMove = (mv: MouseEvent) => {
      if (cancelled) return;
      last = { x: mv.clientX, y: mv.clientY };
      const drop = findDropRow(mv.clientX, mv.clientY);
      let target: NonNullable<typeof connectDrag>['target'] = null;
      if (drop) {
        const r = drop.el.getBoundingClientRect();
        target = {
          x: r.left - rect.left,
          y: r.top - rect.top,
          w: r.width,
          h: r.height,
          valid: validate(drop.table, drop.col) === null,
          sameTable: drop.table === fromTable,
        };
      }
      setConnectDrag((d) =>
        d ? { ...d, cursor: { x: mv.clientX - rect.left, y: mv.clientY - rect.top }, target } : d,
      );
    };
    const onUp = () => {
      window.removeEventListener('keydown', onKey);
      setConnectDrag(null);
      if (cancelled) return;
      const drop = findDropRow(last.x, last.y);
      if (!drop) return; // released on empty canvas — silent cancel
      if (fromTable === drop.table && fromCol === drop.col) {
        showConnectNotice('不能指向自身同一列', 'err');
        return;
      }
      const kind = kindFor(drop.table, drop.col);
      const draft: ManualFkDraft = {
        fromTable,
        fromColumn: fromCol,
        toTable: drop.table,
        toColumn: drop.col,
        kind,
        side,
      };
      const s = useApp.getState();
      const err = validateManualFk(draft, s.schema, s.inferred, s.manualFks);
      if (err) {
        showConnectNotice(err, 'err');
        return;
      }
      s.addManualFk(manualFkFromDraft(draft));
      const sep = kind === 'logical' ? '~' : '→';
      showConnectNotice(
        `${kind === 'logical' ? '已连线：逻辑关联' : '已连线：物理外键'} ${fromTable}.${fromCol} ${sep} ${drop.table}.${drop.col} · 类型可在「手动连线」面板调整`,
        'ok',
      );
    };
    beginDrag(onMove, onUp);
  };

  const overlayDragStart = useLatestCallback(onTableDragStart);
  const overlayResizeStart = useLatestCallback(onTableResize);
  const overlayOpenNote = useLatestCallback(onOpenNote);
  const overlayConnectStart = useLatestCallback(onConnectStart);
  const overlayResetWidth = useLatestCallback((tableName: string) =>
    setTableWidth(tableName, null),
  );

  // Dedicated classes (not Tailwind's `cursor-*`) because cytoscape writes an
  // inline cursor on its container/canvas during interaction; only an
  // !important rule (see styles.css) wins over that. SELECT mode keeps the
  // normal arrow (empty class); only an active pan shows grab/grabbing.
  const canvasCursor = panning
    ? 'cy-cursor-grabbing'
    : spaceHeld || canvasMode === 'pan'
      ? 'cy-cursor-grab'
      : '';

  return (
    <div className={`relative h-full w-full ${connectDrag ? 'cy-cursor-connecting' : ''}`}>
      <InteractionFpsHud ref={fpsHudRef} />
      <div
        ref={containerRef}
        className={`cy-container absolute inset-0 ${display.showGrid ? '' : 'cy-grid-hidden'} ${canvasCursor}`}
        onMouseDown={onCanvasMouseDown}
      />
      {/* Self-loop layer: cytoscape can't render loop edges with the segments
          curve style (and its bezier loops dock at the node boundary instead
          of the field rows), so same-table relations are drawn here as the
          exact orthogonal U-bracket from routePoints — beneath the cards,
          matching the SVG export. Manual loops are click-selectable. */}
      {cyRef.current &&
        (() => {
          const cy = cyRef.current;
          // Loops carry a non-empty `loopSide` (buildGraph) — cheaper and
          // type-friendlier than comparing source/target ids here.
          const loops = cy.edges('[loopSide != ""]').filter((e) => !!e.data('loopSide'));
          if (loops.length === 0) return null;
          const pan = cy.pan();
          const zoom = cy.zoom();
          return (
            <svg className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden="true">
              {loops.map((el) => {
                const e = el as EdgeSingular;
                const pts = routeToPoints(e.data('routePoints') as string).map((p) => ({
                  x: p.x * zoom + pan.x,
                  y: p.y * zoom + pan.y,
                }));
                if (pts.length < 2) return null;
                const meta = e.data('meta') ?? {};
                const isLogical = e.data('kind') === 'logical';
                const pending = e.data('lineStyle') === 'dashed';
                const color =
                  ((isDark ? e.data('colorDark') : e.data('color')) as string) ?? '#64748b';
                const key = e.data('fkKey') as string;
                const selected = selectedEdges.has(key);
                const opacity = selected ? 1 : isLogical && pending ? 0.45 : pending ? 0.7 : 0.85;
                const ptsStr = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
                const last = pts[pts.length - 1];
                const prev = pts[pts.length - 2] ?? last;
                const dirX = Math.sign(last.x - prev.x) || 1;
                return (
                  <g key={e.id()}>
                    {meta.source === 'manual' && (
                      <polyline
                        points={ptsStr}
                        fill="none"
                        stroke="transparent"
                        strokeWidth={Math.max(10, 12 * zoom)}
                        style={{ pointerEvents: 'stroke', cursor: 'pointer' }}
                        onClick={(ev) => {
                          const name = (e.source().data('rawName') as string) ?? '';
                          const sep = isLogical ? '~' : '→';
                          pickEdge(
                            key,
                            `${name}.${meta.fromColumns?.join(',')} ${sep} ${name}.${meta.toColumns?.join(',')}`,
                            ev.shiftKey || ev.metaKey || ev.ctrlKey,
                          );
                        }}
                      />
                    )}
                    <polyline
                      points={ptsStr}
                      fill="none"
                      stroke={color}
                      strokeWidth={(selected ? 3 : 1.6) * zoom}
                      strokeDasharray={
                        isLogical
                          ? `${2 * zoom} ${4 * zoom}`
                          : pending
                            ? `${6 * zoom} ${4 * zoom}`
                            : undefined
                      }
                      opacity={opacity}
                    />
                    {isLogical ? (
                      <>
                        <circle
                          cx={pts[0].x}
                          cy={pts[0].y}
                          r={3 * zoom}
                          fill={color}
                          opacity={opacity}
                        />
                        <circle
                          cx={last.x}
                          cy={last.y}
                          r={3 * zoom}
                          fill={color}
                          opacity={opacity}
                        />
                      </>
                    ) : (
                      <polygon
                        points={`${last.x},${last.y} ${last.x - dirX * 8 * zoom},${last.y - 4 * zoom} ${last.x - dirX * 8 * zoom},${last.y + 4 * zoom}`}
                        fill={color}
                        opacity={opacity}
                      />
                    )}
                  </g>
                );
              })}
            </svg>
          );
        })()}
      {positions.map((p) => {
        const flashing = flashTables.includes(p.table.name);
        const state: OverlayState = selection
          ? selection.matches.has(p.id)
            ? 'match'
            : selection.neighborhood.has(p.id)
              ? 'neighbor'
              : 'dim'
          : 'neutral';
        const fkCols = fkSourceColumns.get(p.table.name);
        const hasManualWidth = tableWidths[p.table.name] != null;
        return (
          <TableOverlay
            key={p.id}
            pos={p}
            display={display}
            state={state}
            collapsed={!!collapsed[p.table.name]}
            flashing={flashing}
            fkColumns={fkCols}
            hasManualWidth={hasManualWidth}
            selected={selectedIds.has(p.id)}
            activeMatch={p.id === activeMatchId}
            interactive={canvasMode === 'select'}
            query={search}
            searchScope={searchScope}
            registerElement={registerOverlayElement}
            onDragHandle={overlayDragStart}
            onResizeHandle={overlayResizeStart}
            onToggleCollapse={toggleCollapsed}
            onResetWidth={overlayResetWidth}
            onConnectStart={overlayConnectStart}
            noteColumns={noteColumnsByTable.get(p.table.name)}
            onOpenNote={overlayOpenNote}
            onReorderColumns={setColumnOrder}
          />
        );
      })}
      {hoveredEdgeId &&
        cyRef.current &&
        (() => {
          const cy = cyRef.current;
          const e = cy.getElementById(hoveredEdgeId);
          if (!e || e.empty()) return null;
          const rp: Pt[] = routeToPoints(e.data('routePoints') as string);
          if (rp.length < 4) return null; // need an interior segment to drag
          return (
            <RouteHandles
              points={rp}
              zoom={cy.zoom()}
              pan={cy.pan()}
              onSegmentDragStart={(segIndex, ev) => onSegmentDragStart(hoveredEdgeId, segIndex, ev)}
              onEnter={cancelHideHandles}
              onLeave={scheduleHideHandles}
            />
          );
        })()}
      {tooltip && (
        <div
          className="cy-tooltip"
          style={{ left: tooltip.x, top: tooltip.y, whiteSpace: 'pre-line' }}
        >
          {tooltip.text}
        </div>
      )}
      {marquee && (
        <div
          className="pointer-events-none absolute z-10 rounded-[2px] border border-sky-400/80 bg-sky-400/15 dark:border-sky-300/80 dark:bg-sky-300/15"
          style={{ left: marquee.x, top: marquee.y, width: marquee.w, height: marquee.h }}
        />
      )}
      {connectDrag &&
        (() => {
          // Neutral sky while roaming; green/red once a drop row is hovered so
          // the whole curve (and its arrowhead) telegraphs whether releasing
          // here will connect.
          const tip = connectDrag.target
            ? connectDrag.target.valid
              ? '#10b981'
              : '#f43f5e'
            : '#0ea5e9';
          const { start, cursor, dir } = connectDrag;
          // The DRAG preview is a smooth node-editor-style cubic — drawing
          // should feel fluid; only the COMMITTED edge snaps to the canvas's
          // orthogonal polyline style. Leave the card horizontally on the
          // grabbed dot's side, approach the cursor from the side facing the
          // start; hovering a field of the SAME table bends both handles out
          // the grab side (a same-side U, foreshadowing the committed
          // U-bracket). Handle length scales with distance so short drags
          // stay tight and long drags sweep smoothly.
          const dx = cursor.x - start.x;
          const dy = cursor.y - start.y;
          const reach = Math.max(36, Math.abs(dx) * 0.45, Math.abs(dy) * 0.3);
          const sameTable = connectDrag.target?.sameTable ?? false;
          const inDir = sameTable ? -dir : dx * dir >= 0 ? dir : -dir;
          const d =
            `M ${start.x} ${start.y} ` +
            `C ${start.x + dir * reach} ${start.y}, ` +
            `${cursor.x - inDir * reach} ${cursor.y}, ` +
            `${cursor.x} ${cursor.y}`;
          return (
            <svg
              className="pointer-events-none absolute inset-0 z-20 h-full w-full"
              aria-hidden="true"
            >
              <defs>
                <marker
                  id="fk-connect-arrow"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="7"
                  markerHeight="7"
                  orient="auto-start-reverse"
                >
                  <path d="M0 0 L10 5 L0 10 z" fill={tip} />
                </marker>
              </defs>
              {connectDrag.target && (
                <rect
                  x={connectDrag.target.x}
                  y={connectDrag.target.y}
                  width={connectDrag.target.w}
                  height={connectDrag.target.h}
                  rx={3}
                  fill={
                    connectDrag.target.valid ? 'rgb(16 185 129 / 0.14)' : 'rgb(244 63 94 / 0.14)'
                  }
                  stroke={tip}
                  strokeWidth={1.5}
                />
              )}
              <path
                d={d}
                fill="none"
                stroke={tip}
                strokeWidth={2}
                strokeLinecap="round"
                markerEnd="url(#fk-connect-arrow)"
              />
              <circle cx={start.x} cy={start.y} r={3.5} fill={tip} />
            </svg>
          );
        })()}
      {connectNotice && (
        <div
          className={
            'pointer-events-none absolute bottom-12 left-1/2 z-30 -translate-x-1/2 rounded-full px-3 py-1 ' +
            'text-[12px] font-medium shadow-lg backdrop-blur ' +
            (connectNotice.tone === 'ok'
              ? 'border border-emerald-200 bg-emerald-50/95 text-emerald-700 dark:border-emerald-700/50 dark:bg-emerald-900/80 dark:text-emerald-300'
              : 'border border-rose-200 bg-rose-50/95 text-rose-700 dark:border-rose-700/50 dark:bg-rose-900/80 dark:text-rose-300')
          }
          role="status"
        >
          {connectNotice.text}
        </div>
      )}
      <div
        className={
          'pointer-events-none absolute right-3 top-3 z-20 rounded-full border px-2.5 py-1 text-[10.5px] font-semibold shadow-sm backdrop-blur ' +
          (canvasMode === 'pan'
            ? 'border-sky-200 bg-sky-50/90 text-sky-700 dark:border-sky-700/60 dark:bg-sky-900/55 dark:text-sky-300'
            : 'border-amber-200 bg-amber-50/90 text-amber-700 dark:border-amber-700/60 dark:bg-amber-900/50 dark:text-amber-300')
        }
        role="status"
      >
        {canvasMode === 'pan' ? '◉ 阅读模式 · 布局已锁定' : '✦ 编辑模式 · 可调整布局'}
      </div>
      {noteEditor && (
        <FieldNoteBubble
          key={`${noteEditor.table}::${noteEditor.col}`}
          table={noteEditor.table}
          col={noteEditor.col}
          x={noteEditor.x}
          y={noteEditor.y}
          note={fieldNotes[fieldNoteKey(noteEditor.table, noteEditor.col)] ?? null}
          onSave={(text, meta) => {
            setFieldNote(noteEditor.table, noteEditor.col, text, meta);
            setNoteEditor(null);
          }}
          onClose={() => setNoteEditor(null)}
        />
      )}
      {selectedEdges.size > 0 && selectedIds.size < 2 && (
        <div className="absolute bottom-4 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full border border-ink-200 bg-white/90 px-3 py-1 text-[12px] font-medium text-ink-600 shadow-lg backdrop-blur dark:border-inkd-300 dark:bg-inkd-100/90 dark:text-inkd-700">
          {selectedEdges.size === 1 ? (
            <code className="font-mono text-[11px] max-w-[320px] truncate">
              {[...selectedEdges.values()][0]}
            </code>
          ) : (
            <span>已选 {selectedEdges.size} 条连线 · ⇧/⌘ 点击加选</span>
          )}
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-rose-600 transition-colors hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-500/10"
            title={
              selectedEdges.size === 1
                ? '删除这条手动连线'
                : `删除这 ${selectedEdges.size} 条手动连线`
            }
            onClick={deleteSelectedEdges}
          >
            <TrashIcon />
            {selectedEdges.size === 1 ? '删除连线' : `删除 ${selectedEdges.size} 条`}
          </button>
          <span className="text-ink-400 dark:text-inkd-500">Esc 取消</span>
        </div>
      )}
      {selectedIds.size >= 2 && (
        <div className="pointer-events-none absolute bottom-4 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full border border-ink-200 bg-white/90 px-3 py-1 text-[12px] font-medium text-ink-600 shadow-lg backdrop-blur dark:border-inkd-300 dark:bg-inkd-100/90 dark:text-inkd-700">
          <span>已选 {selectedIds.size} 张 · 拖动整组移动</span>
          <button
            type="button"
            className="pointer-events-auto inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-sky-700 transition-colors hover:bg-sky-50 dark:text-sky-300 dark:hover:bg-sky-500/10"
            title="以当前选中表中的最宽宽度统一全部表"
            onClick={equalizeSelectedWidths}
          >
            ⇔ 等宽
          </button>
          <SelectionArrangeControl
            label="对齐"
            open={selectionArrangeMenu === 'align'}
            options={ALIGN_OPTIONS}
            onToggle={() =>
              setSelectionArrangeMenu((current) => (current === 'align' ? null : 'align'))
            }
            onSelect={arrangeSelectedTables}
          />
          <SelectionArrangeControl
            label="分布"
            open={selectionArrangeMenu === 'distribute'}
            options={DISTRIBUTE_OPTIONS}
            disabled={selectedIds.size < 3}
            disabledHint="均匀分布至少需要选择 3 张表"
            onToggle={() =>
              setSelectionArrangeMenu((current) => (current === 'distribute' ? null : 'distribute'))
            }
            onSelect={arrangeSelectedTables}
          />
          <SelectionModuleControl
            selectedIds={selectedIds}
            current={selectedModuleKey}
            modules={modules}
            onNotice={(message) => showConnectNotice(message, 'ok')}
          />
          <button
            type="button"
            className="pointer-events-auto inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-rose-600 transition-colors hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-500/10"
            title="标记选中的表为建议删除（不改动 SQL）"
            onClick={() => {
              const cy = cyRef.current;
              if (!cy) return;
              hideTables(cy, [...selectedIds]);
              setSelectedIds(new Set());
              setFocusId(null);
            }}
          >
            <TrashIcon />
            标记删除
          </button>
          <span className="text-ink-400 dark:text-inkd-500">Esc 取消</span>
        </div>
      )}
      {schema && schema.tables.length === 0 && Object.keys(deletedTables).length > 0 && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-[13px] text-ink-400 dark:text-inkd-500">
          所有表均已标记建议删除 · 从左下角删除建议列表恢复
        </div>
      )}
    </div>
  );
}

const SELECTION_ARRANGEMENT_LABELS: Record<SelectionArrangement, string> = {
  'align-left': '向左对齐',
  'align-horizontal-center': '水平居中',
  'align-right': '向右对齐',
  'align-top': '顶部对齐',
  'align-vertical-center': '垂直居中',
  'align-bottom': '底部对齐',
  'distribute-horizontal': '水平均匀分布',
  'distribute-vertical': '垂直均匀分布',
};

const ALIGN_OPTIONS: ReadonlyArray<{ operation: SelectionArrangement; label: string }> = [
  { operation: 'align-left', label: '向左对齐' },
  { operation: 'align-horizontal-center', label: '水平居中' },
  { operation: 'align-right', label: '向右对齐' },
  { operation: 'align-top', label: '顶部对齐' },
  { operation: 'align-vertical-center', label: '垂直居中' },
  { operation: 'align-bottom', label: '底部对齐' },
];

const DISTRIBUTE_OPTIONS: ReadonlyArray<{ operation: SelectionArrangement; label: string }> = [
  { operation: 'distribute-horizontal', label: '水平均匀分布' },
  { operation: 'distribute-vertical', label: '垂直均匀分布' },
];

function SelectionArrangeControl({
  label,
  open,
  options,
  disabled = false,
  disabledHint,
  onToggle,
  onSelect,
}: {
  label: string;
  open: boolean;
  options: ReadonlyArray<{ operation: SelectionArrangement; label: string }>;
  disabled?: boolean;
  disabledHint?: string;
  onToggle: () => void;
  onSelect: (operation: SelectionArrangement) => void;
}) {
  return (
    <div className="pointer-events-auto relative">
      <button
        type="button"
        className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-sky-700 transition-colors hover:bg-sky-50 disabled:cursor-not-allowed disabled:text-ink-300 dark:text-sky-300 dark:hover:bg-sky-500/10 dark:disabled:text-inkd-500"
        title={disabled ? disabledHint : `${label}选中的表`}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={onToggle}
      >
        {label} <span className="text-[9px]">▴</span>
      </button>
      {open && (
        <div
          className={`absolute bottom-full left-1/2 z-30 mb-2 grid max-w-[calc(100vw-24px)] -translate-x-1/2 gap-1 rounded-lg border border-ink-200 bg-white p-1.5 shadow-xl dark:border-inkd-300 dark:bg-inkd-100 ${options.length > 2 ? 'min-w-[336px] grid-cols-3' : 'min-w-[176px] grid-cols-1'}`}
          role="menu"
          aria-label={`${label}选中的表`}
        >
          {options.map((option) => (
            <button
              key={option.operation}
              type="button"
              role="menuitem"
              data-arrangement-option={option.operation}
              className="group flex min-w-[104px] items-center gap-2 rounded-md px-2 py-2 text-left text-[11px] font-medium text-ink-600 transition-colors hover:bg-sky-50 hover:text-sky-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 dark:text-inkd-700 dark:hover:bg-sky-500/10 dark:hover:text-sky-300"
              onClick={() => onSelect(option.operation)}
            >
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-ink-100 bg-ink-50 text-ink-500 transition-colors group-hover:border-sky-200 group-hover:bg-sky-100 group-hover:text-sky-700 dark:border-inkd-300 dark:bg-inkd-200 dark:text-inkd-600 dark:group-hover:border-sky-700 dark:group-hover:bg-sky-500/10 dark:group-hover:text-sky-300">
                <SelectionArrangementIcon operation={option.operation} />
              </span>
              <span className="whitespace-nowrap">{option.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Review-note bubble (评审批注): a small anchored editor for one field's note.
 * Uncontrolled by the store while typing; commits on 保存 (or ⌘/Ctrl+Enter),
 * discards on Esc / outside click. Saving empty text clears the note.
 * Severity（级别）is always pickable; status（状态）only appears when editing
 * an EXISTING note — a fresh finding is 待处理 by definition.
 */
const QUICK_FIELD_REVIEWS: ReadonlyArray<{
  label: string;
  text: string;
  severity: NoteSeverity;
}> = [
  { label: '命名不规范', text: '字段命名不规范，建议按统一命名规范调整。', severity: 'suggest' },
  {
    label: '类型不合理',
    text: '字段类型或长度不合理，建议结合实际数据范围调整。',
    severity: 'warn',
  },
  { label: '缺少索引', text: '该字段可能用于查询或关联，建议补充合适的索引。', severity: 'warn' },
  { label: '应设非空', text: '该字段属于必要数据，建议设置 NOT NULL 约束。', severity: 'warn' },
  {
    label: '缺少注释',
    text: '字段缺少业务说明，建议补充清晰、可维护的注释。',
    severity: 'suggest',
  },
  { label: '疑似冗余', text: '该字段疑似冗余，建议确认用途并评估删除。', severity: 'warn' },
];

function FieldNoteBubble({
  table,
  col,
  x,
  y,
  note,
  onSave,
  onClose,
}: {
  table: string;
  col: string;
  x: number;
  y: number;
  note: FieldNote | null;
  onSave: (text: string, meta: { severity: NoteSeverity; status: NoteStatus }) => void;
  onClose: () => void;
}) {
  const initial = note?.text ?? '';
  const updatedAt = note?.updatedAt;
  const [text, setText] = useState(initial);
  const [severity, setSeverity] = useState<NoteSeverity>(note?.severity ?? 'suggest');
  const [status, setStatus] = useState<NoteStatus>(note?.status ?? 'open');
  const ref = useRef<HTMLDivElement | null>(null);
  const save = (t: string) => onSave(t, { severity, status });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const onDown = (e: MouseEvent) => {
      if (ref.current?.contains(e.target as Node)) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [onClose]);

  return (
    <div
      ref={ref}
      className={
        'absolute z-30 w-[300px] -translate-x-1/2 rounded-lg border border-ink-200 bg-white/97 p-2 shadow-xl backdrop-blur ' +
        'dark:border-inkd-300 dark:bg-inkd-100/95'
      }
      style={{ left: x, top: y }}
      role="dialog"
      aria-label={`${table}.${col} 的评审批注`}
    >
      <div className="mb-1 flex items-baseline gap-1 px-0.5">
        <code className="font-mono text-[11px] text-ink-800 dark:text-inkd-800 truncate">
          {table}
          <span className="text-ink-400 dark:text-inkd-500">.{col}</span>
        </code>
        <span className="ml-auto shrink-0 text-[9.5px] text-ink-300 dark:text-inkd-500">
          {updatedAt ? `写于 ${formatNoteTime(updatedAt)}` : '评审批注'}
        </span>
      </div>
      <textarea
        autoFocus
        rows={3}
        value={text}
        placeholder="写下对这个字段的评审意见（命名 / 类型 / 冗余 / 约束…），随评审报告导出"
        className={
          'w-full resize-none rounded border border-ink-200 bg-white px-1.5 py-1 text-[11.5px] leading-snug ' +
          'text-ink-800 placeholder:text-ink-300 focus:outline-none focus:ring-1 focus:ring-amber-400 ' +
          'dark:border-inkd-300 dark:bg-inkd-200 dark:text-inkd-800 dark:placeholder:text-inkd-500'
        }
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') save(text);
        }}
      />
      {!note && (
        <div className="mt-1.5 rounded border border-amber-100 bg-amber-50/60 px-1.5 py-1 dark:border-amber-800/40 dark:bg-amber-900/15">
          <div className="mb-1 flex items-center text-[9.5px] text-ink-400 dark:text-inkd-500">
            <span>一键常用建议</span>
            <span className="ml-auto">点击即保存</span>
          </div>
          <div className="flex flex-wrap gap-1">
            {QUICK_FIELD_REVIEWS.map((item) => (
              <button
                key={item.label}
                type="button"
                className="h-5 rounded-full border border-amber-200 bg-white px-2 text-[10px] text-amber-800 transition-colors hover:border-amber-400 hover:bg-amber-100 dark:border-amber-700/50 dark:bg-inkd-200 dark:text-amber-300 dark:hover:bg-amber-900/30"
                title={item.text}
                onClick={() => onSave(item.text, { severity: item.severity, status: 'open' })}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="mt-1 flex flex-col gap-1 px-0.5">
        <NoteMetaRow label="级别">
          {NOTE_SEVERITIES.map((opt) => (
            <NoteMetaChip
              key={opt.id}
              active={severity === opt.id}
              activeClass={SEVERITY_CHIP[opt.id]}
              onClick={() => setSeverity(opt.id)}
            >
              {opt.label}
            </NoteMetaChip>
          ))}
        </NoteMetaRow>
        {note && (
          <NoteMetaRow label="状态">
            {NOTE_STATUSES.map((opt) => (
              <NoteMetaChip
                key={opt.id}
                active={status === opt.id}
                activeClass={STATUS_CHIP[opt.id]}
                onClick={() => setStatus(opt.id)}
              >
                {opt.label}
              </NoteMetaChip>
            ))}
          </NoteMetaRow>
        )}
      </div>
      <div className="mt-1.5 flex items-center gap-1.5">
        <span className="text-[9.5px] text-ink-300 dark:text-inkd-500">⌘↵ 保存 · Esc 取消</span>
        <span className="ml-auto flex items-center gap-1.5">
          {initial && (
            <button
              type="button"
              className="h-6 rounded border border-rose-200 px-2 text-[11px] text-rose-600 hover:bg-rose-50 dark:border-rose-700/50 dark:text-rose-400 dark:hover:bg-rose-900/30"
              onClick={() => save('')}
            >
              删除批注
            </button>
          )}
          <button
            type="button"
            className="h-6 rounded bg-amber-500 px-2.5 text-[11px] font-medium text-white hover:bg-amber-600 dark:bg-amber-600 dark:hover:bg-amber-500"
            onClick={() => save(text)}
          >
            保存
          </button>
        </span>
      </div>
    </div>
  );
}

/** Active-state chip styling per severity — matches the row-marker dot colors. */
const SEVERITY_CHIP: Record<NoteSeverity, string> = {
  suggest: 'bg-amber-500 text-white border-amber-500 dark:bg-amber-600 dark:border-amber-600',
  warn: 'bg-orange-500 text-white border-orange-500 dark:bg-orange-600 dark:border-orange-600',
  block: 'bg-rose-500 text-white border-rose-500 dark:bg-rose-600 dark:border-rose-600',
};

const STATUS_CHIP: Record<NoteStatus, string> = {
  open: 'bg-ink-700 text-white border-ink-700 dark:bg-inkd-700 dark:text-inkd-50 dark:border-inkd-700',
  accepted:
    'bg-emerald-600 text-white border-emerald-600 dark:bg-emerald-700 dark:border-emerald-700',
  rejected: 'bg-ink-400 text-white border-ink-400 dark:bg-inkd-500 dark:border-inkd-500',
};

function NoteMetaRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-1">
      <span className="w-7 shrink-0 text-[10px] text-ink-400 dark:text-inkd-500">{label}</span>
      <span className="flex gap-1">{children}</span>
    </div>
  );
}

function NoteMetaChip({
  active,
  activeClass,
  onClick,
  children,
}: {
  active: boolean;
  activeClass: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      className={
        'h-5 rounded-full border px-2 text-[10.5px] leading-none transition-colors ' +
        (active
          ? activeClass
          : 'border-ink-200 text-ink-500 hover:bg-ink-50 dark:border-inkd-300 dark:text-inkd-600 dark:hover:bg-inkd-200')
      }
      onClick={onClick}
    >
      {children}
    </button>
  );
}

// React.lazy requires a default export; the named export above stays so
// existing tests / dev imports keep working. The default re-binding here is
// what App.tsx hands to `lazy(() => import('./diagram/DiagramCanvas'))`.
export default DiagramCanvas;
