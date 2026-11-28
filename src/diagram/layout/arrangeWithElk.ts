import type { Core, EdgeSingular, NodeSingular } from 'cytoscape';
import type { ELK, ElkExtendedEdge, ElkNode, ElkPort } from 'elkjs/lib/elk.bundled.js';
import type { Table } from '../../parser/types';
import type { DisplayOptions } from '../../store';
import { columnRowOffsets, type BuildDisplayOpts } from '../buildGraph';
import { mergeCollinear, type Pt } from '../routing/channelRoute';
import { computeEndpointOffset } from '../routing/computeEndpointOffset';
import type { ElkEdgeRoute } from '../routing/elkRoute';
import { layoutEdgeWeight, type LayoutEdgeMeta } from './arrangeForPublication';
import { detectHubTables } from './hubDetection';
import { placeIsolatedGrid } from './placeIsolatedGrid';

export interface ElkLayoutContext {
  collapsed?: Record<string, boolean>;
  tableById?: Map<string, Table>;
  display?: Pick<DisplayOptions, 'showComment' | 'showType' | 'onlyPk'>;
}

export interface PeerPortYHint {
  childPortY: number;
  parentPortY: number;
}

export interface ElkGraphBuildOptions {
  /**
   * When true and the graph qualifies for two-pass port refinement (has shared
   * column ports and is within the medium-graph budget), collapse shared-column
   * edges onto a single unbiased row port so Pass 1 crossing minimization is
   * never skewed by arbitrary pre-layout fan order.
   */
  preferUnbiasedSharedPorts?: boolean;
  /**
   * Optional per-edge absolute port Y positions from Pass 1, used in Pass 2 to
   * order fanned shared-column ports cleanly top-to-bottom toward their peers.
   */
  peerPortYHints?: Map<string, PeerPortYHint>;
}

export interface ElkEdgeMeta {
  childId: string;
  parentId: string;
  srcSide: 'left' | 'right';
  tgtSide: 'left' | 'right';
  srcPortY: number;
  tgtPortY: number;
  srcPortGroup: string;
  tgtPortGroup: string;
  /** True when the ELK edge ran `parent -> child` and must be reversed back to `child -> parent`. */
  reversedInElk: boolean;
}

export interface ElkGraphBuildResult {
  graph: ElkNode;
  connectedNodeIds: Set<string>;
  hubNodeIds: Set<string>;
  nodeSizes: Map<string, { width: number; height: number }>;
  edgeMeta: Map<string, ElkEdgeMeta>;
  /** True when Pass 1 used unbiased shared row ports and should be refined by Pass 2. */
  needsPortRefinement: boolean;
}

export interface ExtractedElkLayout {
  positions: Map<string, Pt>;
  routes: Map<string, ElkEdgeRoute>;
  minX: number;
  maxX: number;
  maxY: number;
}

const DEFAULT_BOX_WIDTH = 240;
const DEFAULT_BOX_HEIGHT = 80;
const ROW_FAN_SPREAD = 16;
const ROW_FAN_STEP = 4;
const TWO_PASS_MAX_NODES = 120;
const TWO_PASS_MAX_EDGES = 200;
const TWO_PASS_MAX_GROUP_SIZE = 40;
const MODULE_CONTAINER_PREFIX = 'mod::';

let elkInstancePromise: Promise<ELK> | null = null;

/**
 * Lazily load the worker-free ELK bundle and reuse one instance across runs.
 * Using `elkjs/lib/elk.bundled.js` keeps HTTP builds split into an async chunk
 * while also letting `build:single` run offline over `file://` without Worker
 * SecurityErrors, and works directly in Node Vitest tests.
 */
export function getElkInstance(): Promise<ELK> {
  if (!elkInstancePromise) {
    elkInstancePromise = import('elkjs/lib/elk.bundled.js').then((mod) => {
      const ElkCtor =
        (mod as unknown as { default: new () => ELK }).default ?? (mod as unknown as new () => ELK);
      return new ElkCtor();
    });
  }
  return elkInstancePromise;
}

/**
 * Adaptive ELK layered options balancing publication-grade orthogonal routing
 * against strict `importMs` budgets on large/dense stress graphs.
 */
