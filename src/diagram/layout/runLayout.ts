import type { Core } from 'cytoscape';
import { arrangeForPublication } from './arrangeForPublication';
import { applyElkLayout, computeElkLayout, type ElkLayoutContext } from './arrangeWithElk';
import { startRuntimeMeasure } from '../../performance/runtimeMeasure';

export interface RunLayoutOptions extends ElkLayoutContext {
  /** Checked after awaiting async ELK and before mutating `cy`. */
  isStale?: () => boolean;
  /** Runs synchronously right before committing positions/routes onto `cy`. */
  onBeforeCommit?: () => void;
}

/**
 * Publication-grade layered (LR) layout powered by ELK (`elkjs`) with
 * port-aware orthogonal channel routing. Falls back automatically to dagre
 * (`arrangeForPublication`) if ELK fails unexpectedly so the canvas never
 * blanks out.
 *
 * Returns `true` when the layout was committed, or `false` if superseded by a
 * newer run / unmount while ELK was computing.
 */
export async function runLayout(cy: Core, options: RunLayoutOptions = {}): Promise<boolean> {
  const finishMeasure = startRuntimeMeasure('er:layout:arrange');
  try {
    if (options.isStale?.() || cy.destroyed()) return false;
    let computed: Awaited<ReturnType<typeof computeElkLayout>> = null;
    let elkFailed = false;
    try {
      computed = await computeElkLayout(cy, options);
    } catch (err) {
      elkFailed = true;
      console.warn('[layout] ELK layout failed, falling back to dagre:', err);
    }
    if (options.isStale?.() || cy.destroyed()) return false;
    options.onBeforeCommit?.();
    if (elkFailed) {
      arrangeForPublication(cy);
    } else if (computed) {
      applyElkLayout(cy, computed.built, computed.extracted);
    }
  } finally {
    finishMeasure();
  }
  // Both ELK and dagre write node positions directly rather than running a
  // cy.layout(), so cytoscape doesn't fire `layoutstop` on its own. Emit it
  // ourselves so the canvas's endpoint-refresh handler still runs.
  cy.emit('layoutstop');
  fitWithZoomClamp(cy);
  return true;
}

/**
 * Lower bound for the initial auto-fit zoom. Below ~1.0 the fixed-CSS-px
 * overlay text shrinks relative to its card and long names start truncating,
 * so we'd LIKE to stay at 1.0 — but a schema larger than the viewport can't be
 * framed at 1.0 (only a central slice shows, and for a sparse layout that slice
 * can be empty → blank canvas on import). Framing the whole diagram wins:
 * floor at a low value so big schemas fit as a legible-enough overview the user
 * can then zoom into, while still avoiding an absurd sub-pixel zoom-out.
 */
const MIN_FIT_ZOOM = 0.2;

/**
 * Fit the whole diagram into view. `cy.fit` frames + centers on the content;
 * we only clamp the zoom to `MIN_FIT_ZOOM` so it never goes microscopic (and
 * re-center after clamping, since the clamp changes the framing). The toolbar
 * "全览" button calls `cy.fit` directly with no clamp for a true fit-to-all.
 */
function fitWithZoomClamp(cy: Core) {
  cy.fit(undefined, 60);
  if (cy.zoom() < MIN_FIT_ZOOM) {
    cy.zoom(MIN_FIT_ZOOM);
    cy.center();
  }
}
