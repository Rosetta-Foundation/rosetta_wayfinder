/**
 * Find opt-in choices only in the current user message. Strip prose/Markdown
 * punctuation and fragments, not query parameters. The page repository must
 * independently verify the destination and DNS answer before any connection.
 */
export function messageLinks(message: string): string[] {
  const links = new Set<string>();
  for (const [match] of message.matchAll(
    /\bhttps:\/\/[^\s<>"'`\\\u0000-\u001f]+/gi,
  )) {
    let raw = match.replace(/[.,;:!?\]}]+$/, '');
    const opens = raw.split('(').length;
    let closes = raw.split(')').length;
    while (raw.endsWith(')') && closes > opens) {
      raw = raw.slice(0, -1);
      closes -= 1;
    }
    try {
      const url = new URL(raw);
      url.hash = '';
      if (
        url.username === '' &&
        url.password === '' &&
        url.port === '' &&
        url.href.length <= 2048 &&
        /\.[a-z]{2,}$/i.test(url.hostname) &&
        !/\.(local|localhost|internal|invalid|test|onion)$/i.test(url.hostname)
      )
        links.add(url.href);
    } catch {
      // An incomplete pasted link is still a valid chat message.
    }
  }
  return [...links];
}
