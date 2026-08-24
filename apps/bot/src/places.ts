// Nearby-places search — backs the places_search tool ("איפה יש בר קרוב?",
// "קניון ליד המלון"). Built on OpenStreetMap because Google Places requires
// a billing account: Nominatim geocodes the "near" text, Overpass finds the
// POIs around it. Both are keyless public services; the only requirements
// are a real User-Agent and gentle usage, which a single-user bot satisfies.

const FETCH_TIMEOUT_MS = 10_000;
const NOMINATIM_BASE = 'https://nominatim.openstreetmap.org/search';
// The public Overpass servers shed load with 429/504s now and then — try the
// main instance first, fall through to a mirror.
const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];
// Nominatim policy requires an identifying agent; a contactable name, not a
// browser string.
const USER_AGENT = 'chiko-personal-assistant/1.0 (personal WhatsApp bot)';

export const PLACES_CAP = 8;
export const DEFAULT_RADIUS_KM = 3;

export interface GeoPoint {
  lat: number;
  lon: number;
  label: string; // display name of what was geocoded
}

export interface Place {
  name: string;
  kind: string; // the OSM tag value that matched: "bar", "mall", "supermarket"…
  distanceKm: number;
  address: string | null;
  openingHours: string | null;
  phone: string | null;
  website: string | null;
  mapsUrl: string; // universal Google Maps link — needs no API key
}

// ---- Pure helpers ----

// What to find → OSM tag selectors. Keys are normalized lowercase; Hebrew
// aliases cover how the user actually asks. Unknown queries fall back to a
// case-insensitive name match, so brand names ("Lidl") work too.
const CATEGORY_SELECTORS: Record<string, string[]> = {
  mall: ['"shop"="mall"', '"shop"="department_store"', '"name"~"mall|shopping cent",i'],
  'קניון': ['"shop"="mall"', '"shop"="department_store"', '"name"~"mall|shopping cent",i'],
  bar: ['"amenity"="bar"', '"amenity"="pub"'],
  'בר': ['"amenity"="bar"', '"amenity"="pub"'],
  pub: ['"amenity"="pub"'],
  'פאב': ['"amenity"="pub"'],
  restaurant: ['"amenity"="restaurant"'],
  'מסעדה': ['"amenity"="restaurant"'],
  cafe: ['"amenity"="cafe"'],
  coffee: ['"amenity"="cafe"'],
  'קפה': ['"amenity"="cafe"'],
  'בית קפה': ['"amenity"="cafe"'],
  pharmacy: ['"amenity"="pharmacy"'],
  'בית מרקחת': ['"amenity"="pharmacy"'],
  supermarket: ['"shop"="supermarket"', '"shop"="convenience"'],
  'סופר': ['"shop"="supermarket"', '"shop"="convenience"'],
  'סופרמרקט': ['"shop"="supermarket"'],
  'מכולת': ['"shop"="convenience"'],
  atm: ['"amenity"="atm"'],
  'כספומט': ['"amenity"="atm"'],
  beach: ['"natural"="beach"'],
  'חוף': ['"natural"="beach"'],
  fuel: ['"amenity"="fuel"'],
  gas: ['"amenity"="fuel"'],
  'דלק': ['"amenity"="fuel"'],
  hospital: ['"amenity"="hospital"'],
  'בית חולים': ['"amenity"="hospital"'],
  clinic: ['"amenity"="clinic"', '"amenity"="doctors"'],
  'מרפאה': ['"amenity"="clinic"', '"amenity"="doctors"'],
  hotel: ['"tourism"="hotel"'],
  'מלון': ['"tourism"="hotel"'],
  bakery: ['"shop"="bakery"'],
  'מאפייה': ['"shop"="bakery"'],
  'fast food': ['"amenity"="fast_food"'],
  pizza: ['"amenity"="fast_food"', '"amenity"="restaurant"'],
  'פיצה': ['"amenity"="fast_food"', '"amenity"="restaurant"'],
  nightclub: ['"amenity"="nightclub"'],
  club: ['"amenity"="nightclub"'],
  'מועדון': ['"amenity"="nightclub"'],
  museum: ['"tourism"="museum"'],
  'מוזיאון': ['"tourism"="museum"'],
  attraction: ['"tourism"="attraction"'],
  'אטרקציה': ['"tourism"="attraction"'],
  parking: ['"amenity"="parking"'],
  'חניה': ['"amenity"="parking"'],
  'car rental': ['"amenity"="car_rental"'],
  'השכרת רכב': ['"amenity"="car_rental"'],
  taxi: ['"amenity"="taxi"'],
  'מונית': ['"amenity"="taxi"'],
  'ice cream': ['"amenity"="ice_cream"'],
  'גלידה': ['"amenity"="ice_cream"'],
};

