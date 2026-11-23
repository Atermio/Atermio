import {
  ResolvedImportSession,
  SavedSession,
  SessionGroup,
  ThirdPartyImportSource,
} from '../types';
import { getSavedGroups, getSavedSessions, saveAllSessions, saveGroups } from './sessionStorage';

export type DuplicateStrategy = 'skip' | 'rename' | 'overwrite';

export interface ApplyThirdPartyImportOptions {
  source: ThirdPartyImportSource;
  items: ResolvedImportSession[];
  duplicateStrategy: DuplicateStrategy;
  preserveFolderHierarchy: boolean;
  targetGroupId?: string;
}

export interface ApplyThirdPartyImportResult {
  imported: number;
  updated: number;
  skipped: number;
  renamed: number;
  groupsCreated: number;
}

const SOURCE_LABELS: Record<ThirdPartyImportSource, string> = {
  securecrt: 'SecureCRT',
  xshell: 'Xshell',
  termius: 'Termius',
  mobaxterm: 'MobaXterm',
  windterm: 'WindTerm',
  electerm: 'Electerm',
  finalshell: 'FinalShell',
  xterminal: 'XTerminal',
};

/**
 * Ensures a nested folder path like "SecureCRT/Production/Web" exists as multi-level SessionGroups.
 * Returns the leaf group ID.
 */
function ensureNestedGroupPath(
  segments: string[],
  groups: SessionGroup[],
  rootParentId: string | null
): { groupId: string; created: number } {
  let parentId: string | null = rootParentId;
  let created = 0;

  for (const rawSeg of segments) {
    const seg = rawSeg.trim();
    if (!seg) continue;

    const existing = groups.find(
      (g) =>
        (g.parentId || null) === (parentId || null) &&
        g.name.trim().toLowerCase() === seg.toLowerCase()
    );
    if (existing) {
      parentId = existing.id;
      continue;
    }

    const newGroup: SessionGroup = {
      id: `group-imp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name: seg,
      collapsed: false,
      parentId,
    };
    groups.push(newGroup);
    parentId = newGroup.id;
    created += 1;
  }

  return { groupId: parentId || 'default', created };
}

function makeUniqueName(base: string, existingLower: Set<string>): string {
  let n = 2;
  while (existingLower.has(`${base} (${n})`.toLowerCase())) {
    n += 1;
  }
  return `${base} (${n})`;
}

export function applyThirdPartyImportSessions(
  options: ApplyThirdPartyImportOptions
): ApplyThirdPartyImportResult {
  const sessions = getSavedSessions();
  const groups = getSavedGroups();
  const existingNamesLower = new Set(sessions.map((s) => s.name.trim().toLowerCase()));

  let imported = 0;
  let updated = 0;
  let skipped = 0;
  let renamed = 0;
  let groupsCreated = 0;

  const sourceFolderName = SOURCE_LABELS[options.source] || options.source;
  const fixedGroupId =
    options.targetGroupId && groups.some((g) => g.id === options.targetGroupId)
      ? options.targetGroupId
      : 'default';

  for (const item of options.items) {
    const { draft, password } = item;
    if (!draft.importable) continue;

    let finalName = draft.name.trim() || draft.host;
    const nameKey = finalName.toLowerCase();
    const existingIdx = sessions.findIndex((s) => s.name.trim().toLowerCase() === nameKey);

    let overwriteIdx: number | null = null;
    if (existingIdx !== -1) {
      if (options.duplicateStrategy === 'skip') {
        skipped += 1;
        continue;
      } else if (options.duplicateStrategy === 'rename') {
        finalName = makeUniqueName(finalName, existingNamesLower);
        renamed += 1;
      } else if (options.duplicateStrategy === 'overwrite') {
        overwriteIdx = existingIdx;
      }
    }

    let resolvedGroupId = fixedGroupId;
    if (options.preserveFolderHierarchy) {
      const rawGroupPath = (draft.group || '').trim();
      const rawSegments = rawGroupPath
        .split('/')
        .map((s) => s.trim())
        .filter((s) => s && s.toLowerCase() !== 'imported');
      const fullSegments = [sourceFolderName, ...rawSegments];
      const ensured = ensureNestedGroupPath(
        fullSegments,
        groups,
        options.targetGroupId && options.targetGroupId !== '__preserve__'
          ? options.targetGroupId
          : null
      );
      resolvedGroupId = ensured.groupId;
      groupsCreated += ensured.created;
    }

    const authType: 'password' | 'key' =
      draft.authType === 'key' || draft.authType === 'certificate' ? 'key' : 'password';

    const newSession: SavedSession = {
      id:
        overwriteIdx !== null
          ? sessions[overwriteIdx].id
          : `saved-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      name: finalName,
      type: 'ssh',
      groupId: resolvedGroupId,
      host: draft.host,
      port: draft.port || 22,
      user: draft.username || undefined,
      password: password || (overwriteIdx !== null ? sessions[overwriteIdx].password : undefined),
      authType,
      keyPath: draft.keyPath || undefined,
      defaultMode: 'native',
      sshAlgorithms: 'legacy',
      tags: Array.from(new Set(['imported', ...(draft.tags || [])])),
      savedAt: Date.now(),
    };

    if (overwriteIdx !== null) {
      sessions[overwriteIdx] = newSession;
      updated += 1;
    } else {
      sessions.push(newSession);
      existingNamesLower.add(finalName.toLowerCase());
      imported += 1;
    }
  }

  if (groupsCreated > 0) {
    saveGroups(groups);
  }
  if (imported > 0 || updated > 0) {
    saveAllSessions(sessions);
    window.dispatchEvent(new CustomEvent('aiterminal_backup_imported'));
  }

  return {
    imported,
    updated,
    skipped,
    renamed,
    groupsCreated,
  };
}
