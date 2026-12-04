import { describe, expect, it, vi } from 'vitest';
import {
  DOCK_SLOT_NAME,
  PROJECTION_KEY,
  apply,
  buildDockViewModel,
  formatDockStatusText,
  inject,
  name,
  shouldRenderBerryDock,
  type BerryDockProjection,
  type BerryDockSlotRegistration,
  type ClientPluginContext,
} from '../src/index.js';

function makeProjection(overrides: Partial<BerryDockProjection> = {}): BerryDockProjection {
  return {
    runId: 'run-01',
    tier: 2,
    state: 'EXECUTING',
    outcome: null,
    objectiveRevision: 1,
    workspaceTreeEpoch: 3,
    activeUnitId: 'U2',
    provenReqs: 4,
    totalReqs: 7,
    staleOracles: 0,
    pauseReason: null,
    assessDue: false,
    ...overrides,
  };
}

describe('BerryDock zero-render gate (T0/T1/IDLE/null)', () => {
  it('strictly returns false and null for null, undefined, T0, T1, and IDLE projections', () => {
    const hiddenCases: Array<BerryDockProjection | null | undefined> = [
      null,
      undefined,
      makeProjection({ tier: 0, state: 'EXECUTING' }),
      makeProjection({ tier: 1, state: 'SCOPING' }),
      makeProjection({ tier: 1, state: 'VERIFYING' }),
      makeProjection({ tier: 2, state: 'IDLE', outcome: 'completed' }),
      makeProjection({ tier: 3, state: 'IDLE', outcome: 'cancelled' }),
    ];

    for (const proj of hiddenCases) {
      expect(shouldRenderBerryDock(proj)).toBe(false);
      expect(buildDockViewModel(proj)).toBeNull();
    }
  });
});

