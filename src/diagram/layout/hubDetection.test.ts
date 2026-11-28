import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SAMPLE_BLOG, SAMPLE_ECOMMERCE } from '../../samples';
import { runPipeline } from '../../store/pipeline';
import { effectiveForeignKeys } from '../../store/selectors';
import { parseWorkspaceArchive } from '../../exports/archive';
import { buildElements, nodeId } from '../buildGraph';
import type { DisplayOptions } from '../../store';
import {
  DEFAULT_HUB_MIN_IN_DEGREE,
  DEFAULT_HUB_MIN_SOURCE_MODULES,
  detectHubTables,
  type HubEdgeInput,
  type HubNodeInput,
} from './hubDetection';

const DISPLAY: DisplayOptions = {
  onlyPk: false,
  showType: true,
  showComment: true,
  showIndex: true,
  showLowConfidence: false,
  showGrid: true,
  showLogicalLinks: true,
  showManualLinks: true,
};

function graphFromSql(sql: string): { nodes: HubNodeInput[]; edges: HubEdgeInput[] } {
  const { schema, inferred, modules } = runPipeline(sql, 'professional');
  const fks = effectiveForeignKeys(schema, inferred, {}, false, {}, [], DISPLAY);
  const { elements } = buildElements(schema, fks, {
    modules,
    collapsed: {},
    tableWidths: {},
    display: DISPLAY,
    decisions: {},
  });
  const nodes: HubNodeInput[] = [];
  const edges: HubEdgeInput[] = [];
  for (const el of elements) {
    if (el.group === 'nodes') {
      nodes.push({
        id: String(el.data.id),
        moduleKey: String(el.data.moduleKey ?? ''),
      });
    } else if (el.group === 'edges') {
      edges.push({
        source: String(el.data.source),
        target: String(el.data.target),
      });
    }
  }
  return { nodes, edges };
}

