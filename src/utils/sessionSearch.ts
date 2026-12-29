/**
 * Relevance-ranked session search engine.
 *
 * Ensures exact host/name matches (e.g. searching `10.0.1.1`) always rank strictly ahead of
 * longer prefix or substring matches (`10.0.1.15`, `10.0.1.100`, `110.0.1.1`), while supporting
 * single-query and space-separated multi-token filtering across Sidebar, Session Manager, and
 * open-tab overview search boxes.
 */

export interface SearchableSessionFields {
  name?: string;
  host?: string;
  user?: string;
  port?: number | string;
  type?: string;
  serialPort?: string;
  jumpHost?: string;
  groupPath?: string;
  tags?: string[];
}

function isAlphaNum(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122)   // a-z
  );
}

/**
 * Scores how closely a single field matches `query` (higher = better; `0` = no match).
 *
 * Ranking hierarchy:
 * 1. Exact whole-field match (`"10.0.1.1"` === `"10.0.1.1"`)
 * 2. Exact boundary-delimited token match at field start (`"10.0.1.1 - Core"`)
 * 3. Exact boundary-delimited token match inside field (`"Core 10.0.1.1"`, `"root@10.0.1.1:22"`)
 * 4. Field prefix match (`"10.0.1.15"` for `"10.0.1.1"`, preferring shorter suffixes)
 * 5. Token-start prefix match inside field (`"prod-10.0.1.15"`)
 * 6. General substring match (`"110.0.1.1"`)
 */
export function scoreFieldMatch(rawText: string | undefined | null, query: string, weight: number): number {
  if (!rawText || !query) return 0;
  const text = rawText.trim().toLowerCase();
  if (!text) return 0;

  if (text === query) {
    return weight * 1000;
  }

  const firstIdx = text.indexOf(query);
  if (firstIdx === -1) return 0;

  let bestExactBoundaryIdx = -1;
  let bestStartBoundaryIdx = -1;

  let pos = firstIdx;
  while (pos !== -1) {
    const prev = pos > 0 ? text[pos - 1] : undefined;
    const next = pos + query.length < text.length ? text[pos + query.length] : undefined;
    const startOk = !isAlphaNum(prev);
    const endOk = !isAlphaNum(next);

    if (startOk && endOk) {
      bestExactBoundaryIdx = pos;
      break;
    }
    if (startOk && bestStartBoundaryIdx === -1) {
      bestStartBoundaryIdx = pos;
    }
    pos = text.indexOf(query, pos + 1);
  }

  const lengthPenalty = Math.min(text.length - query.length, 99);

  if (bestExactBoundaryIdx === 0) {
    return weight * 850 - lengthPenalty;
  }
  if (bestExactBoundaryIdx > 0) {
    return weight * 750 - Math.min(bestExactBoundaryIdx, 50) - Math.floor(lengthPenalty / 4);
  }
  if (firstIdx === 0) {
    return weight * 500 - lengthPenalty;
  }
  if (bestStartBoundaryIdx > 0) {
    return weight * 350 - Math.min(bestStartBoundaryIdx, 50) - Math.floor(lengthPenalty / 4);
  }
  return weight * 200 - Math.min(firstIdx, 50) - Math.floor(lengthPenalty / 4);
}

function scoreSingleTermAgainstSession(fields: SearchableSessionFields, term: string): number {
  const host = (fields.host || '').trim();
  const port = fields.port !== undefined && fields.port !== null && fields.port !== '' ? String(fields.port) : '';
  const user = (fields.user || '').trim();
  const hostWithPort = host && port ? `${host}:${port}` : host;
  const userAtHost = user && host ? `${user}@${host}` : '';
  const fullEndpoint = user && hostWithPort ? `${user}@${hostWithPort}` : hostWithPort;

  const scores: number[] = [
    scoreFieldMatch(host, term, 12),
    scoreFieldMatch(fields.serialPort, term, 12),
    scoreFieldMatch(fields.name, term, 11),
    scoreFieldMatch(userAtHost, term, 9),
    scoreFieldMatch(hostWithPort, term, 9),
    scoreFieldMatch(fullEndpoint, term, 8),
    scoreFieldMatch(fields.groupPath, term, 7),
    scoreFieldMatch(user, term, 6),
    scoreFieldMatch(fields.jumpHost, term, 5),
    scoreFieldMatch(port, term, 4),
    scoreFieldMatch(fields.type, term, 4),
  ];

  if (fields.tags && fields.tags.length > 0) {
    for (const tag of fields.tags) {
      scores.push(scoreFieldMatch(tag, term, 7));
    }
  }

  let primary = 0;
  let secondary = 0;
  for (const s of scores) {
    if (s > primary) {
      secondary = primary;
      primary = s;
    } else if (s > secondary) {
      secondary = s;
    }
  }
  if (primary === 0) return 0;
  // Tie-break slightly in favor of sessions that match in multiple fields (e.g. both host & name)
  return primary + Math.floor(secondary / 100);
}

/**
 * Computes an overall relevance score for a session against a raw user query (`0` = does not match).
 * Supports both contiguous queries (`10.0.1.1`) and multi-word AND queries (`prod 10.0.1.1`).
 */
export function scoreSessionSearch(fields: SearchableSessionFields, rawQuery: string): number {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return 1;

  const directScore = scoreSingleTermAgainstSession(fields, q);
  if (directScore > 0) {
    return directScore;
  }

  const terms = q.split(/\s+/).filter(Boolean);
  if (terms.length <= 1) {
    return 0;
  }

  let total = 0;
  for (const term of terms) {
    const termScore = scoreSingleTermAgainstSession(fields, term);
    if (termScore === 0) return 0;
    total += termScore;
  }
  return Math.floor(total / terms.length);
}

/**
 * Natural numeric comparator for tie-breaking equally relevant sessions (`10.0.1.10` before `10.0.1.15` before `10.0.1.100`).
 */
export function compareSessionNaturalTieBreak(
  a: { host?: string; serialPort?: string; name?: string },
  b: { host?: string; serialPort?: string; name?: string }
): number {
  const hostA = (a.host || a.serialPort || '').trim();
  const hostB = (b.host || b.serialPort || '').trim();
  if (hostA && hostB && hostA !== hostB) {
    return hostA.localeCompare(hostB, undefined, { numeric: true, sensitivity: 'base' });
  }
  return (a.name || '').localeCompare(b.name || '', undefined, {
    numeric: true,
    sensitivity: 'base',
  });
}