describe('BerryDock view model and single-line formatting (T2/T3)', () => {
  it('renders SCOPING, EXECUTING, VERIFYING, and PAUSED with accurate tone, text, and quick actions', () => {
    const scoping = buildDockViewModel(
      makeProjection({ tier: 2, state: 'SCOPING', activeUnitId: null, provenReqs: 0, totalReqs: 5 }),
    );
    expect(scoping).not.toBeNull();
    expect(scoping?.visible).toBe(true);
    expect(scoping?.tone).toBe('scoping');
    expect(scoping?.badge).toBe('Berry T2');
    expect(scoping?.text).toBe('T2 · SCOPING · r1/e3 · req 0/5 · unit -');
    expect(scoping?.actions.map((a) => [a.id, a.command])).toEqual([
      ['pause', '/berry pause'],
      ['status', '/berry status'],
    ]);

    const executing = buildDockViewModel(
      makeProjection({
        tier: 3,
        state: 'EXECUTING',
        objectiveRevision: 2,
        workspaceTreeEpoch: 9,
        activeUnitId: 'U4',
        provenReqs: 6,
        totalReqs: 10,
        staleOracles: 2,
        assessDue: true,
      }),
    );
    expect(executing?.tone).toBe('running');
    expect(executing?.badge).toBe('Berry T3');
    expect(executing?.text).toBe('T3 · EXECUTING · r2/e9 · req 6/10 · unit U4 · stale 2 · assess due');
    expect(executing?.actions.map((a) => [a.id, a.command])).toEqual([
      ['pause', '/berry pause'],
      ['assess', '/berry assess'],
      ['status', '/berry status'],
    ]);

    const verifying = buildDockViewModel(
      makeProjection({ tier: 2, state: 'VERIFYING', activeUnitId: 'U3', staleOracles: 1 }),
    );
    expect(verifying?.tone).toBe('verifying');
    expect(verifying?.text).toBe('T2 · VERIFYING · r1/e3 · req 4/7 · unit U3 · stale 1');
    expect(verifying?.actions.map((a) => a.command)).toEqual(['/berry pause', '/berry status']);

    const paused = buildDockViewModel(
      makeProjection({
        tier: 3,
        state: 'PAUSED',
        activeUnitId: 'U5',
        staleOracles: 0,
        pauseReason: 'CONTROL_PLANE_TAMPERED\ndetails',
        assessDue: true,
      }),
    );
    expect(paused?.tone).toBe('paused');
    expect(paused?.text).toBe('T3 · PAUSED · r1/e3 · req 4/7 · unit U5 · paused: CONTROL_PLANE_TAMPERED details · assess due');
    expect(paused?.text.includes('\n')).toBe(false);
    expect(paused?.actions.map((a) => [a.id, a.command])).toEqual([
      ['resume', '/berry resume'],
      ['status', '/berry status'],
    ]);
  });

  it('offers Abort instead of Resume when PAUSED with exact CONTROL_PLANE_TAMPERED reason', () => {
    const tampered = buildDockViewModel(
      makeProjection({
        tier: 3,
        state: 'PAUSED',
        activeUnitId: 'U5',
        pauseReason: 'CONTROL_PLANE_TAMPERED',
        assessDue: true,
      }),
    );
    expect(tampered?.tone).toBe('paused');
    expect(tampered?.text).toBe('T3 · PAUSED · r1/e3 · req 4/7 · unit U5 · paused: CONTROL_PLANE_TAMPERED · assess due');
    expect(tampered?.actions).toEqual([
      { id: 'abort', label: 'Abort', command: '/berry abort' },
      { id: 'status', label: 'Status', command: '/berry status' },
    ]);
  });

  it('defaults pause reason to manual when omitted on PAUSED state', () => {
    const text = formatDockStatusText(makeProjection({ tier: 2, state: 'PAUSED', pauseReason: null }));
    expect(text).toContain(' · paused: manual');
    expect(text.includes('\n')).toBe(false);
  });

  it('sanitizes XSS tags, ANSI escapes, control chars, and Unicode line breaks while handling malformed fields', () => {
    const dirty = formatDockStatusText({
      runId: 'run-dirty',
      tier: 2,
      state: 'PAUSED',
      objectiveRevision: Number.NaN,
      workspaceTreeEpoch: -5,
      activeUnitId: 'U2\r\n<script>alert(1)</script>\u2028\x1b[31mred\x1b[0m\x00\u202e',
      provenReqs: undefined as unknown as number,
      totalReqs: null as unknown as number,
      staleOracles: Number.POSITIVE_INFINITY,
      pauseReason: '<img src=x onerror=alert(1)>\r\nline1\u2029\x07line2<tag>',
      assessDue: false,
    });
    expect(dirty).toBe('T2 · PAUSED · r0/e0 · req 0/0 · unit U2 alert(1) red · paused: line1 line2');
    expect(dirty).not.toMatch(/[\r\n\u2028\u2029\x00-\x1f\x7f-\x9f<>]/);

    // Whitespace/tag-only pauseReason and activeUnitId fall back cleanly
    const fallback = formatDockStatusText(
      makeProjection({ tier: 2, state: 'PAUSED', activeUnitId: '  \n\t  ', pauseReason: '<script></script>\n' }),
    );
    expect(fallback).toContain('unit -');
    expect(fallback).toContain('paused: manual');

    // Malformed state/tier/prototype keys are strictly rejected
    const invalidCases = [
      makeProjection({ tier: 99 as unknown as 2 }),
      makeProjection({ tier: Number.NaN as unknown as 2 }),
      makeProjection({ state: 'UNKNOWN' as unknown as 'EXECUTING' }),
      makeProjection({ state: 'toString' as unknown as 'EXECUTING' }),
    ];
    for (const bad of invalidCases) {
      expect(shouldRenderBerryDock(bad)).toBe(false);
      expect(buildDockViewModel(bad)).toBeNull();
    }
  });
});

