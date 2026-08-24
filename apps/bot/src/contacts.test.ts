import { describe, expect, it } from 'vitest';
import { mergeContacts, toContact } from './contacts.js';

describe('toContact', () => {
  it('takes the display name and every address, and survives a bare person', () => {
    expect(
      toContact({
        names: [{ displayName: 'אמא' }],
        emailAddresses: [{ value: 'mom@gmail.com' }, {}, { value: 'mom@work.com' }],
        phoneNumbers: [{ value: '050-1234567', canonicalForm: '+972501234567' }],
      }),
    ).toEqual({
      name: 'אמא',
      emails: ['mom@gmail.com', 'mom@work.com'],
      phones: ['+972501234567'],
    });
    expect(toContact({})).toEqual({ name: '(ללא שם)', emails: [], phones: [] });
  });
});

describe('mergeContacts', () => {
  it('keeps saved contacts ahead of correspondents and drops the overlap', () => {
    const saved = [{ name: 'יניב', emails: ['yaniv@gmail.com'], phones: [] }];
    const others = [
      { name: 'Yaniv Cohen', emails: ['YANIV@GMAIL.COM'], phones: [] },
      { name: 'דניאל', emails: ['dani@x.com'], phones: [] },
    ];
    expect(mergeContacts(saved, others).map((c) => c.name)).toEqual(['יניב', 'דניאל']);
  });

  it('keeps a phone-only contact that shares no address with anyone', () => {
    const merged = mergeContacts([], [{ name: 'מוסך', emails: [], phones: ['+97231111111'] }]);
    expect(merged).toHaveLength(1);
  });
});
