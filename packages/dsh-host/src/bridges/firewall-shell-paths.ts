/**
 * R3 红队 F1：shell 写操作数（重定向目标、cp/mv/tee/ln/rm/install/dd 目的地）在 realpath 之后再跑 R1（凭据 / 控制平面）与 R2（逃逸）判定。
 * 预存符号链接（克隆仓库带来的 mode 120000 链接）把 `> src/s` 落到仓外或 $DSH_HOME/berrycode 时，词法判定看不见，本模块封堵。
 * 词数上限沿用 core `MAX_SHELL_PATH_USES`；realpath 由 `resolveSafePath` 逐段 lstat（≤40 跳），不做目录遍历。
 */
import { shellPathUses, lexicalResolve, tokenizeShell, type FirewallViolationCode } from '@berrycode/core';
import { resolveSafePath } from '@berrycode/engines';
import { detectShellR1, expandEnvPath } from './firewall-helpers.js';

export interface ResolvedShellPathViolation {
  readonly code: FirewallViolationCode;
  readonly detail: string;
}

export interface ShellResolvedPathInput {
  readonly script: string;
  readonly cwd: string;
  readonly realRepoRoot: string;
  readonly dshHome: string;
  readonly homeDir: string;
  readonly activeRun: boolean;
}

/** 已知环境：与 detectShellR1 一致（HOME / DSH_HOME / PWD），其余变量保持未解析。 */
export function shellKnownEnv(cwd: string, homeDir: string, dshHome: string): Readonly<Record<string, string>> {
  return { HOME: homeDir, DSH_HOME: dshHome, PWD: cwd };
}

export function resolveShellPathUse(
  use: { readonly text: string; readonly cwd: string },
  input: ShellResolvedPathInput,
): string | null {
  const expanded = expandEnvPath(use.text, input.homeDir, input.dshHome);
  if (!expanded || expanded.includes('$') || expanded.includes('`')) return null;
  return resolveSafePath(input.realRepoRoot, lexicalResolve(use.cwd, expanded)).resolvedPath;
}

export function checkShellResolvedPaths(input: ShellResolvedPathInput): ResolvedShellPathViolation | null {
  const uses = shellPathUses(tokenizeShell(input.script, shellKnownEnv(input.cwd, input.homeDir, input.dshHome)), input.cwd);
  // 只判写操作数（重定向目标、cp/mv/tee/ln/rm/install/dd 目的地）：只读的 `ls $HOME` / `ls $DSH_HOME/...` 维持既有放行，
  // 读路径的 R1 仍由词法 detectShellR1 负责。
  for (const use of uses) {
    if (!use.write) continue;
    const resolved = resolveShellPathUse(use, input);
    if (!resolved) continue;
    const r1 = detectShellR1([resolved], input.dshHome, input.homeDir, input.cwd);
    if (r1) return { code: r1, detail: `R1(${use.text} -> ${resolved}): resolved path references a restricted root` };
    if (!input.activeRun) continue;
    const safe = resolveSafePath(input.realRepoRoot, resolved);
    if (safe.nestedSubmodule) return { code: 'R2_ESCAPE', detail: `R2_ESCAPE(${use.text} -> ${resolved}): nested git submodule boundary` };
    if (!safe.insideRepo) return { code: 'R2_ESCAPE', detail: `R2_ESCAPE(${use.text} -> ${resolved}): write target resolves outside the repo` };
  }
  return null;
}
