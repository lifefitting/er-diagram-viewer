import { describe, expect, it, vi } from 'vitest';
import cytoscape from 'cytoscape';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SAMPLE_ECOMMERCE } from '../../samples';
import { runPipeline } from '../../store/pipeline';
import { effectiveForeignKeys } from '../../store/selectors';
import { buildDiagramSvg } from '../../exports/toSvg';
import { parseWorkspaceArchive } from '../../exports/archive';
import { mergeWorkspaceArchives } from '../../exports/mergeArchives';
import type { DisplayOptions } from '../../store';
import type { Table } from '../../parser/types';
import { buildElements, buildFkSourceColumns, nodeId } from '../buildGraph';
import { updateEdgeEndpoints } from '../routing/updateEdgeEndpoints';
import { runLayout } from './runLayout';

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

function setupCy(sql: string) {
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
  return { cy, schema, modules, fks, tableById };
}

describe('runLayout', () => {
  it('commits ELK layout, emits layoutstop, and produces valid SVG output', async () => {
    const { cy, schema, modules, fks, tableById } = setupCy(SAMPLE_ECOMMERCE);
    const onStop = vi.fn(() => {
      updateEdgeEndpoints(cy, cy.edges(), {}, tableById, DISPLAY, false, {});
    });
    cy.on('layoutstop', onStop);

    const applied = await runLayout(cy, { collapsed: {}, tableById, display: DISPLAY });
    expect(applied).toBe(true);
    expect(onStop).toHaveBeenCalledTimes(1);

    const svg = buildDiagramSvg(cy, {
      schema,
      modules,
      display: DISPLAY,
      fkSourceColumns: buildFkSourceColumns(fks),
      theme: 'light',
    });
    expect(svg).toContain('<svg');
    expect(svg).not.toMatch(/\b(?:NaN|undefined)\b/);
    cy.destroy();
  });

  it('aborts cleanly without mutating cy when superseded by a newer run (isStale)', async () => {
    const { cy, tableById } = setupCy(SAMPLE_ECOMMERCE);
    cy.nodes().forEach((n) => {
      n.position({ x: 111, y: 222 });
    });
    const onBeforeCommit = vi.fn();
    const onStop = vi.fn();
    cy.on('layoutstop', onStop);

    let stale = false;
    const promise = runLayout(cy, {
      collapsed: {},
      tableById,
      display: DISPLAY,
      isStale: () => stale,
      onBeforeCommit,
    });
    // Mark stale before the microtask/promise resolves.
    stale = true;
    const applied = await promise;
    expect(applied).toBe(false);
    expect(onBeforeCommit).not.toHaveBeenCalled();
    expect(onStop).not.toHaveBeenCalled();
    cy.nodes().forEach((n) => {
      expect(n.position()).toEqual({ x: 111, y: 222 });
    });
    cy.destroy();
  });

  it('preserves compatibility with real demo .erreview archives and ELK relayout', async () => {
    const apiPath = resolve(process.cwd(), 'demo/api-diagram-workspace-20260728-2252.erreview');
    const appPath = resolve(process.cwd(), 'demo/app-diagram-workspace-20260728-2219.erreview');
    let apiText: string;
    let appText: string;
    try {
      apiText = readFileSync(apiPath, 'utf8');
      appText = readFileSync(appPath, 'utf8');
    } catch {
      // demo/ is gitignored in CI checkouts; skip file-specific assertion when absent.
      return;
    }

    const apiParsed = parseWorkspaceArchive(apiText);
    const appParsed = parseWorkspaceArchive(appText);
    expect(apiParsed.ok).toBe(true);
    expect(appParsed.ok).toBe(true);
    if (!apiParsed.ok || !appParsed.ok) return;

    const merged = mergeWorkspaceArchives([
      { archive: apiParsed, fileName: 'api-diagram-workspace-20260728-2252.erreview' },
      { archive: appParsed, fileName: 'app-diagram-workspace-20260728-2219.erreview' },
    ]);
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;

    // Fresh ELK relayout on the real 20-table API dump produces finite coords and clean SVG.
    const { cy, schema, modules, fks, tableById } = setupCy(apiParsed.state.rawSql);
    cy.on('layoutstop', () => {
      updateEdgeEndpoints(cy, cy.edges(), {}, tableById, DISPLAY, false, {});
    });
    const applied = await runLayout(cy, { collapsed: {}, tableById, display: DISPLAY });
    expect(applied).toBe(true);
    cy.nodes().forEach((n) => {
      expect(Number.isFinite(n.position().x)).toBe(true);
      expect(Number.isFinite(n.position().y)).toBe(true);
    });
    const svg = buildDiagramSvg(cy, {
      schema,
      modules,
      display: DISPLAY,
      fkSourceColumns: buildFkSourceColumns(fks),
      theme: 'dark',
    });
    expect(svg).not.toMatch(/\b(?:NaN|undefined)\b/);
    cy.destroy();

    // Fresh ELK relayout on the real 86-table production app dump keeps finite coords,
    // zero card overlaps, and clean SVG output.
    const appSetup = setupCy(appParsed.state.rawSql);
    appSetup.cy.on('layoutstop', () => {
      updateEdgeEndpoints(
        appSetup.cy,
        appSetup.cy.edges(),
        {},
        appSetup.tableById,
        DISPLAY,
        false,
        {},
      );
    });
    const appApplied = await runLayout(appSetup.cy, {
      collapsed: {},
      tableById: appSetup.tableById,
      display: DISPLAY,
    });
    expect(appApplied).toBe(true);
    const appBoxes: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    appSetup.cy.nodes('[type = "table"]').forEach((n) => {
      const p = n.position();
      const w = (n.data('boxWidth') as number) ?? 240;
      const h = (n.data('boxHeight') as number) ?? 80;
      expect(Number.isFinite(p.x)).toBe(true);
      expect(Number.isFinite(p.y)).toBe(true);
      appBoxes.push({
        x1: p.x - w / 2 + 1,
        y1: p.y - h / 2 + 1,
        x2: p.x + w / 2 - 1,
        y2: p.y + h / 2 - 1,
      });
    });
    for (let i = 0; i < appBoxes.length; i++) {
      for (let j = i + 1; j < appBoxes.length; j++) {
        const a = appBoxes[i];
        const b = appBoxes[j];
        expect(a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1).toBe(false);
      }
    }
    const appSvg = buildDiagramSvg(appSetup.cy, {
      schema: appSetup.schema,
      modules: appSetup.modules,
      display: DISPLAY,
      fkSourceColumns: buildFkSourceColumns(appSetup.fks),
      theme: 'light',
    });
    expect(appSvg).toContain('<svg');
    expect(appSvg).not.toMatch(/\b(?:NaN|undefined)\b/);
    appSetup.cy.destroy();
  });
});