export function elkRootLayoutOptions(
  nodeCount: number,
  edgeCount: number,
  hasHierarchy = false,
): Record<string, string> {
  const isLargeOrDense = nodeCount > 100 || edgeCount > 200;
  const isMedium = !isLargeOrDense && (nodeCount > 40 || edgeCount > 100);
  const thoroughness = isLargeOrDense ? '2' : hasHierarchy ? '10' : isMedium ? '4' : '7';
  const nodePlacement = isLargeOrDense ? 'BRANDES_KOEPF' : 'NETWORK_SIMPLEX';

  const options: Record<string, string> = {
    'elk.algorithm': 'layered',
    'elk.direction': 'RIGHT',
    'elk.edgeRouting': 'ORTHOGONAL',
    'elk.separateConnectedComponents': 'true',
    'elk.aspectRatio': '1.6',
    'elk.spacing.componentComponent': '64',
    'elk.spacing.nodeNode': '48',
    'elk.layered.spacing.nodeNodeBetweenLayers': '88',
    'elk.layered.spacing.edgeNodeBetweenLayers': '22',
    'elk.layered.spacing.edgeEdgeBetweenLayers': '12',
    'elk.spacing.edgeNode': '18',
    'elk.spacing.edgeEdge': '10',
    'elk.layered.nodePlacement.strategy': nodePlacement,
    'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
    'elk.layered.thoroughness': thoroughness,
    'elk.layered.mergeEdges': 'false',
    'elk.layered.considerModelOrder.strategy': hasHierarchy ? 'NONE' : 'NODES_AND_EDGES',
  };

  if (hasHierarchy) {
    options['elk.hierarchyHandling'] = 'INCLUDE_CHILDREN';
    options['elk.layered.crossingMinimization.hierarchicalSweepiness'] = '0.9';
    options['elk.layered.crossingMinimization.greedySwitchHierarchical.type'] = 'TWO_SIDED';
  }

  return options;
}

function clampPortY(y: number, height: number): number {
  if (!Number.isFinite(y)) return height / 2;
  return Math.max(2, Math.min(Math.max(2, height - 2), y));
}

function resolveRowOffsetY(
  table: Table | undefined,
  rowIdx: number,
  display: BuildDisplayOpts | undefined,
  cache: Map<string, number[]>,
): number | null {
  if (!table || !display || rowIdx < 0) return null;
  let offsets = cache.get(table.name);
  if (!offsets) {
    offsets = columnRowOffsets(table, display);
    cache.set(table.name, offsets);
  }
  const value = rowIdx < offsets.length ? offsets[rowIdx] : NaN;
  return Number.isFinite(value) ? value : null;
}

function edgeLayoutPriority(
  e: EdgeSingular,
  hubNodeIds: ReadonlySet<string>,
): {
  shortness: number;
  direction: number;
  straightness: number;
} {
  const kind = (e.data('kind') as LayoutEdgeMeta['kind']) ?? 'fk';
  const sameModule = e.data('crossModule') === 'no';
  const weight = layoutEdgeWeight({
    source: (e.data('meta')?.source as LayoutEdgeMeta['source']) ?? 'inferred',
    kind,
    confidence: (e.data('confidence') as 'high' | 'medium' | 'low') ?? 'medium',
    accepted: e.data('lineStyle') === 'solid',
    sameModule,
  });
  const scaled = Math.max(1, Math.round(weight * 2));
  const touchesHubCrossModule =
    !sameModule && (hubNodeIds.has(e.target().id()) || hubNodeIds.has(e.source().id()));
  if (touchesHubCrossModule) {
    // Keep semantic LR direction (hub left of consumers), but lower shortness
    // pull so one shared hub does not drag unrelated business modules out of shape.
    return { shortness: 1, direction: scaled, straightness: 1 };
  }
  if (kind === 'logical') {
    return { shortness: Math.min(4, scaled), direction: 1, straightness: 1 };
  }
  return {
    shortness: scaled,
    direction: scaled,
    straightness: Math.max(1, Math.round(weight)),
  };
}

/**
 * Identify the weaker reverse edge(s) in direct bidirectional table pairs
 * (`A -> B` and `B -> A`) so both edges can cross the facing inner gutter
 * instead of forcing the back-edge to wrap around the outside of both cards.
 */
function detectBidirectionalBackEdges(
  edges: ReadonlyArray<{ id: string; parent: string; child: string; priority: number }>,
): Set<string> {
  const bestParentByPair = new Map<string, { parent: string; priority: number }>();
  for (const edge of edges) {
    const pairKey =
      edge.parent < edge.child ? `${edge.parent}\0${edge.child}` : `${edge.child}\0${edge.parent}`;
    const current = bestParentByPair.get(pairKey);
    if (
      !current ||
      edge.priority > current.priority ||
      (edge.priority === current.priority && edge.parent < current.parent)
    ) {
      bestParentByPair.set(pairKey, { parent: edge.parent, priority: edge.priority });
    }
  }

  const backEdges = new Set<string>();
  for (const edge of edges) {
    const pairKey =
      edge.parent < edge.child ? `${edge.parent}\0${edge.child}` : `${edge.child}\0${edge.parent}`;
    if (bestParentByPair.get(pairKey)?.parent !== edge.parent) {
      backEdges.add(edge.id);
    }
  }
  return backEdges;
}

