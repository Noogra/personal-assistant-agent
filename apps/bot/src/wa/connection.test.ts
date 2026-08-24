import { describe, expect, it } from 'vitest';
import type { proto } from '@whiskeysockets/baileys';
import { extractLocationText } from './connection.js';

function msg(message: proto.IMessage): proto.IWebMessageInfo {
  return { key: { id: 'x' }, message } as proto.IWebMessageInfo;
}

describe('extractLocationText', () => {
  it('renders a pin with name and address', () => {
    const text = extractLocationText(
      msg({
        locationMessage: {
          degreesLatitude: 36.434142,
          degreesLongitude: 28.217641,
          name: 'Mandraki',
          address: 'Rhodes, Greece',
        },
      }),
    );
    expect(text).toBe('[המשתמש שיתף מיקום: 36.43414, 28.21764 — Mandraki, Rhodes, Greece]');
  });

  it('renders a bare pin and a live location without labels', () => {
    expect(
      extractLocationText(msg({ locationMessage: { degreesLatitude: 36.4, degreesLongitude: 28.2 } })),
    ).toBe('[המשתמש שיתף מיקום: 36.40000, 28.20000]');
    expect(
      extractLocationText(
        msg({ liveLocationMessage: { degreesLatitude: 36.4, degreesLongitude: 28.2 } }),
      ),
    ).toBe('[המשתמש שיתף מיקום: 36.40000, 28.20000]');
  });

  it('returns null for non-location and malformed messages', () => {
    expect(extractLocationText(msg({ conversation: 'שלום' }))).toBeNull();
    expect(extractLocationText(msg({ locationMessage: { degreesLatitude: 36.4 } }))).toBeNull();
  });
});