describe('detectHubTables', () => {
  it('flags cross-module hubs meeting both in-degree and distinct source module thresholds', () => {
    const nodes: HubNodeInput[] = [
      { id: 'hub', moduleKey: 'core' },
      { id: 'a1', moduleKey: 'mod_a' },
      { id: 'a2', moduleKey: 'mod_a' },
      { id: 'b1', moduleKey: 'mod_b' },
      { id: 'b2', moduleKey: 'mod_b' },
      { id: 'c1', moduleKey: 'mod_c' },
      { id: 'c2', moduleKey: 'mod_c' },
    ];
    const edges: HubEdgeInput[] = ['a1', 'a2', 'b1', 'b2', 'c1', 'c2'].map((source) => ({
      source,
      target: 'hub',
    }));

    expect(DEFAULT_HUB_MIN_IN_DEGREE).toBe(6);
    expect(DEFAULT_HUB_MIN_SOURCE_MODULES).toBe(3);
    expect([...detectHubTables(nodes, edges)]).toEqual(['hub']);
  });

  it('excludes single-module giant stars so single-module hierarchies stay intact', () => {
    const nodes: HubNodeInput[] = [{ id: 'center', moduleKey: 'perf' }];
    const edges: HubEdgeInput[] = [];
    for (let i = 1; i <= 99; i++) {
      const id = `child_${i}`;
      nodes.push({ id, moduleKey: 'perf' });
      edges.push({ source: id, target: 'center' });
    }

    expect(detectHubTables(nodes, edges).size).toBe(0);
  });

  it('ignores self-loops, dangling edges, un-moduled nodes, and parallel FK inflation', () => {
    const nodes: HubNodeInput[] = [
      { id: 'target', moduleKey: 'core' },
      { id: 'a1', moduleKey: 'mod_a' },
      { id: 'b1', moduleKey: 'mod_b' },
      { id: 'c1', moduleKey: 'mod_c' },
      { id: 'no_mod_1' },
      { id: 'no_mod_2', moduleKey: '   ' },
      { id: 'no_mod_3', moduleKey: '' },
    ];
    const edges: HubEdgeInput[] = [
      // Parallel FKs from the same 3 tables (e.g. created_by / updated_by) -> only 3 distinct sources.
      { source: 'a1', target: 'target' },
      { source: 'a1', target: 'target' },
      { source: 'b1', target: 'target' },
      { source: 'b1', target: 'target' },
      { source: 'c1', target: 'target' },
      { source: 'c1', target: 'target' },
      // Self-loop and dangling edges must be ignored.
      { source: 'target', target: 'target' },
      { source: 'ghost', target: 'target' },
      { source: 'a1', target: 'ghost' },
    ];
    expect(detectHubTables(nodes, edges).size).toBe(0);

    // Un-moduled tables alone never satisfy distinctSourceModules >= 3.
    const unmodEdges: HubEdgeInput[] = ['no_mod_1', 'no_mod_2', 'no_mod_3'].map((source) => ({
      source,
      target: 'target',
    }));
    expect(detectHubTables(nodes, unmodEdges, { minInDegree: 3, minSourceModules: 1 }).size).toBe(
      0,
    );
  });

  it('supports custom thresholds and returns deterministic sorted node IDs', () => {
    const nodes: HubNodeInput[] = [
      { id: 'z_hub', moduleKey: 'core' },
      { id: 'a_hub', moduleKey: 'core' },
      { id: 's1', moduleKey: 'm1' },
      { id: 's2', moduleKey: 'm2' },
      { id: 's3', moduleKey: 'm3' },
    ];
    const edges: HubEdgeInput[] = [
      { source: 's1', target: 'z_hub' },
      { source: 's2', target: 'z_hub' },
      { source: 's3', target: 'z_hub' },
      { source: 's1', target: 'a_hub' },
      { source: 's2', target: 'a_hub' },
      { source: 's3', target: 'a_hub' },
    ];

    expect([...detectHubTables(nodes, edges, { minInDegree: 3, minSourceModules: 3 })]).toEqual([
      'a_hub',
      'z_hub',
    ]);
  });

  it('does not flag tables in small sample schemas (SAMPLE_ECOMMERCE, SAMPLE_BLOG)', () => {
    const ecom = graphFromSql(SAMPLE_ECOMMERCE);
    const blog = graphFromSql(SAMPLE_BLOG);
    expect(detectHubTables(ecom.nodes, ecom.edges).size).toBe(0);
    expect(detectHubTables(blog.nodes, blog.edges).size).toBe(0);
  });

  it('detects Zone, Service, Icon in demo_app and excludes 1-module hubs in demo_api', () => {
    const apiPath = resolve(process.cwd(), 'demo/api-diagram-workspace-20260728-2252.erreview');
    const appPath = resolve(process.cwd(), 'demo/app-diagram-workspace-20260728-2219.erreview');
    let apiText: string;
    let appText: string;
    try {
      apiText = readFileSync(apiPath, 'utf8');
      appText = readFileSync(appPath, 'utf8');
    } catch {
      // demo/ is gitignored in CI checkouts; skip file-backed assertions when absent.
      return;
    }

    const apiParsed = parseWorkspaceArchive(apiText);
    const appParsed = parseWorkspaceArchive(appText);
    expect(apiParsed.ok).toBe(true);
    expect(appParsed.ok).toBe(true);
    if (!apiParsed.ok || !appParsed.ok) return;

    const apiGraph = graphFromSql(apiParsed.state.rawSql);
    expect(detectHubTables(apiGraph.nodes, apiGraph.edges).size).toBe(0);

    const appGraph = graphFromSql(appParsed.state.rawSql);
    const appHubs = detectHubTables(appGraph.nodes, appGraph.edges);
    expect([...appHubs]).toEqual(
      [nodeId('Zone'), nodeId('Service'), nodeId('Icon')].sort((a, b) => a.localeCompare(b)),
    );
  });
});