/**
 * Build a pure ELK graph from the live Cytoscape table nodes and cross-table
 * edges.
 *
 * - Semantic direction: real FKs run `child -> parent`, while ELK edges run
 *   `parent (EAST port) -> child (WEST port)` so referenced/parent tables rank
 *   on the LEFT and detail/child tables flow rightward (direct 2-cycles flip
 *   their weaker reverse edge onto facing ports to avoid outer wraparounds).
 * - Module grouping: multi-table non-hub modules are wrapped in native ELK
 *   compound containers (`elk.hierarchyHandling: 'INCLUDE_CHILDREN'`) so
 *   business domains stay visually cohesive with zero bounding-box overlap and
 *   zero card-cutting routes.
 * - Hub governance: cross-module hub tables detected by `detectHubTables` stay
 *   at top-level (never trapped inside a single module box) with de-weighted
 *   cross-module shortness pull.
 */
export function buildElkGraph(
  cy: Core,
  context: ElkLayoutContext = {},
  options: ElkGraphBuildOptions = {},
): ElkGraphBuildResult {
  const tables = cy.nodes('[type = "table"]');
  const allEdges = cy.edges();
  const collapsed = context.collapsed ?? {};
  const tableById = context.tableById;
  const display = context.display;
  const rowOffsetsCache = new Map<string, number[]>();

  const crossTableEdges: EdgeSingular[] = [];
  const connectedNodeIds = new Set<string>();
  allEdges.forEach((e) => {
    const childId = e.source().id();
    const parentId = e.target().id();
    if (childId === parentId) return; // self-loop: routed as a U-bracket outside ELK
    crossTableEdges.push(e);
    connectedNodeIds.add(childId);
    connectedNodeIds.add(parentId);
  });

  const nodeSizes = new Map<string, { width: number; height: number }>();
  const moduleKeyById = new Map<string, string>();
  const hubNodeInputs: Array<{ id: string; moduleKey: string }> = [];
  const connectedNodes: NodeSingular[] = [];
  tables.forEach((n) => {
    const id = n.id();
    const width = (n.data('boxWidth') as number) ?? DEFAULT_BOX_WIDTH;
    const height = (n.data('boxHeight') as number) ?? DEFAULT_BOX_HEIGHT;
    const rawMod = n.data('moduleKey');
    const moduleKey = typeof rawMod === 'string' ? rawMod.trim() : '';
    nodeSizes.set(id, { width, height });
    moduleKeyById.set(id, moduleKey);
    hubNodeInputs.push({ id, moduleKey });
    if (connectedNodeIds.has(id)) connectedNodes.push(n);
  });

  const hubNodeIds = detectHubTables(
    hubNodeInputs,
    crossTableEdges.map((e) => ({ source: e.source().id(), target: e.target().id() })),
  );

  // Stable module-grouped order for deterministic ELK traversal.
  connectedNodes.sort((a, b) => {
    const modA = moduleKeyById.get(a.id()) ?? '';
    const modB = moduleKeyById.get(b.id()) ?? '';
    return modA.localeCompare(modB) || a.id().localeCompare(b.id());
  });

  // Group connected non-hub tables into compound module containers when a
  // module has >= 2 tables and doesn't span the entire graph (single-module
  // graphs stay flat with zero compound overhead).
  const moduleMembers = new Map<string, NodeSingular[]>();
  for (const n of connectedNodes) {
    const id = n.id();
    if (hubNodeIds.has(id)) continue;
    const mod = moduleKeyById.get(id) ?? '';
    if (!mod) continue;
    let list = moduleMembers.get(mod);
    if (!list) {
      list = [];
      moduleMembers.set(mod, list);
    }
    list.push(n);
  }
  const wrappedModules = new Set<string>();
  for (const [mod, members] of moduleMembers) {
    if (members.length >= 2 && members.length < connectedNodes.length) {
      wrappedModules.add(mod);
    }
  }
  const hasHierarchy = wrappedModules.size > 0;

  const containerByNodeId = new Map<string, string>();
  for (const n of connectedNodes) {
    const id = n.id();
    const mod = moduleKeyById.get(id) ?? '';
    containerByNodeId.set(
      id,
      !hubNodeIds.has(id) && wrappedModules.has(mod) ? `${MODULE_CONTAINER_PREFIX}${mod}` : 'root',
    );
  }

  // Sort edges stably by descending priority then id.
  const priorityByEdgeId = new Map<
    string,
    { shortness: number; direction: number; straightness: number }
  >();
  for (const e of crossTableEdges) {
    priorityByEdgeId.set(e.id(), edgeLayoutPriority(e, hubNodeIds));
  }
  const sortedEdges = [...crossTableEdges].sort((a, b) => {
    const pa = priorityByEdgeId.get(a.id())!.shortness;
    const pb = priorityByEdgeId.get(b.id())!.shortness;
    return pb - pa || a.id().localeCompare(b.id());
  });

  const bidirectionalBackEdges = detectBidirectionalBackEdges(
    sortedEdges.map((e) => ({
      id: e.id(),
      parent: e.target().id(),
      child: e.source().id(),
      priority: priorityByEdgeId.get(e.id())!.shortness,
    })),
  );

  interface PendingEdgeSpec {
    edge: EdgeSingular;
    childId: string;
    parentId: string;
    childPortGroup: string;
    parentPortGroup: string;
    srcSide: 'left' | 'right';
    tgtSide: 'left' | 'right';
    srcBaseY: number;
    tgtBaseY: number;
    srcRowYOffset: number;
    tgtRowYOffset: number;
    isBidirectionalBack: boolean;
  }

  const pendingSpecs: PendingEdgeSpec[] = [];
  const groupMembers = new Map<string, number[]>();
  const addGroupMember = (groupKey: string, idx: number) => {
    let list = groupMembers.get(groupKey);
    if (!list) {
      list = [];
      groupMembers.set(groupKey, list);
    }
    list.push(idx);
  };

  for (const e of sortedEdges) {
    const child = e.source();
    const parent = e.target();
    const childId = child.id();
    const parentId = parent.id();
    const childSize = nodeSizes.get(childId) ?? {
      width: DEFAULT_BOX_WIDTH,
      height: DEFAULT_BOX_HEIGHT,
    };
    const parentSize = nodeSizes.get(parentId) ?? {
      width: DEFAULT_BOX_WIDTH,
      height: DEFAULT_BOX_HEIGHT,
    };
    const childName = (child.data('rawName') as string) ?? '';
    const parentName = (parent.data('rawName') as string) ?? '';
    const childCollapsed = !!collapsed[childName];
    const parentCollapsed = !!collapsed[parentName];
    const srcRowIdx = (e.data('srcRowIdx') as number | undefined) ?? -1;
    const tgtRowIdx = (e.data('tgtRowIdx') as number | undefined) ?? -1;
    const srcRowY = resolveRowOffsetY(tableById?.get(childId), srcRowIdx, display, rowOffsetsCache);
    const tgtRowY = resolveRowOffsetY(
      tableById?.get(parentId),
      tgtRowIdx,
      display,
      rowOffsetsCache,
    );

    const isBidirectionalBack = bidirectionalBackEdges.has(e.id());
    const srcSide: 'left' | 'right' = isBidirectionalBack ? 'right' : 'left';
    const tgtSide: 'left' | 'right' = isBidirectionalBack ? 'left' : 'right';
    const srcOff = computeEndpointOffset(
      srcRowY,
      childCollapsed,
      childSize.width,
      childSize.height,
      srcSide,
    );
    const tgtOff = computeEndpointOffset(
      tgtRowY,
      parentCollapsed,
      parentSize.width,
      parentSize.height,
      tgtSide,
    );

    const childRowKey = childCollapsed ? 'hdr' : srcRowY != null ? `r${srcRowIdx}` : 'mid';
    const parentRowKey = parentCollapsed ? 'hdr' : tgtRowY != null ? `r${tgtRowIdx}` : 'mid';
    const childPortGroup = `${childId}::${srcSide === 'right' ? 'E' : 'W'}::${childRowKey}`;
    const parentPortGroup = `${parentId}::${tgtSide === 'right' ? 'E' : 'W'}::${parentRowKey}`;

    const specIndex = pendingSpecs.length;
    pendingSpecs.push({
      edge: e,
      childId,
      parentId,
      childPortGroup,
      parentPortGroup,
      srcSide,
      tgtSide,
      srcBaseY: childSize.height / 2 + srcOff.y,
      tgtBaseY: parentSize.height / 2 + tgtOff.y,
      srcRowYOffset: srcOff.y,
      tgtRowYOffset: tgtOff.y,
      isBidirectionalBack,
    });
    addGroupMember(childPortGroup, specIndex);
    addGroupMember(parentPortGroup, specIndex);
  }

  let maxGroupSize = 0;
  for (const list of groupMembers.values()) {
    if (list.length > maxGroupSize) maxGroupSize = list.length;
  }

  const useUnbiasedSharedPorts =
    Boolean(options.preferUnbiasedSharedPorts) &&
    !options.peerPortYHints &&
    maxGroupSize >= 2 &&
    maxGroupSize <= TWO_PASS_MAX_GROUP_SIZE &&
    connectedNodes.length <= TWO_PASS_MAX_NODES &&
    crossTableEdges.length <= TWO_PASS_MAX_EDGES;

  // When Pass 1 peer port Y coordinates are provided, sort every shared-column
  // port fan top-to-bottom by the far endpoint's actual row Y so ports open
  // toward their targets without scissor crossings.
  if (options.peerPortYHints) {
    const hints = options.peerPortYHints;
    for (const [groupKey, list] of groupMembers) {
      if (list.length < 2) continue;
      list.sort((ia, ib) => {
        const sa = pendingSpecs[ia];
        const sb = pendingSpecs[ib];
        const ha = hints.get(sa.edge.id());
        const hb = hints.get(sb.edge.id());
        const ya = sa.childPortGroup === groupKey ? (ha?.parentPortY ?? 0) : (ha?.childPortY ?? 0);
        const yb = sb.childPortGroup === groupKey ? (hb?.parentPortY ?? 0) : (hb?.childPortY ?? 0);
        return ya - yb || ia - ib;
      });
    }
  }

  const fanDelta = (groupKey: string, specIndex: number): number => {
    if (useUnbiasedSharedPorts) return 0;
    const members = groupMembers.get(groupKey);
    if (!members || members.length < 2) return 0;
    const slot = members.indexOf(specIndex);
    const count = members.length;
    const step = Math.min(ROW_FAN_STEP, ROW_FAN_SPREAD / (count - 1));
    return (slot - (count - 1) / 2) * step;
  };

  const portsByNode = new Map<string, ElkPort[]>();
  const addedPortIds = new Set<string>();
  const addPort = (nodeId: string, portId: string, side: 'left' | 'right', y: number): void => {
    if (addedPortIds.has(portId)) return;
    addedPortIds.add(portId);
    const size = nodeSizes.get(nodeId) ?? { width: DEFAULT_BOX_WIDTH, height: DEFAULT_BOX_HEIGHT };
    let list = portsByNode.get(nodeId);
    if (!list) {
      list = [];
      portsByNode.set(nodeId, list);
    }
    list.push({
      id: portId,
      x: side === 'right' ? size.width : 0,
      y: clampPortY(y, size.height),
      width: 0,
      height: 0,
      layoutOptions: {
        'elk.port.side': side === 'right' ? 'EAST' : 'WEST',
      },
    });
  };

  const edgesByContainer = new Map<string, ElkExtendedEdge[]>();
  const pushEdge = (containerId: string, edge: ElkExtendedEdge): void => {
    let list = edgesByContainer.get(containerId);
    if (!list) {
      list = [];
      edgesByContainer.set(containerId, list);
    }
    list.push(edge);
  };

  const edgeMeta: ElkGraphBuildResult['edgeMeta'] = new Map();

  for (let i = 0; i < pendingSpecs.length; i++) {
    const spec = pendingSpecs[i];
    const childPortId = useUnbiasedSharedPorts
      ? spec.childPortGroup
      : `${spec.childPortGroup}#${i}`;
    const parentPortId = useUnbiasedSharedPorts
      ? spec.parentPortGroup
      : `${spec.parentPortGroup}#${i}`;
    const childY = spec.srcBaseY + fanDelta(spec.childPortGroup, i);
    const parentY = spec.tgtBaseY + fanDelta(spec.parentPortGroup, i);

    addPort(spec.childId, childPortId, spec.srcSide, childY);
    addPort(spec.parentId, parentPortId, spec.tgtSide, parentY);

    const prio = priorityByEdgeId.get(spec.edge.id())!;
    const childContainer = containerByNodeId.get(spec.childId) ?? 'root';
    const parentContainer = containerByNodeId.get(spec.parentId) ?? 'root';
    const ownerContainer = childContainer === parentContainer ? childContainer : 'root';
    const reversedInElk = !spec.isBidirectionalBack;

    pushEdge(ownerContainer, {
      id: spec.edge.id(),
      sources: [reversedInElk ? parentPortId : childPortId],
      targets: [reversedInElk ? childPortId : parentPortId],
      layoutOptions: {
        'elk.layered.priority.shortness': String(prio.shortness),
        'elk.layered.priority.direction': String(prio.direction),
        'elk.layered.priority.straightness': String(prio.straightness),
      },
    });
    edgeMeta.set(spec.edge.id(), {
      childId: spec.childId,
      parentId: spec.parentId,
      srcSide: spec.srcSide,
      tgtSide: spec.tgtSide,
      srcPortY: spec.srcRowYOffset,
      tgtPortY: spec.tgtRowYOffset,
      srcPortGroup: spec.childPortGroup,
      tgtPortGroup: spec.parentPortGroup,
      reversedInElk,
    });
  }

  const makeLeafNode = (n: NodeSingular): ElkNode => {
    const size = nodeSizes.get(n.id()) ?? { width: DEFAULT_BOX_WIDTH, height: DEFAULT_BOX_HEIGHT };
    return {
      id: n.id(),
      width: size.width,
      height: size.height,
      ports: portsByNode.get(n.id()) ?? [],
      layoutOptions: {
        'elk.portConstraints': 'FIXED_POS',
        'elk.portAlignment.default': 'CENTER',
      },
    };
  };

  const rootChildren: ElkNode[] = [];
  if (hasHierarchy) {
    // Top-level cross-module hubs first, followed by module compound containers
    // and un-wrapped singletons.
    for (const n of connectedNodes) {
      if (hubNodeIds.has(n.id())) rootChildren.push(makeLeafNode(n));
    }
    const addedModules = new Set<string>();
    for (const n of connectedNodes) {
      if (hubNodeIds.has(n.id())) continue;
      const mod = moduleKeyById.get(n.id()) ?? '';
      if (wrappedModules.has(mod)) {
        if (addedModules.has(mod)) continue;
        addedModules.add(mod);
        const containerId = `${MODULE_CONTAINER_PREFIX}${mod}`;
        const members = moduleMembers.get(mod) ?? [];
        rootChildren.push({
          id: containerId,
          children: members.map(makeLeafNode),
          edges: edgesByContainer.get(containerId) ?? [],
          layoutOptions: {
            'elk.padding': '[top=20,left=20,bottom=20,right=20]',
            'elk.spacing.nodeNode': '36',
            'elk.layered.spacing.nodeNodeBetweenLayers': '76',
          },
        });
      } else {
        rootChildren.push(makeLeafNode(n));
      }
    }
  } else {
    for (const n of connectedNodes) {
      rootChildren.push(makeLeafNode(n));
    }
  }

  const graph: ElkNode = {
    id: 'root',
    layoutOptions: elkRootLayoutOptions(
      connectedNodes.length,
      crossTableEdges.length,
      hasHierarchy,
    ),
    children: rootChildren,
    edges: edgesByContainer.get('root') ?? [],
  };

  return {
    graph,
    connectedNodeIds,
    hubNodeIds,
    nodeSizes,
    edgeMeta,
    needsPortRefinement: useUnbiasedSharedPorts,
  };
}

