import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import {
  LOCAL_IMAGE_BYTE_CAP,
  imageSignatureMatches,
  messageImagePaths,
} from '../ready-room/utils/image-paths';

const SHOT = `Screenshot 2026-12-13 at 4.50.12\u202FPM.png`;

describe('message image paths', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('does not touch the filesystem when a path is only mentioned', () => {
    const openSync = jest.spyOn(fs, 'openSync');
    const readSync = jest.spyOn(fs, 'readFileSync');
    const lstatSync = jest.spyOn(fs, 'lstatSync');
    const open = jest.spyOn(fsPromises, 'open');
    const readFile = jest.spyOn(fsPromises, 'readFile');
    const lstat = jest.spyOn(fsPromises, 'lstat');
    expect(messageImagePaths('/Users/nobody/Desktop/missing file.png')).toEqual(
      ['/Users/nobody/Desktop/missing file.png'],
    );
    expect(openSync).not.toHaveBeenCalled();
    expect(readSync).not.toHaveBeenCalled();
    expect(lstatSync).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
    expect(lstat).not.toHaveBeenCalled();
  });

  it('collects Mac paths, quotes, escapes, screenshots, and local file URLs', () => {
    const encodedShot = encodeURIComponent(SHOT);
    const message = [
      'see ~/Desktop/a.png, "/Users/a/Downloads/My File.jpg"',
      `and '/Users/a/Pictures/${SHOT}'`,
      `plus \`~/Documents/c.webp\` and /Users/a/Desktop/My\\ File.png`,
      `file:///Users/a/Desktop/${encodedShot}`,
      'file://localhost/Users/a/Documents/d.JPEG',
      'FILE:///Users/a/Desktop/a.PNG',
    ].join('\n');
    expect(messageImagePaths(message)).toEqual([
      '~/Desktop/a.png',
      '/Users/a/Downloads/My File.jpg',
      `/Users/a/Pictures/${SHOT}`,
      '~/Documents/c.webp',
      '/Users/a/Desktop/My File.png',
      `/Users/a/Desktop/${SHOT}`,
      '/Users/a/Documents/d.JPEG',
      '/Users/a/Desktop/a.PNG',
    ]);
  });

  it('deduplicates decoded references and keeps the first form', () => {
    const message = [
      '/Users/a/Desktop/My File.png',
      '"/Users/a/Desktop/My File.png"',
      'file:///Users/a/Desktop/My%20File.png',
      '/Users/a/Desktop/My\\ File.png',
      '~/Desktop/My File.png',
    ].join('\n');
    expect(messageImagePaths(message)).toEqual([
      '/Users/a/Desktop/My File.png',
      '~/Desktop/My File.png',
    ]);
  });

  it('keeps spaces, narrow spaces, and duplicate screenshot suffixes inside the name', () => {
    const named = `/Users/a/Desktop/${SHOT.replace('.png', ' (2).png')}`;
    const older =
      '/Users/a/Desktop/Screenshot 2026-12-13 at 4.50.12\u00A0PM.png';
    expect(messageImagePaths(`Saved ${named}. Also ${older} today.`)).toEqual([
      named,
      older,
    ]);
    expect(messageImagePaths('~/Desktop/My Screenshot\\ (2).png')).toEqual([
      '~/Desktop/My Screenshot (2).png',
    ]);
  });

  it('ignores non-images, remote files, queries, traversal, and hidden names', () => {
    const secret = 'token-secret';
    const message = [
      'https://example.com/Users/a/Desktop/a.png',
      '/Users/a/Desktop/notes.txt',
      '/Users/a/Desktop/anim.gif',
      '/users/a/Desktop/a.png',
      'file://evil.example/Users/a/Desktop/a.png',
      `file:///Users/a/Desktop/a.png?${secret}=1`,
      'file:///Users/a/Desktop/a.png#fragment',
      'file://user:pass@localhost/Users/a/Desktop/a.png',
      'file:///Users/a/Desktop/foo/%2e%2e/Secret/a.png',
      '/Users/a/Desktop/../Secret/a.png',
      '/Users/a/Desktop/.secret/a.png',
      '/Users/a/.ssh/id_rsa.png',
      '~/Desktop/id_rsa.png',
      '~/Desktop/secret.pem.png',
      'plain sentence',
      '',
    ].join('\n');
    expect(messageImagePaths(message)).toEqual([]);
    expect(messageImagePaths(message).join('\n')).not.toContain(secret);
    expect(messageImagePaths('~/Desktop/keyboard.png')).toEqual([
      '~/Desktop/keyboard.png',
    ]);
    expect(messageImagePaths('~/Library/Caches/a.png')).toEqual([
      '~/Library/Caches/a.png',
    ]);
    expect(messageImagePaths('')).toEqual([]);
  });
});

describe('image signatures', () => {
  it('accepts a PNG, JPEG, or WebP header and nothing else', () => {
    expect(LOCAL_IMAGE_BYTE_CAP).toBe(16 * 1024 * 1024);
    const png = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    expect(imageSignatureMatches(png, 'image/png')).toBe(true);
    expect(imageSignatureMatches(png, 'image/jpeg')).toBe(false);
    expect(imageSignatureMatches(png.subarray(0, 7), 'image/png')).toBe(false);
    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff]);
    expect(imageSignatureMatches(jpeg, 'image/jpeg')).toBe(true);
    expect(
      imageSignatureMatches(Uint8Array.from([0xff, 0xd8]), 'image/jpeg'),
    ).toBe(false);
    const webp = Uint8Array.from([
      0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
    ]);
    expect(imageSignatureMatches(webp, 'image/webp')).toBe(true);
    const wave = Uint8Array.from([
      0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45,
    ]);
    expect(imageSignatureMatches(wave, 'image/webp')).toBe(false);
    expect(
      imageSignatureMatches(
        Uint8Array.from(Buffer.from('GIF89a')),
        'image/png',
      ),
    ).toBe(false);
    expect(
      imageSignatureMatches(Uint8Array.from(Buffer.from('%PDF')), 'image/jpeg'),
    ).toBe(false);
  });
});
