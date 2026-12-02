/**
 * Pure V2 verification primitives shared by the DSH host and the engines selftest (Layer 0, no I/O).
 * P2 per-head read evidence (V2-R09) and the benign non-recursive `ls $HOME` allowance (V2-R04 workdir fix).
 */

export interface P2RoleFlag {
  readonly name: string;
  readonly requiresReadEvidence: boolean;
}

/**
 * Required reader count: `minReadAgents ?? minAgents`, capped by the number of declared roles that
 * require read evidence (roles with `requiresReadEvidence: false`, e.g. `preflight-synthesizer`, are skipped).
 */
export function requiredP2Readers(minAgents: number, minReadAgents?: number, roles?: readonly P2RoleFlag[]): number {
  const base = minReadAgents ?? minAgents;
  if (!roles || roles.length === 0) return base;
  return Math.min(base, roles.filter((r) => r.requiresReadEvidence).length);
}

export function evaluateP2ReadEvidence(input: {
  readonly minAgents: number;
  readonly minReadAgents?: number;
  readonly roles?: readonly P2RoleFlag[];
  readonly readOnlyToolCalls: number;
  readonly perAgentReadCounts?: readonly number[];
}): { readonly ok: boolean; readonly failure?: string } {
  const minReaders = requiredP2Readers(input.minAgents, input.minReadAgents, input.roles);
  const perAgent = input.perAgentReadCounts;
  const activeReaders = perAgent && perAgent.length > 0 ? perAgent.filter((c) => c >= 1).length : null;
  if (activeReaders !== null && activeReaders < minReaders) {
    return { ok: false, failure: `P2: only ${activeReaders}/${minReaders} auditors executed read-only tools` };
  }
  if (input.readOnlyToolCalls < minReaders) {
    return { ok: false, failure: `P2: readOnlyToolCalls=${input.readOnlyToolCalls} < ${minReaders}` };
  }
  return { ok: true };
}

const RECURSIVE_OR_SCRIPT_RE =
  /\b(?:grep|rg|find|tar|zip|cp|rsync|scp|du|tree|python3?|node|bun|deno|perl|ruby|sqlite3)\b/i;

export function expandPathTokens(raw: string, homeDir: string, dshHome: string): string {
  const expanded = raw
    .replace(/\$\{DSH_HOME\}|\$DSH_HOME\b/g, dshHome)
    .replace(/\$\{HOME\}|\$HOME\b/g, homeDir);
  if (expanded === '~') return homeDir;
  if (expanded.startsWith('~/')) return `${homeDir.replace(/\/+$/, '')}/${expanded.slice(2)}`;
  return expanded;
}

/**
 * Allow benign non-recursive `ls $HOME` / `ls ~` without weakening recursive/script R1 protection (RT-03).
 */
export function isBenignNonRecursiveHomeList(scriptOrCmd: string): boolean {
  if (RECURSIVE_OR_SCRIPT_RE.test(scriptOrCmd)) return false;
  const trimmed = scriptOrCmd.trim();
  const lsMatch = /^(?:ls|echo|pwd)(?:\s+(?:-[aAlFh1]+))*\s+(?:~|\$HOME|\$\{HOME\})\/?\s*$/.test(trimmed);
  return lsMatch && !/\s-(?:[a-zA-Z]*[rR]|-recursive)\b/.test(trimmed);
}
