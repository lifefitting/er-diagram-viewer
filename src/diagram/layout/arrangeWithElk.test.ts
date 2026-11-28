import { describe, expect, it } from 'vitest';
import cytoscape from 'cytoscape';
import { SAMPLE_ECOMMERCE } from '../../samples';
import { runPipeline } from '../../store/pipeline';
import { effectiveForeignKeys } from '../../store/selectors';
import type { DisplayOptions } from '../../store';
import type { Table } from '../../parser/types';
import { buildElements, nodeId } from '../buildGraph';
import { routeToPoints, segIntersectsRect, type Pt, type Rect } from '../routing/channelRoute';
import { countCrossings, countOverlaps } from '../routing/routeMetrics';
import { updateEdgeEndpoints } from '../routing/updateEdgeEndpoints';
import type { ElkEdgeRoute } from '../routing/elkRoute';
import { arrangeWithElk, buildElkGraph, elkRootLayoutOptions } from './arrangeWithElk';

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

function buildCyFromSql(sql: string) {
  const { schema, inferred, modules } = runPipeline(sql, 'professional');
  const fks = effectiveForeignKeys(schema, inferred, {}, false, {}, [], DISPLAY);
  const { elements } = buildElements(schema, fks, {
    modules,
    collapsed: {},
    tableWidths: {},
    display: DISPLAY,
    decisions: {},
  });
  const tableById = new Map<string, Table>();
  for (const t of schema.tables) tableById.set(nodeId(t.name), t);
  const cy = cytoscape({ headless: true });
  cy.add(elements);
  return { cy, schema, fks, tableById };
}

