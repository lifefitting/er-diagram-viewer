import { expect, test } from '@playwright/test';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildWorkspaceArchive } from '../../src/exports/archive';
import { loadSampleWorkspace } from './helpers/workspace';

test('ELK layout renders non-overlapping cards and relayout works cleanly', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));

  await page.goto('/');
  await loadSampleWorkspace(page);

  // Verify no two rendered table cards overlap after ELK initial layout.
  const boxes = await page.locator('[data-node-id]').evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect();
      return {
        id: el.getAttribute('data-node-id') ?? '',
        x1: r.left,
        y1: r.top,
        x2: r.right,
        y2: r.bottom,
      };
    }),
  );
  expect(boxes).toHaveLength(14);
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i];
      const b = boxes[j];
      const overlaps = a.x1 + 1 < b.x2 && a.x2 - 1 > b.x1 && a.y1 + 1 < b.y2 && a.y2 - 1 > b.y1;
      expect(overlaps, `${a.id} overlaps ${b.id}`).toBe(false);
    }
  }

  // Trigger 重置布局 through the bottom-right view menu and verify positions remain valid.
  await page.getByRole('button', { name: /%$/ }).click();
  await page.getByRole('menuitem', { name: '重置布局' }).click();
  await expect(page.locator('[data-node-id]')).toHaveCount(14);
  const persisted = await page.evaluate(() => {
    const raw = sessionStorage.getItem('er-viewer:state:v1');
    return raw ? JSON.parse(raw) : null;
  });
  expect(Object.keys(persisted?.state?.nodePositions ?? {})).toHaveLength(14);
  expect(errors).toEqual([]);
});

test('restoring a legacy archive keeps exact saved positions without re-running ELK', async ({
  page,
}) => {
  await page.goto('/');
  const sql = `
    CREATE TABLE parent_tbl (id BIGINT PRIMARY KEY);
    CREATE TABLE child_tbl (id BIGINT PRIMARY KEY, parent_id BIGINT REFERENCES parent_tbl(id));
  `;
  const savedPositions = {
    't:parent_tbl': { x: 180, y: 240 },
    't:child_tbl': { x: 640, y: 310 },
  };
  const savedRoutes = {
    'child_tbl.parent_id->parent_tbl.id': [
      { x: 520, y: 310 },
      { x: 410, y: 310 },
      { x: 410, y: 240 },
      { x: 300, y: 240 },
    ],
  };
  const archive = buildWorkspaceArchive(
    {
      rawSql: sql,
      nodePositions: savedPositions,
      manualRoutes: savedRoutes,
      viewport: { x: 30, y: 40, zoom: 0.9 },
    },
    { appVersion: '0.3.6', exportedAt: '2026-08-09T00:00:00.000Z', tableCount: 2 },
  );

  await page.locator('[data-empty-workspace]').evaluate((element, archiveText) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([archiveText], 'legacy.erreview', { type: 'application/json' }));
    element.dispatchEvent(new DragEvent('dragenter', { bubbles: true, dataTransfer: transfer }));
    element.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: transfer }));
  }, archive);

  await expect(page.locator('[data-node-id]')).toHaveCount(2);
  const persisted = await page.evaluate(() => {
    const raw = sessionStorage.getItem('er-viewer:state:v1');
    return raw ? JSON.parse(raw) : null;
  });
  expect(persisted?.state?.nodePositions).toEqual(savedPositions);
  expect(persisted?.state?.manualRoutes).toEqual(savedRoutes);

  // Explicit 重置布局 still works after restoring a legacy archive and clears manualRoutes.
  await page.getByRole('button', { name: /%$/ }).click();
  await page.getByRole('menuitem', { name: '重置布局' }).click();
  await expect
    .poll(async () => {
      return page.evaluate(() => {
        const raw = sessionStorage.getItem('er-viewer:state:v1');
        return Object.keys((raw ? JSON.parse(raw) : null)?.state?.manualRoutes ?? {}).length;
      });
    })
    .toBe(0);
});

test('singlefile HTML works offline over file:// with ELK layout', async ({ page }) => {
  const singlefilePath = resolve(process.cwd(), 'dist-single/er-diagram-viewer.html');
  test.skip(!existsSync(singlefilePath), 'dist-single/er-diagram-viewer.html not built');

  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));

  await page.goto(pathToFileURL(singlefilePath).href);
  await expect(page.locator('[data-empty-workspace]')).toBeVisible();
  await loadSampleWorkspace(page);
  await page.getByRole('button', { name: /%$/ }).click();
  await page.getByRole('menuitem', { name: '重置布局' }).click();
  await expect(page.locator('[data-node-id]')).toHaveCount(14);
  expect(errors).toEqual([]);
});
