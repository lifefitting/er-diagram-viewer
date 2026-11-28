export interface HubNodeInput {
  id: string;
  moduleKey?: string;
}

export interface HubEdgeInput {
  /** Referencing (FK child) table node ID. */
  source: string;
  /** Referenced (FK parent) table node ID. */
  target: string;
}

export interface HubDetectionOptions {
  /** Minimum distinct cross-table referencing tables (in-degree). Default: 6. */
  minInDegree?: number;
  /** Minimum distinct non-empty source table modules referencing the table. Default: 3. */
  minSourceModules?: number;
}

export const DEFAULT_HUB_MIN_IN_DEGREE = 6;
export const DEFAULT_HUB_MIN_SOURCE_MODULES = 3;

/**
 * Identify cross-module hub (shared reference / infrastructure) tables.
 *
 * A table is flagged as a hub when at least `minInDegree` distinct other tables
 * spanning at least `minSourceModules` distinct non-empty modules reference it
 * via cross-table edges. Parallel FKs from the same source table count once
 * toward `inDegree`, and self-loops are ignored.
 *
 * Single-module stars (e.g. 1-module hubs like `oauth_clients` or synthetic
 * single-module star topologies) are intentionally excluded so callers can
 * isolate cross-module hubs without breaking cohesive single-module layouts.
 */
export function detectHubTables(
  nodes: readonly HubNodeInput[],
  edges: readonly HubEdgeInput[],
  options: HubDetectionOptions = {},
): Set<string> {
  const minInDegree = options.minInDegree ?? DEFAULT_HUB_MIN_IN_DEGREE;
  const minSourceModules = options.minSourceModules ?? DEFAULT_HUB_MIN_SOURCE_MODULES;
  const hubs = new Set<string>();
  if (nodes.length === 0 || edges.length === 0) return hubs;

  const moduleById = new Map<string, string>();
  for (const node of nodes) {
    moduleById.set(node.id, (node.moduleKey ?? '').trim());
  }

  const incomingSources = new Map<string, Set<string>>();
  const incomingModules = new Map<string, Set<string>>();

  for (const edge of edges) {
    if (edge.source === edge.target) continue;
    const srcModule = moduleById.get(edge.source);
    if (srcModule === undefined || !moduleById.has(edge.target)) continue;

    let sources = incomingSources.get(edge.target);
    if (!sources) {
      sources = new Set<string>();
      incomingSources.set(edge.target, sources);
    }
    sources.add(edge.source);

    if (srcModule.length > 0) {
      let mods = incomingModules.get(edge.target);
      if (!mods) {
        mods = new Set<string>();
        incomingModules.set(edge.target, mods);
      }
      mods.add(srcModule);
    }
  }

  const candidateIds = [...incomingSources.keys()].sort((a, b) => a.localeCompare(b));
  for (const id of candidateIds) {
    const inDegree = incomingSources.get(id)?.size ?? 0;
    const distinctSourceModules = incomingModules.get(id)?.size ?? 0;
    if (inDegree >= minInDegree && distinctSourceModules >= minSourceModules) {
      hubs.add(id);
    }
  }

  return hubs;
}