export function selectorsForQuery(query: string): { selectors: string[]; byName: boolean } {
  const key = query.trim().toLowerCase();
  const mapped = CATEGORY_SELECTORS[key];
  if (mapped) return { selectors: mapped, byName: false };
  // Not a known category — match by name, escaping regex metacharacters
  // (Overpass filters take a regex).
  const escaped = key.replace(/[.*+?^${}()|[\]\\"]/g, '\\$&');
  return { selectors: [`"name"~"${escaped}",i`], byName: true };
}

const EARTH_RADIUS_KM = 6371;

export function haversineKm(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(h));
}

// "36.43, 28.22" (a pasted coordinate pair) → GeoPoint, else null.
export function parseLatLon(text: string): GeoPoint | null {
  const m = /^\s*(-?\d{1,3}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(text);
  if (!m) return null;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon, label: `${lat}, ${lon}` };
}

// ---- Wire types (the response subsets actually read) ----

export interface WireNominatimResult {
  lat?: string;
  lon?: string;
  display_name?: string;
}

export interface WireOverpassElement {
  lat?: number;
  lon?: number;
  center?: { lat?: number; lon?: number };
  tags?: Record<string, string>;
}

export function toPlace(el: WireOverpassElement, origin: { lat: number; lon: number }): Place | null {
  const lat = el.lat ?? el.center?.lat;
  const lon = el.lon ?? el.center?.lon;
  const tags = el.tags ?? {};
  const name = tags['name:he'] ?? tags['name:en'] ?? tags['name'];
  if (lat == null || lon == null || !name) return null;
  const kind =
    tags['amenity'] ?? tags['shop'] ?? tags['tourism'] ?? tags['natural'] ?? tags['leisure'] ?? 'place';
  const addressBits = [tags['addr:street'], tags['addr:housenumber'], tags['addr:city']].filter(Boolean);
  return {
    name,
    kind,
    distanceKm: Math.round(haversineKm(origin, { lat, lon }) * 10) / 10,
    address: addressBits.length > 0 ? addressBits.join(' ') : null,
    openingHours: tags['opening_hours'] ?? null,
    phone: tags['phone'] ?? tags['contact:phone'] ?? null,
    website: tags['website'] ?? tags['contact:website'] ?? null,
    mapsUrl: `https://www.google.com/maps/search/?api=1&query=${lat}%2C${lon}`,
  };
}

export function buildOverpassQuery(
  selectors: string[],
  origin: { lat: number; lon: number },
  radiusKm: number,
): string {
  const radiusM = Math.round(radiusKm * 1000);
  const clauses = selectors
    .map((s) => `nwr[${s}](around:${radiusM},${origin.lat},${origin.lon});`)
    .join('');
  return `[out:json][timeout:12];(${clauses});out center 40;`;
}

// ---- Fetchers ----

export async function geocode(query: string): Promise<GeoPoint | null> {
  const pasted = parseLatLon(query);
  if (pasted) return pasted;
  const url = new URL(NOMINATIM_BASE);
  url.searchParams.set('q', query);
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('limit', '1');
  const res = await fetch(url, {
    headers: { 'user-agent': USER_AGENT },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Nominatim ${res.status}`);
  const results = (await res.json()) as WireNominatimResult[];
  const first = results[0];
  if (!first?.lat || !first.lon) return null;
  return {
    lat: Number(first.lat),
    lon: Number(first.lon),
    label: first.display_name ?? query,
  };
}

export async function searchPlacesNearby(opts: {
  query: string;
  origin: GeoPoint;
  radiusKm?: number;
}): Promise<{ places: Place[]; byName: boolean }> {
  const radiusKm = opts.radiusKm ?? DEFAULT_RADIUS_KM;
  const { selectors, byName } = selectorsForQuery(opts.query);
  const body = new URLSearchParams({ data: buildOverpassQuery(selectors, opts.origin, radiusKm) });
  // main → mirror → short pause → main again; each shed request is cheap to
  // retry and the pause rides out momentary rate-limiting.
  const attempts = [OVERPASS_ENDPOINTS[0]!, OVERPASS_ENDPOINTS[1]!, OVERPASS_ENDPOINTS[0]!];
  let data: { elements?: WireOverpassElement[] } | null = null;
  let lastError: unknown = null;
  for (const [i, endpoint] of attempts.entries()) {
    if (i === attempts.length - 1) await new Promise((r) => setTimeout(r, 1_500));
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'user-agent': USER_AGENT, 'content-type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`Overpass ${res.status}`);
      data = (await res.json()) as { elements?: WireOverpassElement[] };
      break;
    } catch (err) {
      lastError = err;
    }
  }
  if (!data) throw lastError instanceof Error ? lastError : new Error(String(lastError));
  const places = (data.elements ?? [])
    .map((el) => toPlace(el, opts.origin))
    .filter((p): p is Place => p !== null)
    .sort((a, b) => a.distanceKm - b.distanceKm)
    .slice(0, PLACES_CAP);
  return { places, byName };
}
