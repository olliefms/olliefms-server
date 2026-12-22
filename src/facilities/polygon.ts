import type { LatLng } from "../db/schema/index.js";

// Geometry for a geofence drawn as a polygon (decisions FD6 to FD8). A yard is
// small, so it is worked out on a flat plane in metres around a point of it.

const EARTH_RADIUS_M = 6_371_008.8;
const rad = (deg: number) => (deg * Math.PI) / 180;

export const POLYGON_MIN_POINTS = 3;
export const POLYGON_MAX_POINTS = 100;
// No point further than this from the first: a site, not a county.
export const POLYGON_MAX_SPAN_M = 10_000;
// Smaller than this a truck's GPS seldom lands inside.
export const POLYGON_MIN_AREA_M2 = 1_000;

type XY = { x: number; y: number };

const flat =
  (origin: LatLng) =>
  (p: LatLng): XY => ({
    // The short way round, over the 180th meridian too.
    x: rad(((p.lng - origin.lng + 540) % 360) - 180) * Math.cos(rad(origin.lat)) * EARTH_RADIUS_M,
    y: rad(p.lat - origin.lat) * EARTH_RADIUS_M,
  });

const edgesOf = (points: XY[]): Array<[XY, XY]> =>
  points.map((p, i) => [p, points[(i + 1) % points.length] as XY]);

function toEdge(p: XY, a: XY, b: XY): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = dx * dx + dy * dy;
  const t = length === 0 ? 0 : Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / length));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

// How far a point lies outside a polygon, in metres; 0 inside it.
export function metersOutside(polygon: readonly LatLng[], point: LatLng): number {
  // Around the point itself, which is then the origin.
  const edges = edgesOf(polygon.map(flat(point)));
  let inside = false;
  let nearest = Number.POSITIVE_INFINITY;
  for (const [a, b] of edges) {
    if (a.y > 0 !== b.y > 0 && ((b.x - a.x) * -a.y) / (b.y - a.y) + a.x > 0) inside = !inside;
    nearest = Math.min(nearest, toEdge({ x: 0, y: 0 }, a, b));
  }
  return inside ? 0 : nearest;
}

function signedArea(points: XY[]) {
  return edgesOf(points).reduce((sum, [a, b]) => sum + a.x * b.y - b.x * a.y, 0) / 2;
}

const turn = (a: XY, b: XY, c: XY) => Math.sign((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x));
const between = (a: XY, b: XY, p: XY) =>
  Math.min(a.x, b.x) <= p.x &&
  p.x <= Math.max(a.x, b.x) &&
  Math.min(a.y, b.y) <= p.y &&
  p.y <= Math.max(a.y, b.y);

function meet([a, b]: [XY, XY], [c, d]: [XY, XY]): boolean {
  const abc = turn(a, b, c);
  const abd = turn(a, b, d);
  const cda = turn(c, d, a);
  const cdb = turn(c, d, b);
  if (abc !== abd && cda !== cdb) return true;
  return (
    (abc === 0 && between(a, b, c)) ||
    (abd === 0 && between(a, b, d)) ||
    (cda === 0 && between(c, d, a)) ||
    (cdb === 0 && between(c, d, b))
  );
}

const same = (a: LatLng | undefined, b: LatLng | undefined) => a?.lat === b?.lat && a?.lng === b?.lng;

// The polygon without a last point that repeats the first, as many drawing
// tools close it.
export const openRing = (points: readonly LatLng[]): LatLng[] =>
  points.length > 1 && same(points[0], points.at(-1)) ? points.slice(0, -1) : [...points];

// Why an open ring can't be a geofence, or null when it can.
export function polygonProblem(points: readonly LatLng[]): string | null {
  if (points.length < POLYGON_MIN_POINTS || points.length > POLYGON_MAX_POINTS) {
    return `needs ${POLYGON_MIN_POINTS} to ${POLYGON_MAX_POINTS} points`;
  }
  const xy = points.map(flat(points[0] as LatLng));
  if (xy.some((p) => Math.hypot(p.x, p.y) > POLYGON_MAX_SPAN_M)) {
    return `every point must be within ${POLYGON_MAX_SPAN_M / 1000} km of the first`;
  }
  if (points.some((p, i) => same(p, points[(i + 1) % points.length])))
    return "a point is given twice in a row";
  const edges = edgesOf(xy);
  for (let i = 0; i < edges.length; i++) {
    for (let j = i + 2; j < edges.length; j++) {
      // The last edge meets the first at their shared point.
      if (i === 0 && j === edges.length - 1) continue;
      if (meet(edges[i] as [XY, XY], edges[j] as [XY, XY])) return "its sides must not cross";
    }
  }
  if (Math.abs(signedArea(xy)) < POLYGON_MIN_AREA_M2) {
    return `must cover at least ${POLYGON_MIN_AREA_M2} square metres`;
  }
  return null;
}

// Its centre of area: where a site without coordinates is taken to be.
export function centreOf(points: readonly LatLng[]): LatLng {
  const origin = points[0] as LatLng;
  const xy = points.map(flat(origin));
  const area = signedArea(xy);
  let x = 0;
  let y = 0;
  for (const [a, b] of edgesOf(xy)) {
    const cross = a.x * b.y - b.x * a.y;
    x += (a.x + b.x) * cross;
    y += (a.y + b.y) * cross;
  }
  const lng = origin.lng + (x / (6 * area) / (EARTH_RADIUS_M * Math.cos(rad(origin.lat)))) * (180 / Math.PI);
  return {
    lat: origin.lat + (y / (6 * area) / EARTH_RADIUS_M) * (180 / Math.PI),
    lng: ((lng + 540) % 360) - 180,
  };
}
