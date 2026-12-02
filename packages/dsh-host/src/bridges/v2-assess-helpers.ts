/**
 * BerryCode 2.0 M6 assessment helpers (Layer 2):
 * - Heterogeneous paired `{ provider, model }` auditor route builder (strictly stripping reasoningEffort, P-18)
 * - P4 literal non-keyword `evidenceSymbol` window verifier (`[line - 3, line + 3]`)
 * - Compact `BASE..HEAD` changed-file list + shortstat collector (<= 600 B,防 Token 膨胀)
 */
import { readFileSync } from 'node:fs';
import { resolveModelTarget, routeModelForTask, truncateUtf8 } from '@berrycode/core';
import { execHardenedGit } from '@berrycode/engines';
import { discoverModelCatalog, extractModelFamily } from '../capabilities.js';
import type { DshAgent, DshContext, DshPluginConfig } from '../dsh-types.js';

const KEYWORD_BLACKLIST: ReadonlySet<string> = new Set([
  'import',
  'export',
  'const',
  'let',
  'var',
  'function',
  'return',
  'class',
  'type',
  'interface',
  'def',
  'pass',
  'true',
  'false',
  'null',
  'undefined',
  'async',
  'await',
  'from',
  'else',
]);

export interface WorkflowAuditorRoutes {
  readonly reqAuditor?: { readonly provider: string; readonly model: string };
  readonly evAuditor?: { readonly provider: string; readonly model: string };
}

export async function resolveWorkflowAuditorRoutes(
  ctx: DshContext,
  agent: DshAgent | undefined,
  config: DshPluginConfig | undefined,
): Promise<WorkflowAuditorRoutes> {
  const catalog = await discoverModelCatalog(ctx, agent);
  const families = new Set(catalog.map((c) => c.family)).size;
  const parentFamily = agent?.model ? extractModelFamily(agent.model) : null;
  const reqDec = routeModelForTask({
    phase: 'assessment',
    touchedPaths: [],
    mechanical: false,
    availableFamilies: Math.max(1, families),
  });
  const reqTarget = resolveModelTarget(
    { ...reqDec, preferOrthogonalFamily: false },
    catalog,
    config?.modelOverrides,
    null,
  );
  const evTarget = resolveModelTarget(
    { ...reqDec, preferOrthogonalFamily: true },
    catalog,
    config?.modelOverrides,
    reqTarget?.family ?? parentFamily,
  );
  return {
    ...(reqTarget ? { reqAuditor: { provider: reqTarget.provider, model: reqTarget.model } } : {}),
    ...(evTarget ? { evAuditor: { provider: evTarget.provider, model: evTarget.model } } : {}),
  };
}

export function collectAuditReadTotals(
  spawned: ReadonlySet<string>,
  extraIds: readonly string[],
  baseCounts: ReadonlyMap<string, number>,
  perAgentReads: Map<string, number>,
  eventReadOnlyCalls: number,
  getCount?: (id: string) => number,
): { readonly readOnlyToolCalls: number; readonly perAgentReadCounts: readonly number[] } {
  let meterDelta = 0;
  for (const id of new Set([...spawned, ...extraIds])) {
    const d = getCount ? Math.max(0, getCount(id) - (baseCounts.get(id) ?? 0)) : 0;
    meterDelta += d;
    if (d > (perAgentReads.get(id) ?? 0)) perAgentReads.set(id, d);
  }
  const perAgentReadCounts = spawned.size > 0 && perAgentReads.size >= spawned.size ? [...perAgentReads.values()] : [];
  return { readOnlyToolCalls: Math.max(eventReadOnlyCalls, meterDelta), perAgentReadCounts };
}

export function belongsToAuditParent(
  parentId: string | null | undefined,
  specAgentId: string | undefined,
  specSid: string | undefined,
  spawned: ReadonlySet<string>,
  spawnedSids: ReadonlySet<string>,
): boolean {
  if (!specAgentId || !parentId) return true;
  return parentId === specAgentId || parentId === specSid || spawned.has(parentId) || spawnedSids.has(parentId);
}