/**
 * Post-extraction port-slot polish: for routes sharing one fanned column row
 * on the same card side, assign the existing Y slots in crossing-free geometric
 * order (upward turns highest sorted by increasing exit stub length; downward
 * turns lowest sorted by decreasing exit stub length).
 */
function reorderSharedPortSlots(
  routes: Map<string, ElkEdgeRoute>,
  edgeMeta: Map<string, ElkEdgeMeta>,
  positions: Map<string, Pt>,
): void {
  interface DockRef {
    route: ElkEdgeRoute;
    end: 'src' | 'tgt';
    nodeId: string;
  }

  const groups = new Map<string, DockRef[]>();
  const addRef = (groupKey: string, ref: DockRef) => {
    let list = groups.get(groupKey);
    if (!list) {
      list = [];
      groups.set(groupKey, list);
    }
    list.push(ref);
  };

  for (const [id, route] of routes) {
    if (route.points.length < 3) continue;
    const meta = edgeMeta.get(id);
    if (!meta) continue;
    addRef(meta.srcPortGroup, { route, end: 'src', nodeId: meta.childId });
    addRef(meta.tgtPortGroup, { route, end: 'tgt', nodeId: meta.parentId });
  }

  for (const refs of groups.values()) {
    if (refs.length < 2) continue;
    // Only adjust routes that begin/end with a proper horizontal stub.
    const horizontalStubs = refs.filter(({ route, end }) => {
      const pts = route.points;
      const p0 = end === 'src' ? pts[0] : pts[pts.length - 1];
      const p1 = end === 'src' ? pts[1] : pts[pts.length - 2];
      return Math.abs(p1.y - p0.y) <= 1 && Math.abs(p1.x - p0.x) > 1;
    });
    if (horizontalStubs.length < 2) continue;

    const rawYs = horizontalStubs.map(({ route, end }) =>
      end === 'src' ? route.points[0].y : route.points[route.points.length - 1].y,
    );
    const bandWidth = Math.max(...rawYs) - Math.min(...rawYs);
    // Guard against inverting tiny vertical jogs smaller than the fan band.
    const safeRefs = horizontalStubs.filter(({ route, end }) => {
      const pts = route.points;
      const p1 = end === 'src' ? pts[1] : pts[pts.length - 2];
      const p2 = end === 'src' ? pts[2] : pts[pts.length - 3];
      return Math.abs(p2.y - p1.y) > bandWidth + 1;
    });
    if (safeRefs.length < 2) continue;

    const slots = safeRefs
      .map(({ route, end }) =>
        end === 'src' ? route.points[0].y : route.points[route.points.length - 1].y,
      )
      .sort((a, b) => a - b);

    const sortKey = ({ route, end }: DockRef): [number, number] => {
      const pts = route.points;
      const p0 = end === 'src' ? pts[0] : pts[pts.length - 1];
      const p1 = end === 'src' ? pts[1] : pts[pts.length - 2];
      const p2 = end === 'src' ? pts[2] : pts[pts.length - 3];
      const exitDist = Math.abs(p1.x - p0.x);
      const dy = p2.y - p1.y;
      if (dy < -0.5) return [-1, exitDist];
      if (dy > 0.5) return [1, -exitDist];
      return [0, 0];
    };

    safeRefs.sort((a, b) => {
      const ka = sortKey(a);
      const kb = sortKey(b);
      return ka[0] !== kb[0] ? ka[0] - kb[0] : ka[1] - kb[1];
    });

    safeRefs.forEach(({ route, end, nodeId }, idx) => {
      const newY = slots[idx];
      const pts = route.points;
      const pi = end === 'src' ? 0 : pts.length - 1;
      const ni = end === 'src' ? 1 : pts.length - 2;
      if (Math.abs(newY - pts[pi].y) < 0.01) return;
      pts[pi].y = newY;
      pts[ni].y = newY;
      const nodePos = positions.get(nodeId);
      if (nodePos) {
        if (end === 'src') route.srcDockOff.y = newY - nodePos.y;
        else route.tgtDockOff.y = newY - nodePos.y;
      }
    });
  }
}