describe('Cordis browser client plugin apply()', () => {
  it('exports Cordis client plugin metadata and registers conversation.input.dock via conversation.registerInputDock', () => {
    expect(name).toBe('dsh-berrycode-client');
    expect(inject).toEqual(['slots']);

    let captured: BerryDockSlotRegistration | undefined;
    const dispatched: string[] = [];
    const registerInputDock = vi.fn((reg: BerryDockSlotRegistration) => {
      captured = reg;
    });

    const ctx: ClientPluginContext = {
      conversation: {
        registerInputDock,
        submitCommand: (cmd) => dispatched.push(cmd),
      },
    };

    apply(ctx);
    expect(registerInputDock).toHaveBeenCalledTimes(1);
    expect(captured?.slot).toBe(DOCK_SLOT_NAME);

    // T0, T1, IDLE, malformed, and missing projection strictly render null
    expect(captured?.render({ projections: {} })).toBeNull();
    expect(captured?.render({ projections: { [PROJECTION_KEY]: makeProjection({ tier: 0 }) } })).toBeNull();
    expect(captured?.render({ projections: { [PROJECTION_KEY]: makeProjection({ tier: 1 }) } })).toBeNull();
    expect(captured?.render({ projections: { [PROJECTION_KEY]: makeProjection({ tier: 2, state: 'IDLE' }) } })).toBeNull();
    expect(captured?.render({ projections: { [PROJECTION_KEY]: { runId: '   ', tier: 2, state: 'EXECUTING' } } })).toBeNull();
    expect(captured?.render({ projections: { [PROJECTION_KEY]: { runId: 'r1', tier: 2, state: 'BOGUS' } } })).toBeNull();

    // Active T2 renders single-line descriptor and dispatches /berry pause via callback
    const activeT2 = captured?.render({
      projections: { [PROJECTION_KEY]: makeProjection({ tier: 2, state: 'EXECUTING', activeUnitId: 'U1' }) },
    });
    expect(activeT2).not.toBeNull();
    expect(activeT2?.slot).toBe(DOCK_SLOT_NAME);
    expect(activeT2?.singleLine).toBe(true);
    expect(activeT2?.runId).toBe('run-01');
    expect(activeT2?.viewModel.tone).toBe('running');

    activeT2?.onAction('pause');
    activeT2?.onAction('status');
    expect(dispatched).toEqual(['/berry pause', '/berry status']);
  });

  it('maps every state to its exact action set and never offers Resume while pauseReason is CONTROL_PLANE_TAMPERED', () => {
    const ids = (proj: BerryDockProjection) => buildDockViewModel(proj)?.actions.map((a) => a.id);
    // IDLE is a documented zero-render state (host also projects null for idle runs).
    expect(buildDockViewModel(makeProjection({ state: 'IDLE' }))).toBeNull();
    expect(buildDockViewModel(makeProjection({ state: 'IDLE', pauseReason: 'CONTROL_PLANE_TAMPERED' }))).toBeNull();
    expect(ids(makeProjection({ state: 'SCOPING' }))).toEqual(['pause', 'status']);
    expect(ids(makeProjection({ state: 'PAUSED', pauseReason: 'HUMAN_PAUSE' }))).toEqual(['resume', 'status']);
    expect(ids(makeProjection({ state: 'PAUSED', pauseReason: 'BUDGET_EXCEEDED' }))).toEqual(['resume', 'status']);
    for (const state of ['SCOPING', 'EXECUTING', 'VERIFYING', 'PAUSED'] as const) {
      for (const tier of [2, 3] as const) {
        const proj = makeProjection({ tier, state, pauseReason: 'CONTROL_PLANE_TAMPERED', assessDue: true });
        expect(ids(proj), `${state}/T${tier}`).not.toContain('resume');
        if (state === 'PAUSED') expect(ids(proj)).toEqual(['abort', 'status']);
      }
    }
    // Nested/embedded markers are ordinary reasons: only the exact enum value switches to Abort (that value is unreachable,
    // but the exact-match rule must not silently widen to substrings).
    expect(ids(makeProjection({ state: 'PAUSED', pauseReason: 'R3_BREAKER: prefix CONTROL_PLANE_TAMPERED' }))).toEqual([
      'resume',
      'status',
    ]);
  });

  it('never leaks absolute paths, credentials, or internal ids through dock text for every host-emitted pause reason', () => {
    // PauseReason is a closed enum; the dock renders it verbatim, so every value must be an opaque token.
    const pauseReasons = [
      'BUDGET_EXCEEDED', 'CONTROL_PLANE_TAMPERED', 'UNCLOSED_RUN_STALL', 'FLAKY_STORM_EXCEEDED', 'INFRA_UNHEALTHY',
      'REMEDIATION_LIMIT_REACHED', 'R3_BREAKER', 'C5_DEADLOCK', 'PHYSICAL_REDLINE', 'PREFLIGHT_FAILED',
      'CLARIFICATION_TIMEOUT', 'HUMAN_PAUSE',
    ];
    const secrets = [/\/Users\//, /\/private\//, /[A-Z]:\\/, /token=\S+/i, /sk-live/, /refs\/berrycode/, /state\.db/, /index\.lock/];
    for (const pauseReason of pauseReasons) {
      const proj = makeProjection({
        state: 'PAUSED',
        pauseReason,
        activeUnitId: 'U7',
        runId: 'run-12345678',
      });
      const vm = buildDockViewModel(proj);
      expect(vm).not.toBeNull();
      const text = `${vm?.badge} ${vm?.text} ${vm!.actions.map((a) => `${a.label} ${a.command}`).join(' ')}`;
      for (const re of secrets) expect(text, `${pauseReason} -> ${text}`).not.toMatch(re);
      expect(text).toContain(pauseReason);
      expect(text).not.toContain(proj.runId);
      expect(text).not.toMatch(/[\r\n\u2028\u2029]/);
    }
    // Non-enum text can only surface through malformed projections; it stays single-line and tag-free.
    const hostile = formatDockStatusText(
      makeProjection({ state: 'PAUSED', pauseReason: 'x\r\n<script>alert(1)</script>\u2028y', assessDue: false }),
    );
    expect(hostile).toBe('T2 · PAUSED · r1/e3 · req 4/7 · unit U2 · paused: x alert(1) y');
  });

  it('falls back cleanly to ui.registerSlot and resolves SessionProjection from connection service', () => {
    let capturedSlot: string | undefined;
    let capturedReg: BerryDockSlotRegistration | undefined;
    const sent: Array<{ sessionId: string | undefined; command: string }> = [];

    const ctx: ClientPluginContext = {
      connection: {
        getSessionProjection: (sessionId, key) =>
          sessionId === 'sess-t3' && key === PROJECTION_KEY
            ? makeProjection({ runId: 'run-t3', tier: 3, state: 'PAUSED', pauseReason: 'BUDGET_EXCEEDED' })
            : null,
        sendCommand: (sessionId, command) => sent.push({ sessionId, command }),
      },
      ui: {
        registerSlot: (slot, reg) => {
          capturedSlot = slot;
          capturedReg = reg;
        },
      },
    };

    apply(ctx);
    expect(capturedSlot).toBe('conversation.input.dock');
    expect(capturedReg?.render({ sessionId: 'sess-none' })).toBeNull();

    const descriptor = capturedReg?.render({ sessionId: 'sess-t3' });
    expect(descriptor).not.toBeNull();
    expect(descriptor?.viewModel.tone).toBe('paused');
    expect(descriptor?.viewModel.text).toContain('paused: BUDGET_EXCEEDED');

    descriptor?.onAction('resume');
    expect(sent).toEqual([{ sessionId: 'sess-t3', command: '/berry resume' }]);
  });

  it('slots.register wrapper resolves projection and dispatches commands from ctx when host omits useProjection/inputActions', () => {
    interface MockEl {
      readonly type: string;
      readonly props: Record<string, unknown> | null;
      readonly children: unknown[];
    }
    const prevReact = (globalThis as { React?: unknown }).React;
    (globalThis as { React?: unknown }).React = {
      createElement: (type: string, props: Record<string, unknown> | null, ...children: unknown[]): MockEl => ({
        type,
        props,
        children,
      }),
    };

    try {
      let registeredComp: ((props?: Record<string, unknown>) => unknown) | undefined;
      const sent: Array<{ sessionId: string | undefined; command: string }> = [];
      const ctx: ClientPluginContext = {
        slots: {
          inject: (_slot, fn) => fn(),
          register: (_opts, comp) => {
            registeredComp = comp as (props?: Record<string, unknown>) => unknown;
          },
        },
        connection: {
          getSessionProjection: (sessionId, key) =>
            sessionId === 'sess-slots' && key === PROJECTION_KEY
              ? makeProjection({ runId: 'run-slots', tier: 3, state: 'PAUSED', pauseReason: 'CONTROL_PLANE_TAMPERED' })
              : null,
          sendCommand: (sessionId, command) => sent.push({ sessionId, command }),
        },
      };

      apply(ctx);
      expect(typeof registeredComp).toBe('function');

      const tree = registeredComp?.({ sessionId: 'sess-slots' }) as MockEl | null;
      expect(tree).not.toBeNull();
      const buttons = (tree?.children ?? []).filter(
        (c): c is MockEl => typeof c === 'object' && c !== null && (c as MockEl).type === 'button',
      );
      expect(buttons.map((b) => b.children[0])).toEqual(['Abort', 'Status']);
      for (const btn of buttons) {
        (btn.props?.onClick as (() => void) | undefined)?.();
      }
      expect(sent).toEqual([
        { sessionId: 'sess-slots', command: '/berry abort' },
        { sessionId: 'sess-slots', command: '/berry status' },
      ]);
    } finally {
      if (prevReact === undefined) delete (globalThis as { React?: unknown }).React;
      else (globalThis as { React?: unknown }).React = prevReact;
    }
  });
});
