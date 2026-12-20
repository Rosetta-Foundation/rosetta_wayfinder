import { createElement, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { safeUrlTransform } from '../../utils/markdown';

/**
 * Display-time markdown for Ready Room replies.
 * Raw HTML is not turned into DOM (no rehype-raw). Images never become
 * elements, so a remote URL in markdown is not fetched. Links are limited
 * to http, https, mailto, and same-document relative URLs.
 */

const ACTIVE_ELEMENTS = [
  'script',
  'iframe',
  'object',
  'embed',
  'link',
  'meta',
  'style',
  'form',
  'button',
  'input',
  'textarea',
  'video',
  'audio',
  'source',
  'track',
];

export function isSafeHref(href: string): boolean {
  const trimmed = href.trim();
  if (trimmed.length === 0) return false;
  if (trimmed.startsWith('//')) return false;
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) return false;
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (schemeMatch === null) return true;
  const scheme = schemeMatch[1].toLowerCase();
  return scheme === 'http' || scheme === 'https' || scheme === 'mailto';
}

/** Blank `src` so an image cannot load. Other URLs go through the safe scheme list. */
export function readyRoomUrlTransform(url: string, key?: string): string {
  if (key === 'src') return '';
  const transformed = safeUrlTransform(url);
  if (isSafeHref(transformed) === false) return '';
  return transformed;
}

const components = {
  img({ alt }: { alt?: string | null }) {
    const label =
      typeof alt === 'string' && alt.trim().length > 0
        ? alt.trim()
        : 'Image omitted';
    return createElement('span', { className: 'rr-omitted-image' }, label);
  },
  a({ href, children }: { href?: string | null; children?: ReactNode }) {
    const safe = typeof href === 'string' ? href : '';
    if (isSafeHref(safe) === false) {
      return createElement('span', null, children);
    }
    return createElement(
      'a',
      { href: safe, rel: 'noreferrer noopener', target: '_blank' },
      children,
    );
  },
  table({ children }: { children?: ReactNode }) {
    return createElement(
      'div',
      { className: 'rr-table-wrap' },
      createElement('table', null, children),
    );
  },
} satisfies Components;

export function ReadyRoomMarkdown({
  markdown,
}: {
  markdown: string;
}): ReactNode {
  return createElement(
    'div',
    { className: 'rr-answer' },
    createElement(ReactMarkdown, {
      remarkPlugins: [remarkGfm],
      urlTransform: readyRoomUrlTransform,
      disallowedElements: ACTIVE_ELEMENTS,
      unwrapDisallowed: true,
      components,
      children: markdown,
    }),
  );
}
