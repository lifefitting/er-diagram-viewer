import type { NodeCollection, NodeSingular } from 'cytoscape';

const NODE_SEP = 80;
const ISO_GAP = 60;
const DEFAULT_BOX_WIDTH = 240;
const DEFAULT_BOX_HEIGHT = 80;

interface IsolatedItem {
  node: NodeSingular;
  id: string;
  name: string;
  moduleKey: string;
  w: number;
  h: number;
}

function positiveFinite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function compareIsolated(a: IsolatedItem, b: IsolatedItem): number {
  if (a.moduleKey !== b.moduleKey) {
    // Keep named modules grouped together ahead of un-moduled tables.
    if (!a.moduleKey) return 1;
    if (!b.moduleKey) return -1;
    return a.moduleKey.localeCompare(b.moduleKey);
  }
  return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

/**
 * Pack tables with no cross-table FK into a compact, module-grouped grid below
 * the main graph so they don't distort layered layout ranks or produce tall
 * empty gaps.
 *
 * Cards are sorted deterministically by `moduleKey` (then table name) so
 * same-module isolated tables sit adjacent instead of scattering colors
 * randomly. When `mainMaxX` is provided and wider than the square-root fallback
 * width, rows expand to align cleanly with `[mainMinX, mainMaxX]`; when the
 * main graph is tiny (e.g. one connected pair above dozens of isolated tables),
 * the grid keeps the compact square-root floor so it never collapses into a
 * tall single-column tower.
 */
export function placeIsolatedGrid(
  isolated: NodeCollection,
  mainMinX: number,
  mainMaxY: number,
  mainMaxX?: number,
): void {
  if (isolated.length === 0) return;

  const startY = (Number.isFinite(mainMaxY) ? mainMaxY : 0) + ISO_GAP * 2;
  const startX = Number.isFinite(mainMinX) ? mainMinX : 0;

  const items: IsolatedItem[] = [];
  let totalWidth = 0;
  let maxWidth = 0;

  isolated.forEach((node) => {
    const rawMod = node.data('moduleKey');
    const rawName = node.data('rawName');
    const id = node.id();
    const w = positiveFinite(node.data('boxWidth'), DEFAULT_BOX_WIDTH);
    const h = positiveFinite(node.data('boxHeight'), DEFAULT_BOX_HEIGHT);
    totalWidth += w;
    if (w > maxWidth) maxWidth = w;
    items.push({
      node,
      id,
      name: typeof rawName === 'string' && rawName.length > 0 ? rawName : id,
      moduleKey: typeof rawMod === 'string' ? rawMod.trim() : '',
      w,
      h,
    });
  });

  items.sort(compareIsolated);

  const defaultCols = Math.max(1, Math.ceil(Math.sqrt(items.length)));
  const avgWidth = totalWidth / items.length;
  const defaultTargetWidth = Math.max(maxWidth, defaultCols * (avgWidth + NODE_SEP) - NODE_SEP);
  const hasMainWidth =
    typeof mainMaxX === 'number' && Number.isFinite(mainMaxX) && mainMaxX > startX;
  const targetWidth = hasMainWidth
    ? Math.max(mainMaxX - startX, defaultTargetWidth)
    : defaultTargetWidth;

  let cursorX = startX;
  let cursorY = startY;
  let rowH = 0;
  let colInRow = 0;

  for (const item of items) {
    if (colInRow > 0 && cursorX + item.w > startX + targetWidth + 0.5) {
      cursorX = startX;
      cursorY += rowH + NODE_SEP;
      rowH = 0;
      colInRow = 0;
    }
    item.node.position({
      x: cursorX + item.w / 2,
      y: cursorY + item.h / 2,
    });
    cursorX += item.w + NODE_SEP;
    rowH = Math.max(rowH, item.h);
    colInRow += 1;
  }
}
