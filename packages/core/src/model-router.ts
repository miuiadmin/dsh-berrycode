/** 风险分级确定性模型路由（Layer 0）。规则见 .agents/plans/core/design.md §3。 */
import type { ModelRouteDecision } from './types.js';

export type TaskPhase = 'planning' | 'assessment' | 'wave0_contract' | 'execution' | 'firefighting';
export interface RouteInput {
  readonly phase: TaskPhase; readonly touchedPaths: readonly string[]; readonly mechanical: boolean;
  /** 可用模型家族数；1 表示单模型环境，降级为 inherit。 */
  readonly availableFamilies: number; readonly economyMechanical?: boolean;
}

/** 高危路径：触及即锁死旗舰档。 */
export const HIGH_RISK_SEGMENTS: readonly string[] = ['auth', 'crypto', 'payment', 'migration', 'firewall', 'fsm', 'sqlite'];
const HIGH_RISK_RE = /(?:^|[/._-])(auth|crypto|payments?|migrations?|firewall|fsm|sqlite)(?:[/._-]|$)/i;

export function isHighRiskPath(path: string): boolean {
  return HIGH_RISK_RE.test(path.replace(/\\/g, '/').replace(/([a-z0-9])([A-Z])/g, '$1/$2'));
}

function roleFor(phase: TaskPhase, mechanical: boolean): ModelRouteDecision['role'] {
  switch (phase) {
    case 'planning': case 'wave0_contract': return 'architect';
    case 'assessment': return 'auditor';
    case 'firefighting': return 'implementer_high';
    case 'execution': return mechanical ? 'implementer_std' : 'implementer_high';
  }
}

export function routeModelForTask(input: RouteInput): ModelRouteDecision {
  const role = roleFor(input.phase, input.mechanical);
  const highRisk = input.touchedPaths.some(isHighRiskPath);
  const frontierLocked =
    input.phase === 'planning' ||
    input.phase === 'assessment' ||
    input.phase === 'wave0_contract' ||
    input.phase === 'firefighting' ||
    highRisk;
  const reasonParts: string[] = [`phase=${input.phase}`];
  if (highRisk) reasonParts.push('触及高危路径');
  if (input.phase === 'firefighting') reasonParts.push('R2 救火');
  if (input.availableFamilies <= 1) {
    reasonParts.push('单模型环境降级 inherit');
    return {
      role,
      selection: 'inherit',
      preferOrthogonalFamily: false,
      reason: reasonParts.join(' · '),
    };
  }
  if (frontierLocked) {
    return {
      role: input.phase === 'execution' && highRisk ? 'implementer_high' : role,
      selection: 'frontier',
      preferOrthogonalFamily: input.phase === 'firefighting' || input.phase === 'assessment',
      reason: reasonParts.join(' · '),
    };
  }
  if (input.mechanical && input.economyMechanical === true) {
    reasonParts.push('经济档下放');
    return {
      role: 'implementer_eco',
      selection: 'fast',
      preferOrthogonalFamily: false,
      reason: reasonParts.join(' · '),
    };
  }
  return {
    role,
    selection: 'standard',
    preferOrthogonalFamily: false,
    reason: reasonParts.join(' · '),
  };
}

export interface ModelCatalogEntry {
  readonly provider: string;
  readonly model: string;
  readonly family: string;
}

export interface ModelOverrideSpec {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
}

export type ModelOverrideMap = Partial<Record<'frontier' | 'standard' | 'fast' | 'orthogonal', ModelOverrideSpec>>;

export interface ResolvedModelTarget {
  readonly provider: string;
  readonly model: string;
  readonly family: string;
  readonly reasoningEffort?: string;
}

/**
 * Resolve a concrete paired `{ provider, model }` target from overrides or discovered catalog (V2-R09 / F-05).
 * Returns null when no verified pair is available so callers safely inherit parent routing.
 * Overrides not present in a non-empty discovered catalog (or any override when the catalog is empty) are ignored.
 */
export function resolveModelTarget(
  decision: ModelRouteDecision,
  catalog: readonly ModelCatalogEntry[],
  overrides?: ModelOverrideMap,
  excludeFamily?: string | null,
): ResolvedModelTarget | null {
  const defaultEffort =
    decision.selection === 'frontier' ? 'high' : decision.selection === 'fast' ? 'low' : decision.selection === 'standard' ? 'medium' : undefined;
  const pickOverride = (): ModelOverrideSpec | undefined => {
    if (!overrides) return undefined;
    if (decision.preferOrthogonalFamily && overrides.orthogonal) return overrides.orthogonal;
    if (decision.selection !== 'inherit') return overrides[decision.selection];
    return undefined;
  };
  const ov = pickOverride();
  // V2-R09: an override is honoured only when the discovered catalog confirms the `{ provider, model }` pair.
  // An empty catalog means nothing could be validated, so the override is rejected (caller inherits parent routing).
  const matched = ov?.provider && ov.model ? catalog.find((c) => c.provider === ov.provider && c.model === ov.model) : undefined;
  if (ov && matched) {
    const effort = ov.reasoningEffort ?? defaultEffort;
    return {
      provider: matched.provider,
      model: matched.model,
      family: matched.family,
      ...(effort ? { reasoningEffort: effort } : {}),
    };
  }
  if (catalog.length === 0 || decision.selection === 'inherit') return null;
  const excl = excludeFamily?.toLowerCase() ?? null;
  if (decision.preferOrthogonalFamily && excl) {
    const ortho = catalog.find((c) => c.family.toLowerCase() !== excl);
    if (ortho) {
      return {
        provider: ortho.provider,
        model: ortho.model,
        family: ortho.family,
        ...(defaultEffort ? { reasoningEffort: defaultEffort } : {}),
      };
    }
  }
  const chosen = catalog[0];
  if (!chosen) return null;
  return {
    provider: chosen.provider,
    model: chosen.model,
    family: chosen.family,
    ...(defaultEffort ? { reasoningEffort: defaultEffort } : {}),
  };
}
