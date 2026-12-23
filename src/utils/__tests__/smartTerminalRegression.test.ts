import { beforeEach, describe, expect, it } from 'vitest';
import type { Session } from '../../types';
import { isAiIntent } from '../aiIntent';
import {
  parseStructuredCommandOutput,
  parseHumanSizeToBytes,
  getStructuredCardPreference,
  setStructuredCardPreference,
  buildStructuredRowActions,
  compareStructuredCells,
  countVlanPorts,
  formatStructuredAsCsv,
  isVlanPortsHeader,
  STRUCTURED_CARD_PREFS_KEY,
} from '../structuredOutput';
import {
  CanvasBufferSync,
  canSafelyFitTerminal,
  findFullscreenRedrawStart,
  shouldReanchorFullscreenHistory,
} from '../canvasBufferSync';
import {
  confirmPromptRequiresExplicitChoice,
  looksLikeStandaloneInteractivePrompt,
  mergeStreamOutputChunks,
} from '../streamChunkMerger';
import {
  appendCtrlCMarker,
  detectInlineShellRead,
  detectInteractivePromptInfo,
  formatTerminalColumns,
  isCommandNotFoundOutput,
  isNonErrorNonZeroExit,
} from '../streamExecutionHelpers';
import {
  buildLocalBreadcrumbs,
  buildRemoteBreadcrumbs,
  formatBytes,
  formatFileTime,
  formatPermissions,
  formatSpeed,
  resolveRemoteParentPath,
} from '../fileManagerHelpers';
import { splitMultilineShellCommands } from '../interactiveCommands';
import {
  DEFAULT_VISIBLE_BLOCKS,
  computeBlockWindow,
  findLastBlockTypeIndices,
} from '../blockWindow';
import { keyTokensToBytes } from '../replSession';
import {
  detectLanguageFromFilename,
  getLanguageBadgeLabel,
  highlightEditorCode,
  highlightEditorLines,
  computeEditorHighlightWindow,
} from '../codeHighlighter';
import { setLanguage, t, translations } from '../i18n';
import {
  addGroup,
  addSavedSession,
  batchDeleteSavedSessions,
  batchMoveSessionsToGroup,
  deleteGroup,
  getGroupFullPath,
  getSavedGroups,
  getSavedSessions,
  updateGroupColor,
} from '../sessionStorage';
import {
  STORAGE_KEY_AI_PROVIDER_PROFILES,
  getSavedProviderProfiles,
  saveAllProviderProfiles,
  upsertProviderProfile,
} from '../aiProviders';
import { getInboundMcpConfig, saveInboundMcpConfig } from '../aiEcosystem';
import { ENC_V2_PREFIX, clearVaultMemoryCache, rememberVaultPair } from '../vault';
import {
  buildTargetEnvironmentDescription,
  extractProgressPercent,
  stripTrailingDuplicatePromptLine,
} from '../streamHelpers';
import { evaluateScrollTransition } from '../../hooks/useStreamAutoScroll';
import { renderTerminalColorizedOutput } from '../terminalColorizer';
import {
  SSH_HOST_KEY_POLICY_KEY,
  applyPortableAiConfig,
  applyPortablePreferences,
  collectPortableAiConfig,
  collectPortablePreferences,
  getSshHostKeyPolicy,
  mergePortablePreferences,
  normalizeSshHostKeyPolicy,
  setSshHostKeyPolicy,
} from '../preferencesSync';
import { applyBackupData, collectCurrentBackupData, createBackupFile, parseBackupFile } from '../backup';

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
}