export function verifyDiskLineAndSymbol(
  resolvedFilePath: string,
  rawPath: string,
  line: number,
  lineCount: number,
  rawSymbol: string | undefined,
  reqId: string,
): string | null {
  if (line > lineCount) return `P4: ${reqId} line ${line} out of range (1..${lineCount}) in "${rawPath}"`;
  return verifyEvidenceSymbolInWindow(resolvedFilePath, line, rawSymbol, reqId);
}

export function verifyEvidenceSymbolInWindow(
  resolvedFilePath: string,
  line: number,
  rawSymbol: string | undefined,
  reqId: string,
): string | null {
  if (rawSymbol === undefined || rawSymbol.trim() === '') {
    return `P4: ${reqId} VERIFIED_100 requires a literal evidenceSymbol near its evidenceRef`;
  }
  const symbol = rawSymbol.replace(/\s+/g, ' ').trim();
  if (symbol.length < 4) {
    return `P4: ${reqId} evidenceSymbol "${symbol}" must be >= 4 non-whitespace chars`;
  }
  if (KEYWORD_BLACKLIST.has(symbol.toLowerCase())) {
    return `P4: ${reqId} evidenceSymbol "${symbol}" is a generic language keyword`;
  }
  try {
    const lines = readFileSync(resolvedFilePath, 'utf8').split(/\r?\n/);
    const lo = Math.max(0, line - 4);
    const hi = Math.min(lines.length, line + 3);
    const windowText = lines.slice(lo, hi).join('\n').replace(/\s+/g, ' ');
    if (!windowText.includes(symbol)) {
      return `P4: ${reqId} evidenceSymbol "${symbol}" not found near ${resolvedFilePath}:${line} (±3 lines)`;
    }
    return null;
  } catch {
    return `P4: ${reqId} unable to read file for evidenceSymbol check`;
  }
}

export { evaluateP2ReadEvidence, requiredP2Readers, type P2RoleFlag } from '@berrycode/core';

const BASE_DIFF_MAX_BYTES = 600;

/**
 * Compact `BASE..HEAD` change context for assessors: changed-file list + `--shortstat`, capped at 600 B.
 * Deliberately compares the WORKTREE against the base (not `base..HEAD`): during VERIFYING the unit work
 * under assessment is usually uncommitted, so a HEAD-only range would hide exactly the changes being audited.
 * Untracked (new, non-ignored) files are listed too, since `git diff` omits them.
 */
export async function buildCompactBaseDiffStat(repoRoot: string, baseCommitSha: string): Promise<string> {
  if (!baseCommitSha || /^0+$/.test(baseCommitSha)) return '';
  try {
    const [names, short, untracked] = await Promise.all([
      execHardenedGit(repoRoot, ['diff', '--name-only', baseCommitSha, '--']),
      execHardenedGit(repoRoot, ['diff', '--shortstat', baseCommitSha, '--']),
      execHardenedGit(repoRoot, ['ls-files', '--others', '--exclude-standard']),
    ]);
    if (names.exitCode !== 0) return '';
    const files = splitLines(names.stdout);
    const extra = untracked.exitCode === 0 ? splitLines(untracked.stdout).filter((f) => !files.includes(f)) : [];
    if (files.length === 0 && extra.length === 0) return '';
    const stat = short.exitCode === 0 ? short.stdout.trim() : '';
    const head = `${stat || `${files.length} files changed`}${extra.length > 0 ? `; ${extra.length} untracked` : ''}`;
    const body = [...files, ...extra.map((f) => `${f} (untracked)`)].join('\n');
    return truncateUtf8(`${head}\n${body}`, BASE_DIFF_MAX_BYTES);
  } catch {
    return '';
  }
}

function splitLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}