/**
 * Convert ELK's (potentially hierarchical) top-left node coordinates and
 * container-relative edge sections into global Cytoscape center positions and
 * `child -> parent` orthogonal polylines.
 */
export function extractElkLayout(laidOut: ElkNode, built: ElkGraphBuildResult): ExtractedElkLayout {
  const containerOffsets = new Map<string, Pt>();
  const positions = new Map<string, Pt>();
  let minX = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const walkNodes = (node: ElkNode, offsetX: number, offsetY: number, isRoot: boolean): void => {
    const rawX = isRoot ? (node.x ?? 0) : node.x;
    const rawY = isRoot ? (node.y ?? 0) : node.y;
    if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) {
      throw new Error(`ELK returned non-finite coordinates for node ${node.id}`);
    }
    const absX = offsetX + (rawX as number);
    const absY = offsetY + (rawY as number);
    containerOffsets.set(node.id, { x: absX, y: absY });

    if (node.children && node.children.length > 0) {
      for (const child of node.children) {
        walkNodes(child, absX, absY, false);
      }
      return;
    }

    if (!isRoot && built.nodeSizes.has(node.id)) {
      const size = built.nodeSizes.get(node.id) ?? {
        width: node.width ?? DEFAULT_BOX_WIDTH,
        height: node.height ?? DEFAULT_BOX_HEIGHT,
      };
      positions.set(node.id, { x: absX + size.width / 2, y: absY + size.height / 2 });
      minX = Math.min(minX, absX);
      maxX = Math.max(maxX, absX + size.width);
      maxY = Math.max(maxY, absY + size.height);
    }
  };
  walkNodes(laidOut, 0, 0, true);

  const routes = new Map<string, ElkEdgeRoute>();
  const walkEdges = (node: ElkNode): void => {
    const ownerOffset = containerOffsets.get(node.id) ?? { x: 0, y: 0 };
    for (const edge of node.edges ?? []) {
      const meta = built.edgeMeta.get(edge.id);
      const section = edge.sections?.[0];
      if (!meta || !section) continue;
      const frameId = (edge as ElkExtendedEdge & { container?: string }).container ?? node.id;
      const frameOff = containerOffsets.get(frameId) ?? ownerOffset;
      const rawPoints: Pt[] = [
        { x: section.startPoint.x + frameOff.x, y: section.startPoint.y + frameOff.y },
        ...(section.bendPoints ?? []).map((p) => ({ x: p.x + frameOff.x, y: p.y + frameOff.y })),
        { x: section.endPoint.x + frameOff.x, y: section.endPoint.y + frameOff.y },
      ];
      if (!rawPoints.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))) continue;
      // Restore real FK direction (`child -> parent`).
      const points = mergeCollinear(meta.reversedInElk ? rawPoints.reverse() : rawPoints);
      if (points.length < 2) continue;

      const childPos = positions.get(meta.childId);
      const parentPos = positions.get(meta.parentId);
      const first = points[0];
      const last = points[points.length - 1];
      const srcSide: 'left' | 'right' =
        childPos != null ? (first.x >= childPos.x ? 'right' : 'left') : meta.srcSide;
      const tgtSide: 'left' | 'right' =
        parentPos != null ? (last.x >= parentPos.x ? 'right' : 'left') : meta.tgtSide;

      const srcDockOff: Pt = childPos
        ? { x: first.x - childPos.x, y: first.y - childPos.y }
        : { x: 0, y: meta.srcPortY };
      const tgtDockOff: Pt = parentPos
        ? { x: last.x - parentPos.x, y: last.y - parentPos.y }
        : { x: 0, y: meta.tgtPortY };

      routes.set(edge.id, {
        points,
        srcSide,
        tgtSide,
        srcPortY: meta.srcPortY,
        tgtPortY: meta.tgtPortY,
        srcDockOff,
        tgtDockOff,
      });
    }
    for (const child of node.children ?? []) {
      walkEdges(child);
    }
  };
  walkEdges(laidOut);

  reorderSharedPortSlots(routes, built.edgeMeta, positions);

  return { positions, routes, minX, maxX, maxY };
}

