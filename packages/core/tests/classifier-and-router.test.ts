import { describe, expect, it } from 'vitest';
import {
  CAPSULE_BYTE_LIMIT,
  CAPSULE_VERBOSE_BYTE_LIMIT,
  capsuleBytes,
  classifyTier,
  compileCapsule,
  truncateUtf8,
  type CapsuleInput,
  type TaskIntent,
  type TierSignal,
} from '../src/classifier.js';
import {
  HIGH_RISK_SEGMENTS,
  isHighRiskPath,
  routeModelForTask,
  type RouteInput,
  type TaskPhase,
} from '../src/model-router.js';
import type { ModelRouteDecision, RunState, RunTier } from '../src/types.js';

function makeSignal(overrides: Partial<TierSignal> = {}): TierSignal {
  return {
    intent: 'question',
    hasActiveRun: false,
    touchedFiles: 0,
    crossModule: false,
    ...overrides,
  };
}

function makeCapsuleInput(overrides: Partial<CapsuleInput> = {}): CapsuleInput {
  return {
    tier: 2,
    state: 'EXECUTING',
    objectiveRevision: 1,
    workspaceTreeEpoch: 3,
    activeUnitId: 'U-1',
    provenReqs: 2,
    totalReqs: 5,
    staleOracles: 0,
    assessDue: false,
    ...overrides,
  };
}

function makeRouteInput(overrides: Partial<RouteInput> = {}): RouteInput {
  return {
    phase: 'execution',
    touchedPaths: ['src/utils/string.ts'],
    mechanical: false,
    availableFamilies: 2,
    ...overrides,
  };
}

function hasUnpairedSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (Number.isNaN(next) || next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe('classifyTier', () => {
  it.each<RunTier>([0, 1, 2, 3])(
    'explicitTier=%i takes precedence over active runs, intents, file counts, and crossModule',
    (explicitTier) => {
      const signals: readonly TierSignal[] = [
        makeSignal({ intent: 'question', hasActiveRun: false, touchedFiles: 0, crossModule: false, explicitTier }),
        makeSignal({ intent: 'local_edit', hasActiveRun: false, touchedFiles: 1, crossModule: false, explicitTier }),
        makeSignal({ intent: 'feature', hasActiveRun: false, touchedFiles: 10, crossModule: true, explicitTier }),
        makeSignal({ intent: 'ultracode', hasActiveRun: true, touchedFiles: 50, crossModule: true, explicitTier }),
      ];

      for (const signal of signals) {
        expect(classifyTier(signal)).toBe(explicitTier);
      }
    },
  );

  it.each<TaskIntent>(['question', 'local_edit', 'feature'])(
    'hasActiveRun=true pins intent=%s to T2 when activeRunTier is omitted and preserves activeRunTier=3 (L0-12)',
    (intent) => {
      expect(classifyTier(makeSignal({ intent, hasActiveRun: true, touchedFiles: 0, crossModule: false }))).toBe(2);
      expect(classifyTier(makeSignal({ intent, hasActiveRun: true, activeRunTier: 3 }))).toBe(3);
      expect(classifyTier(makeSignal({ intent, hasActiveRun: true, activeRunTier: 2 }))).toBe(2);
    },
  );

  it('never downgrades an active T3 UltraCode run when activeRunTier=3 or intent=ultracode (L0-12)', () => {
    expect(classifyTier(makeSignal({ intent: 'ultracode', hasActiveRun: true }))).toBe(3);
    expect(classifyTier(makeSignal({ intent: 'ultracode', hasActiveRun: true, activeRunTier: 3 }))).toBe(3);
    expect(classifyTier(makeSignal({ intent: 'ultracode', hasActiveRun: true, activeRunTier: 2 }))).toBe(2);
  });

  it('classifies ultracode -> T3, feature -> T2, and question -> T0 when no active run', () => {
    expect(classifyTier(makeSignal({ intent: 'ultracode', touchedFiles: 0, crossModule: false }))).toBe(3);
    expect(classifyTier(makeSignal({ intent: 'feature', touchedFiles: 1, crossModule: false }))).toBe(2);
    expect(classifyTier(makeSignal({ intent: 'question', touchedFiles: 0, crossModule: false }))).toBe(0);
    expect(classifyTier(makeSignal({ intent: 'question', touchedFiles: 20, crossModule: true }))).toBe(0);
  });

  it('classifies local_edit as T1 when touchedFiles <= 3 and not crossModule', () => {
    for (const touchedFiles of [0, 1, 2, 3]) {
      expect(
        classifyTier(
          makeSignal({
            intent: 'local_edit',
            hasActiveRun: false,
            touchedFiles,
            crossModule: false,
          }),
        ),
      ).toBe(1);
    }
  });

  it('escalates local_edit to T2 when touchedFiles > 3 or crossModule is true', () => {
    expect(
      classifyTier(
        makeSignal({
          intent: 'local_edit',
          hasActiveRun: false,
          touchedFiles: 4,
          crossModule: false,
        }),
      ),
    ).toBe(2);

    expect(
      classifyTier(
        makeSignal({
          intent: 'local_edit',
          hasActiveRun: false,
          touchedFiles: 12,
          crossModule: false,
        }),
      ),
    ).toBe(2);

    for (const touchedFiles of [0, 1, 3, 5]) {
      expect(
        classifyTier(
          makeSignal({
            intent: 'local_edit',
            hasActiveRun: false,
            touchedFiles,
            crossModule: true,
          }),
        ),
      ).toBe(2);
    }
  });
});

describe('capsuleBytes and truncateUtf8', () => {
  it('computes exact UTF-8 byte lengths matching Buffer.byteLength across 1/2/3/4-byte code points', () => {
    const samples = [
      '',
      'ASCII-only 123',
      'café π ü', // 2-byte UTF-8
      '中文胶囊测试', // 3-byte UTF-8
      '🍓🚀🧪', // 4-byte UTF-8 surrogate pairs
      '[BERRY T3|EXECUTING|hint=推进 🚀 café]',
    ];

    for (const sample of samples) {
      expect(capsuleBytes(sample)).toBe(Buffer.byteLength(sample, 'utf8'));
    }
  });

  it('matches Buffer.byteLength (U+FFFD = 3 bytes) on unpaired surrogates (L0-13)', () => {
    const malformed = ['\ud800', '\udbff', '\ud800a', 'a\ud83db', '\ud83d\ud83d\ude80', '\udc00', '\udfff', '\ude80\ud83d'];
    for (const sample of malformed) {
      expect(capsuleBytes(sample)).toBe(Buffer.byteLength(sample, 'utf8'));
      for (let limit = 0; limit <= Buffer.byteLength(sample, 'utf8'); limit += 1) {
        const truncated = truncateUtf8(sample, limit);
        expect(Buffer.byteLength(truncated, 'utf8')).toBeLessThanOrEqual(limit);
      }
    }
  });

  it('returns the original text unchanged when already within maxBytes', () => {
    const text = 'hello 中 🚀';
    const len = capsuleBytes(text);
    expect(truncateUtf8(text, len)).toBe(text);
    expect(truncateUtf8(text, len + 50)).toBe(text);
  });

  it('truncates multi-byte CJK and emoji strings without splitting code points or surrogate pairs', () => {
    expect(truncateUtf8('abcdef', 0)).toBe('');
    expect(truncateUtf8('abcdef', 3)).toBe('abc');

    // Each CJK char is 3 bytes
    expect(truncateUtf8('中文测试', 2)).toBe('');
    expect(truncateUtf8('中文测试', 3)).toBe('中');
    expect(truncateUtf8('中文测试', 5)).toBe('中');
    expect(truncateUtf8('中文测试', 6)).toBe('中文');

    // Each emoji is 4 bytes (UTF-16 surrogate pair)
    const emojis = '🍓🚀🧪🎯';
    for (let maxBytes = 0; maxBytes <= 17; maxBytes += 1) {
      const truncated = truncateUtf8(emojis, maxBytes);
      expect(capsuleBytes(truncated)).toBeLessThanOrEqual(maxBytes);
      expect(Buffer.byteLength(truncated, 'utf8')).toBe(capsuleBytes(truncated));
      expect(hasUnpairedSurrogate(truncated)).toBe(false);
    }
    expect(truncateUtf8(emojis, 3)).toBe('');
    expect(truncateUtf8(emojis, 4)).toBe('🍓');
    expect(truncateUtf8(emojis, 7)).toBe('🍓');
    expect(truncateUtf8(emojis, 8)).toBe('🍓🚀');

    // Mixed 1/2/3/4-byte text across every possible byte cut point
    const mixed = 'aé中🍓bü文🚀';
    const total = capsuleBytes(mixed);
    for (let maxBytes = 0; maxBytes <= total; maxBytes += 1) {
      const truncated = truncateUtf8(mixed, maxBytes);
      expect(capsuleBytes(truncated)).toBeLessThanOrEqual(maxBytes);
      expect(Buffer.byteLength(truncated, 'utf8')).toBe(capsuleBytes(truncated));
      expect(hasUnpairedSurrogate(truncated)).toBe(false);
    }
  });
});

describe('compileCapsule', () => {
  it('exposes canonical byte limits (260 default, 420 verbose)', () => {
    expect(CAPSULE_BYTE_LIMIT).toBe(260);
    expect(CAPSULE_VERBOSE_BYTE_LIMIT).toBe(420);
  });

  it.each<RunTier>([0, 1])('strictly returns empty string (0 bytes) for T%i even with verbose=true', (tier) => {
    const input = makeCapsuleInput({
      tier,
      assessDue: true,
      actionHint: 'should never appear',
    });

    const defaultCapsule = compileCapsule(input);
    const explicitQuietCapsule = compileCapsule(input, { verbose: false });
    const verboseCapsule = compileCapsule(input, { verbose: true });

    expect(defaultCapsule).toBe('');
    expect(capsuleBytes(defaultCapsule)).toBe(0);
    expect(explicitQuietCapsule).toBe('');
    expect(capsuleBytes(explicitQuietCapsule)).toBe(0);
    expect(verboseCapsule).toBe('');
    expect(capsuleBytes(verboseCapsule)).toBe(0);
  });

  it.each<RunTier>([2, 3])(
    'compiles T%i default mode as a pure data capsule <= 260 bytes with no hint',
    (tier) => {
      const capsule = compileCapsule(
        makeCapsuleInput({
          tier,
          state: 'EXECUTING',
          objectiveRevision: 2,
          workspaceTreeEpoch: 7,
          activeUnitId: 'U-42',
          provenReqs: 4,
          totalReqs: 6,
          staleOracles: 1,
          assessDue: false,
          actionHint: 'ignored in default mode',
        }),
      );

      expect(capsule).toBe(`[BERRY T${tier}|EXECUTING|r2|e7|u=U-42|req=4/6|stale=1|assess=ok]`);
      expect(capsule).not.toContain('|hint=');
      expect(capsuleBytes(capsule)).toBeLessThanOrEqual(CAPSULE_BYTE_LIMIT);
      expect(Buffer.byteLength(capsule, 'utf8')).toBeLessThanOrEqual(CAPSULE_BYTE_LIMIT);
    },
  );

  it('renders activeUnitId=null as u=- and assessDue=true as assess=due', () => {
    const states: readonly RunState[] = ['IDLE', 'SCOPING', 'EXECUTING', 'VERIFYING', 'PAUSED'];
    for (const state of states) {
      const capsule = compileCapsule(
        makeCapsuleInput({
          tier: 3,
          state,
          activeUnitId: null,
          assessDue: true,
        }),
      );
      expect(capsule).toContain(`|${state}|`);
      expect(capsule).toContain('|u=-|');
      expect(capsule).toContain('|assess=due]');
    }
  });

  it('appends |hint=...] in verbose mode with custom or default actionHint and stays <= 420 bytes', () => {
    const custom = compileCapsule(
      makeCapsuleInput({
        tier: 2,
        actionHint: 'run oracle O-1 next',
      }),
      { verbose: true },
    );
    expect(custom).toBe('[BERRY T2|EXECUTING|r1|e3|u=U-1|req=2/5|stale=0|assess=ok|hint=run oracle O-1 next]');
    expect(capsuleBytes(custom)).toBeLessThanOrEqual(CAPSULE_VERBOSE_BYTE_LIMIT);

    const fallback = compileCapsule(
      makeCapsuleInput({
        tier: 3,
        activeUnitId: null,
        assessDue: true,
      }),
      { verbose: true },
    );
    expect(fallback).toBe('[BERRY T3|EXECUTING|r1|e3|u=-|req=2/5|stale=0|assess=due|hint=调用 berry_step 推进]');
    expect(capsuleBytes(fallback)).toBeLessThanOrEqual(CAPSULE_VERBOSE_BYTE_LIMIT);
  });

  it('safely truncates an overlong activeUnitId in default mode within 260 bytes while preserving ]', () => {
    const longAsciiId = `UNIT-${'a'.repeat(300)}`;
    const asciiCapsule = compileCapsule(makeCapsuleInput({ tier: 2, activeUnitId: longAsciiId }));
    expect(asciiCapsule.startsWith('[BERRY T2|')).toBe(true);
    expect(asciiCapsule.endsWith(']')).toBe(true);
    expect(capsuleBytes(asciiCapsule)).toBeLessThanOrEqual(CAPSULE_BYTE_LIMIT);
    expect(Buffer.byteLength(asciiCapsule, 'utf8')).toBe(CAPSULE_BYTE_LIMIT);
    expect(hasUnpairedSurrogate(asciiCapsule)).toBe(false);

    // Multi-byte unit ID spanning emoji/CJK boundaries near 259 bytes
    for (const prefixLen of [0, 1, 2, 3]) {
      const longMultiByteId = `${'x'.repeat(prefixLen)}${'模块🍓'.repeat(50)}`;
      const capsule = compileCapsule(makeCapsuleInput({ tier: 3, activeUnitId: longMultiByteId }));
      expect(capsule.startsWith('[BERRY T3|')).toBe(true);
      expect(capsule.endsWith(']')).toBe(true);
      expect(capsuleBytes(capsule)).toBeLessThanOrEqual(CAPSULE_BYTE_LIMIT);
      expect(Buffer.byteLength(capsule, 'utf8')).toBe(capsuleBytes(capsule));
      expect(hasUnpairedSurrogate(capsule)).toBe(false);
    }
  });

  it('safely truncates multi-byte CJK and emoji actionHint in verbose mode within 420 bytes without splitting surrogates', () => {
    const hints = [
      '请继续验证核心状态机与覆盖图契约并运行全量回归测试。'.repeat(12),
      '🚀🍓🧪🔥'.repeat(60),
      'x🚀🍓🧪🔥'.repeat(55),
      'xx🚀🍓🧪🔥'.repeat(55),
      'xxx🚀🍓🧪🔥'.repeat(55),
      '阶段推进🚀校验中文字符边界🍓避免切开代理对🧪'.repeat(15),
    ];

    for (const actionHint of hints) {
      const capsule = compileCapsule(
        makeCapsuleInput({
          tier: 3,
          state: 'VERIFYING',
          activeUnitId: 'U-9',
          assessDue: true,
          actionHint,
        }),
        { verbose: true },
      );

      expect(capsule.startsWith('[BERRY T3|VERIFYING|')).toBe(true);
      expect(capsule).toContain('|hint=');
      expect(capsule.endsWith(']')).toBe(true);
      expect(capsuleBytes(capsule)).toBeLessThanOrEqual(CAPSULE_VERBOSE_BYTE_LIMIT);
      expect(Buffer.byteLength(capsule, 'utf8')).toBe(capsuleBytes(capsule));
      expect(hasUnpairedSurrogate(capsule)).toBe(false);
    }
  });
});

describe('isHighRiskPath', () => {
  it('exports the canonical HIGH_RISK_SEGMENTS list', () => {
    expect(HIGH_RISK_SEGMENTS).toEqual(['auth', 'crypto', 'payment', 'migration', 'firewall', 'fsm', 'sqlite']);
  });

  it.each<string>([
    // Slashes
    'packages/core/src/auth/session.ts',
    'packages/core/src/crypto/hash.ts',
    'services/payment/checkout.ts',
    'db/migration/001_init.sql',
    'db/migrations/002_add_index.sql',
    'packages/core/src/firewall.ts',
    'packages/core/src/fsm.ts',
    'packages/state/src/sqlite/store.ts',
    // Prefix / start of path / standalone token
    'auth/login.ts',
    'crypto.ts',
    'payment-gateway.ts',
    'migration_runner.ts',
    'migrations/2026_init.sql',
    'firewall_rules.json',
    'fsm',
    'sqlite.db',
    // Dots
    'src/user.auth.ts',
    'src/token.crypto.spec.ts',
    'src/order.payment.service.ts',
    'src/schema.migration.ts',
    'src/schema.migrations.ts',
    'src/write.firewall.ts',
    'src/run.fsm.ts',
    'src/state.sqlite.ts',
    // Underscores
    'src/jwt_auth_middleware.ts',
    'src/aes_crypto_util.ts',
    'src/stripe_payment_hook.ts',
    'src/db_migration_lock.ts',
    'src/run_migrations_cli.ts',
    'src/path_firewall_guard.ts',
    'src/core_fsm_edges.ts',
    'src/better_sqlite_adapter.ts',
    // Dashes
    'src/oauth-auth-client.ts',
    'src/web-crypto-wrapper.ts',
    'src/apple-payment-token.ts',
    'src/auto-migration-check.ts',
    'src/prisma-migrations-dir.ts',
    'src/write-firewall-policy.ts',
    'src/run-fsm-driver.ts',
    'src/local-sqlite-store.ts',
    // Windows backslashes
    'packages\\core\\src\\auth\\guard.ts',
    'packages\\core\\src\\crypto\\sign.ts',
    'src\\billing\\payment\\refund.ts',
    'db\\migration\\001.sql',
    'db\\migrations\\002.sql',
    'packages\\core\\src\\firewall.ts',
    'packages\\core\\src\\fsm.ts',
    'packages\\state\\src\\sqlite\\db.ts',
    // Case-insensitive matching
    'src/AUTH/OAuth.ts',
    'packages\\Core\\SQLite\\Driver.ts',
    'src/Run-FSM-Machine.ts',
    // CamelCase & plural payments (L0-10)
    'src/authService.ts',
    'src/userAuth.ts',
    'src/payments/charge.ts',
    'src/payments/receipt.ts',
    'src/cryptoUtils.ts',
    'src/sqliteStore.ts',
    'src/firewallGuard.ts',
    'src/fsmEngine.ts',
    'src/runMigrations.ts',
    'src/v2AuthHandler.ts',
  ])('returns true for high-risk path: %s', (filePath) => {
    expect(isHighRiskPath(filePath)).toBe(true);
  });

  it.each<string>([
    'src/utils/string.ts',
    'packages/client/src/dock.ts',
    'packages/core/src/classifier.ts',
    'packages/core/src/model-router.ts',
    'packages/core/src/coverage-graph.ts',
    'README.md',
    'docs/ARCHITECTURE.md',
    'src/author.ts',
    'src/authorService.ts',
    'src/userAuthor.ts',
    'src/authoring/guide.md',
    'src/cryptography/notes.md',
    'src/firewalling/readme.txt',
    '',
  ])('returns false for ordinary or non-boundary path: %s', (filePath) => {
    expect(isHighRiskPath(filePath)).toBe(false);
  });
});

describe('routeModelForTask', () => {
  it.each<[TaskPhase, ModelRouteDecision['role'], boolean]>([
    ['planning', 'architect', false],
    ['wave0_contract', 'architect', false],
    ['assessment', 'auditor', true],
    ['firefighting', 'implementer_high', true],
  ])(
    'locks phase=%s to selection=frontier with role=%s and preferOrthogonalFamily=%s when availableFamilies >= 2',
    (phase, expectedRole, expectedOrthogonal) => {
      for (const mechanical of [false, true]) {
        for (const economyMechanical of [false, true]) {
          const decision = routeModelForTask(
            makeRouteInput({
              phase,
              touchedPaths: ['src/utils/string.ts'],
              mechanical,
              economyMechanical,
              availableFamilies: 2,
            }),
          );

          expect(decision.selection).toBe('frontier');
          expect(decision.role).toBe(expectedRole);
          expect(decision.preferOrthogonalFamily).toBe(expectedOrthogonal);
          expect(decision.reason).toContain(`phase=${phase}`);
          expect(decision.reason).not.toContain('经济档下放');
          if (phase === 'firefighting') {
            expect(decision.reason).toContain('R2 救火');
          }
        }
      }
    },
  );

  it('locks execution touching any high-risk path to selection=frontier with preferOrthogonalFamily=false', () => {
    const nonMechanical = routeModelForTask(
      makeRouteInput({
        phase: 'execution',
        touchedPaths: ['src/utils/string.ts', 'packages/core/src/fsm.ts'],
        mechanical: false,
        availableFamilies: 3,
      }),
    );
    expect(nonMechanical.selection).toBe('frontier');
    expect(nonMechanical.role).toBe('implementer_high');
    expect(nonMechanical.preferOrthogonalFamily).toBe(false);
    expect(nonMechanical.reason).toContain('触及高危路径');

    const mechanical = routeModelForTask(
      makeRouteInput({
        phase: 'execution',
        touchedPaths: ['db\\migrations\\003_auth.sql'],
        mechanical: true,
        economyMechanical: false,
        availableFamilies: 2,
      }),
    );
    expect(mechanical.selection).toBe('frontier');
    expect(mechanical.role).toBe('implementer_high');
    expect(mechanical.preferOrthogonalFamily).toBe(false);
    expect(mechanical.reason).toContain('触及高危路径');
    expect(mechanical.reason).not.toContain('经济档下放');
  });

  it('routes normal Wave 1+ execution to selection=standard with role based on mechanical flag', () => {
    const mechanicalDecision = routeModelForTask(
      makeRouteInput({
        phase: 'execution',
        touchedPaths: ['packages/client/src/dock.ts'],
        mechanical: true,
        availableFamilies: 2,
      }),
    );
    expect(mechanicalDecision).toMatchObject({
      role: 'implementer_std',
      selection: 'standard',
      preferOrthogonalFamily: false,
    });

    const nonMechanicalDecision = routeModelForTask(
      makeRouteInput({
        phase: 'execution',
        touchedPaths: ['packages/client/src/dock.ts'],
        mechanical: false,
        availableFamilies: 2,
      }),
    );
    expect(nonMechanicalDecision).toMatchObject({
      role: 'implementer_high',
      selection: 'standard',
      preferOrthogonalFamily: false,
    });

    const emptyPathsDecision = routeModelForTask(
      makeRouteInput({
        phase: 'execution',
        touchedPaths: [],
        mechanical: false,
        availableFamilies: 2,
      }),
    );
    expect(emptyPathsDecision).toMatchObject({
      role: 'implementer_high',
      selection: 'standard',
      preferOrthogonalFamily: false,
    });
  });

  it('routes mechanical + economyMechanical on non-high-risk execution to fast / implementer_eco', () => {
    const decision = routeModelForTask(
      makeRouteInput({
        phase: 'execution',
        touchedPaths: ['src/utils/string.ts', 'packages/client/src/dock.ts'],
        mechanical: true,
        economyMechanical: true,
        availableFamilies: 2,
      }),
    );

    expect(decision).toMatchObject({
      role: 'implementer_eco',
      selection: 'fast',
      preferOrthogonalFamily: false,
    });
    expect(decision.reason).toContain('经济档下放');
  });

  it('does not downgrade non-mechanical execution when economyMechanical=true', () => {
    const decision = routeModelForTask(
      makeRouteInput({
        phase: 'execution',
        touchedPaths: ['src/utils/string.ts'],
        mechanical: false,
        economyMechanical: true,
        availableFamilies: 2,
      }),
    );

    expect(decision).toMatchObject({
      role: 'implementer_high',
      selection: 'standard',
      preferOrthogonalFamily: false,
    });
  });

  it('still locks frontier and upgrades role to implementer_high on high-risk execution even when mechanical=true and economyMechanical=true (without 经济档下放)', () => {
    const highRiskPaths = [
      'src/auth/token.ts',
      'src/authService.ts',
      'src/userAuth.ts',
      'src/crypto/verify.ts',
      'src/cryptoUtils.ts',
      'src/payment/charge.ts',
      'src/payments/charge.ts',
      'db/migrations/001.sql',
      'packages/core/src/firewall.ts',
      'src/firewallGuard.ts',
      'packages/core/src/fsm.ts',
      'packages\\state\\sqlite.ts',
      'src/sqliteStore.ts',
    ];

    for (const riskPath of highRiskPaths) {
      const decision = routeModelForTask(
        makeRouteInput({
          phase: 'execution',
          touchedPaths: ['src/utils/string.ts', riskPath],
          mechanical: true,
          economyMechanical: true,
          availableFamilies: 3,
        }),
      );

      expect(decision.selection).toBe('frontier');
      expect(decision.role).toBe('implementer_high');
      expect(decision.preferOrthogonalFamily).toBe(false);
      expect(decision.reason).toContain('触及高危路径');
      expect(decision.reason).not.toContain('经济档下放');
    }
  });

  it('gracefully degrades to selection=inherit and preferOrthogonalFamily=false in single-model environments (availableFamilies <= 1)', () => {
    const phases: readonly TaskPhase[] = ['planning', 'assessment', 'wave0_contract', 'execution', 'firefighting'];
    const expectedRoleFor = (phase: TaskPhase, mechanical: boolean): ModelRouteDecision['role'] => {
      if (phase === 'planning' || phase === 'wave0_contract') return 'architect';
      if (phase === 'assessment') return 'auditor';
      if (phase === 'firefighting') return 'implementer_high';
      return mechanical ? 'implementer_std' : 'implementer_high';
    };

    for (const availableFamilies of [1, 0, -1]) {
      for (const phase of phases) {
        for (const touchedPaths of [['src/utils/string.ts'], ['packages/core/src/auth/guard.ts']]) {
          for (const mechanical of [false, true]) {
            for (const economyMechanical of [false, true]) {
              const decision = routeModelForTask({
                phase,
                touchedPaths,
                mechanical,
                economyMechanical,
                availableFamilies,
              });

              expect(decision.selection).toBe('inherit');
              expect(decision.preferOrthogonalFamily).toBe(false);
              expect(decision.role).toBe(expectedRoleFor(phase, mechanical));
              expect(decision.reason).toContain('单模型环境降级 inherit');
              expect(decision.reason).not.toContain('经济档下放');
            }
          }
        }
      }
    }
  });
});

describe('resolveModelTarget override validation (V2-R09)', () => {
  it('rejects overrides that the discovered catalog cannot confirm, including when the catalog is empty', async () => {
    const { resolveModelTarget, routeModelForTask } = await import('../src/model-router.js');
    const decision = routeModelForTask({ phase: 'assessment', touchedPaths: [], mechanical: false, availableFamilies: 2 });
    const overrides = { orthogonal: { provider: 'openai', model: 'gpt-5' }, frontier: { provider: 'openai', model: 'gpt-5' } };
    const orthoDecision = { ...decision, preferOrthogonalFamily: true };
    expect(resolveModelTarget(orthoDecision, [], overrides, 'claude')).toBeNull();
    const catalog = [
      { provider: 'anthropic', model: 'claude-opus-4', family: 'claude' },
      { provider: 'openai', model: 'gpt-5', family: 'openai' },
    ];
    expect(resolveModelTarget(orthoDecision, catalog, overrides, 'claude')).toMatchObject({ provider: 'openai', model: 'gpt-5', family: 'openai' });
    const typo = { orthogonal: { provider: 'openai', model: 'gpt-55' } };
    expect(resolveModelTarget(orthoDecision, catalog, typo, 'claude')).toMatchObject({ provider: 'openai', model: 'gpt-5' });
  });
});
