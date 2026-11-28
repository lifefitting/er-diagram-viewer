import { describe, expect, it } from 'vitest';
import cytoscape from 'cytoscape';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runPipeline } from '../../store/pipeline';
import { effectiveForeignKeys } from '../../store/selectors';
import { parseWorkspaceArchive } from '../../exports/archive';
import { buildElements } from '../buildGraph';
import type { DisplayOptions } from '../../store';
import { placeIsolatedGrid } from './placeIsolatedGrid';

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

function tableNode(
  id: string,
  opts: { rawName?: string; moduleKey?: string; boxWidth?: number; boxHeight?: number } = {},
) {
  return {
    group: 'nodes' as const,
    data: {
      id,
      type: 'table',
      rawName: opts.rawName ?? id,
      moduleKey: opts.moduleKey ?? '',
      boxWidth: opts.boxWidth ?? 240,
      boxHeight: opts.boxHeight ?? 120,
    },
  };
}

function assertNoCardOverlaps(cy: cytoscape.Core) {
  const rects = cy.nodes().map((n) => {
    const p = n.position();
    const w = (n.data('boxWidth') as number) ?? 240;
    const h = (n.data('boxHeight') as number) ?? 80;
    return {
      id: n.id(),
      x1: p.x - w / 2,
      y1: p.y - h / 2,
      x2: p.x + w / 2,
      y2: p.y + h / 2,
    };
  });
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i];
      const b = rects[j];
      const overlaps = a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
      expect(overlaps, `${a.id} overlaps ${b.id}`).toBe(false);
    }
  }
}