/**
 * Pure async computation phase (does NOT mutate `cy` while awaiting ELK).
 * Returns an applier so callers can check cancellation / unmount tokens right
 * before mutating Cytoscape.
 */
export async function computeElkLayout(
  cy: Core,
  context: ElkLayoutContext = {},
): Promise<{ built: ElkGraphBuildResult; extracted: ExtractedElkLayout } | null> {
  const tables = cy.nodes('[type = "table"]');
  if (tables.length === 0) return null;

  let built = buildElkGraph(cy, context, { preferUnbiasedSharedPorts: true });
  if ((built.graph.children?.length ?? 0) === 0) {
    return {
      built,
      extracted: {
        positions: new Map(),
        routes: new Map(),
        minX: 0,
        maxX: -Infinity,
        maxY: -Infinity,
      },
    };
  }

  const elk = await getElkInstance();
  let laidOut = await elk.layout(built.graph);
  let extracted = extractElkLayout(laidOut, built);

  // Pass 2 (only on small/medium graphs that actually have shared-column ports):
  // fan shared-column ports in Pass 1's peer-port vertical order so arrows open
  // cleanly without scissor crossings.
  if (built.needsPortRefinement) {
    const peerPortYHints = new Map<string, PeerPortYHint>();
    for (const [edgeId, meta] of built.edgeMeta) {
      const childPos = extracted.positions.get(meta.childId);
      const parentPos = extracted.positions.get(meta.parentId);
      if (!childPos || !parentPos) continue;
      peerPortYHints.set(edgeId, {
        childPortY: childPos.y + meta.srcPortY,
        parentPortY: parentPos.y + meta.tgtPortY,
      });
    }
    built = buildElkGraph(cy, context, { peerPortYHints });
    laidOut = await elk.layout(built.graph);
    extracted = extractElkLayout(laidOut, built);
  }

  return { built, extracted };
}

