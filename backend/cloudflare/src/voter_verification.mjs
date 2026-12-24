import { KENYA_COUNTIES } from './kenya_counties.mjs';

const COUNTY_BY_KEY = new Map(KENYA_COUNTIES.map((c) => [c.k, c]));

export function normalizeCounty(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+county$/, '')
    .replace(/[^a-z0-9]/g, '');
}

export function canonicalCountyName(value) {
  const found = COUNTY_BY_KEY.get(normalizeCounty(value));
  return found ? found.n : null;
}

function onSegment(px, py, start, end) {
  const [x1, y1] = start;
  const [x2, y2] = end;
  const cross = (px - x1) * (y2 - y1) - (py - y1) * (x2 - x1);
  if (Math.abs(cross) > 1e-9) return false;
  return (
    Math.min(x1, x2) - 1e-9 <= px &&
    px <= Math.max(x1, x2) + 1e-9 &&
    Math.min(y1, y2) - 1e-9 <= py &&
    py <= Math.max(y1, y2) + 1e-9
  );
}

function pointInRing(px, py, ring) {
  let inside = false;
  let prev = ring[ring.length - 1];
  for (const curr of ring) {
    if (onSegment(px, py, prev, curr)) return true;
    const [x1, y1] = prev;
    const [x2, y2] = curr;
    if ((y1 > py) !== (y2 > py)) {
      const crossingX = ((x2 - x1) * (py - y1)) / (y2 - y1) + x1;
      if (px < crossingX) inside = !inside;
    }
    prev = curr;
  }
  return inside;
}

function pointInPolygon(px, py, rings) {
  if (!rings || !rings.length || !pointInRing(px, py, rings[0])) return false;
  for (let i = 1; i < rings.length; i++) {
    if (pointInRing(px, py, rings[i])) return false;
  }
  return true;
}

export function countyForPoint(latitude, longitude) {
  const px = longitude;
  const py = latitude;
  for (const feature of KENYA_COUNTIES) {
    const [minX, minY, maxX, maxY] = feature.b;
    if (px < minX - 1e-6 || px > maxX + 1e-6 || py < minY - 1e-6 || py > maxY + 1e-6) continue;
    for (const poly of feature.p) {
      if (pointInPolygon(px, py, poly)) return feature.n;
    }
  }
  return null;
}

export function validateVoterDetails({ voterName, voterIdNumber, county, dob, latitude, longitude, accuracy }) {
  const name = String(voterName || '').trim();
  if (name.length < 3 || name.length > 100) {
    return { error: { status: 422, detail: 'Please provide correct details: enter your full name (3–100 characters).' } };
  }
  const nationalId = String(voterIdNumber || '').trim();
  if (!/^[0-9]{5,12}$/.test(nationalId)) {
    return { error: { status: 422, detail: 'Please provide correct details: National ID must contain 5–12 numbers only.' } };
  }
  const selectedCounty = canonicalCountyName(county);
  if (!selectedCounty) {
    return { error: { status: 422, detail: 'Please provide correct details: select a valid county in Kenya.' } };
  }
  const dobText = String(dob || '').trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dobText);
  if (!m) {
    return { error: { status: 422, detail: 'Please provide correct details: enter a valid date of birth.' } };
  }
  const by = Number(m[1]), bm = Number(m[2]), bd = Number(m[3]);
  const birthDate = new Date(Date.UTC(by, bm - 1, bd));
  if (
    birthDate.getUTCFullYear() !== by ||
    birthDate.getUTCMonth() !== bm - 1 ||
    birthDate.getUTCDate() !== bd
  ) {
    return { error: { status: 422, detail: 'Please provide correct details: enter a valid date of birth.' } };
  }
  const now = new Date();
  const ty = now.getUTCFullYear(), tm = now.getUTCMonth() + 1, td = now.getUTCDate();
  if (by > ty || (by === ty && (bm > tm || (bm === tm && bd > td)))) {
    return { error: { status: 422, detail: 'Please provide correct details: date of birth cannot be in the future.' } };
  }
  const age = ty - by - (tm < bm || (tm === bm && td < bd) ? 1 : 0);
  if (age < 18) {
    return { error: { status: 422, detail: 'Please provide correct details: you must be at least 18 years old.' } };
  }
  if (latitude === null || latitude === undefined || longitude === null || longitude === undefined || accuracy === null || accuracy === undefined) {
    return { error: { status: 422, detail: 'Please provide correct details: allow precise device location and try again.' } };
  }
  const lat = Number(latitude), lng = Number(longitude), acc = Number(accuracy);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || !Number.isFinite(acc)) {
    return { error: { status: 422, detail: 'Please provide correct details: device location is invalid.' } };
  }
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return { error: { status: 422, detail: 'Please provide correct details: device coordinates are outside valid ranges.' } };
  }
  if (acc <= 0 || acc > 500) {
    return { error: { status: 422, detail: 'Please provide correct details: device location must be precise (within 500 metres).' } };
  }
  const detectedCounty = countyForPoint(lat, lng);
  if (detectedCounty) {
    return { voterName: name, nationalId, county: detectedCounty, countyClassified: true };
  }
  return { voterName: name, nationalId, county: selectedCounty, countyClassified: false };
}