describe('placeIsolatedGrid', () => {
  it('handles empty collections and non-finite bounds safely', () => {
    const emptyCy = cytoscape({ headless: true });
    expect(() => placeIsolatedGrid(emptyCy.nodes(), 0, 0)).not.toThrow();
    emptyCy.destroy();

    const cy = cytoscape({ headless: true });
    cy.add([tableNode('a'), tableNode('b')]);
    placeIsolatedGrid(cy.nodes(), NaN, -Infinity, NaN);
    cy.nodes().forEach((n) => {
      expect(Number.isFinite(n.position().x)).toBe(true);
      expect(Number.isFinite(n.position().y)).toBe(true);
      expect(n.position().x).toBeGreaterThanOrEqual(0);
      expect(n.position().y).toBeGreaterThanOrEqual(120);
    });
    assertNoCardOverlaps(cy);
    cy.destroy();
  });

  it('groups and sorts isolated tables by moduleKey then table name', () => {
    const cy = cytoscape({ headless: true });
    // Intentionally scrambled module and name order.
    cy.add([
      tableNode('t_srv_b', { rawName: 'ServiceBeta', moduleKey: 'service' }),
      tableNode('t_app_b', { rawName: 'AppBeta', moduleKey: 'app' }),
      tableNode('t_nomod', { rawName: 'ZStandalone', moduleKey: '' }),
      tableNode('t_srv_a', { rawName: 'ServiceAlpha', moduleKey: 'service' }),
      tableNode('t_app_a', { rawName: 'AppAlpha', moduleKey: 'app' }),
      tableNode('t_isp_a', { rawName: 'IspAlpha', moduleKey: 'isp' }),
    ]);

    // Wide mainMaxX puts all 6 cards on a single row so left-to-right X reflects exact order.
    placeIsolatedGrid(cy.nodes(), 0, 500, 4000);

    const orderedIds = cy
      .nodes()
      .map((n) => n)
      .sort((a, b) => a.position().y - b.position().y || a.position().x - b.position().x)
      .map((n) => n.id());

    expect(orderedIds).toEqual(['t_app_a', 't_app_b', 't_isp_a', 't_srv_a', 't_srv_b', 't_nomod']);
    assertNoCardOverlaps(cy);
    cy.destroy();
  });

  it('aligns row width to mainMaxX when wider than default square grid (3-arg vs 4-arg)', () => {
    const makeCy = () => {
      const cy = cytoscape({ headless: true });
      const nodes = Array.from({ length: 12 }, (_, i) =>
        tableNode(`iso_${String(i).padStart(2, '0')}`, {
          moduleKey: i < 6 ? 'alpha' : 'beta',
          boxWidth: 240,
          boxHeight: 140,
        }),
      );
      cy.add(nodes);
      return cy;
    };

    // Legacy 3-argument call: ceil(sqrt(12)) = 4 columns -> 3 rows.
    const cyLegacy = makeCy();
    placeIsolatedGrid(cyLegacy.nodes(), 100, 600);
    const legacyRowYs = new Set(cyLegacy.nodes().map((n) => Math.round(n.position().y)));
    expect(legacyRowYs.size).toBe(3);
    assertNoCardOverlaps(cyLegacy);

    // 4-argument call with mainMaxX = 2100 (mainWidth = 2000): fits 6 cards/row -> 2 rows,
    // staying aligned within [100, 2100].
    const cyAligned = makeCy();
    placeIsolatedGrid(cyAligned.nodes(), 100, 600, 2100);
    const alignedRowYs = new Set(cyAligned.nodes().map((n) => Math.round(n.position().y)));
    expect(alignedRowYs.size).toBe(2);
    cyAligned.nodes().forEach((n) => {
      const p = n.position();
      const w = n.data('boxWidth') as number;
      const h = n.data('boxHeight') as number;
      expect(p.x - w / 2).toBeGreaterThanOrEqual(100);
      expect(p.x + w / 2).toBeLessThanOrEqual(2100.5);
      expect(p.y - h / 2).toBeGreaterThanOrEqual(600 + 120);
    });
    assertNoCardOverlaps(cyAligned);

    cyLegacy.destroy();
    cyAligned.destroy();
  });

  it('keeps a compact grid floor when mainMaxX is narrower than many isolated cards', () => {
    const cy = cytoscape({ headless: true });
    for (let i = 0; i < 28; i++) {
      cy.add(tableNode(`iso_${i}`, { boxWidth: 240, boxHeight: 460 }));
    }

    // Tiny connected pair width (mainMaxX = 576) must not collapse 28 cards into 1-2 columns.
    placeIsolatedGrid(cy.nodes(), 0, 460, 576);
    const rowYs = new Set(cy.nodes().map((n) => Math.round(n.position().y)));
    expect(rowYs.size).toBe(5); // ceil(sqrt(28)) = 6 cols -> 5 rows
    assertNoCardOverlaps(cy);
    cy.destroy();
  });

  it('packs the 37 real isolated tables from demo_app cleanly by module with zero overlaps', () => {
    const appPath = resolve(process.cwd(), 'demo/app-diagram-workspace-20260728-2219.erreview');
    let appText: string;
    try {
      appText = readFileSync(appPath, 'utf8');
    } catch {
      return;
    }

    const parsed = parseWorkspaceArchive(appText);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const { schema, inferred, modules } = runPipeline(parsed.state.rawSql, 'professional');
    const fks = effectiveForeignKeys(schema, inferred, {}, false, {}, [], DISPLAY);
    const { elements } = buildElements(schema, fks, {
      modules,
      collapsed: {},
      tableWidths: {},
      display: DISPLAY,
      decisions: {},
    });

    const cy = cytoscape({ headless: true });
    cy.add(elements);
    const connected = new Set<string>();
    cy.edges().forEach((e) => {
      if (e.source().id() === e.target().id()) return;
      connected.add(e.source().id());
      connected.add(e.target().id());
    });
    const isolated = cy.nodes('[type = "table"]').filter((n) => !connected.has(n.id()));
    expect(isolated.length).toBe(37);

    placeIsolatedGrid(isolated, 0, 3000, 4500);

    // Every isolated card stays within [0, 4500] horizontally and below y = 3120.
    let maxRight = -Infinity;
    const topY = (n: cytoscape.NodeSingular) =>
      n.position().y - ((n.data('boxHeight') as number) ?? 80) / 2;
    const ordered = isolated
      .nodes()
      .map((n) => n)
      .sort((a, b) => topY(a) - topY(b) || a.position().x - b.position().x);
    for (const n of ordered) {
      const p = n.position();
      const w = n.data('boxWidth') as number;
      const h = n.data('boxHeight') as number;
      expect(p.x - w / 2).toBeGreaterThanOrEqual(0);
      expect(p.x + w / 2).toBeLessThanOrEqual(4500.5);
      expect(p.y - h / 2).toBeGreaterThanOrEqual(3120);
      maxRight = Math.max(maxRight, p.x + w / 2);
    }
    expect(maxRight).toBeGreaterThan(3500);

    // Same-module isolated cards form contiguous runs in reading order (moduleKey never reappears after leaving it).
    const seenModules = new Set<string>();
    let prevMod: string | null = null;
    for (const n of ordered) {
      const mod = String(n.data('moduleKey') ?? '');
      if (mod !== prevMod) {
        expect(seenModules.has(mod), `module ${mod} was scattered`).toBe(false);
        seenModules.add(mod);
        prevMod = mod;
      }
    }

    // Zero overlaps among isolated cards.
    const isoCy = cytoscape({ headless: true });
    isolated.forEach((n) => {
      isoCy.add({
        group: 'nodes',
        data: { id: n.id(), boxWidth: n.data('boxWidth'), boxHeight: n.data('boxHeight') },
        position: n.position(),
      });
    });
    assertNoCardOverlaps(isoCy);
    isoCy.destroy();
    cy.destroy();
  });
});