/**
 * Apply a pre-computed ELK layout onto `cy` in one batch: positions connected
 * nodes, packs isolated tables into a module-grouped grid aligned beneath the
 * main diagram, and attaches `elkRoute` orthogonal polylines to every routed
 * cross-table edge.
 */
export function applyElkLayout(
  cy: Core,
  built: ElkGraphBuildResult,
  extracted: ExtractedElkLayout,
): void {
  const tables = cy.nodes('[type = "table"]');
  const allEdges = cy.edges();

  cy.batch(() => {
    const isolated = tables.filter((n) => !built.connectedNodeIds.has(n.id()));
    tables.forEach((n) => {
      if (!built.connectedNodeIds.has(n.id())) return;
      const pos = extracted.positions.get(n.id());
      if (pos) n.position(pos);
    });

    placeIsolatedGrid(
      isolated,
      Number.isFinite(extracted.minX) ? extracted.minX : 0,
      extracted.maxY,
      Number.isFinite(extracted.maxX) ? extracted.maxX : undefined,
    );

    allEdges.forEach((e) => {
      e.removeData('dagreWaypoints');
      if (e.source().id() === e.target().id()) {
        e.removeData('elkRoute');
        return;
      }
      const route = extracted.routes.get(e.id());
      if (route) e.data('elkRoute', route);
      else e.removeData('elkRoute');
    });
  });
}

/** Convenience wrapper used by tests and standalone callers. */
export async function arrangeWithElk(cy: Core, context: ElkLayoutContext = {}): Promise<void> {
  const computed = await computeElkLayout(cy, context);
  if (!computed) return;
  applyElkLayout(cy, computed.built, computed.extracted);
}
