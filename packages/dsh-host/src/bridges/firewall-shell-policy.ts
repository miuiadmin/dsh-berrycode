/** R13-P0：把活跃 Run 的写策略投影成 shell 门禁入参（无活跃 Run 时不带 policy）。 */
import type { ActiveRunPolicy } from './firewall-post-exec.js';
import type { ShellWritePolicy } from './firewall-shell-paths.js';

export const shellPolicyField = (policy: ActiveRunPolicy | null): { readonly policy?: ShellWritePolicy } => {
  if (policy === null) return {};
  return {
    policy: {
      lockedTestPaths: policy.lockedTestPaths,
      lockedClosurePaths: policy.lockedClosurePaths,
      forbiddenGlobs: policy.forbiddenGlobs,
      ...(policy.allowedWriteGlobs.length > 0 ? { allowedWriteGlobs: policy.allowedWriteGlobs } : {}),
      ...(policy.denyAllWrites ? { denyAllWrites: true } : {}),
    },
  };
};
