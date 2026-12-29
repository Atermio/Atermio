import { describe, expect, it } from 'vitest';
import {
  compareSessionNaturalTieBreak,
  scoreFieldMatch,
  scoreSessionSearch,
} from '../sessionSearch';

describe('sessionSearch relevance ranking', () => {
  it('ranks exact IP match (10.0.1.1) strictly ahead of longer prefix or substring IPs (10.0.1.15, 10.0.1.100, 110.0.1.1)', () => {
    const sessions = [
      { id: 's15', name: 'Web 15', host: '10.0.1.15', type: 'ssh' },
      { id: 's100', name: 'DB 100', host: '10.0.1.100', type: 'ssh' },
      { id: 's110', name: 'Edge', host: '110.0.1.1', type: 'ssh' },
      { id: 's1', name: 'Core Gateway', host: '10.0.1.1', type: 'ssh' },
      { id: 's1-named', name: '10.0.1.1 - Core', host: '10.0.1.1', type: 'ssh' },
      { id: 's1-note', name: 'Proxy for 10.0.1.1', host: '192.168.1.9', type: 'ssh' },
      { id: 'unrelated', name: 'Other', host: '172.16.0.2', type: 'ssh' },
    ];

    const ranked = sessions
      .map((s) => ({ s, score: scoreSessionSearch(s, '10.0.1.1') }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || compareSessionNaturalTieBreak(a.s, b.s))
      .map((x) => x.s.id);

    // Unrelated session is excluded
    expect(ranked).not.toContain('unrelated');
    // Both exact host matches rank strictly first (with dual host+name match first)
    expect(ranked[0]).toBe('s1-named');
    expect(ranked[1]).toBe('s1');
    // Exact boundary token match in name beats non-boundary prefix match `10.0.1.15`
    expect(ranked[2]).toBe('s1-note');
    // Prefix matches follow in shorter/natural order before substring `110.0.1.1`
    expect(ranked[3]).toBe('s15');
    expect(ranked[4]).toBe('s100');
    expect(ranked[5]).toBe('s110');
  });

  it('supports user@host, host:port, and multi-token AND queries', () => {
    const s1 = { name: 'Prod API', host: '10.0.1.1', user: 'root', port: 22, type: 'ssh' };
    const s15 = { name: 'Prod API 15', host: '10.0.1.15', user: 'root', port: 22, type: 'ssh' };

    expect(scoreSessionSearch(s1, 'root@10.0.1.1')).toBeGreaterThan(
      scoreSessionSearch(s15, 'root@10.0.1.1')
    );
    expect(scoreSessionSearch(s1, 'prod 10.0.1.1')).toBeGreaterThan(
      scoreSessionSearch(s15, 'prod 10.0.1.1')
    );
    expect(scoreSessionSearch(s1, 'prod 10.0.1.99')).toBe(0);
  });

  it('distinguishes boundary-delimited tokens from mid-number prefix matches', () => {
    expect(scoreFieldMatch('10.0.1.1', '10.0.1.1', 10)).toBeGreaterThan(
      scoreFieldMatch('10.0.1.1 - Gateway', '10.0.1.1', 10)
    );
    expect(scoreFieldMatch('10.0.1.1 - Gateway', '10.0.1.1', 10)).toBeGreaterThan(
      scoreFieldMatch('10.0.1.15', '10.0.1.1', 10)
    );
    expect(scoreFieldMatch('10.0.1.15', '10.0.1.1', 10)).toBeGreaterThan(
      scoreFieldMatch('110.0.1.1', '10.0.1.1', 10)
    );
  });
});