describe('Smart Terminal Regression Suite (Round 1)', () => {
  describe('RP-02 / RP-03 / RP-06: CanvasBufferSync hydration & dedup', () => {
    it('preserves ALL queued unsequenced string chunks arriving before hydration (never collapsing onto seq=1)', () => {
      const sync = new CanvasBufferSync();
      expect(sync.pushLive('chunk-1')).toBeNull();
      expect(sync.pushLive('chunk-2')).toBeNull();
      expect(sync.pushLive('chunk-3')).toBeNull();

      const { seed, replayChunks } = sync.hydrate({ data: 'banner\r\n', seq: 5 }, '');
      expect(seed).toBe('banner\r\n');
      expect(replayChunks).toEqual(['chunk-1', 'chunk-2', 'chunk-3']);
      expect(sync.isHydrated()).toBe(true);
      expect(sync.pushLive('chunk-4')).toBe('chunk-4');
    });

    it('deduplicates sequenced chunks covered by snapshot seq and replays strictly newer chunks only', () => {
      const sync = new CanvasBufferSync();
      sync.pushLive({ data: 'old-frame-4', seq: 4 });
      sync.pushLive({ data: 'covered-frame-5', seq: 5 });
      sync.pushLive({ data: 'new-frame-6', seq: 6 });
      sync.pushLive({ data: 'new-frame-7', seq: 7 });

      const { seed, replayChunks } = sync.hydrate({ data: 'snap-up-to-5', seq: 5 }, 'ignored-fallback');
      expect(seed).toBe('snap-up-to-5');
      expect(replayChunks).toEqual(['new-frame-6', 'new-frame-7']);
      expect(sync.getLastAppliedSeq()).toBe(7);

      // Late duplicate arriving post-hydration is dropped
      expect(sync.pushLive({ data: 'dup-7', seq: 7 })).toBeNull();
      expect(sync.pushLive({ data: 'live-8', seq: 8 })).toBe('live-8');
    });

    it('avoids duplicating opening frame when backend snapshot is empty and initialData matches queued chunk 1', () => {
      const sync = new CanvasBufferSync();
      sync.pushLive({ data: 'mysql> ', seq: 1 });
      sync.pushLive({ data: 'SHOW DATABASES;', seq: 2 });

      const { seed, replayChunks } = sync.hydrate({ data: '', seq: 0 }, 'mysql> ');
      expect(seed).toBe('mysql> ');
      expect(replayChunks).toEqual(['SHOW DATABASES;']);
    });
  });

  describe('AI-02: Canvas AI Dock key token encoder', () => {
    it('translates standard TUI key sequences cleanly without JSON leakage', () => {
      expect(keyTokensToBytes(':wq<Enter>')).toBe(':wq\r');
      expect(keyTokensToBytes('<Esc>:q!<Enter>')).toBe('\x1b:q!\r');
      expect(keyTokensToBytes('<Ctrl+C>')).toBe('\x03');
      expect(keyTokensToBytes('<Up><Down><Tab>')).toBe('\x1b[A\x1b[B\t');
    });
  });

  describe('UI-04: File Manager editor language detection', () => {
    it('detects common ops, config, script, and source file types accurately', () => {
      expect(detectLanguageFromFilename('/etc/nginx/nginx.conf')).toBe('nginx');
      expect(detectLanguageFromFilename('/etc/supervisor/supervisord.ini')).toBe('conf');
      expect(detectLanguageFromFilename('Dockerfile')).toBe('dockerfile');
      expect(detectLanguageFromFilename('deploy.sh')).toBe('bash');
      expect(detectLanguageFromFilename('apmt540.4gl')).toBe('code');
      expect(detectLanguageFromFilename('schema.sql')).toBe('sql');
      expect(detectLanguageFromFilename('src/main.rs')).toBe('rust');
      expect(detectLanguageFromFilename('app.tsx')).toBe('typescript');
      expect(detectLanguageFromFilename('config.yaml')).toBe('yaml');
      expect(detectLanguageFromFilename('pom.xml')).toBe('xml');
      expect(detectLanguageFromFilename('server.log')).toBe('log');
      expect(getLanguageBadgeLabel('typescript')).toBe('TS');
      expect(getLanguageBadgeLabel('sql')).toBe('SQL');
    });
  });

  describe('UI-02 / AGENTS §4: Session storage colors, batch ops & recursive group deletion', () => {
    beforeEach(() => {
      Object.defineProperty(globalThis, 'localStorage', {
        value: new MemoryStorage(),
        configurable: true,
        writable: true,
      });
    });

    it('persists and resets custom group folder colors cleanly', () => {
      const grp = addGroup('Production ERP');
      updateGroupColor(grp.id, '#38bdf8');
      expect(getSavedGroups().find((g) => g.id === grp.id)?.color).toBe('#38bdf8');

      updateGroupColor(grp.id, undefined);
      expect(getSavedGroups().find((g) => g.id === grp.id)?.color).toBeUndefined();
    });

    it('supports batch move & batch delete without mutating untouched sessions', () => {
      const targetGroup = addGroup('Databases');
      const s1 = addSavedSession({ name: 'DB-1', type: 'ssh', host: '10.0.0.1', port: 22, user: 'root', groupId: 'default' });
      const s2 = addSavedSession({ name: 'DB-2', type: 'ssh', host: '10.0.0.2', port: 22, user: 'ops', groupId: 'default' });
      const s3 = addSavedSession({ name: 'Keep', type: 'ssh', host: '10.0.0.3', port: 22, user: 'admin', groupId: 'default' });

      batchMoveSessionsToGroup([s1.id, s2.id], targetGroup.id);
      const afterMove = getSavedSessions();
      expect(afterMove.find((s) => s.id === s1.id)?.groupId).toBe(targetGroup.id);
      expect(afterMove.find((s) => s.id === s2.id)?.groupId).toBe(targetGroup.id);
      expect(afterMove.find((s) => s.id === s3.id)?.groupId).toBe('default');

      batchDeleteSavedSessions([s1.id]);
      const afterDelete = getSavedSessions();
      expect(afterDelete.some((s) => s.id === s1.id)).toBe(false);
      expect(afterDelete.some((s) => s.id === s2.id)).toBe(true);
      expect(afterDelete.some((s) => s.id === s3.id)).toBe(true);
    });

    it('recursively deletes nested subgroups and safely relocates child sessions to default', () => {
      const parent = addGroup('Cloud');
      const child = addGroup('Prod', parent.id);
      const sess = addSavedSession({ name: 'Node-A', type: 'ssh', host: '10.1.1.1', port: 22, groupId: child.id });

      expect(getGroupFullPath(child.id, getSavedGroups())).toBe('Cloud / Prod');

      deleteGroup(parent.id);
      const groups = getSavedGroups();
      expect(groups.some((g) => g.id === parent.id)).toBe(false);
      expect(groups.some((g) => g.id === child.id)).toBe(false);
      expect(getSavedSessions().find((s) => s.id === sess.id)?.groupId).toBe('default');
    });
  });

  describe('AGENTS §1.2: Strict zh-CN / en-US bilingual dictionary parity', () => {
    it('contains identical translation key sets in zh-CN and en-US', () => {
      const zhKeys = Object.keys(translations['zh-CN']).sort();
      const enKeys = Object.keys(translations['en-US']).sort();
      const missingInEn = zhKeys.filter((k) => !Object.prototype.hasOwnProperty.call(translations['en-US'], k));
      const missingInZh = enKeys.filter((k) => !Object.prototype.hasOwnProperty.call(translations['zh-CN'], k));
      expect(missingInEn).toEqual([]);
      expect(missingInZh).toEqual([]);
    });
  });

  describe('Round 2 Security: Vault-encrypted AI provider keys & Inbound MCP bearer token', () => {
    beforeEach(() => {
      clearVaultMemoryCache();
      Object.defineProperty(globalThis, 'localStorage', {
        value: new MemoryStorage(),
        configurable: true,
        writable: true,
      });
    });

    it('never persists AI provider API keys in plaintext and decrypts transparently on read', () => {
      const secretKey = 'sk-round2-ultra-secret-api-key-999';
      upsertProviderProfile({
        providerId: 'openai',
        apiKey: secretKey,
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o',
      });

      const rawStorage = localStorage.getItem(STORAGE_KEY_AI_PROVIDER_PROFILES) || '';
      expect(rawStorage).not.toContain(secretKey);
      expect(rawStorage).toContain('enc:v');

      const profiles = getSavedProviderProfiles();
      expect(profiles.openai?.apiKey).toBe(secretKey);
    });

    it('preserves un-hydrated enc:v2: provider API keys when saving before Vault finishes hydrating', () => {
      const fakeCipher = `${ENC_V2_PREFIX}opaque-ciphertext-provider`;
      localStorage.setItem(
        STORAGE_KEY_AI_PROVIDER_PROFILES,
        JSON.stringify({
          deepseek: {
            providerId: 'deepseek',
            apiKey: fakeCipher,
            baseUrl: 'https://api.deepseek.com/v1',
            model: 'deepseek-chat',
          },
        })
      );

      // Before Vault hydrates, reading returns '' for enc:v2:, and saving without changing key must NOT wipe it
      expect(getSavedProviderProfiles().deepseek?.apiKey).toBe('');
      saveAllProviderProfiles({
        deepseek: {
          providerId: 'deepseek',
          apiKey: '',
          baseUrl: 'https://api.deepseek.com/v1',
          model: 'deepseek-reasoner',
        },
      });
      const rawAfter = JSON.parse(localStorage.getItem(STORAGE_KEY_AI_PROVIDER_PROFILES) || '{}');
      expect(rawAfter.deepseek.apiKey).toBe(fakeCipher);

      // Once Vault populates cache, plaintext decrypts immediately
      rememberVaultPair(fakeCipher, 'sk-deepseek-restored');
      expect(getSavedProviderProfiles().deepseek?.apiKey).toBe('sk-deepseek-restored');
    });

    it('encrypts Inbound MCP bearer_token at rest and never overwrites un-hydrated enc:v2: token with a new random one', () => {
      const token = 'ait_mcp_round2_deterministic_token_abc123';
      saveInboundMcpConfig({
        enabled: true,
        port: 17380,
        bearer_token: token,
        require_auth: true,
        skip_approval: false,
      });

      const rawStorage = localStorage.getItem('atermio_inbound_mcp_config') || '';
      expect(rawStorage).not.toContain(token);
      expect(rawStorage).toContain('enc:v');
      expect(getInboundMcpConfig().bearer_token).toBe(token);

      // Simulate cold start with un-hydrated enc:v2: token
      const fakeCipher = `${ENC_V2_PREFIX}opaque-mcp-token-cipher`;
      localStorage.setItem(
        'atermio_inbound_mcp_config',
        JSON.stringify({
          enabled: true,
          port: 17380,
          bearer_token: fakeCipher,
          require_auth: true,
          skip_approval: false,
        })
      );
      // Reading before Vault hydrates returns '' (never invents a new random token)
      expect(getInboundMcpConfig().bearer_token).toBe('');
      // Saving unrelated toggle before Vault hydrates preserves enc:v2: token
      saveInboundMcpConfig({
        enabled: true,
        port: 17381,
        bearer_token: '',
        require_auth: true,
        skip_approval: false,
      });
      const rawPreserved = JSON.parse(localStorage.getItem('atermio_inbound_mcp_config') || '{}');
      expect(rawPreserved.bearer_token).toBe(fakeCipher);

      rememberVaultPair(fakeCipher, token);
      expect(getInboundMcpConfig().bearer_token).toBe(token);
    });
  });

  describe('Round 3: Batch-pasted # comments & Fullscreen top scrollback history re-anchor', () => {
    it('preserves standalone # comment lines in exact order during multiline batch paste', () => {
      const script = [
        '# Step 1: Check disk usage',
        'df -h',
        '',
        '# Step 2: Check memory',
        'free -m',
      ].join('\n');

      expect(splitMultilineShellCommands(script)).toEqual([
        '# Step 1: Check disk usage',
        'df -h',
        '# Step 2: Check memory',
        'free -m',
      ]);

      // Comment + single command still splits cleanly so comment renders above command
      expect(splitMultilineShellCommands('# Quick check\nuptime')).toEqual([
        '# Quick check',
        'uptime',
      ]);
    });

    it('keeps # comments inside compound blocks/heredocs intact and avoids merging bg jobs with comments', () => {
      const compound = [
        '# Header comment',
        'if true; then',
        '  # Inner comment',
        '  echo ok',
        'fi',
      ].join('\n');
      expect(splitMultilineShellCommands(compound)).toEqual([
        '# Header comment',
        'if true; then\n  # Inner comment\n  echo ok\nfi',
      ]);

      const bgWithComment = [
        'sleep 5 &',
        '# wait for something unrelated',
        'echo done',
      ].join('\n');
      expect(
        splitMultilineShellCommands(bgWithComment, { preserveBackgroundGroups: true })
      ).toEqual(['sleep 5 &', '# wait for something unrelated', 'echo done']);
    });

    it('re-anchors fullscreen primary-buffer TUI (top) ONLY on true full-screen clear (never delta CSI H)', () => {
      // Bare delta `CSI H` (3s `top` refresh omitting static `PID USER` header) must NEVER wipe viewport
      const deltaTick = '\x1b[?25l\x1b[Htop - 08:30:19 up 141 days';
      expect(findFullscreenRedrawStart(deltaTick)).toBe(-1);
      expect(
        shouldReanchorFullscreenHistory({
          isFullscreenTui: true,
          historyBaseY: 40,
          currentBaseY: 49,
          currentViewportY: 49,
          chunk: deltaTick,
        }).shouldReanchor
      ).toBe(false);

      // True full-screen clear (`CSI H CSI 2J` or ConPTY `CSI 2J CSI m CSI H`) re-anchors cleanly
      const topFullRedraw = 'stale-tail\x1b[H\x1b[2Jtop - 00:28:18 up 4 days';
      expect(findFullscreenRedrawStart(topFullRedraw)).toBe('stale-tail'.length);
      const conptySplitClear = 'noise\x1b[2J\x1b[m\x1b[Htop - 08:30:19';
      expect(findFullscreenRedrawStart(conptySplitClear)).toBe('noise'.length);

      // Steady-state refresh (no overflow): zero re-anchor, zero flicker
      expect(
        shouldReanchorFullscreenHistory({
          isFullscreenTui: true,
          historyBaseY: 40,
          currentBaseY: 40,
          currentViewportY: 40,
          chunk: topFullRedraw,
        }).shouldReanchor
      ).toBe(false);

      // Oversized Frame 1 spilled 9 rows into scrollback (baseY 49 > historyBaseY 40) while user is at bottom
      const res = shouldReanchorFullscreenHistory({
        isFullscreenTui: true,
        historyBaseY: 40,
        currentBaseY: 49,
        currentViewportY: 49,
        chunk: topFullRedraw,
      });
      expect(res.shouldReanchor).toBe(true);
      expect(res.redrawSlice).toBe('\x1b[H\x1b[2Jtop - 00:28:18 up 4 days');

      // User scrolled up to view prior command history: NEVER interrupt viewport
      expect(
        shouldReanchorFullscreenHistory({
          isFullscreenTui: true,
          historyBaseY: 40,
          currentBaseY: 49,
          currentViewportY: 12,
          chunk: topFullRedraw,
        }).shouldReanchor
      ).toBe(false);

      // Non-fullscreen native canvas (e.g. mysql REPL or claude inline TUI): never re-anchor
      expect(
        shouldReanchorFullscreenHistory({
          isFullscreenTui: false,
          historyBaseY: 40,
          currentBaseY: 60,
          currentViewportY: 60,
          chunk: topFullRedraw,
        }).shouldReanchor
      ).toBe(false);
    });
  });

  describe('Round 4: Progressive block windowing & O(1) last-index lookup', () => {
    it('keeps all blocks visible below threshold and cleanly slices tail above threshold', () => {
      expect(computeBlockWindow(0, DEFAULT_VISIBLE_BLOCKS)).toEqual({ startIdx: 0, hiddenCount: 0 });
      expect(computeBlockWindow(80, DEFAULT_VISIBLE_BLOCKS)).toEqual({ startIdx: 0, hiddenCount: 0 });
      expect(computeBlockWindow(120, DEFAULT_VISIBLE_BLOCKS)).toEqual({ startIdx: 0, hiddenCount: 0 });
      expect(computeBlockWindow(350, DEFAULT_VISIBLE_BLOCKS)).toEqual({ startIdx: 230, hiddenCount: 230 });
      expect(computeBlockWindow(350, Number.MAX_SAFE_INTEGER)).toEqual({ startIdx: 0, hiddenCount: 0 });
    });

    it('locates latest review, approval, and prompt indices in one backwards scan', () => {
      const sample = [
        { type: 'user_prompt' },
        { type: 'command_output' },
        { type: 'ai_approval' },
        { type: 'ai_review' },
        { type: 'user_prompt' },
        { type: 'command_output' },
      ];
      expect(findLastBlockTypeIndices(sample)).toEqual({
        lastReviewIndex: 3,
        lastApprovalIndex: 2,
        lastPromptIndex: 4,
      });
      expect(findLastBlockTypeIndices([])).toEqual({
        lastReviewIndex: -1,
        lastApprovalIndex: -1,
        lastPromptIndex: -1,
      });
    });
  });

  describe('Round 5: Enhanced File Manager editor syntax detection & rich highlighting', () => {
    it('detects extensionless Linux ops configs, rotated logs, backup suffixes, and shebang scripts', () => {
      expect(detectLanguageFromFilename('/etc/ssh/sshd_config')).toBe('conf');
      expect(detectLanguageFromFilename('/etc/hosts')).toBe('conf');
      expect(detectLanguageFromFilename('/etc/fstab')).toBe('conf');
      expect(detectLanguageFromFilename('/etc/nginx/nginx.conf.bak')).toBe('nginx');
      expect(detectLanguageFromFilename('/var/log/app.log.2026-12-06')).toBe('log');
      expect(detectLanguageFromFilename('/var/log/messages')).toBe('log');
      expect(detectLanguageFromFilename('/usr/local/bin/deploy', '#!/usr/bin/env bash\necho ok')).toBe('bash');
      expect(detectLanguageFromFilename('/usr/local/bin/worker', '#!/usr/bin/env python3\nprint(1)')).toBe('python');
      expect(detectLanguageFromFilename('unnamed', '{"host": "10.0.2.200", "port": 22}')).toBe('json');
    });

    it('renders rich multi-token syntax nodes for space-delimited configs, 4GL, logs, and preserves syntax during search', () => {
      const nginx = 'server {\n    listen 443 ssl;\n    proxy_pass http://10.0.2.200:8080;\n}';
      const nginxRendered = highlightEditorCode(nginx, 'nginx', 'proxy_pass', false);
      const serialized = JSON.stringify(nginxRendered);
      expect(serialized).toContain('text-fuchsia-400'); // server block keyword
      expect(serialized).toContain('text-sky-300'); // directive
      expect(serialized).toContain('text-sky-400'); // URL
      expect(serialized).toContain('"type":"mark"'); // search highlight overlay preserved alongside syntax

      const fourGl = 'DATABASE ds\nMAIN\n  DEFINE l_cnt INTEGER\n  LET l_cnt = 10\nEND MAIN';
      const fourGlSerialized = JSON.stringify(highlightEditorCode(fourGl, 'code'));
      expect(fourGlSerialized).toContain('text-fuchsia-400'); // 4GL keywords (DATABASE/MAIN/DEFINE/LET)
      expect(fourGlSerialized).toContain('text-amber-300'); // numeric literal 10

      const logSample = '2026-12-06 09:12:01 ERROR POST /api/v1/order status=502 10.0.2.200';
      const logSerialized = JSON.stringify(highlightEditorCode(logSample, 'log'));
      expect(logSerialized).toContain('text-rose-400'); // ERROR / 502
      expect(logSerialized).toContain('text-fuchsia-400'); // POST
      expect(logSerialized).toContain('text-teal-300'); // /api/v1/order
    });
  });

  describe('Round 6: Modular AgentStreamView helpers & streaming scroll-lock state machine', () => {
    it('reports native OSC 133 fish/nushell shells, nested frames, and Smart REPLs accurately to AI Copilot', () => {
      const fishEnv = buildTargetEnvironmentDescription({
        session: {
          id: 's-fish',
          name: 'SSH: 10.0.2.200',
          type: 'ssh',
          host: '10.0.2.200',
          port: 22,
          user: 'dev',
          active: true,
          connectionStatus: 'connected',
        },
        runtimeUser: 'dev',
        remoteHostname: 'fishbox',
        currentCwd: '/srv/app',
        unifiedOsName: 'Ubuntu 24.04',
        unifiedNestingDepth: 0,
        unifiedShellStack: [
          {
            depth: 0,
            host_key: 'dev@fishbox',
            user: 'dev',
            hostname: 'fishbox',
            cwd: '/srv/app',
            os_name: 'Ubuntu 24.04',
            os_kernel: '6.8',
            shell_kind: 'fish',
            prompt: 'dev@fishbox /srv/app>',
          },
        ],
        unifiedSessionChain: 'dev@fishbox (Ubuntu 24.04)',
        replSession: null,
        activeInteractiveSession: null,
        interactivePromptLabel: '',
      });
      expect(fishEnv).toContain('(fish, Remote SSH Host: fishbox:22, User: dev)');

      const replEnv = buildTargetEnvironmentDescription({
        session: {
          id: 's-repl',
          name: 'SSH: 10.0.2.200',
          type: 'ssh',
          host: '10.0.2.200',
          port: 22,
          user: 'root',
          active: true,
          connectionStatus: 'connected',
        },
        runtimeUser: 'root',
        remoteHostname: 'db01',
        currentCwd: '/root',
        unifiedOsName: 'Linux',
        unifiedNestingDepth: 0,
        unifiedShellStack: [],
        unifiedSessionChain: '',
        replSession: {
          dialect: 'mysql',
          prompt: 'mysql>',
          launchCommand: 'mysql -uroot',
          bannerVersion: '8.0.39',
        },
        activeInteractiveSession: null,
        interactivePromptLabel: '',
      });
      expect(replEnv).toContain('dialect:mysql');
      expect(replEnv).toContain('8.0.39');
    });

    it('extracts progress percentages and strips duplicate trailing interactive prompt lines safely', () => {
      expect(extractProgressPercent('Downloading layer [=====>   ] 73.4%')).toBe(73);
      expect(extractProgressPercent('plain output without percent')).toBeNull();
      expect(
        stripTrailingDuplicatePromptLine('Enter credentials\nPassword:', 'Password:')
      ).toBe('Enter credentials');
      expect(
        stripTrailingDuplicatePromptLine('line1\nline2', 'Password:')
      ).toBe('line1\nline2');
    });

    it('locks auto-scroll immediately on upward thumb drag even during active streaming window', () => {
      const streamingState = {
        userScrolledUp: false,
        lastScrollTop: 1200,
        programmaticScrollUntil: 1080,
        expectedProgrammaticScrollTop: 1200,
        lastUserScrollUpAt: 0,
      };
      // User drags scrollbar thumb up to 900 while programmatic window is still open (now = 1040 < 1080)
      const afterDragUp = evaluateScrollTransition(streamingState, {
        scrollTop: 900,
        scrollHeight: 1800,
        clientHeight: 600,
        now: 1040,
      });
      expect(afterDragUp.userScrolledUp).toBe(true);
      expect(afterDragUp.expectedProgrammaticScrollTop).toBeNull();

      // Scrolling back to the very bottom after cooldown unlocks auto-follow cleanly
      const afterReturnBottom = evaluateScrollTransition(afterDragUp, {
        scrollTop: 1200,
        scrollHeight: 1800,
        clientHeight: 600,
        now: 1500,
      });
      expect(afterReturnBottom.userScrolledUp).toBe(false);
    });
  });

  describe('Round 7: Virtualized 10,000+ line editor highlighting & Oracle/DB alert-log coloring', () => {
    it('computes bounded viewport windows for 10,001+ line files without dropping syntax color', () => {
      const topWin = computeEditorHighlightWindow(10001, 0, 720, 18, 80);
      expect(topWin).toEqual({ startLine: 0, endLine: 120 });

      // Scrolling to line 420 (7560px) highlights lines [340, 540)
      const midWin = computeEditorHighlightWindow(10001, 420 * 18, 720, 18, 80);
      expect(midWin).toEqual({ startLine: 340, endLine: 540 });

      // Scrolling to very bottom clamps cleanly to totalLines
      const endWin = computeEditorHighlightWindow(10001, 9990 * 18, 720, 18, 80);
      expect(endWin.endLine).toBe(10001);
      expect(endWin.startLine).toBeLessThan(9990);
    });

    it('richly highlights Oracle alert logs (ISO timestamps, PARSE ERROR, hex hashes, embedded SQL) at any line offset', () => {
      const oracleAlertSlice = [
        '2023-11-07T15:39:50.377840+08:00',
        'WARNING: too many parse errors, count=1905239 SQL hash=0x14c2d365',
        'PARSE ERROR: ospid=11216, error=2289 for statement:',
        "select ooaa002 from .ooaa_t where ooaa001 = 'E-SYS-0717' AND ooaaent = 100",
        'Additional information: hd=0x49ed9a380 phd=0x49ed9a5b0 flg=0x28 cisid=75',
        'delete from s_asft340_tmp01',
      ];
      // Render as if scrolled to line 10,000 of a 10,001-line file
      const rendered = highlightEditorLines(oracleAlertSlice, 'log', '2289', false, 10000);
      const serialized = JSON.stringify(rendered);
      expect(serialized).toContain('text-sky-400/80'); // ISO timestamp with fractional seconds + TZ
      expect(serialized).toContain('text-amber-400'); // WARNING
      expect(serialized).toContain('text-rose-400'); // PARSE ERROR / error=2289 / delete
      expect(serialized).toContain('text-purple-300'); // 0x14c2d365 / 0x49ed9a380 hex values
      expect(serialized).toContain('text-cyan-400'); // embedded SQL keywords (select/from/where/AND)
      expect(serialized).toContain('text-emerald-300'); // 'E-SYS-0717' quoted SQL literal
      expect(serialized).toContain('"type":"mark"'); // Ctrl+F search highlight preserved
      expect(serialized).toContain('ed-10000'); // stable absolute line keys
    });
  });

  describe('Round 8: Non-POSIX shell (Fish / Nushell) environment reporting & CLI intent', () => {
    it('reports local Windows Nushell/Fish root shells accurately and treats `nu` as a CLI launcher', () => {
      const winNuEnv = buildTargetEnvironmentDescription({
        session: { id: 'local-win-nu', name: 'Local', type: 'local' } as Session,
        runtimeUser: 'ops',
        remoteHostname: 'workstation',
        currentCwd: 'C:/Users/ops',
        unifiedOsName: 'Windows',
        unifiedNestingDepth: 0,
        unifiedShellStack: [
          {
            shell_kind: 'nushell',
            user: 'ops',
            hostname: 'workstation',
            cwd: 'C:/Users/ops',
            os_name: 'Windows',
            os_kernel: 'Windows',
            host_key: 'ops@workstation',
            depth: 0,
          },
        ],
        unifiedSessionChain: '',
        replSession: null,
        activeInteractiveSession: null,
        interactivePromptLabel: '',
        isWindowsPlatform: true,
      });
      expect(winNuEnv).toBe('Windows 11 (nushell)');

      // `nu` and `fish` shell launchers must be classified as CLI commands, never AI prose
      expect(isAiIntent('nu')).toBe(false);
      expect(isAiIntent('nu -c "sys mem"')).toBe(false);
      expect(isAiIntent('fish')).toBe(false);
    });
  });

  describe('Round 9: Smart Terminal structured output cards (df, free, docker ps, kubectl, ss)', () => {
    it('parses df -Th with wrapped LVM filesystem lines and flags >=90% mounts as error alerts', () => {
      const dfOut = [
        'Filesystem                  Type      Size  Used Avail Use% Mounted on',
        '/dev/mapper/rocky-root',
        '                            xfs        50G   46G  4.0G  92% /',
        'tmpfs                       tmpfs     3.9G  1.2M  3.9G   1% /run',
      ].join('\n');
      const parsed = parseStructuredCommandOutput('df -Th', dfOut);
      expect(parsed).not.toBeNull();
      expect(parsed!.kind).toBe('df');
      expect(parsed!.rows).toHaveLength(2);
      expect(parsed!.rows[0].cells[0]).toBe('/dev/mapper/rocky-root');
      expect(parsed!.rows[0].usagePercent).toBe(92);
      expect(parsed!.rows[0].tone).toBe('error');
      expect(parsed!.alertCount).toBe(1);
    });

    it('parses free -h into summary gauges with accurate utilization percentages', () => {
      const freeOut = [
        '               total        used        free      shared  buff/cache   available',
        'Mem:           16Gi       12Gi       1.2Gi       256Mi       2.8Gi       3.6Gi',
        'Swap:          4.0Gi          0B       4.0Gi',
      ].join('\n');
      const parsed = parseStructuredCommandOutput('free -h', freeOut);
      expect(parsed).not.toBeNull();
      expect(parsed!.kind).toBe('free');
      expect(parsed!.metrics).toHaveLength(2);
      expect(parsed!.metrics![0].usagePercent).toBe(75);
      expect(parsed!.metrics![0].tone).toBe('warn');
      expect(parsed!.metrics![1].usagePercent).toBe(0);
      expect(parseHumanSizeToBytes('16Gi')).toBe(16 * 1024 ** 3);
    });

    it('parses docker ps -a preserving spaces in STATUS and classifying Up vs Exited health tones', () => {
      const dockerOut = [
        'CONTAINER ID   IMAGE          COMMAND                  CREATED       STATUS                      PORTS                               NAMES',
        'bd22aa6cfe53   mysql:8.0      "docker-entrypoint.s…"   5 days ago    Up 5 days (healthy)         0.0.0.0:3306->3306/tcp              mysql8',
        '9f11bb2cde01   nginx:alpine   "/docker-entrypoint.…"   2 hours ago   Exited (137) 10 mins ago                                        web-edge',
      ].join('\n');
      const parsed = parseStructuredCommandOutput('docker ps -a', dockerOut);
      expect(parsed).not.toBeNull();
      expect(parsed!.kind).toBe('docker_ps');
      expect(parsed!.rows).toHaveLength(2);
      expect(parsed!.rows[0].tone).toBe('ok');
      expect(parsed!.rows[1].tone).toBe('error');
      expect(parsed!.alertCount).toBe(1);
    });

    it('parses kubectl get pods and ss -tulnp while ignoring ordinary non-tabular logs', () => {
      const k8sOut = [
        'NAME                       READY   STATUS             RESTARTS   AGE',
        'api-gw-7d8f9b6c4-abcde     1/1     Running            0          3d',
        'worker-6b5c4d3e2-fghij     0/1     CrashLoopBackOff   5          12m',
      ].join('\n');
      const k8s = parseStructuredCommandOutput('kubectl get pods', k8sOut);
      expect(k8s).not.toBeNull();
      expect(k8s!.kind).toBe('kubectl');
      expect(k8s!.rows[0].tone).toBe('ok');
      expect(k8s!.rows[1].tone).toBe('error');
      expect(k8s!.alertCount).toBe(1);

      const ssOut = [
        'Netid State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process',
        'tcp   LISTEN 0      128    0.0.0.0:22         0.0.0.0:*         users:(("sshd",pid=912,fd=3))',
      ].join('\n');
      const ss = parseStructuredCommandOutput('ss -tulnp', ssOut);
      expect(ss).not.toBeNull();
      expect(ss!.kind).toBe('sockets');
      expect(ss!.rows[0].cells[2]).toBe('0.0.0.0:22');
      expect(ss!.rows[0].tone).toBe('ok');

      expect(parseStructuredCommandOutput('cat /etc/hosts', '127.0.0.1 localhost\n::1 localhost')).toBeNull();
    });
  });

  describe('Round 10: Structured card preference persistence & Network Switch cards (H3C / Huawei / Cisco)', () => {
    it('persists per-kind structured card preferences safely in localStorage under atermio_* namespace', () => {
      localStorage.removeItem(STRUCTURED_CARD_PREFS_KEY);
      expect(getStructuredCardPreference('docker_ps')).toBe('raw');
      expect(getStructuredCardPreference('df')).toBe('raw');

      setStructuredCardPreference('docker_ps', 'card');
      expect(getStructuredCardPreference('docker_ps')).toBe('card');
      expect(getStructuredCardPreference('df')).toBe('raw');

      setStructuredCardPreference('docker_ps', 'raw');
      expect(getStructuredCardPreference('docker_ps')).toBe('raw');
    });

    it('parses H3C/Huawei display interface brief and Cisco show ip interface brief accurately', () => {
      const h3cOut = [
        'Brief information on interfaces in bridge mode:',
        'Link: ADM - administratively down; Stby - standby',
        'Interface            Link Speed   Duplex Type PVID Description',
        'GE1/0/1              UP   1G(a)   F(a)   A    100  Uplink-Core',
        'GE1/0/2              DOWN auto    A      A    1    Unused',
        'GE1/0/3              ADM  auto    A      A    1    Disabled-Port',
      ].join('\n');
      const h3c = parseStructuredCommandOutput('display interface brief', h3cOut);
      expect(h3c).not.toBeNull();
      expect(h3c!.kind).toBe('switch_if');
      expect(h3c!.rows).toHaveLength(3);
      expect(h3c!.rows[0].tone).toBe('ok');
      expect(h3c!.rows[1].tone).toBe('warn');
      expect(h3c!.rows[2].tone).toBe('muted');
      expect(h3c!.alertCount).toBe(1);

      const ciscoOut = [
        'Interface              IP-Address      OK? Method Status                Protocol',
        'GigabitEthernet0/1     10.0.0.1        YES NVRAM  up                    up',
        'GigabitEthernet0/2     unassigned      YES unset  administratively down down',
        'GigabitEthernet0/3     10.0.0.3        YES manual up                    down',
      ].join('\n');
      const cisco = parseStructuredCommandOutput('show ip interface brief', ciscoOut);
      expect(cisco).not.toBeNull();
      expect(cisco!.kind).toBe('switch_if');
      expect(cisco!.rows).toHaveLength(3);
      expect(cisco!.rows[0].tone).toBe('ok');
      expect(cisco!.rows[1].cells[4]).toBe('admin down');
      expect(cisco!.rows[1].tone).toBe('muted');
      expect(cisco!.rows[2].tone).toBe('error');
      expect(cisco!.alertCount).toBe(1);
    });

    it('parses Cisco show vlan brief with multi-line continuation ports', () => {
      const vlanOut = [
        'VLAN Name                             Status    Ports',
        '---- -------------------------------- --------- -------------------------------',
        '1    default                          active    Gi0/1, Gi0/2',
        '                                                Gi0/3',
        '303  huawei                           active    Gi0/24',
      ].join('\n');
      const vlan = parseStructuredCommandOutput('show vlan brief', vlanOut);
      expect(vlan).not.toBeNull();
      expect(vlan!.kind).toBe('switch_vlan');
      expect(vlan!.rows).toHaveLength(2);
      expect(vlan!.rows[0].cells[3]).toBe('Gi0/1, Gi0/2 Gi0/3');
      expect(vlan!.rows[1].cells[1]).toBe('huawei');
    });
  });

  describe('Round 11: Interactive row-level actions & injection safety on structured cards', () => {
    it('builds safe read-only run actions and review-first fill actions for docker, df, kubectl, sockets, and switches', () => {
      const dockerOut = [
        'CONTAINER ID   IMAGE          COMMAND   CREATED      STATUS                 PORTS   NAMES',
        'bd22aa6cfe53   mysql:8.0      "mysqld"  5 days ago   Up 5 days (healthy)            mysql8',
        '9f11bb2cde01   nginx:alpine   "nginx"   2 hours ago  Exited (137) 10m ago           web-edge',
      ].join('\n');
      const docker = parseStructuredCommandOutput('podman ps -a', dockerOut)!;
      const upActions = buildStructuredRowActions(docker, docker.rows[0], 'podman ps -a');
      expect(upActions).toEqual([
        { id: 'logs', labelKey: 'structured_action_logs', command: 'podman logs --tail 100 mysql8', mode: 'run' },
        { id: 'shell', labelKey: 'structured_action_shell', command: 'podman exec -it mysql8 sh', mode: 'fill' },
      ]);
      const exitedActions = buildStructuredRowActions(docker, docker.rows[1], 'podman ps -a');
      expect(exitedActions[1]).toEqual({
        id: 'inspect',
        labelKey: 'structured_action_inspect',
        command: 'podman inspect web-edge',
        mode: 'run',
      });

      const dfOut = [
        'Filesystem      Size  Used Avail Use% Mounted on',
        '/dev/sda1        50G   46G  4.0G  92% /var/lib/docker',
        'tmpfs           3.9G  1.2M  3.9G   1% /run',
      ].join('\n');
      const df = parseStructuredCommandOutput('df -h', dfOut)!;
      expect(buildStructuredRowActions(df, df.rows[0], 'df -h')[0].command).toBe(
        "du -xhd 1 '/var/lib/docker' 2>/dev/null | sort -hr | head -n 20"
      );
      expect(buildStructuredRowActions(df, df.rows[1], 'df -h')).toEqual([]);

      // macOS / BSD 9-column df -h with Capacity/iused/ifree/%iused, spaces in Filesystem & Mounted on, WebDAV URLs, and 0Bi units
      const macDfOut = [
        'Filesystem        Size    Used   Avail Capacity iused ifree %iused  Mounted on',
        '/dev/disk3s1s1   460Gi    10Gi    88Gi    11%   402k  923M    0%   /',
        'devfs            205Ki   205Ki     0Bi   100%    710     0  100%   /dev',
        'map auto_home      0Bi     0Bi     0Bi   100%      0     0     -   /System/Volumes/Data/home',
        '/dev/disk4s2     931Gi   860Gi    71Gi    92%  12345  4.5G    0%   /Volumes/My External Drive',
        'http://10.0.2.2:19847/dav/macos-tahoe  0Bi  0Bi  0Bi  100%  0  0  -  /Users/aestro/ReimsShareMount',
      ].join('\n');
      const macDf = parseStructuredCommandOutput('df -h', macDfOut)!;
      expect(macDf.kind).toBe('df');
      expect(macDf.headers).toEqual([
        'Filesystem',
        'Size',
        'Used',
        'Avail',
        'Capacity',
        'iused',
        'ifree',
        '%iused',
        'Mounted on',
      ]);
      expect(macDf.rows).toHaveLength(5);
      expect(macDf.rows[0].cells[8]).toBe('/');
      expect(macDf.rows[0].usagePercent).toBe(11);
      expect(macDf.rows[2].cells[0]).toBe('map auto_home');
      expect(macDf.rows[2].cells[8]).toBe('/System/Volumes/Data/home');
      expect(macDf.rows[3].cells[8]).toBe('/Volumes/My External Drive');
      expect(macDf.rows[3].tone).toBe('error');
      expect(macDf.rows[4].cells[0]).toBe('http://10.0.2.2:19847/dav/macos-tahoe');
      expect(macDf.rows[4].cells[8]).toBe('/Users/aestro/ReimsShareMount');
      expect(parseHumanSizeToBytes('0Bi')).toBe(0);
      expect(buildStructuredRowActions(macDf, macDf.rows[0], 'df -h')[0].command).toBe(
        "du -xhd 1 '/' 2>/dev/null | sort -hr | head -n 20"
      );
      expect(buildStructuredRowActions(macDf, macDf.rows[1], 'df -h')).toEqual([]);
      expect(buildStructuredRowActions(macDf, macDf.rows[3], 'df -h')[0].command).toBe(
        "du -xhd 1 '/Volumes/My External Drive' 2>/dev/null | sort -hr | head -n 20"
      );
      expect(buildStructuredRowActions(macDf, macDf.rows[4], 'df -h')[0].command).toBe(
        "du -xhd 1 '/Users/aestro/ReimsShareMount' 2>/dev/null | sort -hr | head -n 20"
      );

      const k8sOut = [
        'NAMESPACE   NAME                  READY   STATUS             RESTARTS   AGE',
        'prod        worker-abcde          0/1     CrashLoopBackOff   5          12m',
      ].join('\n');
      const k8s = parseStructuredCommandOutput('kubectl get pods -A', k8sOut)!;
      expect(buildStructuredRowActions(k8s, k8s.rows[0], 'kubectl get pods -A')).toEqual([
        { id: 'logs', labelKey: 'structured_action_logs', command: 'kubectl logs --tail=100 -n prod worker-abcde', mode: 'run' },
        { id: 'describe', labelKey: 'structured_action_describe', command: 'kubectl describe pod -n prod worker-abcde', mode: 'run' },
      ]);

      const ssOut = [
        'Netid State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process',
        'tcp   LISTEN 0      128    0.0.0.0:22         0.0.0.0:*         users:(("sshd",pid=912,fd=3))',
      ].join('\n');
      const ss = parseStructuredCommandOutput('ss -tulnp', ssOut)!;
      expect(buildStructuredRowActions(ss, ss.rows[0], 'ss -tulnp')).toEqual([
        { id: 'proc', labelKey: 'structured_action_process', command: 'ps -fp 912', mode: 'run' },
      ]);

      const h3cOut = [
        'Interface            Link Speed   Duplex Type PVID Description',
        'GE1/0/1              UP   1G(a)   F(a)   A    100  Uplink',
      ].join('\n');
      const h3c = parseStructuredCommandOutput('display interface brief', h3cOut)!;
      expect(buildStructuredRowActions(h3c, h3c.rows[0], 'display interface brief')).toEqual([
        { id: 'detail', labelKey: 'structured_action_detail', command: 'display interface GE1/0/1', mode: 'run' },
      ]);

      // Rejects hostile shell-injection identifiers cleanly
      const hostileRow = { cells: ['evil;rm -rf /', 'UP', '1G', 'F', 'A', '1', 'x'], tone: 'ok' as const };
      expect(buildStructuredRowActions(h3c, hostileRow, 'display interface brief')).toEqual([]);
    });
  });

  describe('Round 12: H3C/Huawei multi-line VLAN port merging + ps/systemctl structured cards', () => {
    it('merges all 16 continuation lines of H3C display vlan brief VLAN 20 with exact 48-port count and VLAN detail action', () => {
      const h3cVlanOut = [
        'Brief information about all VLANs:',
        'Supported Minimum VLAN ID: 1',
        'Supported Maximum VLAN ID: 4094',
        'Default VLAN ID: 1',
        'VLAN ID   Name                             Interfaces',
        '9         VLAN 0009                        XGE1/0/49',
        '10        VLAN 0010                        GE1/0/10  XGE1/0/49',
        '11        VLAN 0011                        XGE1/0/49',
        '20        VLAN 0020                        GE1/0/1   GE1/0/2   GE1/0/3   GE1/0/4',
        '                                           GE1/0/5   GE1/0/6   GE1/0/7   GE1/0/8',
        '                                           GE1/0/9   GE1/0/11  GE1/0/12',
        '                                           GE1/0/13  GE1/0/14  GE1/0/15',
        '                                           GE1/0/16  GE1/0/17  GE1/0/18',
        '                                           GE1/0/19  GE1/0/20  GE1/0/21',
        '                                           GE1/0/22  GE1/0/23  GE1/0/24',
        '                                           GE1/0/25  GE1/0/26  GE1/0/27',
        '                                           GE1/0/28  GE1/0/29  GE1/0/30',
        '                                           GE1/0/31  GE1/0/32  GE1/0/33',
        '                                           GE1/0/34  GE1/0/35  GE1/0/36',
        '                                           GE1/0/37  GE1/0/38  GE1/0/39',
        '                                           GE1/0/40  GE1/0/41  GE1/0/42',
        '                                           GE1/0/43  GE1/0/44  GE1/0/45',
        '                                           GE1/0/46  GE1/0/47  GE1/0/48',
        '                                           XGE1/0/49',
        '38        VLAN 0038                        XGE1/0/49',
        '232       RD5G                             XGE1/0/49',
      ].join('\n');

      const parsed = parseStructuredCommandOutput('display vlan brief', h3cVlanOut);
      expect(parsed).not.toBeNull();
      expect(parsed!.kind).toBe('switch_vlan');
      expect(parsed!.rows).toHaveLength(6);

      const vlan10 = parsed!.rows.find((r) => r.cells[0] === '10')!;
      expect(countVlanPorts(vlan10.cells[2])).toBe(2);

      const vlan20 = parsed!.rows.find((r) => r.cells[0] === '20')!;
      expect(vlan20.cells[1]).toBe('VLAN 0020');
      expect(vlan20.cells[2]).toContain('GE1/0/1');
      expect(vlan20.cells[2]).toContain('GE1/0/24');
      expect(vlan20.cells[2]).toContain('GE1/0/48');
      expect(vlan20.cells[2]).toContain('XGE1/0/49');
      expect(countVlanPorts(vlan20.cells[2])).toBe(48);

      const vlan232 = parsed!.rows.find((r) => r.cells[0] === '232')!;
      expect(vlan232.cells[1]).toBe('RD5G');
      expect(countVlanPorts(vlan232.cells[2])).toBe(1);

      expect(buildStructuredRowActions(parsed!, vlan20, 'display vlan brief')).toEqual([
        { id: 'vlan-detail', labelKey: 'structured_action_vlan_detail', command: 'display vlan 20', mode: 'run' },
      ]);
    });

    it('merges Huawei VRP display vlan UT/TG continuation lines and stops cleanly before the secondary summary table', () => {
      const huaweiOut = [
        'The total number of vlans is : 2',
        '--------------------------------------------------------------------------------',
        'VID  Type    Ports',
        '--------------------------------------------------------------------------------',
        '1    common  UT:GE0/0/1(D)      GE0/0/2(D)',
        '                GE0/0/3(U)      GE0/0/4(U)',
        '             TG:XGE0/0/1(U)',
        '10   common  UT:GE0/0/10(U)',
        'VID  Status  Property      MAC-LRN Statistics Description',
        '--------------------------------------------------------------------------------',
        '1    enable  default       enable  disable    VLAN 0001',
      ].join('\n');

      const parsed = parseStructuredCommandOutput('display vlan', huaweiOut);
      expect(parsed).not.toBeNull();
      expect(parsed!.kind).toBe('switch_vlan');
      expect(parsed!.rows).toHaveLength(2);
      expect(countVlanPorts(parsed!.rows[0].cells[2])).toBe(5);
      expect(countVlanPorts(parsed!.rows[1].cells[2])).toBe(1);
    });

    it('parses ps aux and systemctl list-units/--failed with accurate alert grading and row actions', () => {
      const psOut = [
        'USER       PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND',
        'root         1  0.0  0.1 169340 13200 ?        Ss   Nov01   2:15 /sbin/init',
        'mysql     2360 92.4 18.2 4957848 604644 ?      Rl   Nov01 12668:44 /usr/sbin/mysqld --daemonize',
        'app       9921  0.0  0.0      0     0 ?        Z    12:00   0:00 [python3] <defunct>',
      ].join('\n');

      const ps = parseStructuredCommandOutput('ps aux', psOut);
      expect(ps).not.toBeNull();
      expect(ps!.kind).toBe('ps');
      expect(ps!.rows).toHaveLength(3);
      expect(ps!.rows[0].tone).toBe('default');
      expect(ps!.rows[1].tone).toBe('error');
      expect(ps!.rows[2].tone).toBe('error');
      expect(ps!.alertCount).toBe(2);
      expect(buildStructuredRowActions(ps!, ps!.rows[1], 'ps aux')).toEqual([
        {
          id: 'proc-detail',
          labelKey: 'structured_action_process',
          command: 'ps -fp 2360 -o pid,ppid,user,%cpu,%mem,etime,cmd',
          mode: 'run',
        },
        {
          id: 'open-files',
          labelKey: 'structured_action_open_files',
          command: 'lsof -p 2360 2>/dev/null | head -n 40',
          mode: 'run',
        },
      ]);

      const sysOut = [
        '  UNIT                       LOAD   ACTIVE SUB     DESCRIPTION',
        '  docker.service             loaded active running Docker Application Container Engine',
        '● nginx.service              loaded failed failed  A high performance web server',
        '  very-long-truncated-unit... loaded active running Truncated unit name',
        'Legend: LOAD -> Reflects whether the unit definition was properly loaded.',
        '3 loaded units listed.',
      ].join('\n');

      const sys = parseStructuredCommandOutput('systemctl list-units --type=service', sysOut);
      expect(sys).not.toBeNull();
      expect(sys!.kind).toBe('systemctl');
      expect(sys!.rows).toHaveLength(3);
      expect(sys!.rows[0].tone).toBe('ok');
      expect(sys!.rows[1].cells[0]).toBe('nginx.service');
      expect(sys!.rows[1].tone).toBe('error');
      expect(sys!.alertCount).toBe(1);
      expect(buildStructuredRowActions(sys!, sys!.rows[1], 'systemctl --failed')).toEqual([
        {
          id: 'status',
          labelKey: 'structured_action_status',
          command: 'systemctl status nginx.service --no-pager -l',
          mode: 'run',
        },
        {
          id: 'logs',
          labelKey: 'structured_action_logs',
          command: 'journalctl -u nginx.service -n 80 --no-pager',
          mode: 'run',
        },
      ]);
      // Truncated `...` systemd unit names must not generate broken commands
      expect(buildStructuredRowActions(sys!, sys!.rows[2], 'systemctl list-units')).toEqual([]);
    });
  });

  describe('Round 13: Live H3C singular `Port` header, dual-mode switch interfaces, and ip_addr / lsblk cards', () => {
    it('merges all continuation lines under H3C Comware singular `Port` header (exact live 10.0.0.27 format)', () => {
      expect(isVlanPortsHeader('Port')).toBe(true);
      expect(isVlanPortsHeader('Ports')).toBe(true);
      expect(isVlanPortsHeader('Interfaces')).toBe(true);
      expect(isVlanPortsHeader('Description')).toBe(false);

      const liveH3cOut = [
        'Brief information about all VLANs:',
        'Supported Minimum VLAN ID: 1',
        'Supported Maximum VLAN ID: 4094',
        'Default VLAN ID: 1',
        'VLAN ID   Name                             Port',
        '1         VLAN 0001                        XGE1/0/49  XGE1/0/50  XGE1/0/51',
        '                                           XGE1/0/52',
        '20        VLAN 0020                        GE1/0/1   GE1/0/2   GE1/0/3   GE1/0/4',
        '                                           GE1/0/5   GE1/0/6   GE1/0/7   GE1/0/8',
        '                                           GE1/0/9   GE1/0/11  GE1/0/12',
        '                                           GE1/0/13  GE1/0/14  GE1/0/15',
        '                                           GE1/0/16  GE1/0/17  GE1/0/18',
        '                                           GE1/0/19  GE1/0/20  GE1/0/21',
        '                                           GE1/0/22  GE1/0/23  GE1/0/24',
        '                                           GE1/0/25  GE1/0/26  GE1/0/27',
        '                                           GE1/0/28  GE1/0/29  GE1/0/30',
        '                                           GE1/0/31  GE1/0/32  GE1/0/33',
        '                                           GE1/0/34  GE1/0/35  GE1/0/36',
        '                                           GE1/0/37  GE1/0/38  GE1/0/39',
        '                                           GE1/0/40  GE1/0/41  GE1/0/42',
        '                                           GE1/0/43  GE1/0/44  GE1/0/45',
        '                                           GE1/0/46  GE1/0/47  GE1/0/48',
        '                                           XGE1/0/49',
        '232       RD5G                             XGE1/0/49',
      ].join('\n');

      const parsed = parseStructuredCommandOutput('dis vlan brief', liveH3cOut);
      expect(parsed).not.toBeNull();
      expect(parsed!.kind).toBe('switch_vlan');
      expect(parsed!.headers).toEqual(['VLAN ID', 'Name', 'Port']);
      expect(parsed!.rows).toHaveLength(3);

      expect(countVlanPorts(parsed!.rows[0].cells[2])).toBe(4);
      expect(parsed!.rows[0].cells[2]).toContain('XGE1/0/52');

      expect(countVlanPorts(parsed!.rows[1].cells[2])).toBe(48);
      expect(parsed!.rows[1].cells[2]).toContain('GE1/0/1');
      expect(parsed!.rows[1].cells[2]).toContain('GE1/0/48');
      expect(parsed!.rows[1].cells[2]).toContain('XGE1/0/49');
    });

    it('aligns H3C Comware dual-section display interface brief (route mode + bridge mode) cleanly', () => {
      const dualOut = [
        'Brief information on interfaces in route mode:',
        'Link: ADM - administratively down; Stby - standby',
        'Protocol: (s) - spoofing',
        'Interface            Link Protocol Primary IP      Description',
        'InLoop0              UP   UP(s)    --',
        'Vlan300              UP   UP       10.0.0.27',
        '',
        'Brief information on interfaces in bridge mode:',
        'Link: ADM - administratively down; Stby - standby',
        'Speed: (a) - auto',
        'Interface            Link Speed   Duplex Type PVID Description',
        'GE1/0/48             DOWN auto    A      A    20',
        'XGE1/0/49            UP   10G(a)  F(a)   T    1',
      ].join('\n');

      const parsed = parseStructuredCommandOutput('dis interface brief', dualOut);
      expect(parsed).not.toBeNull();
      expect(parsed!.kind).toBe('switch_if');
      expect(parsed!.rows).toHaveLength(4);
      expect(parsed!.rows[1].cells).toEqual(['Vlan300', 'UP', 'UP', '10.0.0.27', 'Route', '—', '—']);
      expect(parsed!.rows[1].tone).toBe('ok');
      expect(parsed!.rows[2].cells).toEqual(['GE1/0/48', 'DOWN', 'auto', 'A', 'A', '20', '—']);
      expect(parsed!.rows[2].tone).toBe('warn');
      expect(parsed!.rows[3].cells).toEqual(['XGE1/0/49', 'UP', '10G(a)', 'F(a)', 'T', '1', '—']);
      expect(parsed!.rows[3].tone).toBe('ok');
      expect(parsed!.alertCount).toBe(1);
    });

    it('parses full ip addr, brief ip -br a, and lsblk with accurate actions', () => {
      const ipFull = [
        '1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 qdisc noqueue state UNKNOWN group default qlen 1000',
        '    link/loopback 00:00:00:00:00:00 brd 00:00:00:00:00:00',
        '    inet 127.0.0.1/8 scope host lo',
        '    inet6 ::1/128 scope host',
        '2: eth0@if8: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc mq state UP group default qlen 1000',
        '    link/ether 00:50:56:ab:cd:ef brd ff:ff:ff:ff:ff:ff',
        '    inet 10.0.2.200/24 brd 10.0.2.255 scope global noprefixroute eth0',
        '3: docker0: <NO-CARRIER,BROADCAST,MULTICAST,UP> mtu 1500 qdisc noqueue state DOWN group default',
        '    link/ether 02:42:ac:11:00:01 brd ff:ff:ff:ff:ff:ff',
        '    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0',
      ].join('\n');

      const ipParsed = parseStructuredCommandOutput('ip a', ipFull);
      expect(ipParsed).not.toBeNull();
      expect(ipParsed!.kind).toBe('ip_addr');
      expect(ipParsed!.rows).toHaveLength(3);
      expect(ipParsed!.rows[0].tone).toBe('info');
      expect(ipParsed!.rows[1].tone).toBe('ok');
      expect(ipParsed!.rows[1].cells[2]).toBe('10.0.2.200/24');
      expect(ipParsed!.rows[2].tone).toBe('warn');
      expect(ipParsed!.alertCount).toBe(1);
      expect(buildStructuredRowActions(ipParsed!, ipParsed!.rows[1], 'ip a')).toEqual([
        { id: 'ip-stats', labelKey: 'structured_action_detail', command: 'ip -s addr show dev eth0', mode: 'run' },
      ]);

      const ipBrief = [
        'lo               UNKNOWN        127.0.0.1/8 ::1/128',
        'eth0             UP             10.0.2.200/24 fe80::1/64',
      ].join('\n');
      const briefParsed = parseStructuredCommandOutput('ip -br a', ipBrief);
      expect(briefParsed).not.toBeNull();
      expect(briefParsed!.kind).toBe('ip_addr');
      expect(briefParsed!.rows[1].cells[2]).toBe('10.0.2.200/24');

      const lsblkOut = [
        'NAME            MAJ:MIN RM  SIZE RO TYPE MOUNTPOINTS',
        'sda               8:0    0   50G  0 disk',
        '├─sda1            8:1    0    1G  0 part /boot',
        '└─sda2            8:2    0   49G  0 part',
        '  ├─rocky-root  253:0    0   45G  0 lvm  /',
      ].join('\n');
      const blk = parseStructuredCommandOutput('lsblk', lsblkOut);
      expect(blk).not.toBeNull();
      expect(blk!.kind).toBe('lsblk');
      expect(blk!.rows).toHaveLength(4);
      expect(blk!.rows[0].tone).toBe('info');
      expect(blk!.rows[3].cells[0]).toBe('  ├─rocky-root');
      expect(blk!.rows[3].tone).toBe('ok');
      expect(buildStructuredRowActions(blk!, blk!.rows[0], 'lsblk')).toEqual([
        { id: 'blk-inspect', labelKey: 'structured_action_inspect', command: 'lsblk -f /dev/sda', mode: 'run' },
      ]);
      expect(buildStructuredRowActions(blk!, blk!.rows[3], 'lsblk')[0].command).toBe(
        "du -xhd 1 '/' 2>/dev/null | sort -hr | head -n 20"
      );
    });
  });

  describe('Round 14: Switch MAC & ARP structured cards + consistent read-only run actions', () => {
    it('parses H3C/Cisco MAC address tables and generates direct read-only interface & VLAN detail actions', () => {
      const h3cMacOut = [
        'MAC Address      VLAN ID    State            Port/NickName            Aging',
        '0050-56ab-cdef   20         Learned          GE1/0/1                  Y',
        'a45e-6012-3456   300        Static           XGE1/0/49                N',
      ].join('\n');
      const mac = parseStructuredCommandOutput('display mac-address', h3cMacOut);
      expect(mac).not.toBeNull();
      expect(mac!.kind).toBe('switch_mac');
      expect(mac!.rows).toHaveLength(2);
      expect(mac!.rows[0].tone).toBe('ok');
      expect(mac!.rows[1].tone).toBe('info');
      expect(buildStructuredRowActions(mac!, mac!.rows[0], 'display mac-address')).toEqual([
        { id: 'mac-if', labelKey: 'structured_action_detail', command: 'display interface GE1/0/1', mode: 'run' },
        { id: 'mac-vlan', labelKey: 'structured_action_vlan_detail', command: 'display vlan 20', mode: 'run' },
      ]);

      const ciscoMacOut = [
        '          Mac Address Table',
        '-------------------------------------------',
        'Vlan    Mac Address       Type        Ports',
        '----    -----------       --------    -----',
        '  20    0050.56ab.cdef    DYNAMIC     Gi1/0/1',
        'Total Mac Addresses for this criterion: 1',
      ].join('\n');
      const cMac = parseStructuredCommandOutput('show mac address-table', ciscoMacOut);
      expect(cMac).not.toBeNull();
      expect(cMac!.kind).toBe('switch_mac');
      expect(cMac!.rows).toHaveLength(1);
      expect(buildStructuredRowActions(cMac!, cMac!.rows[0], 'show mac address-table')).toEqual([
        { id: 'mac-if', labelKey: 'structured_action_detail', command: 'show interface Gi1/0/1', mode: 'run' },
        { id: 'mac-vlan', labelKey: 'structured_action_vlan_detail', command: 'show vlan id 20', mode: 'run' },
      ]);
    });

    it('parses H3C display arp and Linux arp -n with incomplete-entry alerts and interface actions', () => {
      const h3cArpOut = [
        'IP address      MAC address    VLAN/VSI name      Interface                Aging Type',
        '10.0.0.1        0050-56ab-cdef 300                XGE1/0/49                19    D',
        '10.0.0.99       Incomplete     300                XGE1/0/49                1     I',
      ].join('\n');
      const arp = parseStructuredCommandOutput('display arp', h3cArpOut);
      expect(arp).not.toBeNull();
      expect(arp!.kind).toBe('switch_arp');
      expect(arp!.rows).toHaveLength(2);
      expect(arp!.rows[0].tone).toBe('ok');
      expect(arp!.rows[1].tone).toBe('warn');
      expect(arp!.alertCount).toBe(1);
      expect(buildStructuredRowActions(arp!, arp!.rows[0], 'display arp')).toEqual([
        { id: 'arp-if', labelKey: 'structured_action_detail', command: 'display interface XGE1/0/49', mode: 'run' },
      ]);

      const linuxArpOut = [
        'Address                  HWtype  HWaddress           Flags Mask            Iface',
        '10.0.2.1                 ether   00:50:56:ab:cd:ef   C                     eth0',
        '10.0.2.99                        (incomplete)                              eth0',
      ].join('\n');
      const lArp = parseStructuredCommandOutput('arp -n', linuxArpOut);
      expect(lArp).not.toBeNull();
      expect(lArp!.kind).toBe('switch_arp');
      expect(lArp!.rows).toHaveLength(2);
      expect(lArp!.alertCount).toBe(1);
      expect(buildStructuredRowActions(lArp!, lArp!.rows[0], 'arp -n')).toEqual([
        { id: 'arp-if', labelKey: 'structured_action_detail', command: 'ip -s addr show dev eth0', mode: 'run' },
      ]);
    });
  });

  describe('Round 15: Routing tables, LLDP/CDP neighbor topology, and Container Images cards', () => {
    it('parses H3C/Huawei display ip routing-table and Linux ip route with interface actions', () => {
      const h3cRouteOut = [
        'Destinations : 3        Routes : 3',
        'Destination/Mask   Proto   Pre Cost        NextHop         Interface',
        '0.0.0.0/0          Static  60  0           10.0.0.1        Vlan300',
        '10.0.0.0/24        Direct  0   0           10.0.0.27       Vlan300',
        '192.168.99.0/24    Static  60  0           0.0.0.0         NULL0',
      ].join('\n');
      const rt = parseStructuredCommandOutput('display ip routing-table', h3cRouteOut);
      expect(rt).not.toBeNull();
      expect(rt!.kind).toBe('switch_route');
      expect(rt!.rows).toHaveLength(3);
      expect(rt!.rows[0].tone).toBe('ok');
      expect(rt!.rows[1].tone).toBe('info');
      expect(rt!.rows[2].tone).toBe('warn');
      expect(rt!.alertCount).toBe(1);
      expect(buildStructuredRowActions(rt!, rt!.rows[0], 'display ip routing-table')).toEqual([
        { id: 'route-if', labelKey: 'structured_action_detail', command: 'display interface Vlan300', mode: 'run' },
      ]);

      const linuxIpRoute = [
        'default via 10.0.2.1 dev eth0 proto static metric 100',
        '10.0.2.0/24 dev eth0 proto kernel scope link src 10.0.2.200 metric 100',
        'blackhole 198.51.100.0/24',
      ].join('\n');
      const lrt = parseStructuredCommandOutput('ip r', linuxIpRoute);
      expect(lrt).not.toBeNull();
      expect(lrt!.kind).toBe('switch_route');
      expect(lrt!.rows).toHaveLength(3);
      expect(lrt!.rows[0].cells[1]).toBe('10.0.2.1');
      expect(lrt!.rows[2].tone).toBe('warn');
      expect(lrt!.alertCount).toBe(1);
      expect(buildStructuredRowActions(lrt!, lrt!.rows[0], 'ip r')).toEqual([
        { id: 'route-if', labelKey: 'structured_action_detail', command: 'ip -s addr show dev eth0', mode: 'run' },
      ]);
    });

    it('parses H3C/Huawei LLDP and Cisco wrapped CDP neighbor tables cleanly', () => {
      const h3cLldp = [
        'System Name          Local Interface Chassis ID      Port ID',
        'CORE-SW-01           XGE1/0/49       0050-56ab-cdef  Ten-GigabitEthernet1/0/1',
        'AP-3F-02             GE1/0/10        a45e-6012-3456  GigabitEthernet0/0/1',
      ].join('\n');
      const lldp = parseStructuredCommandOutput('display lldp neighbor-information list', h3cLldp);
      expect(lldp).not.toBeNull();
      expect(lldp!.kind).toBe('switch_lldp');
      expect(lldp!.rows).toHaveLength(2);
      expect(buildStructuredRowActions(lldp!, lldp!.rows[0], 'display lldp neighbor-information list')).toEqual([
        { id: 'lldp-if', labelKey: 'structured_action_detail', command: 'display interface XGE1/0/49', mode: 'run' },
      ]);

      const ciscoCdp = [
        'Device ID        Local Intrfce     Holdtme    Capability  Platform  Port ID',
        'Core-Distribution-Switch-01.corp.local',
        '                 Gig 0/1           164          R S I     WS-C3850  Gig 1/0/48',
        'Total cdp entries displayed : 1',
      ].join('\n');
      const cdp = parseStructuredCommandOutput('show cdp neighbors', ciscoCdp);
      expect(cdp).not.toBeNull();
      expect(cdp!.kind).toBe('switch_lldp');
      expect(cdp!.rows).toHaveLength(1);
      expect(cdp!.rows[0].cells[0]).toBe('Core-Distribution-Switch-01.corp.local');
      expect(cdp!.rows[0].cells[1]).toBe('Gig0/1');
      expect(buildStructuredRowActions(cdp!, cdp!.rows[0], 'show cdp neighbors')).toEqual([
        { id: 'lldp-if', labelKey: 'structured_action_detail', command: 'show interface Gig0/1', mode: 'run' },
      ]);
    });

    it('parses docker/podman images flagging dangling <none> images with inspect and layers actions', () => {
      const imgOut = [
        'REPOSITORY   TAG       IMAGE ID       CREATED       SIZE',
        'mysql        8.0       a1b2c3d4e5f6   2 weeks ago   578MB',
        '<none>       <none>    9f8e7d6c5b4a   4 days ago    142MB',
      ].join('\n');
      const imgs = parseStructuredCommandOutput('docker images', imgOut);
      expect(imgs).not.toBeNull();
      expect(imgs!.kind).toBe('docker_images');
      expect(imgs!.rows).toHaveLength(2);
      expect(imgs!.rows[0].tone).toBe('ok');
      expect(imgs!.rows[1].tone).toBe('warn');
      expect(imgs!.alertCount).toBe(1);
      expect(buildStructuredRowActions(imgs!, imgs!.rows[0], 'docker images')).toEqual([
        { id: 'img-inspect', labelKey: 'structured_action_inspect', command: 'docker image inspect mysql:8.0', mode: 'run' },
        { id: 'img-history', labelKey: 'structured_action_history', command: 'docker history mysql:8.0', mode: 'run' },
      ]);
      // Dangling <none> image falls back to IMAGE ID cleanly
      expect(buildStructuredRowActions(imgs!, imgs!.rows[1], 'docker images')[0].command).toBe(
        'docker image inspect 9f8e7d6c5b4a'
      );
    });
  });

  describe('Round 16: Modern Docker CLI v28/v29 containerd image store table', () => {
    it('parses Docker CLI v28/v29 IMAGE/ID/DISK USAGE/CONTENT SIZE/EXTRA output with In-Use tones and direct actions', () => {
      const modernDockerImages = [
        'i Info -> U In Use',
        'se',
        'IMAGE                   ID             DISK USAGE   CONTENT SIZE   EXTRA',
        'aiterm-nobase64:latest  1f2b4559df6e       12.6MB         3.86MB    U',
        'alpine:latest           f59abe656b69       12.7MB         3.94MB    U',
        'busybox:latest          a46257e06c82       6.74MB         2.23MB',
        'mysql:8.0               7dcddc01f13b        1.1GB          249MB    U',
        '<none>:<none>           9f8e7d6c5b4a        142MB         41.2MB',
      ].join('\n');

      const parsed = parseStructuredCommandOutput('docker images', modernDockerImages);
      expect(parsed).not.toBeNull();
      expect(parsed!.kind).toBe('docker_images');
      expect(parsed!.headers).toEqual(['IMAGE', 'ID', 'DISK USAGE', 'CONTENT SIZE', 'EXTRA']);
      expect(parsed!.rows).toHaveLength(5);

      // In-use images get ok tone + EXTRA statusCol badge; unused get muted; dangling gets warn alert
      expect(parsed!.rows[0].cells).toEqual(['aiterm-nobase64:latest', '1f2b4559df6e', '12.6MB', '3.86MB', 'U']);
      expect(parsed!.rows[0].tone).toBe('ok');
      expect(parsed!.rows[0].statusCol).toBe(4);

      expect(parsed!.rows[2].cells).toEqual(['busybox:latest', 'a46257e06c82', '6.74MB', '2.23MB', '—']);
      expect(parsed!.rows[2].tone).toBe('muted');
      expect(parsed!.rows[2].statusCol).toBeUndefined();

      expect(parsed!.rows[3].cells).toEqual(['mysql:8.0', '7dcddc01f13b', '1.1GB', '249MB', 'U']);
      expect(parsed!.rows[3].tone).toBe('ok');

      expect(parsed!.rows[4].tone).toBe('warn');
      expect(parsed!.alertCount).toBe(1);

      expect(buildStructuredRowActions(parsed!, parsed!.rows[3], 'docker images')).toEqual([
        { id: 'img-inspect', labelKey: 'structured_action_inspect', command: 'docker image inspect mysql:8.0', mode: 'run' },
        { id: 'img-history', labelKey: 'structured_action_history', command: 'docker history mysql:8.0', mode: 'run' },
      ]);
      expect(buildStructuredRowActions(parsed!, parsed!.rows[4], 'docker images')[0].command).toBe(
        'docker image inspect 9f8e7d6c5b4a'
      );
    });
  });

  describe('Round 17: Expanded Smart Cards (docker compose ps, docker stats, helm list, ip neigh, OSPF/BGP neighbors)', () => {
    it('parses docker compose ps without CONTAINER ID and maps NAME to container actions', () => {
      const composeOut = [
        'NAME                IMAGE               COMMAND                  SERVICE   CREATED         STATUS                   PORTS',
        'app-web-1           nginx:alpine        "/docker-entrypoint.…"   web       3 hours ago     Up 3 hours (healthy)     0.0.0.0:8080->80/tcp',
        'app-worker-1        python:3.12-slim    "python worker.py"       worker    3 hours ago     Restarting (1) 5s ago',
      ].join('\n');
      const parsed = parseStructuredCommandOutput('docker compose ps', composeOut);
      expect(parsed).not.toBeNull();
      expect(parsed!.kind).toBe('docker_ps');
      expect(parsed!.rows).toHaveLength(2);
      expect(parsed!.rows[0].tone).toBe('ok');
      expect(parsed!.rows[1].tone).toBe('warn');
      expect(parsed!.alertCount).toBe(1);
      expect(buildStructuredRowActions(parsed!, parsed!.rows[0], 'docker compose ps')).toEqual([
        { id: 'logs', labelKey: 'structured_action_logs', command: 'docker logs --tail 100 app-web-1', mode: 'run' },
        { id: 'shell', labelKey: 'structured_action_shell', command: 'docker exec -it app-web-1 sh', mode: 'fill' },
      ]);
    });

    it('parses docker stats --no-stream with MEM% usage bar, peak alerts, and container diagnostic actions', () => {
      const statsOut = [
        'CONTAINER ID   NAME         CPU %     MEM USAGE / LIMIT     MEM %     NET I/O           BLOCK I/O         PIDS',
        '7dcddc01f13b   mysql-demo   4.25%     412MiB / 2GiB         20.12%    14.2MB / 8.1MB    22MB / 104MB      38',
        'a1b2c3d4e5f6   api-heavy    92.40%    1.85GiB / 2GiB        92.50%    1.2GB / 940MB     0B / 0B           64',
      ].join('\n');
      const parsed = parseStructuredCommandOutput('docker stats --no-stream', statsOut);
      expect(parsed).not.toBeNull();
      expect(parsed!.kind).toBe('docker_stats');
      expect(parsed!.rows).toHaveLength(2);
      expect(parsed!.rows[0].tone).toBe('ok');
      expect(parsed!.rows[0].usagePercent).toBeCloseTo(20.12, 1);
      expect(parsed!.rows[1].tone).toBe('error');
      expect(parsed!.rows[1].usagePercent).toBeCloseTo(92.5, 1);
      expect(parsed!.alertCount).toBe(1);
      expect(buildStructuredRowActions(parsed!, parsed!.rows[0], 'docker stats --no-stream')).toEqual([
        { id: 'stats-logs', labelKey: 'structured_action_logs', command: 'docker logs --tail 100 mysql-demo', mode: 'run' },
        { id: 'stats-inspect', labelKey: 'structured_action_inspect', command: 'docker inspect mysql-demo', mode: 'run' },
      ]);
    });

    it('parses tab-delimited helm list -A output with failed/pending alerts and status/history actions', () => {
      const helmOut = [
        'NAME\tNAMESPACE\tREVISION\tUPDATED\tSTATUS\tCHART\tAPP VERSION',
        'ingress-nginx\tingress\t4\t2026-12-01 10:00:00 +0800 CST\tdeployed\tingress-nginx-4.11.0\t1.11.0',
        'payments-api\tprod\t9\t2026-12-05 14:22:10 +0800 CST\tfailed\tpayments-2.3.1\t2.3.1',
      ].join('\n');
      const parsed = parseStructuredCommandOutput('helm list -A', helmOut);
      expect(parsed).not.toBeNull();
      expect(parsed!.kind).toBe('helm_releases');
      expect(parsed!.rows).toHaveLength(2);
      expect(parsed!.rows[0].tone).toBe('ok');
      expect(parsed!.rows[1].tone).toBe('error');
      expect(parsed!.alertCount).toBe(1);
      expect(buildStructuredRowActions(parsed!, parsed!.rows[1], 'helm list -A')).toEqual([
        { id: 'helm-status', labelKey: 'structured_action_status', command: 'helm status payments-api -n prod', mode: 'run' },
        { id: 'helm-history', labelKey: 'structured_action_history', command: 'helm history payments-api -n prod', mode: 'run' },
      ]);
    });

    it('parses modern Linux ip neigh into switch_arp and H3C/Cisco OSPF & BGP peers into switch_neighbors', () => {
      const ipNeighOut = [
        '10.0.2.1 dev eth0 lladdr 00:50:56:ab:cd:ef REACHABLE',
        '10.0.2.99 dev eth0 FAILED',
      ].join('\n');
      const neigh = parseStructuredCommandOutput('ip neigh', ipNeighOut);
      expect(neigh).not.toBeNull();
      expect(neigh!.kind).toBe('switch_arp');
      expect(neigh!.rows).toHaveLength(2);
      expect(neigh!.rows[0].tone).toBe('ok');
      expect(neigh!.rows[1].tone).toBe('warn');
      expect(neigh!.alertCount).toBe(1);
      expect(buildStructuredRowActions(neigh!, neigh!.rows[0], 'ip neigh')).toEqual([
        { id: 'arp-if', labelKey: 'structured_action_detail', command: 'ip -s addr show dev eth0', mode: 'run' },
      ]);

      const h3cOspf = [
        'OSPF Process 1 with Router ID 10.0.0.27',
        'Area Id          Interface                        Neighbor id      State',
        '0.0.0.0          Vlan300                          10.0.0.1         Full/DR',
        '0.0.0.0          XGE1/0/49                        10.0.0.2         Init',
      ].join('\n');
      const ospf = parseStructuredCommandOutput('display ospf peer brief', h3cOspf);
      expect(ospf).not.toBeNull();
      expect(ospf!.kind).toBe('switch_neighbors');
      expect(ospf!.rows).toHaveLength(2);
      expect(ospf!.rows[0].tone).toBe('ok');
      expect(ospf!.rows[1].tone).toBe('error');
      expect(ospf!.alertCount).toBe(1);
      expect(buildStructuredRowActions(ospf!, ospf!.rows[0], 'display ospf peer brief')).toEqual([
        { id: 'neigh-if', labelKey: 'structured_action_detail', command: 'display interface Vlan300', mode: 'run' },
      ]);

      const ciscoBgp = [
        'Neighbor        V           AS MsgRcvd MsgSent   TblVer  InQ OutQ Up/Down  State/PfxRcd',
        '192.0.2.1       4        65001    1204    1198      421    0    0 3d12h          128',
        '192.0.2.2       4        65002       0       0        1    0    0 never    Active',
      ].join('\n');
      const bgp = parseStructuredCommandOutput('show ip bgp summary', ciscoBgp);
      expect(bgp).not.toBeNull();
      expect(bgp!.kind).toBe('switch_neighbors');
      expect(bgp!.rows).toHaveLength(2);
      expect(bgp!.rows[0].tone).toBe('ok');
      expect(bgp!.rows[1].tone).toBe('error');
      expect(bgp!.alertCount).toBe(1);
      expect(buildStructuredRowActions(bgp!, bgp!.rows[1], 'show ip bgp summary')).toEqual([
        { id: 'bgp-peer', labelKey: 'structured_action_detail', command: 'show ip bgp neighbors 192.0.2.2', mode: 'run' },
      ]);
    });
  });

  describe('Round 18: Human-size sorting, Windows netstat/Get-Service, systemd timers, and Docker networks/volumes', () => {
    it('sorts human byte sizes and compound docker stats memory accurately (21.8kB < 419MB < 1.1GB)', () => {
      const sizes = ['1.1GB', '21.8kB', '419MB', '12.6MB', '6.74MB'];
      const sorted = [...sizes].sort((a, b) => compareStructuredCells(a, b, 'DISK USAGE', 'docker_images'));
      expect(sorted).toEqual(['21.8kB', '6.74MB', '12.6MB', '419MB', '1.1GB']);

      const memUsage = ['1.85GiB / 2GiB', '23.77MiB / 7.5GiB', '396.4MiB / 7.5GiB'];
      const sortedMem = [...memUsage].sort((a, b) =>
        compareStructuredCells(a, b, 'MEM USAGE / LIMIT', 'docker_stats')
      );
      expect(sortedMem).toEqual(['23.77MiB / 7.5GiB', '396.4MiB / 7.5GiB', '1.85GiB / 2GiB']);

      const cpuSecs = ['17,414.31', '109.69', '4,800.80'];
      const sortedCpu = [...cpuSecs].sort((a, b) =>
        compareStructuredCells(a, b, 'CPU(s)', 'win_processes')
      );
      expect(sortedCpu).toEqual(['109.69', '4,800.80', '17,414.31']);
    });

    it('parses Windows netstat -ano accurately without Recv-Q shift and generates Get-Process action', () => {
      const winNetstat = [
        'Active Connections',
        '  Proto  Local Address          Foreign Address        State           PID',
        '  TCP    127.0.0.1:17380        0.0.0.0:0              LISTENING       21456',
        '  TCP    10.0.2.15:52310        10.0.2.200:22          ESTABLISHED     9812',
        '  UDP    0.0.0.0:5353           *:*                                    4428',
      ].join('\n');
      const parsed = parseStructuredCommandOutput('netstat -ano', winNetstat);
      expect(parsed).not.toBeNull();
      expect(parsed!.kind).toBe('sockets');
      expect(parsed!.headers).toEqual(['Proto', 'Local Address', 'Foreign Address', 'State', 'PID']);
      expect(parsed!.rows).toHaveLength(3);
      expect(parsed!.rows[0].cells).toEqual(['TCP', '127.0.0.1:17380', '0.0.0.0:0', 'LISTENING', '21456']);
      expect(parsed!.rows[0].tone).toBe('ok');
      expect(parsed!.rows[1].tone).toBe('info');
      expect(parsed!.rows[2].cells).toEqual(['UDP', '0.0.0.0:5353', '*:*', '—', '4428']);
      expect(buildStructuredRowActions(parsed!, parsed!.rows[0], 'netstat -ano')).toEqual([
        {
          id: 'proc',
          labelKey: 'structured_action_process',
          command: 'Get-Process -Id 21456 | Format-Table Id,ProcessName,CPU,WorkingSet -AutoSize',
          mode: 'run',
        },
      ]);
    });

    it('parses Windows PowerShell Get-Service, systemd list-timers, docker network ls, and docker volume ls', () => {
      const winSvcOut = [
        'Status   Name               DisplayName',
        '------   ----               -----------',
        'Running  Spooler            Print Spooler',
        'Running  AnyShare Service   AnyShare Service',
        'Stopped  wuauserv           Windows Update',
      ].join('\n');
      const winSvc = parseStructuredCommandOutput('Get-Service', winSvcOut);
      expect(winSvc).not.toBeNull();
      expect(winSvc!.kind).toBe('win_services');
      expect(winSvc!.rows).toHaveLength(3);
      expect(winSvc!.rows[0].tone).toBe('ok');
      expect(winSvc!.rows[2].tone).toBe('muted');
      expect(buildStructuredRowActions(winSvc!, winSvc!.rows[1], 'Get-Service')[0].command).toContain(
        "Get-Service -Name 'AnyShare Service'"
      );

      const timerOut = [
        'NEXT                        LEFT        LAST                        PASSED       UNIT                         ACTIVATES',
        'Mon 2026-12-07 00:00:00 CST 6h left     Sun 2026-12-06 00:00:00 CST 17h ago      logrotate.timer              logrotate.service',
        '1 timers listed.',
      ].join('\n');
      const timers = parseStructuredCommandOutput('systemctl list-timers', timerOut);
      expect(timers).not.toBeNull();
      expect(timers!.kind).toBe('systemctl');
      expect(timers!.rows).toHaveLength(1);
      expect(buildStructuredRowActions(timers!, timers!.rows[0], 'systemctl list-timers')[0].command).toBe(
        'systemctl status logrotate.timer --no-pager -l'
      );

      const netOut = [
        'NETWORK ID     NAME       DRIVER    SCOPE',
        'a1b2c3d4e5f6   bridge     bridge    local',
        'f9e8d7c6b5a4   prod_net   overlay   swarm',
      ].join('\n');
      const nets = parseStructuredCommandOutput('docker network ls', netOut);
      expect(nets).not.toBeNull();
      expect(nets!.kind).toBe('docker_networks');
      expect(nets!.rows[0].tone).toBe('ok');
      expect(nets!.rows[1].tone).toBe('info');
      expect(buildStructuredRowActions(nets!, nets!.rows[1], 'docker network ls')).toEqual([
        { id: 'net-inspect', labelKey: 'structured_action_inspect', command: 'docker network inspect prod_net', mode: 'run' },
      ]);

      const volOut = [
        'DRIVER    VOLUME NAME',
        'local     mysql_data',
        'nfs       shared_backups',
      ].join('\n');
      const vols = parseStructuredCommandOutput('docker volume ls', volOut);
      expect(vols).not.toBeNull();
      expect(vols!.kind).toBe('docker_volumes');
      expect(vols!.rows).toHaveLength(2);
      expect(buildStructuredRowActions(vols!, vols!.rows[0], 'docker volume ls')).toEqual([
        { id: 'vol-inspect', labelKey: 'structured_action_inspect', command: 'docker volume inspect mysql_data', mode: 'run' },
      ]);
    });
  });

  describe('Round 19: kube_top, findmnt/mount, and Windows Get-Process structured cards', () => {
    it('parses kubectl top nodes & pods with MEMORY% usage bar, peak alerts, and describe/logs actions', () => {
      const topNodes = [
        'NAME           CPU(cores)   CPU%   MEMORY(bytes)   MEMORY%',
        'worker-01      420m         10%    2400Mi          30%',
        'worker-02      3600m        90%    7400Mi          92%',
      ].join('\n');
      const nodes = parseStructuredCommandOutput('kubectl top nodes', topNodes);
      expect(nodes).not.toBeNull();
      expect(nodes!.kind).toBe('kube_top');
      expect(nodes!.rows).toHaveLength(2);
      expect(nodes!.rows[0].tone).toBe('ok');
      expect(nodes!.rows[0].usagePercent).toBe(30);
      expect(nodes!.rows[1].tone).toBe('error');
      expect(nodes!.rows[1].usagePercent).toBe(92);
      expect(nodes!.alertCount).toBe(1);
      expect(buildStructuredRowActions(nodes!, nodes!.rows[1], 'kubectl top nodes')).toEqual([
        { id: 'ktop-node-desc', labelKey: 'structured_action_describe', command: 'kubectl describe node worker-02', mode: 'run' },
      ]);

      const topPods = [
        'NAMESPACE   NAME                CPU(cores)   MEMORY(bytes)',
        'prod        payments-api-7f8b   1250m        2500Mi',
        'default     nginx-5c9b          12m          18Mi',
      ].join('\n');
      const pods = parseStructuredCommandOutput('kubectl top pods -A', topPods);
      expect(pods).not.toBeNull();
      expect(pods!.kind).toBe('kube_top');
      expect(pods!.rows[0].tone).toBe('warn');
      expect(pods!.alertCount).toBe(1);
      expect(buildStructuredRowActions(pods!, pods!.rows[0], 'kubectl top pods -A')).toEqual([
        { id: 'ktop-pod-logs', labelKey: 'structured_action_logs', command: 'kubectl logs --tail=100 -n prod payments-api-7f8b', mode: 'run' },
        { id: 'ktop-pod-desc', labelKey: 'structured_action_describe', command: 'kubectl describe pod -n prod payments-api-7f8b', mode: 'run' },
      ]);
    });

    it('parses Linux findmnt tree and POSIX mount output flagging read-only and network filesystems', () => {
      const findmntOut = [
        'TARGET                        SOURCE                   FSTYPE    OPTIONS',
        '/                             /dev/mapper/rocky-root   xfs       rw,relatime,attr2',
        '├─/boot                       /dev/sda1                xfs       ro,relatime',
        '├─/mnt/nas                    10.0.2.50:/exports/data  nfs4      rw,relatime',
        '└─/proc                       proc                     proc      rw,nosuid,nodev',
      ].join('\n');
      const fm = parseStructuredCommandOutput('findmnt', findmntOut);
      expect(fm).not.toBeNull();
      expect(fm!.kind).toBe('mount_points');
      expect(fm!.rows).toHaveLength(4);
      expect(fm!.rows[0].tone).toBe('ok');
      expect(fm!.rows[1].tone).toBe('warn');
      expect(fm!.rows[2].tone).toBe('info');
      expect(fm!.rows[3].tone).toBe('muted');
      expect(fm!.alertCount).toBe(1);
      expect(buildStructuredRowActions(fm!, fm!.rows[2], 'findmnt')[0].command).toBe(
        "du -xhd 1 '/mnt/nas' 2>/dev/null | sort -hr | head -n 20"
      );
      expect(buildStructuredRowActions(fm!, fm!.rows[3], 'findmnt')).toEqual([]);
    });

    it('parses Windows PowerShell Get-Process with right-aligned columns and blank CPU(s) cells', () => {
      const gpsOut = [
        'Handles  NPM(K)    PM(K)      WS(K)     CPU(s)     Id  SI ProcessName',
        '-------  ------    -----      -----     ------     --  -- -----------',
        '    412      24    18240      42120       1.45   8420   1 Code',
        '    198      14     9812      18400              4112   0 svchost',
        '   1820      92  1450000    1580000      42.10  19240   1 chrome',
      ].join('\n');
      const procs = parseStructuredCommandOutput('Get-Process', gpsOut);
      expect(procs).not.toBeNull();
      expect(procs!.kind).toBe('win_processes');
      expect(procs!.rows).toHaveLength(3);
      expect(procs!.rows[1].cells).toEqual(['198', '14', '9812', '18400', '—', '4112', '0', 'svchost']);
      expect(procs!.rows[2].tone).toBe('warn');
      expect(procs!.alertCount).toBe(1);
      expect(buildStructuredRowActions(procs!, procs!.rows[0], 'Get-Process')).toEqual([
        {
          id: 'win-proc-detail',
          labelKey: 'structured_action_process',
          command: 'Get-Process -Id 8420 | Format-List Id,ProcessName,Path,CPU,WorkingSet64,StartTime',
          mode: 'run',
        },
      ]);
    });
  });

  describe('Round 20: SQL/ASCII box & psql table Smart Cards + RFC-4180 CSV export', () => {
    it('parses MySQL ASCII box tables (1-column SHOW DATABASES and multi-column SELECT) cleanly', () => {
      const mysqlShowDb = [
        '+--------------------+',
        '| Database           |',
        '+--------------------+',
        '| information_schema |',
        '| app_prod           |',
        '+--------------------+',
        '2 rows in set (0.00 sec)',
      ].join('\n');
      const dbs = parseStructuredCommandOutput('SHOW DATABASES;', mysqlShowDb);
      expect(dbs).not.toBeNull();
      expect(dbs!.kind).toBe('sql_table');
      expect(dbs!.headers).toEqual(['Database']);
      expect(dbs!.rows.map((r) => r.cells[0])).toEqual(['information_schema', 'app_prod']);

      const mysqlSelect = [
        '+----+----------+--------+',
        '| id | username | status |',
        '+----+----------+--------+',
        '|  1 | alice    | active |',
        '|  2 | bob      | NULL   |',
        '+----+----------+--------+',
        '2 rows in set (0.01 sec)',
      ].join('\n');
      const sel = parseStructuredCommandOutput('SELECT id, username, status FROM users;', mysqlSelect);
      expect(sel).not.toBeNull();
      expect(sel!.kind).toBe('sql_table');
      expect(sel!.headers).toEqual(['id', 'username', 'status']);
      expect(sel!.rows).toHaveLength(2);
      expect(sel!.rows[1].cells).toEqual(['2', 'bob', 'NULL']);
    });

    it('parses PostgreSQL psql pipe tables including wrapped continuation lines and formats RFC-4180 CSV', () => {
      const psqlList = [
        '                                 List of databases',
        '   Name    |  Owner   | Encoding |   Collate   | Access privileges',
        '-----------+----------+----------+-------------+-----------------------',
        ' postgres  | postgres | UTF8     | en_US.utf8  |',
        ' template1 | postgres | UTF8     | en_US.utf8  | =c/postgres          +',
        '           |          |          |             | postgres=CTc/postgres',
        '(2 rows)',
      ].join('\n');
      const pg = parseStructuredCommandOutput('\\l', psqlList);
      expect(pg).not.toBeNull();
      expect(pg!.kind).toBe('sql_table');
      expect(pg!.headers).toEqual(['Name', 'Owner', 'Encoding', 'Collate', 'Access privileges']);
      expect(pg!.rows).toHaveLength(2);
      expect(pg!.rows[0].cells[4]).toBe('—');
      expect(pg!.rows[1].cells[4]).toBe('=c/postgres; postgres=CTc/postgres');

      const csv = formatStructuredAsCsv(
        ['Name', 'Note'],
        [
          { cells: ['alpha', 'ok, "quoted"'], tone: 'ok' },
          { cells: ['beta', '—'], tone: 'muted' },
        ]
      );
      expect(csv).toBe('Name,Note\nalpha,"ok, ""quoted"""\nbeta,');
    });
  });

  describe('Round 21: Portable preferences migration, plaintext secret stripping, and SSH host key policy', () => {
    it('collects portable behavior prefs while strictly excluding machine-local paths and credentials', () => {
      localStorage.setItem('atermio_theme', 'dracula');
      localStorage.setItem('atermio_language', 'en-US');
      localStorage.setItem(SSH_HOST_KEY_POLICY_KEY, 'yes');
      localStorage.setItem('atermio_right_click_action', 'paste');
      localStorage.setItem('atermio_modern_progress_bar', 'false');
      localStorage.setItem('atermio_sftp_auto_open', 'true');
      localStorage.setItem(
        STRUCTURED_CARD_PREFS_KEY,
        JSON.stringify({ docker_ps: 'raw', sql_table: 'card' })
      );
      localStorage.setItem('atermio_pinned_snippet_ids', JSON.stringify(['sn-1', 'sn-2']));
      // Machine-local & sensitive entries that must NEVER leak into portable preferences
      localStorage.setItem('atermio_log_dir', 'C:\\Users\\alice\\Logs');
      localStorage.setItem('atermio_custom_data_dir', 'D:\\PrivateData');
      localStorage.setItem('atermio_sync_device_id', 'dev-machine-123');
      localStorage.setItem('atermio_cloud_sync_config', JSON.stringify({ token: 'secret-tok' }));
      localStorage.setItem('atermio_inbound_mcp_config', JSON.stringify({ token: 'mcp-tok' }));

      const prefs = collectPortablePreferences();
      expect(prefs.version).toBe(1);
      // Legacy dark theme IDs ('dracula', 'nord', etc.) normalize to canonical 'dark'
      expect(prefs.themeId).toBe('dark');
      expect(prefs.language).toBe('en-US');
      expect(prefs.sshHostKeyPolicy).toBe('yes');
      expect(prefs.rightClickAction).toBe('paste');
      expect(prefs.modernProgressBar).toBe(false);
      expect(prefs.sftpAutoOpen).toBe(true);
      expect(prefs.structuredCardPrefs).toEqual({ docker_ps: 'raw', sql_table: 'card' });
      expect(prefs.pinnedSnippetIds).toEqual(['sn-1', 'sn-2']);

      const serialized = JSON.stringify(prefs);
      expect(serialized).not.toContain('C:\\\\Users\\\\alice');
      expect(serialized).not.toContain('PrivateData');
      expect(serialized).not.toContain('dev-machine-123');
      expect(serialized).not.toContain('secret-tok');
      expect(serialized).not.toContain('mcp-tok');
    });

    it('merges nested maps & lists in merge mode and replaces cleanly in overwrite mode', () => {
      localStorage.setItem(
        STRUCTURED_CARD_PREFS_KEY,
        JSON.stringify({ docker_ps: 'card', df: 'raw' })
      );
      localStorage.setItem('atermio_pinned_snippet_ids', JSON.stringify(['local-1']));

      applyPortablePreferences(
        {
          structuredCardPrefs: { docker_ps: 'raw', sql_table: 'card' },
          pinnedSnippetIds: ['remote-2'],
          sshHostKeyPolicy: 'no',
        },
        'merge',
        { skipMirrorWrite: true }
      );

      expect(JSON.parse(localStorage.getItem(STRUCTURED_CARD_PREFS_KEY) || '{}')).toEqual({
        docker_ps: 'raw',
        df: 'raw',
        sql_table: 'card',
      });
      expect(JSON.parse(localStorage.getItem('atermio_pinned_snippet_ids') || '[]')).toEqual([
        'local-1',
        'remote-2',
      ]);
      expect(getSshHostKeyPolicy()).toBe('no');

      applyPortablePreferences(
        {
          structuredCardPrefs: { sql_table: 'raw' },
          pinnedSnippetIds: ['only-remote'],
          sshHostKeyPolicy: 'accept-new',
        },
        'overwrite',
        { skipMirrorWrite: true }
      );

      expect(JSON.parse(localStorage.getItem(STRUCTURED_CARD_PREFS_KEY) || '{}')).toEqual({
        sql_table: 'raw',
      });
      expect(JSON.parse(localStorage.getItem('atermio_pinned_snippet_ids') || '[]')).toEqual([
        'only-remote',
      ]);
      expect(getSshHostKeyPolicy()).toBe('accept-new');

      const merged = mergePortablePreferences(
        { themeId: 'cyber', structuredCardPrefs: { df: 'card' }, pinnedSnippetIds: ['a'] },
        { themeId: 'nord', language: 'en-US', structuredCardPrefs: { ps: 'raw' }, pinnedSnippetIds: ['b'] }
      );
      expect(merged.themeId).toBe('default');
      expect(merged.language).toBe('en-US');
      expect(merged.structuredCardPrefs).toEqual({ ps: 'raw', df: 'card' });
      expect(merged.pinnedSnippetIds).toEqual(['a', 'b']);

      const mergedFromRemoteLegacy = mergePortablePreferences(
        {},
        { themeId: 'nord' }
      );
      expect(mergedFromRemoteLegacy.themeId).toBe('dark');
    });

    it('strips AI API keys on plaintext backup export while preserving existing keys on merge import and legacy backups', async () => {
      localStorage.setItem(
        'atermio_ai_config',
        JSON.stringify({
          enabled: true,
          providerId: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-4o-mini',
          apiKey: 'sk-super-secret-live-key',
        })
      );
      saveAllProviderProfiles({
        openai: {
          providerId: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-4o-mini',
          apiKey: 'sk-profile-secret',
          configured: true,
        },
      });

      const withSecrets = collectPortableAiConfig(true);
      expect(withSecrets.aiConfig?.apiKey).toBe('sk-super-secret-live-key');
      expect(withSecrets.aiProviderProfiles?.openai.apiKey).toBe('sk-profile-secret');

      // Plaintext JSON export MUST strip all API keys even if caller passed secret-bearing BackupData
      const rawData = collectCurrentBackupData(true);
      const plainJson = await createBackupFile(rawData);
      expect(plainJson).not.toContain('sk-super-secret-live-key');
      expect(plainJson).not.toContain('sk-profile-secret');

      const parsedPlain = await parseBackupFile(plainJson);
      expect(parsedPlain.aiConfig?.apiKey).toBe('');
      expect(parsedPlain.aiProviderProfiles?.openai.apiKey).toBe('');
      expect(parsedPlain.preferences?.version).toBe(1);

      // Merging a stripped plaintext backup must NOT wipe valid local API keys
      applyPortableAiConfig(parsedPlain.aiConfig, parsedPlain.aiProviderProfiles, 'merge');
      const afterMerge = collectPortableAiConfig(true);
      expect(afterMerge.aiConfig?.apiKey).toBe('sk-super-secret-live-key');
      expect(afterMerge.aiProviderProfiles?.openai.apiKey).toBe('sk-profile-secret');

      // Legacy backups without `preferences` or `aiConfig` still restore cleanly
      const legacyResult = applyBackupData({ sessions: [], groups: [], snippets: [] }, 'merge');
      expect(legacyResult.sessionsAdded).toBe(0);
    });

    it('normalizes and persists SSH host key verification policy safely', () => {
      expect(normalizeSshHostKeyPolicy('accept-new')).toBe('accept-new');
      expect(normalizeSshHostKeyPolicy('yes')).toBe('yes');
      expect(normalizeSshHostKeyPolicy('no')).toBe('no');
      expect(normalizeSshHostKeyPolicy('invalid')).toBe('accept-new');

      setSshHostKeyPolicy('yes');
      expect(getSshHostKeyPolicy()).toBe('yes');
      setSshHostKeyPolicy('accept-new');
      expect(getSshHostKeyPolicy()).toBe('accept-new');
    });
  });

  describe('Round 22: Fullscreen TUI authoritative snapshot resync (top fix)', () => {
    it('CanvasBufferSync.resyncToSnapshot advances sequence monotonically without duplicating live chunks', () => {
      const sync = new CanvasBufferSync();
      const first = sync.hydrate({ data: '\x1b[2J\x1b[1;1Hframe1', seq: 3 });
      expect(first.seed).toContain('frame1');
      expect(sync.getLastAppliedSeq()).toBe(3);

      // Authoritative post-resize snapshot at seq=8
      const resynced = sync.resyncToSnapshot({ data: '\x1b[?2026h\x1b[1;1Htop - ok\x1b[?2026l', seq: 8 });
      expect(resynced).toContain('top - ok');
      expect(sync.getLastAppliedSeq()).toBe(8);

      // Older or equal chunks (seq <= 8) must be deduplicated, newer chunks (seq > 8) pass through
      expect(sync.pushLive({ data: 'stale', seq: 7 })).toBeNull();
      expect(sync.pushLive({ data: 'same', seq: 8 })).toBeNull();
      expect(sync.pushLive({ data: 'fresh-tick', seq: 9 })).toBe('fresh-tick');
    });

    it('canSafelyFitTerminal blocks hidden-tab 0x0 and narrow <20 col fits to prevent tab-switch top wrapping', () => {
      // Hidden display:none tab -> 0x0 must NEVER call fit.fit()
      expect(canSafelyFitTerminal(0, 0)).toBe(false);
      expect(canSafelyFitTerminal(0, 0, { cols: 12, rows: 24 })).toBe(false);
      expect(canSafelyFitTerminal(60, 400, { cols: 12, rows: 24 })).toBe(false);
      expect(canSafelyFitTerminal(800, 40, { cols: 100, rows: 2 })).toBe(false);
      // Narrow proposed dims (<20 cols or <5 rows) must be blocked even on visible container
      expect(canSafelyFitTerminal(800, 600, { cols: 14, rows: 28 })).toBe(false);
      expect(canSafelyFitTerminal(800, 600, { cols: 100, rows: 3 })).toBe(false);
      // Valid visible canvas dimensions pass cleanly
      expect(canSafelyFitTerminal(960, 540, { cols: 120, rows: 32 })).toBe(true);
    });
  });

  describe('Round 26: Telnet switch interactive save prompt deduplication & no-repeat guard', () => {
    it('reproduces H3C Comware 3-step save flow cleanly without duplicate echoes or glued overwrite prompts', () => {
      // Step 1: Switch emits `Are you sure? [Y/N]: `
      let st = mergeStreamOutputChunks(
        { output: '', lastWasCr: false, awaitingInlinePrompt: false },
        ['The current configuration will be written to the device. Are you sure? [Y/N]: '],
        true
      );
      expect(st.output).toBe(
        'The current configuration will be written to the device. Are you sure? [Y/N]: '
      );

      // User answers `y` + Enter (frontend optimistically appends `y\n`)
      st.output = `${st.output}y\n`;

      // Switch echoes `...Are you sure? [Y/N]:y` (no space) + filename prompt lines
      st = mergeStreamOutputChunks(
        st,
        [
          'The current configuration will be written to the device. Are you sure? [Y/N]:y',
          'Please input the file name(*.cfg)[flash:/startup.cfg]',
          '(To leave the existing filename unchanged, press the enter key): ',
        ],
        true
      );
      // Duplicate `:y` echo must be suppressed
      expect(st.output.split('Are you sure?').length - 1).toBe(1);
      expect(st.output).toContain('Please input the file name(*.cfg)[flash:/startup.cfg]');
      expect(st.output.endsWith('(To leave the existing filename unchanged, press the enter key): ')).toBe(true);

      // Step 2: User presses bare Enter on filename prompt -> frontend appends `\n`
      st.output = `${st.output}\n`;

      // Switch commits bare `(To leave...):` echo AND emits `flash:/startup.cfg exists, overwrite? [Y/N]: `
      st = mergeStreamOutputChunks(
        st,
        [
          '(To leave the existing filename unchanged, press the enter key):',
          'flash:/startup.cfg exists, overwrite? [Y/N]: ',
        ],
        true
      );
      // Bare-Enter committed echo must be suppressed AND overwrite prompt must be on its own line (never glued!)
      expect(st.output.split('press the enter key):').length - 1).toBe(1);
      const lastLine = st.output.trimEnd().split('\n').pop();
      expect(lastLine).toBe('flash:/startup.cfg exists, overwrite? [Y/N]:');

      // Step 3: Even if device re-emits the identical overwrite prompt while user hasn't typed `y`, it never duplicates
      st = mergeStreamOutputChunks(
        st,
        [
          'flash:/startup.cfg exists, overwrite? [Y/N]: ',
          'flash:/startup.cfg exists, overwrite? [Y/N]:',
        ],
        true
      );
      expect(st.output.split('overwrite? [Y/N]:').length - 1).toBe(1);
    });

    it('distinguishes strict no-default [Y/N] switch prompts from bare-Enter default prompts', () => {
      expect(confirmPromptRequiresExplicitChoice('flash:/startup.cfg exists, overwrite? [Y/N]:')).toBe(true);
      expect(confirmPromptRequiresExplicitChoice('Are you sure? [Y/N]: ')).toBe(true);
      expect(confirmPromptRequiresExplicitChoice('Delete file? (y/n):')).toBe(true);
      expect(confirmPromptRequiresExplicitChoice('Proceed with reload? [confirm]')).toBe(false);
      expect(confirmPromptRequiresExplicitChoice('Do you want to continue? [Y/n]')).toBe(false);
      expect(confirmPromptRequiresExplicitChoice('Overwrite? [y/N]')).toBe(false);
      expect(looksLikeStandaloneInteractivePrompt('flash:/startup.cfg exists, overwrite? [Y/N]:')).toBe(true);
      expect(looksLikeStandaloneInteractivePrompt('y')).toBe(false);
    });
  });

  describe('Round 27: streamExecutionHelpers classifiers, interactive prompts, and column formatting', () => {
    it('classifies switch/shell interactive prompts including read -sp, [Y/N], filename default, and awaitingInlinePrompt', () => {
      // H3C save confirm
      expect(
        detectInteractivePromptInfo({
          rawOut: 'The current configuration will be written to the device. Are you sure? [Y/N]: ',
          command: 'sa',
          sessionType: 'telnet',
          isSwitch: true,
        })
      ).toEqual({
        type: 'confirm',
        prompt: 'The current configuration will be written to the device. Are you sure? [Y/N]:',
      });

      // H3C filename prompt (text input)
      expect(
        detectInteractivePromptInfo({
          rawOut: 'Please input the file name(*.cfg)[flash:/startup.cfg]\n(To leave the existing filename unchanged, press the enter key):',
          command: 'sa',
          sessionType: 'telnet',
          isSwitch: true,
        })
      ).toEqual({
        type: 'text',
        prompt: '(To leave the existing filename unchanged, press the enter key):',
      });

      // SSH bash `read -sp` secret prompt and bare `read`
      expect(detectInlineShellRead('read -sp "Token: " tok')).toEqual({
        isRead: true,
        isSecret: true,
        hasPromptFlag: true,
      });
      expect(detectInlineShellRead('echo hi | read x')).toEqual({
        isRead: false,
        isSecret: false,
        hasPromptFlag: false,
      });
      expect(
        detectInteractivePromptInfo({
          rawOut: '',
          command: 'read -s secret_val',
          sessionType: 'ssh',
          isSwitch: false,
        })
      ).toEqual({ type: 'password', prompt: '' });

      // Live sentinel Chinese confirm fallback
      expect(
        detectInteractivePromptInfo({
          rawOut: '是否继续部署?',
          command: './deploy.sh',
          awaitingInlinePrompt: true,
          sessionType: 'ssh',
          isSwitch: false,
        })
      ).toEqual({ type: 'confirm', prompt: '是否继续部署?' });

      // Streaming apt/package-manager logs & network errors must NEVER false-trigger interactive input
      for (const aptLine of [
        'E: Failed to fetch http://cn.archive.ubuntu.com/ubuntu/pool/universe/libv/libvirt-login-shell_10.0.0_amd64.deb  Cannot initiate the connection to cn.archive.ubuntu.com:80 (2403:2c80:5::6). - connect (101: Network is unreachable)',
        'E: Unable to fetch some archives, maybe run apt-get update or try with --fix-missing?',
        'Get:5 http://security.ubuntu.com/ubuntu noble-security InRelease [126 kB]',
        'The following packages were automatically installed and are no longer required:',
        '0% [Connecting to cn.archive.ubuntu.com (2403:2c80:5::6)]',
      ]) {
        expect(
          detectInteractivePromptInfo({
            rawOut: aptLine,
            command: 'apt install -y qemu-system-x86 libvirt-daemon-system',
            sessionType: 'ssh',
            isSwitch: false,
          }),
          `streaming apt line should not trigger interactive prompt: ${aptLine}`
        ).toBeNull();
      }
      // Genuine apt confirmation without `-y` still triggers cleanly
      expect(
        detectInteractivePromptInfo({
          rawOut: 'After this operation, 128 MB of additional disk space will be used.\nDo you want to continue? [Y/n] ',
          command: 'apt install qemu-system-x86',
          sessionType: 'ssh',
          isSwitch: false,
        })
      ).toEqual({ type: 'confirm', prompt: 'Do you want to continue? [Y/n]' });
    });

    it('filters benign non-zero exits while preserving real launch/connection errors and command-not-found checks', () => {
      expect(isNonErrorNonZeroExit('systemctl status nginx', 3, 'Active: inactive (dead)')).toBe(true);
      expect(isNonErrorNonZeroExit('systemctl status missing.service', 3, 'Unit missing.service could not be found.')).toBe(false);
      expect(isNonErrorNonZeroExit('diff a.txt b.txt', 1, '1c1\n< a\n---\n> b')).toBe(true);
      expect(isNonErrorNonZeroExit('diff a.txt b.txt', 2, 'diff: b.txt: No such file')).toBe(false);
      expect(isNonErrorNonZeroExit('vim app.conf', 1, '', true)).toBe(true);
      expect(isNonErrorNonZeroExit('ssh 10.0.2.99', 255, 'ssh: connect to host 10.0.2.99: Connection refused')).toBe(false);

      expect(isCommandNotFoundOutput("bash: foo: command not found", false)).toBe(true);
      expect(isCommandNotFoundOutput("% Unrecognized command found at '^' position.", false)).toBe(false);
      expect(isCommandNotFoundOutput("% Unrecognized command found at '^' position.", true)).toBe(true);
    });

    it('deduplicates Ctrl+C indicators and formats multi-column completion output cleanly', () => {
      expect(appendCtrlCMarker('')).toBe('^C');
      expect(appendCtrlCMarker('ping 1.1.1.1')).toBe('ping 1.1.1.1\n^C');
      expect(appendCtrlCMarker('ping 1.1.1.1\n^C')).toBe('ping 1.1.1.1\n^C');

      const formatted = formatTerminalColumns(['alpha', 'beta', 'gamma', 'delta'], 20);
      expect(formatted).toContain('alpha');
      expect(formatted).toContain('delta');
      const many = Array.from({ length: 85 }, (_, i) => `item_${i}`);
      expect(formatTerminalColumns(many)).toContain('Total 85 matches, showing first 80');
    });
  });

  describe('Round 29: fileManagerHelpers formatting, breadcrumbs, and parent path resolution', () => {
    it('formats octal/symbolic permissions, timestamps, and bounded byte sizes safely', () => {
      expect(formatPermissions('0755', true)).toBe('drwxr-xr-x');
      expect(formatPermissions('644', false)).toBe('-rw-r--r--');
      expect(formatPermissions('-rwx------', false)).toBe('-rwx------');
      expect(formatPermissions('', true)).toBe('drwxr-xr-x');

      expect(formatBytes(0)).toBe('0 B');
      expect(formatBytes(-10)).toBe('0 B');
      expect(formatBytes(1536)).toBe('1.5 KB');
      expect(formatBytes(1024 ** 6)).toContain('PB');
      expect(formatSpeed(2048)).toBe('2 KB/s');

      expect(formatFileTime(0)).toBe('-');
      expect(formatFileTime(1700000000, '  Jan 01 2024 00:00:00  ')).toBe('Jan 01 2024 00:00:00');
    });

    it('builds POSIX, Windows, and network-switch breadcrumbs and resolves parent paths cleanly', () => {
      expect(buildRemoteBreadcrumbs('flash:/diagfile/sub')).toEqual([
        { name: 'flash:/', path: 'flash:/' },
        { name: 'diagfile', path: 'flash:/diagfile' },
        { name: 'sub', path: 'flash:/diagfile/sub' },
      ]);
      expect(buildRemoteBreadcrumbs('slot1#flash:/')).toEqual([
        { name: 'slot1#flash:/', path: 'slot1#flash:/' },
      ]);
      expect(buildRemoteBreadcrumbs('/var/log/nginx')).toEqual([
        { name: '/', path: '/' },
        { name: 'var', path: '/var' },
        { name: 'log', path: '/var/log' },
        { name: 'nginx', path: '/var/log/nginx' },
      ]);
      expect(buildLocalBreadcrumbs('C:\\Users\\ops\\Desktop')).toEqual([
        { name: 'C:', path: 'C:/' },
        { name: 'Users', path: 'C:/Users' },
        { name: 'ops', path: 'C:/Users/ops' },
        { name: 'Desktop', path: 'C:/Users/ops/Desktop' },
      ]);

      expect(resolveRemoteParentPath('flash:/diagfile/sub')).toBe('flash:/diagfile');
      expect(resolveRemoteParentPath('flash:/diagfile')).toBe('flash:/');
      expect(resolveRemoteParentPath('flash:/')).toBeNull();
      expect(resolveRemoteParentPath('/var/log')).toBe('/var');
      expect(resolveRemoteParentPath('/var')).toBe('/');
      expect(resolveRemoteParentPath('/')).toBeNull();
    });
  });

  describe('Round 30: i18n nullish empty-string handling and parameter interpolation', () => {
    it('preserves intentionally empty en-US unit strings without falling back to zh-CN or key name', () => {
      try {
        setLanguage('en-US');
        expect(t('agent_step_unit')).toBe('');
        expect(t('status_disk_partitions_count', { count: 3 })).toBe('3 Partitions');

        setLanguage('zh-CN');
        expect(t('agent_step_unit')).toBe('步');
        expect(t('status_disk_partitions_count', { count: 3 })).toBe('共 3 个分区');
      } finally {
        setLanguage('zh-CN');
      }
    });
  });

  describe('Round 59: streaming auto-scroll shrink clamping & upward scroll detection', () => {
    it('never locks userScrolledUp when content height shrinks and browser clamps scrollTop at bottom', () => {
      const atBottom = {
        userScrolledUp: false,
        lastScrollTop: 800,
        programmaticScrollUntil: 1000,
        expectedProgrammaticScrollTop: null,
        lastUserScrollUpAt: 0,
      };
      // 90ms after programmatic window: scrollHeight shrinks by 36px (1400 -> 1364),
      // browser clamps scrollTop from 800 -> 764 while distanceFromBottom remains 0.
      const afterShrink = evaluateScrollTransition(atBottom, {
        scrollTop: 764,
        scrollHeight: 1364,
        clientHeight: 600,
        now: 1120,
      });
      expect(afterShrink.userScrolledUp).toBe(false);
      expect(afterShrink.lastScrollTop).toBe(764);
    });

    it('still locks userScrolledUp immediately when user scrolls away from bottom and unlocks upon return', () => {
      const atBottom = {
        userScrolledUp: false,
        lastScrollTop: 800,
        programmaticScrollUntil: 1000,
        expectedProgrammaticScrollTop: null,
        lastUserScrollUpAt: 0,
      };
      // User drags scrollbar up by 40px (distanceFromBottom = 40 > 8)
      const scrolledUp = evaluateScrollTransition(atBottom, {
        scrollTop: 760,
        scrollHeight: 1400,
        clientHeight: 600,
        now: 1120,
      });
      expect(scrolledUp.userScrolledUp).toBe(true);

      // User scrolls back down to bottom after 300ms
      const returnedToBottom = evaluateScrollTransition(scrolledUp, {
        scrollTop: 798,
        scrollHeight: 1400,
        clientHeight: 600,
        now: 1450,
      });
      expect(returnedToBottom.userScrolledUp).toBe(false);
    });
  });

  describe('Round 60: integer-pixel stream line heights to eliminate subpixel vertical jitter', () => {
    it('renders ping lines, empty lines, and modern progress bars with exact 16px leading-4 / h-4 heights', () => {
      const pingOut = [
        'PING 10.0.1.3 (10.0.1.3) 56(84) bytes of data.',
        '64 bytes from 10.0.1.3: icmp_seq=1 ttl=63 time=25.4 ms',
        '',
        '64 bytes from 10.0.1.3: icmp_seq=2 ttl=63 time=26.2 ms',
      ].join('\n');
      const renderedPing = JSON.stringify(
        renderTerminalColorizedOutput(pingOut, false, 'root@ks:~#', 'ping 10.0.1.3')
      );
      expect(renderedPing).toContain('leading-4');
      expect(renderedPing).toContain('h-4');
      expect(renderedPing).not.toContain('leading-snug');
      expect(renderedPing).not.toContain('h-[1.375em]');

      const progressOut = 'Downloading [##########..........] 50%';
      const renderedBar = JSON.stringify(
        renderTerminalColorizedOutput(progressOut, false, 'root@ks:~#', 'curl -# https://example.com', undefined, true)
      );
      expect(renderedBar).toContain('leading-4');
      expect(renderedBar).not.toContain('leading-snug');
    });
  });

  describe('Round 61: POSIX search/probe exit-code-1 non-error classification', () => {
    it('treats grep/rg/pgrep/pipeline zero-match exit code 1 as normal while keeping real CLI errors', () => {
      expect(isNonErrorNonZeroExit("grep -Ec '(vmx|svm)' /proc/cpuinfo", 1, '0')).toBe(true);
      expect(isNonErrorNonZeroExit("cat /proc/cpuinfo | grep -Ec '(vmx|svm)'", 1, '0')).toBe(true);
      expect(isNonErrorNonZeroExit('sudo grep -c foo /var/log/syslog', 1, '0')).toBe(true);
      expect(isNonErrorNonZeroExit('rg -c pattern src/', 1, '')).toBe(true);
      expect(isNonErrorNonZeroExit('pgrep nonexistent_daemon', 1, '')).toBe(true);
      expect(isNonErrorNonZeroExit('test -f /tmp/missing', 1, '')).toBe(true);

      // Exit code 2 or explicit error output must still be flagged as a genuine error
      expect(
        isNonErrorNonZeroExit(
          "grep -Ec '(vmx|svm)' /no/such/file",
          2,
          'grep: /no/such/file: No such file or directory'
        )
      ).toBe(false);
      expect(
        isNonErrorNonZeroExit('grep --bad-flag foo', 1, 'grep: unrecognized option --bad-flag')
      ).toBe(false);
    });
  });
});
