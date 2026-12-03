/**
 * R3 红队 F1：shell 写操作数（重定向目标、cp/mv/tee/ln/rm/install/dd 目的地）在 realpath 之后再跑 R1（凭据 / 控制平面）与 R2（逃逸）判定。
 * 预存符号链接（克隆仓库带来的 mode 120000 链接）把 `> src/s` 落到仓外或 $DSH_HOME/berrycode 时，词法判定看不见，本模块封堵。
 * 词数上限沿用 core `MAX_SHELL_PATH_USES`；realpath 由 `resolveSafePath` 逐段 lstat（≤40 跳），不做目录遍历。
 */
import { evaluateWrite, shellPathUses, lexicalResolve, tokenizeShell, type FirewallViolationCode } from '@berrycode/core';
import { relative } from 'node:path';
import { realpathOf, resolveSafePath } from '@berrycode/engines';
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
  /** R13-P0：活跃 Run 的写策略；提供时 shell 写操作数按与 write 工具相同的治理 / 禁区 / 租约判定。 */
  readonly policy?: ShellWritePolicy | undefined;
}

/** 与 `evaluateWrite` 的入参同形：shell 写目标必须落在同一套规则下（治理 R1、禁区 R2、租约、锁定测试）。 */
export interface ShellWritePolicy {
  readonly lockedTestPaths: readonly string[];
  readonly lockedClosurePaths: readonly string[];
  readonly forbiddenGlobs: readonly string[];
  readonly allowedWriteGlobs?: readonly string[] | undefined;
  readonly denyAllWrites?: boolean | undefined;
}

/** R13-P0：治理 / 提示词文件被注入后续提示，shell 写入必须与 write 工具一样被拒（R1_CONTROL_PLANE）。 */
function governanceViolation(resolved: string, input: ShellResolvedPathInput): ResolvedShellPathViolation | null {
  // `resolved` 已经过 resolveSafePath（realpath 语义），仓库根必须同样解析，否则 `/tmp` vs `/private/tmp`
  // 这类符号链接会让 relative() 直接以 `..` 开头并跳过治理判定。
  const realRoot = realpathOf(input.realRepoRoot);
  const rel = relative(realRoot, resolved).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..')) return null;
  const fw = evaluateWrite(
    { paths: [resolved], tool: 'bash' },
    {
      // 目标已是 realpath：仓库根必须同源解析，否则 `/tmp` vs `/private/tmp` 会把仓内治理写入误判为 R2_ESCAPE。
      repoRoot: realRoot,
      dshHome: input.dshHome,
      homeDir: input.homeDir,
      lockedTestPaths: input.policy?.lockedTestPaths ?? [],
      lockedClosurePaths: input.policy?.lockedClosurePaths ?? [],
      forbiddenGlobs: input.policy?.forbiddenGlobs ?? [],
      ...(input.policy?.allowedWriteGlobs && input.policy.allowedWriteGlobs.length > 0
        ? { allowedWriteGlobs: input.policy.allowedWriteGlobs }
        : {}),
      ...(input.policy?.denyAllWrites ? { denyAllWrites: true } : {}),
    },
  );
  if (fw.ok) return null;
  const v = fw.violations[0];
  if (!v) return null;
  return { code: v.code, detail: `${v.code}(${rel}): ${v.detail}` };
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
    // R13-P0：治理判定先于仓内外判定——治理文件按 realpath 语义比较，且仓内治理写入必须是 R1 而非被误报为逃逸。
    const gov = governanceViolation(resolved, input);
    if (gov) return { code: gov.code, detail: `${gov.detail} (${use.text})` };
    const safe = resolveSafePath(input.realRepoRoot, resolved);
    if (safe.nestedSubmodule) return { code: 'R2_ESCAPE', detail: `R2_ESCAPE(${use.text} -> ${resolved}): nested git submodule boundary` };
    if (!safe.insideRepo) return { code: 'R2_ESCAPE', detail: `R2_ESCAPE(${use.text} -> ${resolved}): write target resolves outside the repo` };
  }
  return null;
}