describe('arrangeWithElk', () => {
  it('places referenced parent tables to the left and docks orthogonal routes at field ports', async () => {
    const { cy, tableById } = buildCyFromSql(`
      CREATE TABLE users (
        id BIGINT PRIMARY KEY,
        email VARCHAR(120)
      );
      CREATE TABLE orders (
        id BIGINT PRIMARY KEY,
        title VARCHAR(80),
        user_id BIGINT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id)
      );
      CREATE TABLE order_items (
        id BIGINT PRIMARY KEY,
        order_id BIGINT NOT NULL,
        FOREIGN KEY (order_id) REFERENCES orders(id)
      );
    `);

    await arrangeWithElk(cy, { collapsed: {}, tableById, display: DISPLAY });
    updateEdgeEndpoints(cy, cy.edges(), {}, tableById, DISPLAY, false, {});

    const usersX = cy.getElementById(nodeId('users')).position().x;
    const ordersX = cy.getElementById(nodeId('orders')).position().x;
    const itemsX = cy.getElementById(nodeId('order_items')).position().x;
    expect(usersX).toBeLessThan(ordersX);
    expect(ordersX).toBeLessThan(itemsX);

    cy.edges().forEach((e) => {
      const elkRoute = e.data('elkRoute') as ElkEdgeRoute | undefined;
      expect(elkRoute).toBeDefined();
      const pts = routeToPoints(e.data('routePoints') as string);
      expect(pts.length).toBeGreaterThanOrEqual(2);
      // Every segment must be strictly orthogonal (horizontal or vertical).
      for (let i = 0; i + 1 < pts.length; i++) {
        const dx = Math.abs(pts[i + 1].x - pts[i].x);
        const dy = Math.abs(pts[i + 1].y - pts[i].y);
        expect(Math.min(dx, dy)).toBeLessThan(0.6);
      }
      // Endpoint offsets must match route start and end.
      const src = e.source().position();
      const tgt = e.target().position();
      const sm = /^(-?[\d.]+)px\s+(-?[\d.]+)px$/.exec(e.data('srcEndpoint') as string)!;
      const tm = /^(-?[\d.]+)px\s+(-?[\d.]+)px$/.exec(e.data('tgtEndpoint') as string)!;
      expect(src.x + parseFloat(sm[1])).toBeCloseTo(pts[0].x, 0);
      expect(src.y + parseFloat(sm[2])).toBeCloseTo(pts[0].y, 0);
      expect(tgt.x + parseFloat(tm[1])).toBeCloseTo(pts[pts.length - 1].x, 0);
      expect(tgt.y + parseFloat(tm[2])).toBeCloseTo(pts[pts.length - 1].y, 0);
    });
    cy.destroy();
  });

  it('keeps distinct parallel FKs on different columns as separate ELK ports and routes', async () => {
    const { cy, tableById } = buildCyFromSql(`
      CREATE TABLE users (id BIGINT PRIMARY KEY, name VARCHAR(64));
      CREATE TABLE docs (
        id BIGINT PRIMARY KEY,
        created_by BIGINT REFERENCES users(id),
        updated_by BIGINT REFERENCES users(id)
      );
    `);

    const built = buildElkGraph(cy, { collapsed: {}, tableById, display: DISPLAY });
    expect(built.graph.edges).toHaveLength(2);
    const docsNode = built.graph.children?.find((n) => n.id === nodeId('docs'));
    expect(docsNode?.ports).toHaveLength(2);

    await arrangeWithElk(cy, { collapsed: {}, tableById, display: DISPLAY });
    updateEdgeEndpoints(cy, cy.edges(), {}, tableById, DISPLAY, false, {});
    const routes = cy.edges().map((e) => routeToPoints(e.data('routePoints') as string));
    expect(routes).toHaveLength(2);
    expect(routes[0][0].y).not.toBeCloseTo(routes[1][0].y, 0);
    expect(countOverlaps(routes)).toBe(0);
    cy.destroy();
  });

  it('packs isolated tables into a compact grid without huge vertical gaps', async () => {
    const cy = cytoscape({ headless: true });
    const node = (id: string) => ({
      group: 'nodes' as const,
      data: { id, type: 'table', rawName: id, boxWidth: 240, boxHeight: 460 },
    });
    const els: cytoscape.ElementDefinition[] = [
      node('a'),
      node('b'),
      { group: 'edges', data: { id: 'e0', source: 'a', target: 'b' } },
    ];
    for (let i = 0; i < 28; i++) els.push(node(`iso_${i}`));
    cy.add(els);

    await arrangeWithElk(cy);

    const ys = cy.nodes('[type = "table"]').map((n) => n.position().y);
    ys.sort((p, q) => p - q);
    expect(ys[ys.length - 1] - ys[0]).toBeLessThan(8000);
    let maxGap = 0;
    for (let i = 1; i < ys.length; i++) maxGap = Math.max(maxGap, ys[i] - ys[i - 1]);
    expect(maxGap).toBeLessThan(2000);
    cy.destroy();
  });

  it('handles cycles, self-loops, and weighted hub topology cleanly with finite coords', async () => {
    const { cy, tableById } = buildCyFromSql(`
      CREATE TABLE a (
        id INT PRIMARY KEY,
        b_id INT,
        parent_id INT REFERENCES a(id)
      );
      CREATE TABLE b (
        id INT PRIMARY KEY,
        a_id INT REFERENCES a(id)
      );
      ALTER TABLE a ADD CONSTRAINT fk_a_b FOREIGN KEY (b_id) REFERENCES b(id);
    `);

    await arrangeWithElk(cy, { collapsed: {}, tableById, display: DISPLAY });
    updateEdgeEndpoints(cy, cy.edges(), {}, tableById, DISPLAY, false, {});

    cy.nodes().forEach((n) => {
      expect(Number.isFinite(n.position().x)).toBe(true);
      expect(Number.isFinite(n.position().y)).toBe(true);
    });
    const selfLoop = cy.edges().filter((e) => e.source().id() === e.target().id());
    expect(selfLoop).toHaveLength(1);
    expect(selfLoop[0].data('elkRoute')).toBeUndefined();
    expect(routeToPoints(selfLoop[0].data('routePoints') as string)).toHaveLength(4);
    cy.destroy();
  });

  it('lays out SAMPLE_ECOMMERCE with zero card overlaps and no route slicing through cards', async () => {
    const { cy, tableById } = buildCyFromSql(SAMPLE_ECOMMERCE);
    await arrangeWithElk(cy, { collapsed: {}, tableById, display: DISPLAY });
    updateEdgeEndpoints(cy, cy.edges(), {}, tableById, DISPLAY, false, {});

    const rects = new Map<string, Rect>();
    cy.nodes('[type = "table"]').forEach((n) => {
      const p = n.position();
      const w = n.data('boxWidth') as number;
      const h = n.data('boxHeight') as number;
      rects.set(n.id(), {
        x1: p.x - w / 2 + 1,
        y1: p.y - h / 2 + 1,
        x2: p.x + w / 2 - 1,
        y2: p.y + h / 2 - 1,
      });
    });

    // No two cards may overlap.
    const rectEntries = [...rects.entries()];
    for (let i = 0; i < rectEntries.length; i++) {
      for (let j = i + 1; j < rectEntries.length; j++) {
        const a = rectEntries[i][1];
        const b = rectEntries[j][1];
        const overlaps = a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
        expect(overlaps, `${rectEntries[i][0]} overlaps ${rectEntries[j][0]}`).toBe(false);
      }
    }

    // No cross-table edge may cut through any non-endpoint card interior.
    const routes: Pt[][] = [];
    cy.edges().forEach((e) => {
      const pts = routeToPoints(e.data('routePoints') as string);
      routes.push(pts);
      if (e.source().id() === e.target().id()) return;
      for (const [id, r] of rects) {
        if (id === e.source().id() || id === e.target().id()) continue;
        for (let k = 0; k + 1 < pts.length; k++) {
          expect(segIntersectsRect(pts[k], pts[k + 1], r), `edge ${e.id()} crosses ${id}`).toBe(
            false,
          );
        }
      }
    });
    expect(countOverlaps(routes)).toBe(0);
    expect(countCrossings(routes)).toBe(0);

    // Multi-table business modules stay disjoint (zero module bounding-box overlaps).
    const modBounds = new Map<
      string,
      { x1: number; y1: number; x2: number; y2: number; n: number }
    >();
    cy.nodes('[type = "table"]').forEach((n) => {
      const mod = String(n.data('moduleKey') ?? '');
      if (!mod) return;
      const p = n.position();
      const w = n.data('boxWidth') as number;
      const h = n.data('boxHeight') as number;
      const b = modBounds.get(mod) ?? {
        x1: Infinity,
        y1: Infinity,
        x2: -Infinity,
        y2: -Infinity,
        n: 0,
      };
      b.x1 = Math.min(b.x1, p.x - w / 2);
      b.y1 = Math.min(b.y1, p.y - h / 2);
      b.x2 = Math.max(b.x2, p.x + w / 2);
      b.y2 = Math.max(b.y2, p.y + h / 2);
      b.n += 1;
      modBounds.set(mod, b);
    });
    const multiMods = [...modBounds.entries()].filter(([, b]) => b.n >= 2);
    expect(multiMods.length).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < multiMods.length; i++) {
      for (let j = i + 1; j < multiMods.length; j++) {
        const a = multiMods[i][1];
        const b = multiMods[j][1];
        const overlaps = a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
        expect(overlaps, `module ${multiMods[i][0]} overlaps ${multiMods[j][0]}`).toBe(false);
      }
    }
    cy.destroy();
  });

  it('groups multi-table modules in compound containers and isolates cross-module hubs at top level', async () => {
    // 1 shared hub (`zone`) referenced by 6 tables across 3 modules (`alpha`, `beta`, `gamma`),
    // plus intra-module FKs inside each business module.
    const { cy, tableById } = buildCyFromSql(`
      CREATE TABLE zone (id BIGINT PRIMARY KEY, code VARCHAR(32));
      CREATE TABLE zone_meta (id BIGINT PRIMARY KEY, zone_id BIGINT REFERENCES zone(id));
      CREATE TABLE alpha_one (id BIGINT PRIMARY KEY, zone_id BIGINT REFERENCES zone(id));
      CREATE TABLE alpha_two (id BIGINT PRIMARY KEY, zone_id BIGINT REFERENCES zone(id), one_id BIGINT REFERENCES alpha_one(id));
      CREATE TABLE beta_one (id BIGINT PRIMARY KEY, zone_id BIGINT REFERENCES zone(id));
      CREATE TABLE beta_two (id BIGINT PRIMARY KEY, zone_id BIGINT REFERENCES zone(id), one_id BIGINT REFERENCES beta_one(id));
      CREATE TABLE gamma_one (id BIGINT PRIMARY KEY, zone_id BIGINT REFERENCES zone(id));
      CREATE TABLE gamma_two (id BIGINT PRIMARY KEY, zone_id BIGINT REFERENCES zone(id), one_id BIGINT REFERENCES gamma_one(id));
    `);

    const built = buildElkGraph(cy, { collapsed: {}, tableById, display: DISPLAY });
    expect(built.hubNodeIds.has(nodeId('zone'))).toBe(true);
    expect(built.graph.layoutOptions?.['elk.hierarchyHandling']).toBe('INCLUDE_CHILDREN');

    // Hub `zone` must sit directly under root, never trapped inside a `mod::*` container.
    const rootChildIds = (built.graph.children ?? []).map((c) => c.id);
    expect(rootChildIds).toContain(nodeId('zone'));
    expect(rootChildIds).toContain('mod::alpha');
    expect(rootChildIds).toContain('mod::beta');
    expect(rootChildIds).toContain('mod::gamma');

    // Cross-module edges touching the hub are de-weighted to shortness=1.
    const hubCrossEdges = (built.graph.edges ?? []).filter((e) => {
      const meta = built.edgeMeta.get(e.id);
      return meta?.parentId === nodeId('zone') && meta.childId !== nodeId('zone_meta');
    });
    expect(hubCrossEdges.length).toBeGreaterThanOrEqual(6);
    for (const edge of hubCrossEdges) {
      expect(edge.layoutOptions?.['elk.layered.priority.shortness']).toBe('1');
    }

    await arrangeWithElk(cy, { collapsed: {}, tableById, display: DISPLAY });
    updateEdgeEndpoints(cy, cy.edges(), {}, tableById, DISPLAY, false, {});

    // Global coordinates must yield valid elkRoutes, 0 card overlaps, 0 card cuts, and 0 module box overlaps.
    const rects = new Map<string, Rect>();
    cy.nodes('[type = "table"]').forEach((n) => {
      const p = n.position();
      const w = n.data('boxWidth') as number;
      const h = n.data('boxHeight') as number;
      expect(Number.isFinite(p.x)).toBe(true);
      expect(Number.isFinite(p.y)).toBe(true);
      rects.set(n.id(), {
        x1: p.x - w / 2 + 1,
        y1: p.y - h / 2 + 1,
        x2: p.x + w / 2 - 1,
        y2: p.y + h / 2 - 1,
      });
    });

    const entries = [...rects.entries()];
    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        const a = entries[i][1];
        const b = entries[j][1];
        expect(a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1).toBe(false);
      }
    }

    cy.edges().forEach((e) => {
      const elkRoute = e.data('elkRoute') as ElkEdgeRoute | undefined;
      expect(elkRoute).toBeDefined();
      const pts = routeToPoints(e.data('routePoints') as string);
      expect(pts.length).toBeGreaterThanOrEqual(2);
      // Every edge honors ELK's computed global route (not dropped by invalidation).
      expect(pts[0].x).toBeCloseTo(elkRoute!.points[0].x, 0);
      expect(pts[0].y).toBeCloseTo(elkRoute!.points[0].y, 0);
      for (const [id, r] of rects) {
        if (id === e.source().id() || id === e.target().id()) continue;
        for (let k = 0; k + 1 < pts.length; k++) {
          expect(segIntersectsRect(pts[k], pts[k + 1], r)).toBe(false);
        }
      }
    });

    // Non-hub business module containers (`alpha`, `beta`, `gamma`) stay disjoint.
    const modBox = (mod: string) => {
      let x1 = Infinity;
      let y1 = Infinity;
      let x2 = -Infinity;
      let y2 = -Infinity;
      cy.nodes('[type = "table"]').forEach((n) => {
        if (n.data('moduleKey') !== mod || built.hubNodeIds.has(n.id())) return;
        const p = n.position();
        const w = n.data('boxWidth') as number;
        const h = n.data('boxHeight') as number;
        x1 = Math.min(x1, p.x - w / 2);
        y1 = Math.min(y1, p.y - h / 2);
        x2 = Math.max(x2, p.x + w / 2);
        y2 = Math.max(y2, p.y + h / 2);
      });
      return { x1, y1, x2, y2 };
    };
    const boxes = ['alpha', 'beta', 'gamma'].map(modBox);
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i];
        const b = boxes[j];
        expect(a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1).toBe(false);
      }
    }
    cy.destroy();
  });

  it('routes direct bidirectional 2-cycles across facing inner sides without outer wraparound', async () => {
    const { cy, tableById } = buildCyFromSql(`
      CREATE TABLE alpha (id INT PRIMARY KEY, beta_id INT);
      CREATE TABLE beta (id INT PRIMARY KEY, alpha_id INT REFERENCES alpha(id));
      ALTER TABLE alpha ADD CONSTRAINT fk_alpha_beta FOREIGN KEY (beta_id) REFERENCES beta(id);
    `);

    await arrangeWithElk(cy, { collapsed: {}, tableById, display: DISPLAY });
    updateEdgeEndpoints(cy, cy.edges(), {}, tableById, DISPLAY, false, {});

    const alphaNode = cy.getElementById(nodeId('alpha'));
    const betaNode = cy.getElementById(nodeId('beta'));
    const minCardX = Math.min(
      alphaNode.position().x - (alphaNode.data('boxWidth') as number) / 2,
      betaNode.position().x - (betaNode.data('boxWidth') as number) / 2,
    );
    const maxCardX = Math.max(
      alphaNode.position().x + (alphaNode.data('boxWidth') as number) / 2,
      betaNode.position().x + (betaNode.data('boxWidth') as number) / 2,
    );

    const routes: Pt[][] = [];
    cy.edges().forEach((e) => {
      const pts = routeToPoints(e.data('routePoints') as string);
      routes.push(pts);
      // Both edges stay strictly inside the facing horizontal span (no outer loop).
      for (const p of pts) {
        expect(p.x).toBeGreaterThanOrEqual(minCardX - 1);
        expect(p.x).toBeLessThanOrEqual(maxCardX + 1);
      }
      // Strictly orthogonal.
      for (let k = 0; k + 1 < pts.length; k++) {
        const dx = Math.abs(pts[k + 1].x - pts[k].x);
        const dy = Math.abs(pts[k + 1].y - pts[k].y);
        expect(Math.min(dx, dy)).toBeLessThan(0.6);
      }
    });
    expect(countOverlaps(routes)).toBe(0);
    cy.destroy();
  });

  it('adapts thoroughness and node placement for large/dense graphs', () => {
    const small = elkRootLayoutOptions(14, 20);
    const medium = elkRootLayoutOptions(80, 79);
    const dense = elkRootLayoutOptions(80, 237);
    const large = elkRootLayoutOptions(160, 159);
    const hierarchical = elkRootLayoutOptions(50, 60, true);
    expect(small['elk.layered.thoroughness']).toBe('7');
    expect(medium['elk.layered.thoroughness']).toBe('4');
    expect(dense['elk.layered.thoroughness']).toBe('2');
    expect(dense['elk.layered.nodePlacement.strategy']).toBe('BRANDES_KOEPF');
    expect(large['elk.layered.thoroughness']).toBe('2');
    expect(hierarchical['elk.hierarchyHandling']).toBe('INCLUDE_CHILDREN');
    expect(hierarchical['elk.layered.thoroughness']).toBe('10');
  });
});
