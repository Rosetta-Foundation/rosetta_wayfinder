import {
  brotliCompressSync,
  deflateRawSync,
  deflateSync,
  gzipSync,
} from 'node:zlib';
import { pinPublicIPv4 } from '../ready-room/utils/page-address';
import { decodePageBody } from '../ready-room/utils/page-decode';
import {
  declaredBodyLength,
  isIdentityEncoding,
  pageBodyCap,
  pageContentCoding,
  pageHeaderClass,
  pageMediaKind,
} from '../ready-room/utils/page-headers';
import {
  PAGE_DOCUMENT_BUDGET_MS,
  PAGE_DOCUMENT_BYTE_CAP,
  PAGE_DOCUMENT_MAX_OCR_PAGES,
  PAGE_DOCUMENT_MAX_PAGE,
  PAGE_READ_BUDGET_MS,
  PAGE_RESPONSE_BYTE_CAP,
} from '../ready-room/utils/page-limits';
import { pagePlainText, planPageBody } from '../ready-room/utils/page-text';
import { sniffPageBinary } from '../ready-room/utils/page-sniff';
import { publicPageTarget } from '../ready-room/utils/page-url';

describe('public page policy', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'info').mockImplementation(() => undefined);
    jest.spyOn(console, 'debug').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    expect(console.log).not.toHaveBeenCalled();
    expect(console.info).not.toHaveBeenCalled();
    expect(console.debug).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });

  it('locks the response cap and the overall budget', () => {
    expect(PAGE_RESPONSE_BYTE_CAP).toBe(2 * 1024 * 1024);
    expect(PAGE_DOCUMENT_BYTE_CAP).toBe(12 * 1024 * 1024);
    expect(PAGE_READ_BUDGET_MS).toBe(12_000);
    expect(PAGE_DOCUMENT_BUDGET_MS).toBe(30_000);
    expect(PAGE_DOCUMENT_MAX_PAGE).toBe(100_000);
    expect(PAGE_DOCUMENT_MAX_OCR_PAGES).toBe(512);
    expect(pageBodyCap('text')).toBe(PAGE_RESPONSE_BYTE_CAP);
    expect(pageBodyCap('html')).toBe(PAGE_RESPONSE_BYTE_CAP);
    expect(pageBodyCap('xml')).toBe(PAGE_RESPONSE_BYTE_CAP);
    expect(pageBodyCap('pdf')).toBe(PAGE_DOCUMENT_BYTE_CAP);
    expect(pageBodyCap('image')).toBe(PAGE_DOCUMENT_BYTE_CAP);
    expect(pageBodyCap('open')).toBe(PAGE_DOCUMENT_BYTE_CAP);
    expect(pageBodyCap('absent')).toBe(PAGE_DOCUMENT_BYTE_CAP);
  });

  it('accepts an explicit public https website and drops the fragment', () => {
    expect(publicPageTarget('https://Example.COM/docs?q=1#secret')).toEqual({
      href: 'https://example.com/docs?q=1',
      hostname: 'example.com',
      path: '/docs?q=1',
    });
    expect(publicPageTarget('https://example.com:443/a(b)')).toEqual({
      href: 'https://example.com/a(b)',
      hostname: 'example.com',
      path: '/a(b)',
    });
    const idn = new URL('https://bücher.example.com/ä');
    expect(publicPageTarget(idn.href)).toEqual({
      href: 'https://xn--bcher-kva.example.com/%C3%A4',
      hostname: 'xn--bcher-kva.example.com',
      path: '/%C3%A4',
    });
  });

  it('rejects userinfo, addresses, local names, and other schemes', () => {
    const rejected = [
      '',
      'not a url',
      'http://example.com/',
      'ftp://example.com/',
      'https://user:secret@example.com/path',
      'https://user@example.com/',
      'https://example.com:8443/',
      'https://example.com:80/a',
      'https://127.0.0.1/',
      'https://127.0.0.1:443/',
      'https://[::1]/',
      'https://[::ffff:127.0.0.1]/',
      'https://2130706433/',
      'https://127.1/',
      'https://0x7f.0.0.1/',
      'https://0177.0.0.1/',
      'https://0/',
      'https://1.2.3.4/',
      'https://example.com./',
      'https://localhost/',
      'https://localhost.example.com/',
      'https://printer.local/',
      'https://meta.internal/',
      'https://box.localhost/',
      'https://hidden.onion/',
      'https://name.test/',
      'https://name.invalid/',
      'https://docs.example/',
      'https://in-addr.arpa/',
      'https://nas.home/',
      'https://nas.lan/',
      'https://share.localdomain/',
      'https://app.corp/',
      'https://app.intranet/',
      'https://app.private/',
      'https://name.alt/',
      'https://intranet/',
      `https://example.com/${'a'.repeat(2048)}`,
    ];
    for (let i = 0; i < rejected.length; i += 1) {
      const raw = rejected[i];
      expect(publicPageTarget(raw ?? '')).toBeNull();
    }
    expect(() =>
      publicPageTarget('https://user:secret@example.com/'),
    ).not.toThrow();
  });

  it('pins the first public address and rejects a mixed or reserved set', () => {
    expect(pinPublicIPv4(['93.184.216.34', '8.8.8.8'])).toBe('93.184.216.34');
    const allowed = [
      '1.1.1.1',
      '8.8.8.8',
      '9.255.255.255',
      '11.0.0.1',
      '100.63.255.255',
      '100.128.0.1',
      '126.255.255.255',
      '128.0.0.1',
      '169.253.1.1',
      '169.255.0.1',
      '172.15.255.255',
      '172.32.0.1',
      '192.0.1.1',
      '192.0.3.1',
      '192.88.98.255',
      '192.88.100.1',
      '192.167.255.255',
      '192.169.0.1',
      '198.20.0.1',
      '203.0.112.255',
      '203.0.114.1',
      '223.255.255.255',
    ];
    for (let i = 0; i < allowed.length; i += 1) {
      expect(pinPublicIPv4([allowed[i]])).toBe(allowed[i]);
    }
    const blocked = [
      '0.0.0.0',
      '0.1.2.3',
      '10.0.0.1',
      '10.255.255.255',
      '100.64.0.1',
      '100.127.255.255',
      '127.0.0.1',
      '127.0.0.2',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.0.0.8',
      '192.0.0.255',
      '192.0.2.1',
      '192.88.99.1',
      '192.168.1.1',
      '198.18.0.1',
      '198.19.255.255',
      '198.51.100.1',
      '203.0.113.10',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
      '127.000.0.1',
      '1.2.3.256',
      '::1',
      '1.2.3',
      '',
    ];
    for (let i = 0; i < blocked.length; i += 1) {
      expect(pinPublicIPv4([blocked[i]])).toBeNull();
    }
    expect(pinPublicIPv4(['8.8.8.8', '10.1.1.1'])).toBeNull();
    expect(pinPublicIPv4(['10.1.1.1', '8.8.8.8'])).toBeNull();
    expect(pinPublicIPv4([])).toBeNull();
    expect(pinPublicIPv4('8.8.8.8')).toBeNull();
    expect(pinPublicIPv4([8])).toBeNull();
  });

  it('accepts html or plain text and an identity body', () => {
    expect(pageMediaKind('text/html')).toBe('html');
    expect(pageMediaKind('Text/HTML; charset=UTF-8')).toBe('html');
    expect(pageMediaKind('application/xhtml+xml')).toBe('html');
    expect(pageMediaKind(['text/plain; charset=utf-8'])).toBe('text');
    expect(pageMediaKind(undefined)).toBeNull();
    expect(pageMediaKind('application/pdf')).toBe('pdf');
    expect(pageMediaKind('application/x-pdf')).toBe('pdf');
    expect(pageMediaKind('text/css')).toBe('text');
    expect(pageMediaKind('application/json')).toBe('text');
    expect(pageMediaKind('application/problem+json')).toBe('text');
    expect(pageMediaKind('text/csv')).toBe('text');
    expect(pageMediaKind('text/markdown')).toBe('text');
    expect(pageMediaKind('application/javascript')).toBe('text');
    expect(pageMediaKind('application/xml')).toBe('xml');
    expect(pageMediaKind('application/rss+xml')).toBe('xml');
    expect(pageMediaKind('image/svg+xml')).toBe('xml');
    expect(pageMediaKind('image/png')).toBe('image');
    expect(pageMediaKind('image/jpeg')).toBe('image');
    expect(pageMediaKind('image/webp')).toBe('image');
    expect(pageMediaKind('image/tiff')).toBe('image');
    expect(pageMediaKind('application/octet-stream')).toBeNull();
    expect(pageMediaKind('text/html, text/plain')).toBeNull();
    expect(pageMediaKind(['text/html', 'text/plain'])).toBeNull();
    expect(pageHeaderClass(undefined)).toEqual({
      state: 'absent',
      charset: 'ok',
    });
    expect(pageHeaderClass('application/octet-stream').state).toBe('open');
    expect(pageHeaderClass('application/vnd.example.note').state).toBe('open');
    expect(pageHeaderClass('text/plain; charset="UTF-8"').charset).toBe('ok');
    expect(pageHeaderClass('text/plain; charset=iso-8859-1').charset).toBe(
      'no',
    );
    expect(pageHeaderClass('text/html, text/plain').state).toBe('rejected');
    expect(pageContentCoding(undefined)).toBe('identity');
    expect(pageContentCoding('gzip')).toBe('gzip');
    expect(pageContentCoding('x-gzip')).toBe('gzip');
    expect(pageContentCoding('deflate')).toBe('deflate');
    expect(pageContentCoding('br')).toBe('br');
    expect(pageContentCoding('zstd')).toBeNull();
    expect(pageContentCoding('identity, gzip')).toBeNull();
    expect(isIdentityEncoding(undefined)).toBe(true);
    expect(isIdentityEncoding('')).toBe(true);
    expect(isIdentityEncoding(' Identity ')).toBe(true);
    expect(isIdentityEncoding(['identity'])).toBe(true);
    expect(isIdentityEncoding('gzip')).toBe(false);
    expect(isIdentityEncoding('br')).toBe(false);
    expect(isIdentityEncoding('deflate')).toBe(false);
    expect(isIdentityEncoding('identity, gzip')).toBe(false);
    expect(isIdentityEncoding(['identity', 'gzip'])).toBe(false);
    expect(declaredBodyLength(undefined, 10)).toBe('missing');
    expect(declaredBodyLength('0', 10)).toBe('ok');
    expect(declaredBodyLength('10', 10)).toBe('ok');
    expect(declaredBodyLength(10, 10)).toBe('ok');
    expect(declaredBodyLength('11', 10)).toBe('too-large');
    expect(declaredBodyLength(11, 10)).toBe('too-large');
    expect(declaredBodyLength('01', 10)).toBe('invalid');
    expect(declaredBodyLength('-1', 10)).toBe('invalid');
    expect(declaredBodyLength('12kb', 10)).toBe('invalid');
    expect(declaredBodyLength(['10'], 10)).toBe('invalid');
    expect(declaredBodyLength(1.5, 10)).toBe('invalid');
  });

  it('prefers article text and skips scripts, styles, and navigation', () => {
    const html = [
      '<!doctype html><html><head><title>Secret Title</title>',
      '<style>.x{color:red}</style></head><body>',
      '<nav>Home</nav><header>Site</header><aside>Ads</aside><footer>Copy</footer>',
      '<main><p>Main only</p><article><h1>Headline</h1>',
      '<p>Hello &amp; welcome</p><script>SECRET_SCRIPT</script>',
      '<div hidden>HIDDEN_BIT</div></article></main>',
      '<img src="https://cdn.example/a.png">',
      '<script src="https://cdn.example/app.js"></script>',
      '<!-- secret comment --></body></html>',
    ].join('');
    const article = pagePlainText('html', Buffer.from(html), 10000);
    expect(article.truncated).toBe(false);
    expect(article.text).toContain('Headline');
    expect(article.text).toContain('Hello & welcome');
    expect(article.text).not.toContain('SECRET_SCRIPT');
    expect(article.text).not.toContain('Secret Title');
    expect(article.text).not.toContain('Home');
    expect(article.text).not.toContain('Site');
    expect(article.text).not.toContain('Ads');
    expect(article.text).not.toContain('Copy');
    expect(article.text).not.toContain('HIDDEN_BIT');
    expect(article.text).not.toContain('Main only');
    expect(article.text).not.toContain('cdn.example');
    expect(article.text).not.toContain('secret comment');
    expect(article.text).not.toContain('.x{color');
    expect(
      pagePlainText(
        'html',
        Buffer.from(
          '<article><header><h1>Title</h1></header><p>Body</p><footer>Note</footer></article>',
        ),
        1000,
      ).text,
    ).toContain('Title');
    const main = pagePlainText(
      'html',
      Buffer.from(
        '<body><article></article><template><article>TEMP</article></template><nav>Skip</nav><main><p>From main</p></main></body>',
      ),
      1000,
    );
    expect(main.text).toBe('From main');
    const body = pagePlainText(
      'html',
      Buffer.from('<body><nav>Skip</nav><p>Hello</p><p>world</p></body>'),
      1000,
    );
    expect(body.text).toBe('Hello\n\nworld');
    expect(
      pagePlainText('html', Buffer.from('<p>Hello<br>there</p>'), 1000).text,
    ).toBe('Hello\nthere');
    expect(
      pagePlainText('text', Buffer.from('<article>nope</article>'), 100),
    ).toEqual({ text: '<article>nope</article>', truncated: false });
  });

  it('caps plain text on UTF-8 boundaries', () => {
    expect(pagePlainText('text', Buffer.from('Hello'), 5)).toEqual({
      text: 'Hello',
      truncated: false,
    });
    expect(pagePlainText('text', Buffer.from('Hello'), 4)).toEqual({
      text: 'Hell',
      truncated: true,
    });
    expect(pagePlainText('text', Buffer.from('aé'), 2)).toEqual({
      text: 'a',
      truncated: true,
    });
    expect(pagePlainText('text', Buffer.from('aé'), 3)).toEqual({
      text: 'aé',
      truncated: false,
    });
    expect(pagePlainText('text', Buffer.from('😀'), 3)).toEqual({
      text: '',
      truncated: true,
    });
    expect(pagePlainText('text', Buffer.from('😀'), 4)).toEqual({
      text: '😀',
      truncated: false,
    });
    const bom = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('Hi'),
    ]);
    expect(pagePlainText('text', bom, 10).text).toBe('Hi');
    expect(pagePlainText('text', Buffer.from('a\u0000b'), 10).text).toBe('ab');
    expect(
      pagePlainText('html', Buffer.from('<html><body></body></html>'), 10),
    ).toEqual({
      text: '',
      truncated: false,
    });
  });

  it('extracts XML text without expanding external entities', () => {
    const xml = [
      '<?xml version="1.0"?>',
      '<!DOCTYPE r [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>',
      '<r>Safe &amp; <child>there</child> &#65; &xxe;</r>',
      '<!-- secret comment -->',
      '<note><![CDATA[Keep <tags>]]></note>',
    ].join('');
    const text = pagePlainText('xml', Buffer.from(xml), 10000);
    expect(text.truncated).toBe(false);
    expect(text.text).toContain('Safe &');
    expect(text.text).toContain('there');
    expect(text.text).toContain('A');
    expect(text.text).toContain('Keep <tags>');
    expect(text.text).toContain('&xxe;');
    expect(text.text).not.toContain('passwd');
    expect(text.text).not.toContain('file:');
    expect(text.text).not.toContain('SYSTEM');
    expect(text.text).not.toContain('secret comment');
    expect(text.text).not.toContain('<?xml');
  });

  it('sniffs documents and refuses opaque or non-UTF-8 text', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const webp = Buffer.alloc(12);
    webp.write('RIFF', 0);
    webp.write('WEBP', 8);
    const tiff = Buffer.from([0x49, 0x49, 0x2a, 0x00]);
    const tiffBe = Buffer.from([0x4d, 0x4d, 0x00, 0x2a]);
    expect(sniffPageBinary(Buffer.from('%PDF-1.4\n'))).toBe('pdf');
    expect(sniffPageBinary(Buffer.from('\n%PDF-1.7\n'))).toBe('pdf');
    expect(sniffPageBinary(Buffer.from('See %PDF-1.4 later'))).toBeNull();
    expect(sniffPageBinary(png)).toBe('image');
    expect(sniffPageBinary(jpeg)).toBe('image');
    expect(sniffPageBinary(webp)).toBe('image');
    expect(sniffPageBinary(tiff)).toBe('image');
    expect(sniffPageBinary(tiffBe)).toBe('image');
    expect(sniffPageBinary(Buffer.from('GIF89a'))).toBeNull();
    const html = { state: 'html' as const, charset: 'ok' as const };
    const text = { state: 'text' as const, charset: 'ok' as const };
    const pdf = { state: 'pdf' as const, charset: 'ok' as const };
    const open = { state: 'open' as const, charset: 'ok' as const };
    const absent = { state: 'absent' as const, charset: 'ok' as const };
    expect(planPageBody(html, png)).toEqual({
      action: 'document',
      format: 'image',
    });
    expect(planPageBody(text, Buffer.from('%PDF-1.4'))).toEqual({
      action: 'document',
      format: 'pdf',
    });
    expect(planPageBody(pdf, Buffer.from('%PDF-1.4'))).toEqual({
      action: 'document',
      format: 'pdf',
    });
    expect(
      planPageBody(pdf, Buffer.from('<html><body><p>Hi</p></body></html>')),
    ).toEqual({ action: 'text', format: 'html', markup: 'html' });
    expect(planPageBody(pdf, Buffer.from('plain words'))).toEqual({
      action: 'text',
      format: 'text',
      markup: 'text',
    });
    expect(
      planPageBody(text, Buffer.from('<html><body>Hi</body></html>')),
    ).toEqual({
      action: 'text',
      format: 'text',
      markup: 'text',
    });
    expect(planPageBody(open, Buffer.from('{"a":1}'))).toEqual({
      action: 'text',
      format: 'text',
      markup: 'text',
    });
    expect(
      planPageBody(absent, Buffer.from('<?xml version="1.0"?><a>Hi</a>')),
    ).toEqual({
      action: 'text',
      format: 'text',
      markup: 'xml',
    });
    expect(planPageBody(html, Buffer.from('<p>Hi</p>'))).toEqual({
      action: 'text',
      format: 'html',
      markup: 'html',
    });
    expect(
      planPageBody({ state: 'xml', charset: 'ok' }, Buffer.from('<a>Hi</a>')),
    ).toEqual({
      action: 'text',
      format: 'text',
      markup: 'xml',
    });
    expect(planPageBody(pdf, Buffer.alloc(0))).toEqual({
      action: 'error',
      error: 'empty',
    });
    expect(planPageBody(pdf, Buffer.from([0x00, 0x01, 0xff]))).toEqual({
      action: 'error',
      error: 'unreadable',
    });
    expect(planPageBody(open, Buffer.from([0x00, 0x01]))).toEqual({
      action: 'error',
      error: 'type',
    });
    expect(planPageBody(text, Buffer.from('a\u0000b'))).toEqual({
      action: 'error',
      error: 'type',
    });
    expect(
      planPageBody({ state: 'text', charset: 'no' }, Buffer.from('hello')),
    ).toEqual({ action: 'error', error: 'charset' });
    expect(
      planPageBody({ state: 'pdf', charset: 'no' }, Buffer.from('%PDF-1.4')),
    ).toEqual({ action: 'document', format: 'pdf' });
    const over = Buffer.alloc(PAGE_RESPONSE_BYTE_CAP + 1, 0x61);
    expect(planPageBody(open, over)).toEqual({
      action: 'error',
      error: 'size',
    });
    expect(
      planPageBody({ state: 'rejected', charset: 'no' }, Buffer.from('hi')),
    ).toEqual({
      action: 'error',
      error: 'type',
    });
  });

  it('bounds gzip, deflate, and brotli without throwing the body', () => {
    const cap = 64;
    const exact = Buffer.alloc(cap, 0x61);
    expect(decodePageBody('identity', exact, cap)).toEqual(exact);
    expect(decodePageBody('identity', Buffer.alloc(cap + 1), cap)).toBe(
      'too-large',
    );
    expect(decodePageBody('gzip', gzipSync(exact), cap)).toEqual(exact);
    expect(
      decodePageBody('gzip', gzipSync(Buffer.alloc(cap + 1, 0x62)), cap),
    ).toBe('too-large');
    expect(decodePageBody('gzip', Buffer.from('SECRET_GZIP'), cap)).toBe(
      'unsupported',
    );
    expect(
      decodePageBody('deflate', deflateSync(Buffer.from('Hi')), 10),
    ).toEqual(Buffer.from('Hi'));
    expect(
      decodePageBody('deflate', deflateRawSync(Buffer.from('Hi')), 10),
    ).toEqual(Buffer.from('Hi'));
    expect(
      decodePageBody('br', brotliCompressSync(Buffer.from('Hi')), 10),
    ).toEqual(Buffer.from('Hi'));
    expect(decodePageBody('br', Buffer.from('nope'), 10)).toBe('unsupported');
  });
});
