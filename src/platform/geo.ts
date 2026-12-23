import type { Point } from './schemas.ts';

const rad = Math.PI / 180;

export function distanceM(a: Point, b: Point): number {
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

/** A point some metres north and east of another. Good enough inside one city. */
export function offset(p: Point, northM: number, eastM: number): Point {
  return { lat: p.lat + northM / 111_320, lng: p.lng + eastM / (111_320 * Math.cos(p.lat * rad)) };
}
