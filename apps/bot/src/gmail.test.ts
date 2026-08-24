import { describe, expect, it } from 'vitest';
import {
  buildRawMessage,
  decodeBase64Url,
  encodeHeaderWord,
  extractBody,
  isGmailMessageId,
  stripHtml,
  type WirePayload,
} from './gmail.js';

const b64url = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

describe('isGmailMessageId', () => {
  it('accepts the hex ids Gmail actually returns', () => {
    expect(isGmailMessageId('19fd21df991a2f14')).toBe(true);
    expect(isGmailMessageId(' 19fe003861907aa8 ')).toBe(true);
  });

  it('rejects the things the agent has guessed instead of an id', () => {
    expect(isGmailMessageId('GORMA26_LATRUF')).toBe(false); // invented slug
    expect(isGmailMessageId('idohow7@gmail.com')).toBe(false); // an address
    expect(isGmailMessageId('Re: גורמה 26 - לה טרוף')).toBe(false); // a subject
    expect(isGmailMessageId('')).toBe(false);
    expect(isGmailMessageId('abc')).toBe(false); // too short to be real
  });
});

describe('decodeBase64Url', () => {
  it('round-trips Hebrew text', () => {
    const text = 'שלום! יש לך חשבונית חדשה — ₪120';
    expect(decodeBase64Url(b64url(text))).toBe(text);
  });
});

describe('extractBody', () => {
  it('reads a flat text/plain payload', () => {
    const payload: WirePayload = {
      mimeType: 'text/plain',
      body: { data: b64url('hello world') },
    };
    expect(extractBody(payload)).toEqual({ text: 'hello world', attachments: [] });
  });

  it('prefers text/plain in multipart/alternative', () => {
    const payload: WirePayload = {
      mimeType: 'multipart/alternative',
      parts: [
        { mimeType: 'text/plain', body: { data: b64url('plain version') } },
        { mimeType: 'text/html', body: { data: b64url('<b>html version</b>') } },
      ],
    };
    expect(extractBody(payload).text).toBe('plain version');
  });

  it('falls back to stripped html when no text/plain exists', () => {
    const payload: WirePayload = {
      mimeType: 'multipart/alternative',
      parts: [
        {
          mimeType: 'text/html',
          body: { data: b64url('<p>חשבונית על סך &#39;120&#39; &amp; מע"מ</p>') },
        },
      ],
    };
    expect(extractBody(payload).text).toBe('חשבונית על סך \'120\' & מע"מ');
  });

  it('recurses nested multipart/mixed and collects attachments without fetching', () => {
    const payload: WirePayload = {
      mimeType: 'multipart/mixed',
      parts: [
        {
          mimeType: 'multipart/alternative',
          parts: [{ mimeType: 'text/plain', body: { data: b64url('the body') } }],
        },
        {
          mimeType: 'application/pdf',
          filename: 'invoice.pdf',
          body: { attachmentId: 'att-1', size: 12345 },
        },
      ],
    };
    expect(extractBody(payload)).toEqual({
      text: 'the body',
      attachments: [{ filename: 'invoice.pdf', mimeType: 'application/pdf', sizeBytes: 12345 }],
    });
  });

  it('returns empty text for a missing payload', () => {
    expect(extractBody(undefined)).toEqual({ text: '', attachments: [] });
  });
});

describe('stripHtml', () => {
  it('drops style/script blocks and normalizes whitespace', () => {
    expect(stripHtml('<style>a{color:red}</style><div>one</div><div>two</div>')).toBe(
      'one\ntwo',
    );
  });
});

describe('encodeHeaderWord', () => {
  it('leaves ASCII untouched', () => {
    expect(encodeHeaderWord('Hello there')).toBe('Hello there');
  });

  it('wraps Hebrew as an RFC 2047 encoded word', () => {
    const encoded = encodeHeaderWord('חשבון חשמל');
    expect(encoded).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
    const b64 = encoded.slice('=?UTF-8?B?'.length, -'?='.length);
    expect(Buffer.from(b64, 'base64').toString('utf8')).toBe('חשבון חשמל');
  });
});

describe('buildRawMessage', () => {
  const decodeRaw = (raw: string) => Buffer.from(raw, 'base64url').toString('utf8');

  it('builds a valid base64url RFC822 message with UTF-8 body', () => {
    const raw = buildRawMessage({
      to: 'someone@example.com',
      subject: 'חשבון',
      bodyText: 'שלום, מצורף החשבון. ₪120',
    });
    expect(raw).toMatch(/^[A-Za-z0-9_-]+$/);
    const rfc = decodeRaw(raw);
    const [headers, body] = rfc.split('\r\n\r\n') as [string, string];
    expect(headers).toContain('To: someone@example.com');
    expect(headers).toContain('Subject: =?UTF-8?B?');
    expect(headers).toContain('Content-Type: text/plain; charset=UTF-8');
    expect(headers).toContain('Content-Transfer-Encoding: base64');
    expect(Buffer.from(body, 'base64').toString('utf8')).toBe('שלום, מצורף החשבון. ₪120');
  });

  it('adds reply headers when replying', () => {
    const raw = buildRawMessage({
      to: 'a@b.com',
      subject: 'Re: Invoice',
      bodyText: 'thanks',
      inReplyTo: '<msg-1@mail.example.com>',
      references: '<msg-0@mail.example.com> <msg-1@mail.example.com>',
    });
    const rfc = decodeRaw(raw);
    expect(rfc).toContain('In-Reply-To: <msg-1@mail.example.com>');
    expect(rfc).toContain('References: <msg-0@mail.example.com> <msg-1@mail.example.com>');
    expect(rfc).toContain('Subject: Re: Invoice');
  });
});
