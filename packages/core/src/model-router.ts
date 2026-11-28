/**
 * 风险分级确定性模型路由（Layer 0）。规则见 .agents/plans/core/design.md §3。
 */
import type { ModelRouteDecision } from './types.js';

export type TaskPhase = 'planning' | 'assessment' | 'wave0_contract' | 'execution' | 'firefighting';

export interface RouteInput {
  readonly phase: TaskPhase;
  readonly touchedPaths: readonly string[];
  readonly mechanical: boolean;
  /** 可用模型家族数；1 表示单模型环境，降级为 inherit。 */
  readonly availableFamilies: number;
  readonly economyMechanical?: boolean;
}

/** 高危路径：触及即锁死旗舰档。 */
export const HIGH_RISK_SEGMENTS: readonly string[] = ['auth', 'crypto', 'payment', 'migration', 'firewall', 'fsm', 'sqlite'];

const HIGH_RISK_RE = /(?:^|[/._-])(auth|crypto|payments?|migrations?|firewall|fsm|sqlite)(?:[/._-]|$)/i;

export function isHighRiskPath(path: string): boolean {
  const normalized = path.replace(/\\/g, '/').replace(/([a-z0-9])([A-Z])/g, '$1/$2');
  return HIGH_RISK_RE.test(normalized);
}

function roleFor(phase: TaskPhase, mechanical: boolean): ModelRouteDecision['role'] {
  switch (phase) {
    case 'planning':
    case 'wave0_contract':
      return 'architect';
    case 'assessment':
      return 'auditor';
    case 'firefighting':
      return 'implementer_high';
    case 'execution':
      return mechanical ? 'implementer_std' : 'implementer_high';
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
    return { role, selection: 'inherit', preferOrthogonalFamily: false, reason: reasonParts.join(' · ') };
  }
  if (frontierLocked) {
    const lockedRole = input.phase === 'execution' && highRisk ? 'implementer_high' : role;
    return { role: lockedRole, selection: 'frontier', preferOrthogonalFamily: input.phase === 'firefighting' || input.phase === 'assessment', reason: reasonParts.join(' · ') };
  }
  if (input.mechanical && input.economyMechanical === true) {
    reasonParts.push('经济档下放');
    return { role: 'implementer_eco', selection: 'fast', preferOrthogonalFamily: false, reason: reasonParts.join(' · ') };
  }
  return { role, selection: 'standard', preferOrthogonalFamily: false, reason: reasonParts.join(' · ') };
}
