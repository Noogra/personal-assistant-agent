import { describe, expect, it } from 'vitest';
import {
  buildOverpassQuery,
  haversineKm,
  parseLatLon,
  selectorsForQuery,
  toPlace,
} from './places.js';

describe('selectorsForQuery', () => {
  it('maps Hebrew and English category words to OSM selectors', () => {
    expect(selectorsForQuery('קניון').selectors).toContain('"shop"="mall"');
    expect(selectorsForQuery('Mall').byName).toBe(false);
    expect(selectorsForQuery('Mall').selectors).toContain('"shop"="mall"');
    expect(selectorsForQuery('בר').selectors).toContain('"amenity"="bar"');
    expect(selectorsForQuery('supermarket').selectors).toContain('"shop"="convenience"');
  });

  it('falls back to an escaped name regex for unknown queries', () => {
    expect(selectorsForQuery('Lidl')).toEqual({ selectors: ['"name"~"lidl",i'], byName: true });
    expect(selectorsForQuery('a.b*c').selectors).toEqual(['"name"~"a\\.b\\*c",i']);
  });
});

describe('parseLatLon', () => {
  it('parses pasted coordinates', () => {
    expect(parseLatLon('36.43, 28.22')).toEqual({ lat: 36.43, lon: 28.22, label: '36.43, 28.22' });
  });
  it('rejects place names and out-of-range values', () => {
    expect(parseLatLon('Rhodes old town')).toBeNull();
    expect(parseLatLon('99, 200')).toBeNull();
  });
});

describe('haversineKm', () => {
  it('measures a known distance', () => {
    // Rhodes town → Faliraki is ~10 km.
    const km = haversineKm({ lat: 36.4341, lon: 28.2176 }, { lat: 36.3376, lon: 28.2028 });
    expect(km).toBeGreaterThan(9);
    expect(km).toBeLessThan(12);
  });
});

describe('buildOverpassQuery', () => {
  it('builds an around-query per selector', () => {
    const q = buildOverpassQuery(['"amenity"="bar"', '"amenity"="pub"'], { lat: 36.4, lon: 28.2 }, 2);
    expect(q).toContain('nwr["amenity"="bar"](around:2000,36.4,28.2);');
    expect(q).toContain('nwr["amenity"="pub"](around:2000,36.4,28.2);');
    expect(q).toMatch(/^\[out:json\]/);
  });
});

describe('toPlace', () => {
  const origin = { lat: 36.4341, lon: 28.2176 };

  it('maps a node with tags', () => {
    const p = toPlace(
      {
        lat: 36.44,
        lon: 28.22,
        tags: {
          name: 'Colorado Club',
          amenity: 'bar',
          'addr:street': 'Orfanidou',
          'addr:housenumber': '57',
          opening_hours: '20:00-04:00',
        },
      },
      origin,
    );
    expect(p).toMatchObject({
      name: 'Colorado Club',
      kind: 'bar',
      address: 'Orfanidou 57',
      openingHours: '20:00-04:00',
    });
    expect(p!.distanceKm).toBeLessThan(1);
    expect(p!.mapsUrl).toContain('36.44%2C28.22');
  });

  it('uses way centers and drops unnamed elements', () => {
    const way = toPlace({ center: { lat: 36.45, lon: 28.23 }, tags: { name: 'Mall', shop: 'mall' } }, origin);
    expect(way?.kind).toBe('mall');
    expect(toPlace({ lat: 36.44, lon: 28.22, tags: { amenity: 'bar' } }, origin)).toBeNull();
  });
});
