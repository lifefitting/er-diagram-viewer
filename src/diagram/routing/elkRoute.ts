import type { Pt } from './channelRoute';

/**
 * Complete orthogonal route produced by ELK for one cross-table edge, stored in
 * Cytoscape global model coordinates in the real FK direction (child -> parent).
 *
 * `srcPortY` / `tgtPortY` record the un-fanned field-row Y offset relative to
 * each card's center at layout time; `srcDockOff` / `tgtDockOff` record the
 * exact port offset (including any intra-row fan when multiple edges share one
 * column). `isElkRouteValid` checks both the baseline row offset and the live
 * card position/width so moving, resizing, collapsing, column reordering, or
 * toggling display options automatically fall back to live routing.
 */
export interface ElkEdgeRoute {
  points: Pt[];
  srcSide: 'left' | 'right';
  tgtSide: 'left' | 'right';
  srcPortY: number;
  tgtPortY: number;
  srcDockOff: Pt;
  tgtDockOff: Pt;
}

const ENDPOINT_MATCH_TOL = 1.5;

/**
 * True when an ELK-computed route still matches the edge's live card geometry
 * and field-row offsets.
 */
export function isElkRouteValid(
  route: ElkEdgeRoute | undefined,
  srcCenter: Pt,
  liveSrcOffset: Pt,
  tgtCenter: Pt,
  liveTgtOffset: Pt,
): route is ElkEdgeRoute {
  if (!route || route.points.length < 2) return false;
  const first = route.points[0];
  const last = route.points[route.points.length - 1];
  return (
    Math.abs(liveSrcOffset.x - route.srcDockOff.x) <= ENDPOINT_MATCH_TOL &&
    Math.abs(liveSrcOffset.y - route.srcPortY) <= ENDPOINT_MATCH_TOL &&
    Math.abs(liveTgtOffset.x - route.tgtDockOff.x) <= ENDPOINT_MATCH_TOL &&
    Math.abs(liveTgtOffset.y - route.tgtPortY) <= ENDPOINT_MATCH_TOL &&
    Math.abs(srcCenter.x + route.srcDockOff.x - first.x) <= ENDPOINT_MATCH_TOL &&
    Math.abs(srcCenter.y + route.srcDockOff.y - first.y) <= ENDPOINT_MATCH_TOL &&
    Math.abs(tgtCenter.x + route.tgtDockOff.x - last.x) <= ENDPOINT_MATCH_TOL &&
    Math.abs(tgtCenter.y + route.tgtDockOff.y - last.y) <= ENDPOINT_MATCH_TOL
  );
}
