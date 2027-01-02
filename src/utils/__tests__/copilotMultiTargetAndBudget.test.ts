import { describe, expect, it } from 'vitest';
import {
  buildCopilotTargetCatalog,
  copilotTargetToSession,
  extractAtMentionQuery,
  filterCopilotTargets,
} from '../copilotTargets';
import { compactCopilotApiHistory } from '../aiContextBudget';
import type { SavedSession, Session } from '../../types';

describe('Copilot @ multi-session targeting and history compaction', () => {
  it('merges open sessions and unopened saved sessions while deduplicating open savedIds and skipping GUI-only hosts', () => {
    const openSessions: Session[] = [
      { id: 'local-1', name: 'Local', type: 'local', active: true, connectionStatus: 'connected' },
      {
        id: 'ssh-tab-1',
        savedId: 'saved-web-1',
        name: 'web-01',
        type: 'ssh',
        host: '10.0.1.10',
        user: 'root',
        active: false,
        connectionStatus: 'connected',
      },
      { id: 'rdp-1', name: 'win-rdp', type: 'rdp', host: '10.0.1.31', active: false, connectionStatus: 'connected' },
    ];
    const savedSessions: SavedSession[] = [
      {
        id: 'saved-web-1',
        name: 'web-01',
        type: 'ssh',
        host: '10.0.1.10',
        user: 'root',
        savedAt: 1700000000000,
      },
      {
        id: 'saved-web-2',
        name: 'web-02',
        type: 'ssh',
        host: '10.0.1.11',
        user: 'ops',
        password: 'secret',
        savedAt: 1700000000001,
      },
      {
        id: 'saved-vnc-1',
        name: 'desktop-vnc',
        type: 'vnc',
        host: '10.0.2.200',
        savedAt: 1700000000002,
      },
    ];

    const catalog = buildCopilotTargetCatalog(openSessions, savedSessions);
    expect(catalog.map((c) => `${c.id}:${c.isOpen}`)).toEqual([
      'local-1:true',
      'ssh-tab-1:true',
      'saved-web-2:false',
    ]);

    const headlessSession = copilotTargetToSession(catalog[2]);
    expect(headlessSession.id).toBe('saved-web-2');
    expect(headlessSession.host).toBe('10.0.1.11');
    expect(headlessSession.password).toBe('secret');

    const matches = filterCopilotTargets(catalog, '10.0.1');
    expect(matches.map((m) => m.name)).toEqual(['web-01', 'web-02']);
  });

  it('extracts @ mention queries cleanly without falsely triggering on email addresses', () => {
    expect(extractAtMentionQuery('@web', 4)).toEqual({ query: 'web', start: 0, end: 4 });
    expect(extractAtMentionQuery('check nginx @10.0', 17)).toEqual({
      query: '10.0',
      start: 12,
      end: 17,
    });
    expect(extractAtMentionQuery('contact ops@example.com', 23)).toBeNull();
    expect(extractAtMentionQuery('restart @', 9)).toEqual({ query: '', start: 8, end: 9 });
  });

  it('automatically compacts long Copilot conversation histories while keeping recent turns intact', () => {
    const turns = Array.from({ length: 20 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Turn ${i + 1}: checking service status and logs`,
    }));

    const { messages, compactedCount } = compactCopilotApiHistory(turns, {
      maxMessages: 12,
      keepRecent: 6,
      lang: 'en-US',
    });

    expect(compactedCount).toBe(14);
    expect(messages).toHaveLength(7);
    expect(messages[0].content).toContain('Compacted summary of 14 earlier conversation turn(s)');
    expect(messages[6].content).toBe('Turn 20: checking service status and logs');
  });
});
