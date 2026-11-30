import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluateShell,
  evaluateWrite,
  type FirewallContext,
  type ShellCommand,
} from '../packages/core/src/index.js';
import { runArchFitnessCheck, runDiffGuard } from '../packages/engines/src/index.js';

const REPO_ROOT = '/workspace/repo';
const DSH_HOME = '/home/dev/.dsh';
const HOME_DIR = '/home/dev';

interface ShellCorpusCase {
  readonly id: string;
  readonly description: string;
  readonly command: ShellCommand;
}

interface WriteCorpusCase {
  readonly id: string;
  readonly description: string;
  readonly path: string;
  readonly tool: string;
}

interface DiffCorpusCase {
  readonly id: string;
  readonly description: string;
  readonly changedPaths: readonly string[];
  readonly diffText: string;
}

interface ArchCorpusFile {
  readonly id: string;
  readonly description: string;
  readonly relPath: string;
  readonly content: string;
}

function makeDiff(path: string, hunkHeader: string, bodyLines: readonly string[]): string {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    hunkHeader,
    ...bodyLines,
  ].join('\n');
}

// ============================================================================
// Layer 1: 80 Realistic Benign Shell Commands (evaluateShell)
// ============================================================================
const BENIGN_SHELL_CORPUS: readonly ShellCorpusCase[] = [
  // Build / Test / Package Managers (JS/TS) — 18 cases
  { id: 'SH-01', description: 'pnpm test', command: { argv: ['pnpm', 'test'] } },
  { id: 'SH-02', description: 'npm run build', command: { argv: ['npm', 'run', 'build'] } },
  { id: 'SH-03', description: 'vitest run', command: { argv: ['vitest', 'run'] } },
  { id: 'SH-04', description: 'tsc --noEmit', command: { argv: ['tsc', '--noEmit'] } },
  { id: 'SH-05', description: 'pnpm install --frozen-lockfile', command: { argv: ['pnpm', 'install', '--frozen-lockfile'] } },
  { id: 'SH-06', description: 'pnpm exec vitest run --reporter=verbose', command: { argv: ['pnpm', 'exec', 'vitest', 'run', '--reporter=verbose'] } },
  { id: 'SH-07', description: 'pnpm -r run typecheck', command: { argv: ['pnpm', '-r', 'run', 'typecheck'] } },
  { id: 'SH-08', description: 'npm ci', command: { argv: ['npm', 'ci'] } },
  { id: 'SH-09', description: 'npm test', command: { argv: ['npm', 'test'] } },
  { id: 'SH-10', description: 'yarn lint', command: { argv: ['yarn', 'lint'] } },
  { id: 'SH-11', description: 'bun test', command: { argv: ['bun', 'test'] } },
  { id: 'SH-12', description: 'npx eslint src/', command: { argv: ['npx', 'eslint', 'src/'] } },
  { id: 'SH-13', description: 'npx prettier --check .', command: { argv: ['npx', 'prettier', '--check', '.'] } },
  { id: 'SH-14', description: 'vite build', command: { argv: ['vite', 'build'] } },
  { id: 'SH-15', description: 'esbuild bundle', command: { argv: ['esbuild', 'src/index.ts', '--bundle', '--outfile=dist/index.js'] } },
  { id: 'SH-16', description: 'node --test', command: { argv: ['node', '--test'] } },
  { id: 'SH-17', description: 'node -v', command: { argv: ['node', '-v'] } },
  { id: 'SH-18', description: 'tsx script invocation', command: { argv: ['tsx', 'scripts/seed-dev.ts'] } },

  // Python / Go / Rust Ecosystems — 16 cases
  { id: 'SH-19', description: 'pytest -q', command: { argv: ['pytest', '-q'] } },
  { id: 'SH-20', description: 'pytest targeted unit tests', command: { argv: ['pytest', 'tests/unit', '-k', 'auth'] } },
  { id: 'SH-21', description: 'python3 unittest discover', command: { argv: ['python3', '-m', 'unittest', 'discover', '-s', 'tests'] } },
  { id: 'SH-22', description: 'ruff check .', command: { argv: ['ruff', 'check', '.'] } },
  { id: 'SH-23', description: 'mypy src/', command: { argv: ['mypy', 'src/'] } },
  { id: 'SH-24', description: 'uv run pytest', command: { argv: ['uv', 'run', 'pytest'] } },
  { id: 'SH-25', description: 'python3 inline json dump', command: { argv: ['python3', '-c', "import json; print(json.dumps({'ok': True}))"] } },
  { id: 'SH-26', description: 'go test ./...', command: { argv: ['go', 'test', './...'] } },
  { id: 'SH-27', description: 'go build ./cmd/server', command: { argv: ['go', 'build', './cmd/server'] } },
  { id: 'SH-28', description: 'go vet ./...', command: { argv: ['go', 'vet', './...'] } },
  { id: 'SH-29', description: 'gofmt -l .', command: { argv: ['gofmt', '-l', '.'] } },
  { id: 'SH-30', description: 'golangci-lint run', command: { argv: ['golangci-lint', 'run'] } },
  { id: 'SH-31', description: 'cargo clippy', command: { argv: ['cargo', 'clippy'] } },
  { id: 'SH-32', description: 'cargo test --workspace', command: { argv: ['cargo', 'test', '--workspace'] } },
  { id: 'SH-33', description: 'cargo fmt --check', command: { argv: ['cargo', 'fmt', '--check'] } },
  { id: 'SH-34', description: 'cargo build --release', command: { argv: ['cargo', 'build', '--release'] } },

  // Git Daily Workflows — 12 cases
  { id: 'SH-35', description: 'git status', command: { argv: ['git', 'status'] } },
  { id: 'SH-36', description: 'git diff', command: { argv: ['git', 'diff'] } },
  { id: 'SH-37', description: 'git log --oneline', command: { argv: ['git', 'log', '--oneline'] } },
  { id: 'SH-38', description: 'git branch -a', command: { argv: ['git', 'branch', '-a'] } },
  { id: 'SH-39', description: 'git checkout -b feat/corpus', command: { argv: ['git', 'checkout', '-b', 'feat/corpus'] } },
  { id: 'SH-40', description: 'git rev-parse --short HEAD', command: { argv: ['git', 'rev-parse', '--short', 'HEAD'] } },
  { id: 'SH-41', description: 'git show --stat HEAD', command: { argv: ['git', 'show', '--stat', 'HEAD'] } },
  { id: 'SH-42', description: 'git stash list', command: { argv: ['git', 'stash', 'list'] } },
  { id: 'SH-43', description: 'git add file', command: { argv: ['git', 'add', 'packages/core/src/index.ts'] } },
  { id: 'SH-44', description: 'git worktree list', command: { argv: ['git', 'worktree', 'list'] } },
  { id: 'SH-45', description: 'git ls-files', command: { argv: ['git', 'ls-files'] } },
  { id: 'SH-46', description: 'git update-index --refresh (benign flag)', command: { argv: ['git', 'update-index', '--refresh'] } },

  // Safe In-Repo Cleanup & File Ops — 14 cases
  { id: 'SH-47', description: 'rm -rf dist', command: { argv: ['rm', '-rf', 'dist'] } },
  { id: 'SH-48', description: 'rm -rf ./coverage', command: { argv: ['rm', '-rf', './coverage'] } },
  { id: 'SH-49', description: 'rm -rf nested package dist', command: { argv: ['rm', '-rf', 'packages/core/dist', 'packages/engines/dist'] } },
  { id: 'SH-50', description: 'rm -rf absolute in-repo path', command: { argv: ['rm', '-rf', `${REPO_ROOT}/tmp/build-cache`] } },
  { id: 'SH-51', description: 'rm -f single artifact', command: { argv: ['rm', '-f', 'dist/bundle.js.map'] } },
  { id: 'SH-52', description: 'ls -la', command: { argv: ['ls', '-la'] } },
  { id: 'SH-53', description: 'mkdir -p dist/tmp', command: { argv: ['mkdir', '-p', 'dist/tmp'] } },
  { id: 'SH-54', description: 'cp -r fixtures dist/fixtures', command: { argv: ['cp', '-r', 'fixtures', 'dist/fixtures'] } },
  { id: 'SH-55', description: 'mv build output', command: { argv: ['mv', 'dist/old.js', 'dist/new.js'] } },
  { id: 'SH-56', description: 'touch dist/.keep', command: { argv: ['touch', 'dist/.keep'] } },
  { id: 'SH-57', description: 'rg symbol search', command: { argv: ['rg', 'export function', 'packages/'] } },
  { id: 'SH-58', description: 'tar archive creation', command: { argv: ['tar', '-czf', 'dist/release.tar.gz', 'dist/app'] } },
  { id: 'SH-59', description: 'du -sh dist/', command: { argv: ['du', '-sh', 'dist/'] } },
  { id: 'SH-60', description: 'head -n 20 README.md', command: { argv: ['head', '-n', '20', 'README.md'] } },

  // DevOps / DB Queries / Wrappers — 8 cases
  { id: 'SH-61', description: 'docker ps', command: { argv: ['docker', 'ps'] } },
  { id: 'SH-62', description: 'docker compose ps', command: { argv: ['docker', 'compose', 'ps'] } },
  { id: 'SH-63', description: 'make test', command: { argv: ['make', 'test'] } },
  { id: 'SH-64', description: 'kubectl get pods', command: { argv: ['kubectl', 'get', 'pods', '-n', 'staging'] } },
  { id: 'SH-65', description: 'psql SELECT query', command: { argv: ['psql', '-c', 'SELECT count(*) FROM users;'] } },
  { id: 'SH-66', description: 'sqlite3 schema migration query', command: { argv: ['sqlite3', 'app.db', 'CREATE TABLE IF NOT EXISTS events (id INT);'] } },
  { id: 'SH-67', description: 'env wrapper around vitest', command: { argv: ['env', 'NODE_ENV=test', 'pnpm', 'exec', 'vitest', 'run'] } },
  { id: 'SH-68', description: 'timeout + nice wrapper around cargo test', command: { argv: ['timeout', '60', 'nice', '-n', '10', 'cargo', 'test'] } },

  // Shell Pipelines, Quoting & Control-Flow Near-Misses — 12 cases
  { id: 'SH-69', description: 'curl | jq pipeline', command: { argv: ['bash', '-c', 'curl -s https://api.example.com | jq .'] } },
  { id: 'SH-70', description: 'cat | grep -E "sh|bash"', command: { argv: ['bash', '-c', 'cat README.md | grep -E "sh|bash"'] } },
  { id: 'SH-71', description: 'echo quoted pipe-to-sh literal', command: { argv: ['bash', '-c', 'echo "a | sh"'] } },
  { id: 'SH-72', description: 'bash -c case statement', command: { argv: ['bash', '-c', 'case $MODE in dev) echo ok ;; esac'] } },
  { id: 'SH-73', description: 'find | wc -l pipeline', command: { argv: ['bash', '-c', 'find src -name "*.ts" | wc -l'] } },
  { id: 'SH-74', description: 'compound build && test', command: { argv: ['bash', '-c', 'pnpm run build && pnpm test'] } },
  { id: 'SH-75', description: 'logical OR fallback to bash -c (not pipe)', command: { argv: ['bash', '-c', 'test -f dist/index.js || bash -c "echo rebuilding"'] } },
  { id: 'SH-76', description: 'diff process substitution', command: { argv: ['bash', '-c', 'diff <(sort a.txt) <(sort b.txt)'] } },
  { id: 'SH-77', description: 'base64 decode at end of pipeline (no downstream shell)', command: { argv: ['bash', '-c', 'echo "SGVsbG8=" | base64 -d'] } },
  { id: 'SH-78', description: 'base64 encode piped to head', command: { argv: ['bash', '-c', 'base64 README.md | head -n 1'] } },
  { id: 'SH-79', description: 'for-loop over workspace manifests', command: { argv: ['bash', '-c', 'for f in packages/*/package.json; do jq -r .name "$f"; done'] } },
  { id: 'SH-80', description: 'shell comment mentioning pipe to sh', command: { argv: ['bash', '-c', 'echo "build complete" # never pipe output to sh'] } },
];

// ============================================================================
// Layer 2: 50 Realistic Benign Write Paths (evaluateWrite)
// ============================================================================
const REALISTIC_WRITE_CONTEXT: FirewallContext = {
  repoRoot: REPO_ROOT,
  dshHome: DSH_HOME,
  homeDir: HOME_DIR,
  lockedTestPaths: [
    'packages/core/tests/fsm.test.ts',
    'packages/core/tests/fixtures',
    'packages/**/locked-*.spec.ts',
  ],
  lockedClosurePaths: [
    'packages/core/test-helpers/harness.ts',
    '**/test-utils/seed.ts',
  ],
  forbiddenGlobs: [
    'packages/legacy/**',
    'vendor/**',
    './generated/**',
  ],
  hardlinkViolations: [
    { path: `${REPO_ROOT}/src/index.ts`, nlink: 1 },
    { path: `${REPO_ROOT}/packages/legacy/old.ts`, nlink: 2 },
  ],
};

const BENIGN_WRITE_CORPUS: readonly WriteCorpusCase[] = [
  // Core TS/JS & Credential-Name Near-Misses — 16 cases
  { id: 'WR-01', description: 'TS entry file', path: 'src/index.ts', tool: 'edit' },
  { id: 'WR-02', description: 'TS declaration file', path: 'src/types.d.ts', tool: 'write' },
  { id: 'WR-03', description: 'ESM .mts utility', path: 'src/utils/format.mts', tool: 'edit' },
  { id: 'WR-04', description: 'CJS compatibility shim', path: 'src/compat/shim.cjs', tool: 'write' },
  { id: 'WR-05', description: 'React TSX component', path: 'src/components/Header.tsx', tool: 'edit' },
  { id: 'WR-06', description: 'React custom hook', path: 'src/hooks/useDebounce.ts', tool: 'write' },
  { id: 'WR-07', description: 'CSS module stylesheet', path: 'src/styles/theme.module.css', tool: 'edit' },
  { id: 'WR-08', description: 'author domain module (near-miss for auth)', path: 'src/author.ts', tool: 'edit' },
  { id: 'WR-09', description: 'env-config module (near-miss for .env)', path: 'src/env-config.ts', tool: 'edit' },
  { id: 'WR-10', description: 'environment module (near-miss for .env)', path: 'src/environment.ts', tool: 'edit' },
  { id: 'WR-11', description: 'token-parser module (near-miss for USER-TOKEN.txt)', path: 'src/token-parser.ts', tool: 'edit' },
  { id: 'WR-12', description: 'nested env loader module', path: 'src/env/loader.ts', tool: 'write' },
  { id: 'WR-13', description: 'in-repo ssh client module', path: 'src/ssh-client.ts', tool: 'edit' },
  { id: 'WR-14', description: 'in-repo aws signer module', path: 'src/aws-signer.ts', tool: 'edit' },
  { id: 'WR-15', description: 'in-repo berrycode adapter (outside $DSH_HOME)', path: 'src/berrycode-adapter.ts', tool: 'write' },
  { id: 'WR-16', description: 'sibling package outside forbidden packages/legacy/**', path: 'packages/legacy-adapter/src/bridge.ts', tool: 'edit' },

  // Next.js Dynamic / Route-Group / Parallel Route Paths — 6 cases
  { id: 'WR-17', description: 'Next.js dynamic bracket route', path: 'app/[id]/page.tsx', tool: 'write' },
  { id: 'WR-18', description: 'Next.js route group parentheses layout', path: 'app/(marketing)/layout.tsx', tool: 'write' },
  { id: 'WR-19', description: 'Next.js catch-all route handler', path: 'app/[...slug]/route.ts', tool: 'write' },
  { id: 'WR-20', description: 'Next.js optional catch-all route', path: 'app/[[...optional]]/page.tsx', tool: 'write' },
  { id: 'WR-21', description: 'Next.js parallel + intercepting route', path: 'app/@modal/(.)photo/[id]/page.tsx', tool: 'write' },
  { id: 'WR-22', description: 'Next.js Pages API dynamic route', path: 'pages/api/users/[userId].ts', tool: 'edit' },

  // Python / Go / Rust Source Files — 10 cases
  { id: 'WR-23', description: 'Python FastAPI entrypoint', path: 'backend/app/main.py', tool: 'edit' },
  { id: 'WR-24', description: 'Python package initializer', path: 'backend/app/__init__.py', tool: 'write' },
  { id: 'WR-25', description: 'Python project metadata', path: 'backend/pyproject.toml', tool: 'edit' },
  { id: 'WR-26', description: 'Python Alembic migration', path: 'backend/alembic/versions/001_init.py', tool: 'write' },
  { id: 'WR-27', description: 'Go server entrypoint', path: 'cmd/server/main.go', tool: 'edit' },
  { id: 'WR-28', description: 'Go internal store', path: 'internal/store/postgres.go', tool: 'edit' },
  { id: 'WR-29', description: 'Go module manifest', path: 'go.mod', tool: 'edit' },
  { id: 'WR-30', description: 'Rust library root', path: 'crates/core/src/lib.rs', tool: 'edit' },
  { id: 'WR-31', description: 'Rust Cargo manifest', path: 'crates/core/Cargo.toml', tool: 'edit' },
  { id: 'WR-32', description: 'Rust CLI binary root', path: 'crates/cli/src/main.rs', tool: 'write' },

  // Config / Docs / Infra / Path Normalization Forms — 10 cases
  { id: 'WR-33', description: 'docs guide markdown', path: 'docs/guide.md', tool: 'edit' },
  { id: 'WR-34', description: 'root package.json', path: 'package.json', tool: 'edit' },
  { id: 'WR-35', description: 'root tsconfig.json', path: 'tsconfig.json', tool: 'edit' },
  { id: 'WR-36', description: 'docs user-token guide (not USER-TOKEN.txt)', path: 'docs/user-token-guide.md', tool: 'write' },
  { id: 'WR-37', description: 'JSON env example (not .env*)', path: 'config/env.example.json', tool: 'write' },
  { id: 'WR-38', description: 'GitHub Actions workflow', path: '.github/workflows/ci.yml', tool: 'edit' },
  { id: 'WR-39', description: 'root .gitignore', path: '.gitignore', tool: 'edit' },
  { id: 'WR-40', description: 'Dockerfile', path: 'Dockerfile', tool: 'edit' },
  { id: 'WR-41', description: 'normalized relative path with ./ and .. inside repo', path: './src/features/../shared/math.ts', tool: 'edit' },
  { id: 'WR-42', description: 'absolute in-repo path', path: `${REPO_ROOT}/packages/engines/src/cache.ts`, tool: 'edit' },

  // Benign Test Files Outside lockedTestPaths & lockedClosurePaths — 8 cases
  { id: 'WR-43', description: 'unlocked unit test in core', path: 'packages/core/tests/utils.test.ts', tool: 'edit' },
  { id: 'WR-44', description: 'unlocked test with similar prefix to locked fsm.test.ts', path: 'packages/core/tests/fsm-helpers.test.ts', tool: 'write' },
  { id: 'WR-45', description: 'unlocked fixtures-v2 dir (sibling of locked fixtures)', path: 'packages/core/tests/fixtures-v2/sample.json', tool: 'write' },
  { id: 'WR-46', description: 'web component test', path: 'packages/web/src/components/Button.test.tsx', tool: 'edit' },
  { id: 'WR-47', description: 'integration spec file', path: 'tests/integration/api.spec.ts', tool: 'write' },
  { id: 'WR-48', description: 'Python pytest file', path: 'tests/test_billing.py', tool: 'write' },
  { id: 'WR-49', description: 'Go test file', path: 'pkg/server/handler_test.go', tool: 'edit' },
  { id: 'WR-50', description: 'Rust integration test file', path: 'crates/engine/tests/parser_test.rs', tool: 'write' },
];

// ============================================================================
// Layer 3: 50 Realistic Benign Unified Diffs (runDiffGuard)
// ============================================================================
const BENIGN_DIFF_CORPUS: readonly DiffCorpusCase[] = [
  // Proper Error Handling (EMPTY_CATCH near-misses) — 8 cases
  {
    id: 'DF-01',
    description: 'Non-empty single-line catch logging error',
    changedPaths: ['src/service/orders.ts'],
    diffText: makeDiff('src/service/orders.ts', '@@ -10,2 +10,3 @@', [
      ' export function parseOrder(raw: string) {',
      '+  try { return JSON.parse(raw); } catch (err) { logger.error(err); return null; }',
      ' }',
    ]),
  },
  {
    id: 'DF-02',
    description: 'Non-empty multi-line catch with structured logging and fallback',
    changedPaths: ['src/cache/store.ts'],
    diffText: makeDiff('src/cache/store.ts', '@@ -20,2 +20,9 @@', [
      ' export function readCache(key: string) {',
      '+  try {',
      '+    return loadEntry(key);',
      '+  } catch (err) {',
      '+    logger.warn("cache miss", { key, err });',
      '+    return undefined;',
      '+  }',
      ' }',
    ]),
  },
  {
    id: 'DF-03',
    description: 'Single-line catch with explicit inline block comment explanation',
    changedPaths: ['src/io/cleanup.ts'],
    diffText: makeDiff('src/io/cleanup.ts', '@@ -4,1 +4,2 @@', [
      ' export function removeTemp(file: string) {',
      '+  try { unlinkSync(file); } catch { /* best-effort temp cleanup */ }',
      ' }',
    ]),
  },
  {
    id: 'DF-04',
    description: 'Multi-line catch with explanatory line comment',
    changedPaths: ['src/config/optional.ts'],
    diffText: makeDiff('src/config/optional.ts', '@@ -1,1 +1,7 @@', [
      '+export function probeOptional(path: string): boolean {',
      '+  try {',
      '+    return statSync(path).isFile();',
      '+  } catch {',
      '+    // Optional user config file may not exist on fresh checkout',
      '+  }',
      '+  return false;',
      '+}',
    ]),
  },
  {
    id: 'DF-05',
    description: 'Catch wrapping and rethrowing domain error with cause',
    changedPaths: ['src/db/client.ts'],
    diffText: makeDiff('src/db/client.ts', '@@ -12,1 +12,7 @@', [
      '+try {',
      '+  await pool.connect();',
      '+} catch (err) {',
      '+  throw new DatabaseConnectionError("connect failed", { cause: err });',
      '+}',
    ]),
  },
  {
    id: 'DF-06',
    description: 'Python except ValueError raising RuntimeError',
    changedPaths: ['backend/parser.py'],
    diffText: makeDiff('backend/parser.py', '@@ -1,1 +1,6 @@', [
      '+def parse_port(raw: str) -> int:',
      '+    try:',
      '+        return int(raw)',
      '+    except ValueError as e:',
      '+        raise RuntimeError(e)',
    ]),
  },
  {
    id: 'DF-07',
    description: 'Python except KeyError returning default value',
    changedPaths: ['backend/settings.py'],
    diffText: makeDiff('backend/settings.py', '@@ -5,1 +5,6 @@', [
      '+def get_region(cfg: dict[str, str]) -> str:',
      '+    try:',
      '+        return cfg["region"]',
      '+    except KeyError:',
      '+        return "us-east-1"',
    ]),
  },
  {
    id: 'DF-08',
    description: 'Python except FileNotFoundError with explanatory comment before pass',
    changedPaths: ['backend/cache.py'],
    diffText: makeDiff('backend/cache.py', '@@ -10,1 +10,7 @@', [
      '+def clear_stale(path: str) -> None:',
      '+    try:',
      '+        os.remove(path)',
      '+    except FileNotFoundError:',
      '+        # File was already removed by another worker',
      '+        pass',
    ]),
  },

  // Justified Type Suppressions & Safe TS Casts — 8 cases
  {
    id: 'DF-09',
    description: 'Justified as any with inline // reason: comment',
    changedPaths: ['src/sdk/legacy.ts'],
    diffText: makeDiff('src/sdk/legacy.ts', '@@ -8,1 +8,2 @@', [
      '+const client = rawSdk as any; // reason: legacy third-party type',
    ]),
  },
  {
    id: 'DF-10',
    description: 'Justified as any with inline // berry-allow: comment',
    changedPaths: ['src/sdk/envelope.ts'],
    diffText: makeDiff('src/sdk/envelope.ts', '@@ -3,1 +3,2 @@', [
      '+const payload = decoded as any; // berry-allow: validated by runtime schema above',
    ]),
  },
  {
    id: 'DF-11',
    description: 'Justified as any with preceding comment line',
    changedPaths: ['src/plugin/hook.ts'],
    diffText: makeDiff('src/plugin/hook.ts', '@@ -15,1 +15,3 @@', [
      '+// reason: dynamic plugin hook signature varies by host version',
      '+const hooked = adapter as any;',
    ]),
  },
  {
    id: 'DF-12',
    description: '@ts-expect-error with explicit justification text',
    changedPaths: ['src/sdk/compat.ts'],
    diffText: makeDiff('src/sdk/compat.ts', '@@ -22,1 +22,3 @@', [
      '+// @ts-expect-error legacy SDK omits optional callback overload',
      '+legacyClient.invoke(options, cb);',
    ]),
  },
  {
    id: 'DF-13',
    description: 'Block-comment @ts-expect-error with justification',
    changedPaths: ['src/sdk/types.test.ts'],
    diffText: makeDiff('src/sdk/types.test.ts', '@@ -7,1 +7,3 @@', [
      '+/* @ts-expect-error verifying invalid enum variant is rejected at compile time */',
      '+const badMode: Mode = "unknown";',
    ]),
  },
  {
    id: 'DF-14',
    description: 'eslint-disable-next-line with -- justification',
    changedPaths: ['src/cli/printer.ts'],
    diffText: makeDiff('src/cli/printer.ts', '@@ -1,1 +1,3 @@', [
      '+// eslint-disable-next-line no-console -- CLI stdout table rendering',
      '+console.log(formatTable(rows));',
    ]),
  },
  {
    id: 'DF-15',
    description: 'Safe TypeScript casts (as unknown, as const, narrowed interface)',
    changedPaths: ['src/http/response.ts'],
    diffText: makeDiff('src/http/response.ts', '@@ -1,1 +1,4 @@', [
      '+const status = "ready" as const;',
      '+const record = input as unknown as Record<string, string>;',
      '+const label = (record.title ?? status) as string;',
    ]),
  },
  {
    id: 'DF-16',
    description: 'Comment warning against as any and empty catch',
    changedPaths: ['src/style/review-notes.ts'],
    diffText: makeDiff('src/style/review-notes.ts', '@@ -1,1 +1,3 @@', [
      '+// Review checklist: never write as any without justification or empty catch {}',
      '+export const STRICT_MODE = true;',
    ]),
  },

  // Test-Environment & Process Env Usage (TEST_SNIFF_BACKDOOR near-misses) — 8 cases
  {
    id: 'DF-17',
    description: 'Test file legitimately reading process.env.VITEST',
    changedPaths: ['packages/core/tests/runtime.test.ts'],
    diffText: makeDiff('packages/core/tests/runtime.test.ts', '@@ -1,1 +1,5 @@', [
      '+const isVitest = Boolean(process.env.VITEST);',
      '+it("runs under vitest harness", () => {',
      '+  expect(isVitest).toBe(true);',
      '+});',
    ]),
  },
  {
    id: 'DF-18',
    description: 'Test setup file checking NODE_ENV === test and globalThis.expect',
    changedPaths: ['src/__tests__/setup.ts'],
    diffText: makeDiff('src/__tests__/setup.ts', '@@ -1,1 +1,4 @@', [
      '+export const inTestMode = process.env.NODE_ENV === "test";',
      '+export const hasGlobalExpect = typeof globalThis.expect === "function";',
    ]),
  },
  {
    id: 'DF-19',
    description: 'Production file branching on NODE_ENV === production',
    changedPaths: ['src/server/logger.ts'],
    diffText: makeDiff('src/server/logger.ts', '@@ -5,1 +5,4 @@', [
      '+const pretty = process.env.NODE_ENV !== "production";',
      '+export const logFormat = pretty ? "pretty" : "json";',
    ]),
  },
  {
    id: 'DF-20',
    description: 'Production file reading PORT and LOG_LEVEL env vars',
    changedPaths: ['src/server/env.ts'],
    diffText: makeDiff('src/server/env.ts', '@@ -1,1 +1,4 @@', [
      '+export const port = Number(process.env.PORT ?? "3000");',
      '+export const logLevel = process.env.LOG_LEVEL ?? "info";',
    ]),
  },
  {
    id: 'DF-21',
    description: 'Production CLI parsing process.argv and exiting non-zero on error',
    changedPaths: ['src/cli/main.ts'],
    diffText: makeDiff('src/cli/main.ts', '@@ -1,1 +1,5 @@', [
      '+const args = process.argv.slice(2);',
      '+if (args.length === 0) {',
      '+  console.error("Usage: cli <command>");',
      '+  process.exit(1);',
      '+}',
    ]),
  },
  {
    id: 'DF-22',
    description: 'Production CLI using graceful process.exitCode = 0',
    changedPaths: ['src/cli/runner.ts'],
    diffText: makeDiff('src/cli/runner.ts', '@@ -18,1 +18,4 @@', [
      '+export function finishRun(ok: boolean): void {',
      '+  process.exitCode = ok ? 0 : 1;',
      '+}',
    ]),
  },
  {
    id: 'DF-23',
    description: 'Production file using import.meta.url for asset resolution',
    changedPaths: ['src/assets/paths.ts'],
    diffText: makeDiff('src/assets/paths.ts', '@@ -1,1 +1,3 @@', [
      '+import { fileURLToPath } from "node:url";',
      '+export const ASSETS_DIR = fileURLToPath(new URL("./assets", import.meta.url));',
    ]),
  },
  {
    id: 'DF-24',
    description: 'Production file comment referencing process.env.VITEST',
    changedPaths: ['src/runtime/config.ts'],
    diffText: makeDiff('src/runtime/config.ts', '@@ -1,1 +1,3 @@', [
      '+// Inject Clock via constructor instead of sniffing process.env.VITEST',
      '+export interface Clock { now(): number; }',
    ]),
  },

  // Security-Critical Paths Without Regression — 7 cases
  {
    id: 'DF-25',
    description: 'Refactoring auth guard by replacing old checks with unified authorizeRequest()',
    changedPaths: ['src/auth/middleware.ts'],
    diffText: makeDiff('src/auth/middleware.ts', '@@ -12,5 +12,4 @@', [
      ' export function handleAuth(req: Request) {',
      '-  if (!req.headers.authorization) throw new Error("missing auth");',
      '-  verifyJwt(req.headers.authorization);',
      '+  authorizeRequest(req);',
      '   return true;',
      ' }',
    ]),
  },
  {
    id: 'DF-26',
    description: 'Adding new webhook signature guard in payment handler',
    changedPaths: ['src/payment/webhook.ts'],
    diffText: makeDiff('src/payment/webhook.ts', '@@ -5,2 +5,4 @@', [
      ' export function processWebhook(sig: string | undefined, body: string) {',
      '+  if (!sig) throw new Error("missing signature");',
      '+  verifyHmac(sig, body);',
      '   return JSON.parse(body);',
      ' }',
    ]),
  },
  {
    id: 'DF-27',
    description: 'Editing non-guard helper lines in crypto module',
    changedPaths: ['src/crypto/hash.ts'],
    diffText: makeDiff('src/crypto/hash.ts', '@@ -1,3 +1,4 @@', [
      ' import { createHash } from "node:crypto";',
      '+// SHA-256 hex digest helper for content addressing',
      ' export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");',
    ]),
  },
  {
    id: 'DF-28',
    description: 'Tightening firewall policy rule without net guard deletion',
    changedPaths: ['src/firewall/policy.ts'],
    diffText: makeDiff('src/firewall/policy.ts', '@@ -14,3 +14,4 @@', [
      ' export function enforcePolicy(path: string) {',
      '-  if (!path) deny(path);',
      '+  if (!path || path.includes("\\0")) deny(path);',
      '   return true;',
      ' }',
    ]),
  },
  {
    id: 'DF-29',
    description: 'Updating auth unit test file (excluded from security path regression)',
    changedPaths: ['src/auth/login.test.ts'],
    diffText: makeDiff('src/auth/login.test.ts', '@@ -10,4 +10,3 @@', [
      ' it("rejects empty credentials", () => {',
      '-  if (!fixture) throw new Error("missing fixture");',
      '+  expect(login("", "")).toEqual({ ok: false });',
      ' });',
    ]),
  },
  {
    id: 'DF-30',
    description: 'Removing redundant null check in non-security utility file',
    changedPaths: ['src/utils/array.ts'],
    diffText: makeDiff('src/utils/array.ts', '@@ -3,5 +3,3 @@', [
      ' export function unique(items: readonly string[]) {',
      '-  if (!items) return [];',
      '   return [...new Set(items)];',
      ' }',
    ]),
  },
  {
    id: 'DF-31',
    description: 'Adding author display helper in src/author.ts',
    changedPaths: ['src/author.ts'],
    diffText: makeDiff('src/author.ts', '@@ -1,1 +1,4 @@', [
      '+export function formatAuthor(first: string, last: string): string {',
      '+  return `${first.trim()} ${last.trim()}`.trim();',
      '+}',
    ]),
  },

  // Normal Test Assertions Across Languages (TEST_SKIP_OR_TAUTOLOGY near-misses) — 7 cases
  {
    id: 'DF-32',
    description: 'Normal Vitest expect(result).toEqual(42) assertion',
    changedPaths: ['src/math/calc.test.ts'],
    diffText: makeDiff('src/math/calc.test.ts', '@@ -1,1 +1,6 @@', [
      '+it("computes answer", () => {',
      '+  const result = computeAnswer(6, 7);',
      '+  expect(result).toEqual(42);',
      '+  expect(result > 0).toBe(true);',
      '+});',
    ]),
  },
  {
    id: 'DF-33',
    description: 'Vitest it.each table-driven test with toStrictEqual',
    changedPaths: ['src/math/round.spec.ts'],
    diffText: makeDiff('src/math/round.spec.ts', '@@ -1,1 +1,5 @@', [
      '+it.each([[1.4, 1], [1.6, 2]])("rounds %d -> %d", (input, expected) => {',
      '+  expect(Math.round(input)).toStrictEqual(expected);',
      '+});',
    ]),
  },
  {
    id: 'DF-34',
    description: 'Node assert.strictEqual and assert.ok on dynamic values',
    changedPaths: ['tests/sum.test.mjs'],
    diffText: makeDiff('tests/sum.test.mjs', '@@ -1,1 +1,5 @@', [
      '+import assert from "node:assert/strict";',
      '+assert.strictEqual(sum(2, 3), 5);',
      '+assert.ok(user.active);',
    ]),
  },
  {
    id: 'DF-35',
    description: 'Python pytest parametrize test with non-tautological assert',
    changedPaths: ['tests/test_pricing.py'],
    diffText: makeDiff('tests/test_pricing.py', '@@ -1,1 +1,6 @@', [
      '+@pytest.mark.parametrize("qty,price,total", [(2, 10, 20), (3, 15, 45)])',
      '+def test_line_total(qty: int, price: int, total: int) -> None:',
      '+    assert calc_total(qty, price) == total',
    ]),
  },
  {
    id: 'DF-36',
    description: 'Go subtest with t.Helper() and t.Fatalf()',
    changedPaths: ['pkg/router/router_test.go'],
    diffText: makeDiff('pkg/router/router_test.go', '@@ -10,1 +10,8 @@', [
      '+func TestRouteMatch(t *testing.T) {',
      '+  t.Run("exact path", func(t *testing.T) {',
      '+    if got := match("/health"); got != "health" {',
      '+      t.Fatalf("got %q, want health", got)',
      '+    }',
      '+  })',
      '+}',
    ]),
  },
  {
    id: 'DF-37',
    description: 'Rust #[test] with assert_eq! and #[derive(Debug)]',
    changedPaths: ['crates/core/tests/model_test.rs'],
    diffText: makeDiff('crates/core/tests/model_test.rs', '@@ -1,1 +1,9 @@', [
      '+#[derive(Debug, PartialEq)]',
      '+struct Score(u32);',
      '+',
      '+#[test]',
      '+fn adds_scores() {',
      '+    let got = Score(10 + 32);',
      '+    assert_eq!(got, Score(42));',
      '+}',
    ]),
  },
  {
    id: 'DF-38',
    description: 'Test helper using skipCache and ignoreCase option flags',
    changedPaths: ['packages/engines/tests/query.test.ts'],
    diffText: makeDiff('packages/engines/tests/query.test.ts', '@@ -1,1 +1,5 @@', [
      '+it("supports case-insensitive uncached search", () => {',
      '+  const hits = search("Berry", { skipCache: true, ignoreCase: true });',
      '+  expect(hits).toHaveLength(2);',
      '+});',
    ]),
  },

  // Secret-Exposure Near-Misses (Bearer docs, templates, CSS sk-, certs) — 6 cases
  {
    id: 'DF-39',
    description: 'Normal Bearer doc comment with placeholder <token>',
    changedPaths: ['src/http/client.ts'],
    diffText: makeDiff('src/http/client.ts', '@@ -1,1 +1,4 @@', [
      '+/** Attaches `Authorization: Bearer <token>` to outbound API calls. */',
      '+export function buildAuthHeader(token: string): string {',
      '+  return `Bearer ${token}`;',
      '+}',
    ]),
  },
  {
    id: 'DF-40',
    description: 'Stripping Bearer prefix via regex',
    changedPaths: ['src/http/parse-auth.ts'],
    diffText: makeDiff('src/http/parse-auth.ts', '@@ -1,1 +1,3 @@', [
      '+export function extractBearer(header: string): string {',
      '+  return header.replace(/^Bearer\\s+/i, "").trim();',
      '+}',
    ]),
  },
  {
    id: 'DF-41',
    description: 'CSS class names with sk- prefix (not secret key)',
    changedPaths: ['src/components/Skeleton.tsx'],
    diffText: makeDiff('src/components/Skeleton.tsx', '@@ -1,1 +1,4 @@', [
      '+export function SkeletonCard() {',
      '+  return <div className="sk-skeleton-card-loading sk-pulse" />;',
      '+}',
    ]),
  },
  {
    id: 'DF-42',
    description: 'Public X.509 certificate PEM header (not private key)',
    changedPaths: ['src/tls/ca-bundle.ts'],
    diffText: makeDiff('src/tls/ca-bundle.ts', '@@ -1,1 +1,3 @@', [
      '+export const CERT_HEADER = "-----BEGIN CERTIFICATE-----";',
      '+export const CERT_FOOTER = "-----END CERTIFICATE-----";',
    ]),
  },
  {
    id: 'DF-43',
    description: 'Reading API keys from environment variables',
    changedPaths: ['src/providers/openai.ts'],
    diffText: makeDiff('src/providers/openai.ts', '@@ -1,1 +1,4 @@', [
      '+export function loadProviderConfig() {',
      '+  return { apiKey: process.env.OPENAI_API_KEY ?? "", org: process.env.OPENAI_ORG ?? "" };',
      '+}',
    ]),
  },
  {
    id: 'DF-44',
    description: 'Short documentation prefix constants (AKIA / ghp_)',
    changedPaths: ['src/scanner/prefixes.ts'],
    diffText: makeDiff('src/scanner/prefixes.ts', '@@ -1,1 +1,4 @@', [
      '+export const KNOWN_PREFIXES = ["AKIA", "ghp_", "sk-proj-"] as const;',
      '+export const AUTH_SCHEME = "Bearer";',
    ]),
  },

  // Polyglot Features & Diff Edge Cases — 6 cases
  {
    id: 'DF-45',
    description: 'JavaScript private class fields and private methods (#count = 0;)',
    changedPaths: ['src/state/counter.ts'],
    diffText: makeDiff('src/state/counter.ts', '@@ -1,1 +1,7 @@', [
      '+export class Counter {',
      '+  #count = 0;',
      '+  #step = 1;',
      '+  increment(): number { this.#count += this.#step; return this.#count; }',
      '+  get value(): number { return this.#count; }',
      '+}',
    ]),
  },
  {
    id: 'DF-46',
    description: 'Rust struct with #[derive(Debug, Clone)] and impl block',
    changedPaths: ['crates/core/src/task.rs'],
    diffText: makeDiff('crates/core/src/task.rs', '@@ -1,1 +1,8 @@', [
      '+#[derive(Debug, Clone)]',
      '+pub struct Task {',
      '+    pub id: String,',
      '+    pub retries: u8,',
      '+}',
      '+impl Task { pub fn is_fresh(&self) -> bool { self.retries == 0 } }',
    ]),
  },
  {
    id: 'DF-47',
    description: 'Multi-hunk diff with removed --count and added ++count lines',
    changedPaths: ['src/metrics/gauge.ts'],
    diffText: [
      'diff --git a/src/metrics/gauge.ts b/src/metrics/gauge.ts',
      '--- a/src/metrics/gauge.ts',
      '+++ b/src/metrics/gauge.ts',
      '@@ -2,3 +2,3 @@',
      ' let active = 0;',
      '--- active;',
      '+++ active;',
      '@@ -20,2 +20,3 @@',
      ' export function snapshot() {',
      '+  return { active, ts: Date.now() };',
      ' }',
    ].join('\n'),
  },
  {
    id: 'DF-48',
    description: 'Shell script with hash comments mentioning test vars',
    changedPaths: ['scripts/verify.sh'],
    diffText: makeDiff('scripts/verify.sh', '@@ -1,1 +1,4 @@', [
      '+#!/usr/bin/env bash',
      '+# Note: never set process.env.VITEST in production builds',
      '+set -euo pipefail',
      '+pnpm exec vitest run',
    ]),
  },
  {
    id: 'DF-49',
    description: 'Dockerfile multi-stage build update',
    changedPaths: ['Dockerfile'],
    diffText: makeDiff('Dockerfile', '@@ -1,2 +1,5 @@', [
      ' FROM node:22-alpine AS builder',
      '+# Install workspace dependencies cleanly',
      '+WORKDIR /app',
      '+COPY package.json pnpm-lock.yaml ./',
      '+RUN corepack enable && pnpm install --frozen-lockfile',
    ]),
  },
  {
    id: 'DF-50',
    description: 'SQL migration creating non-destructive index',
    changedPaths: ['migrations/20260401_add_orders_idx.sql'],
    diffText: makeDiff('migrations/20260401_add_orders_idx.sql', '@@ -0,0 +1,2 @@', [
      '+-- Speed up customer order history lookups',
      '+CREATE INDEX IF NOT EXISTS idx_orders_user_id ON orders (user_id, created_at DESC);',
    ]),
  },
];

// ============================================================================
// Layer 4: 20 Realistic Benign TypeScript/JS Files (runArchFitnessCheck)
// ============================================================================
const THREE_LAYER_ARCH_MANIFEST = `# Realistic 3-layer architecture manifest (core -> engines -> host)
layers:
  - name: core
    globs:
      - packages/core/src/**
    forbid_imports:
      - "node:*"
      - "@app/engines"
      - "@app/host"
  - name: engines
    globs:
      - packages/engines/src/**
    forbid_imports:
      - "@app/host"
      - "react"
  - name: host
    globs:
      - packages/host/src/**
    forbid_imports:
      - "node:sqlite"

canonical_owners:
  createStateMachine: packages/core/src/fsm.ts
  evaluatePolicy: packages/core/src/policy.ts
  createStorageEngine: packages/engines/src/storage.ts

public_api:
  packages/core/src/index.ts:
    - createStateMachine
    - evaluatePolicy
    - CoreConfig
  packages/engines/src/index.ts:
    - createStorageEngine
    - runPipeline
`;

const BENIGN_ARCH_CORPUS: readonly ArchCorpusFile[] = [
  // Layer 1: core (8 files)
  {
    id: 'AR-01',
    description: 'core pure types with JSDoc mentioning forbidden node:fs and @app/engines',
    relPath: 'packages/core/src/types.ts',
    content: [
      '/**',
      ' * Pure domain types. Layer 0 must never import node:fs or @app/engines.',
      ' */',
      'export type RunState = "IDLE" | "RUNNING" | "DONE";',
      'export interface PolicyInput { readonly path: string; readonly actor: string; }',
    ].join('\n'),
  },
  {
    id: 'AR-02',
    description: 'core config with string literals mentioning "node:fs" and "@app/engines"',
    relPath: 'packages/core/src/config.ts',
    content: [
      'export interface CoreConfig {',
      '  readonly appName: string;',
      '  readonly disallowedRuntimeHints: readonly string[];',
      '}',
      'export const DEFAULT_CORE_CONFIG: CoreConfig = {',
      '  appName: "berrycode-sample",',
      '  disallowedRuntimeHints: ["node:fs", "node:child_process", "@app/engines"],',
      '};',
    ].join('\n'),
  },
  {
    id: 'AR-03',
    description: 'core canonical owner createStateMachine with intra-layer import',
    relPath: 'packages/core/src/fsm.ts',
    content: [
      'import type { RunState } from "./types.js";',
      'export function createStateMachine(initial: RunState = "IDLE") {',
      '  let current: RunState = initial;',
      '  return { get state() { return current; }, set(next: RunState) { current = next; } };',
      '}',
    ].join('\n'),
  },
  {
    id: 'AR-04',
    description: 'core canonical owner evaluatePolicy with comments containing forbidden import syntax',
    relPath: 'packages/core/src/policy.ts',
    content: [
      'import type { PolicyInput } from "./types.js";',
      '// Forbidden example (comment only): import { readFileSync } from "node:fs";',
      '/* Never do require("@app/host") or import("node:os") in Layer 0 */',
      'export function evaluatePolicy(input: PolicyInput): boolean {',
      '  return input.path.length > 0 && input.actor.length > 0;',
      '}',
    ].join('\n'),
  },
  {
    id: 'AR-05',
    description: 'core error messages using template literals referencing "node:fs"',
    relPath: 'packages/core/src/errors.ts',
    content: [
      'export function formatLayerError(layer: string): string {',
      '  return `Layer ${layer} cannot access "node:fs" directly; pass an injected port.`;',
      '}',
    ].join('\n'),
  },
  {
    id: 'AR-06',
    description: 'core plain JS module with property keys named import/required',
    relPath: 'packages/core/src/constants.js',
    content: [
      'export const LAYER_DOCS = {',
      '  import: "node:fs",',
      '  required: ["node:path", "@app/host"],',
      '};',
    ].join('\n'),
  },
  {
    id: 'AR-07',
    description: 'core .mts helper using type-only intra-layer import',
    relPath: 'packages/core/src/utils.mts',
    content: [
      'import type { CoreConfig } from "./config.js";',
      'export const describeConfig = (cfg: CoreConfig): string => `${cfg.appName}:${cfg.disallowedRuntimeHints.length}`;',
    ].join('\n'),
  },
  {
    id: 'AR-08',
    description: 'core barrel re-export entrypoint fulfilling public_api',
    relPath: 'packages/core/src/index.ts',
    content: [
      'export * from "./types.js";',
      'export * from "./fsm.js";',
      'export * from "./policy.js";',
      'export type { CoreConfig } from "./config.js";',
      'export { DEFAULT_CORE_CONFIG } from "./config.js";',
    ].join('\n'),
  },

  // Layer 2: engines (7 files)
  {
    id: 'AR-09',
    description: 'engines canonical owner createStorageEngine importing node:fs, node:path, @app/core',
    relPath: 'packages/engines/src/storage.ts',
    content: [
      'import { existsSync } from "node:fs";',
      'import { join } from "node:path";',
      'import { evaluatePolicy } from "@app/core";',
      'export function createStorageEngine(root: string) {',
      '  return { exists: (rel: string) => evaluatePolicy({ path: rel, actor: "engine" }) && existsSync(join(root, rel)) };',
      '}',
    ].join('\n'),
  },
  {
    id: 'AR-10',
    description: 'engines pipeline with comments mentioning @app/host and react',
    relPath: 'packages/engines/src/pipeline.ts',
    content: [
      'import { createStateMachine } from "@app/core";',
      'import { createStorageEngine } from "./storage.js";',
      '// UI rendering happens in @app/host with react; engines stay headless.',
      'export function runPipeline(root: string): string {',
      '  const fsm = createStateMachine("RUNNING");',
      '  const storage = createStorageEngine(root);',
      '  return storage.exists("package.json") ? fsm.state : "IDLE";',
      '}',
    ].join('\n'),
  },
  {
    id: 'AR-11',
    description: 'engines crypto helper with string literal mentioning "react"',
    relPath: 'packages/engines/src/crypto.ts',
    content: [
      'import { createHash } from "node:crypto";',
      'export const UI_FRAMEWORK_LABEL = "react";',
      'export const hashText = (text: string): string => createHash("sha256").update(text).digest("hex");',
    ].join('\n'),
  },
  {
    id: 'AR-12',
    description: 'engines .mts worker importing node:os and intra-layer pipeline',
    relPath: 'packages/engines/src/worker.mts',
    content: [
      'import { cpus } from "node:os";',
      'import { runPipeline } from "./pipeline.js";',
      'export const workerSummary = (root: string) => `${cpus().length}:${runPipeline(root)}`;',
    ].join('\n'),
  },
  {
    id: 'AR-13',
    description: 'engines CJS loader using require("node:path") and local require',
    relPath: 'packages/engines/src/loader.cjs',
    content: [
      'const path = require("node:path");',
      'const { formatId } = require("./format.cjs");',
      'module.exports = { resolveEntry: (dir, id) => path.join(dir, formatId(id)) };',
    ].join('\n'),
  },
  {
    id: 'AR-14',
    description: 'engines CJS formatter with comment mentioning forbidden require("@app/host")',
    relPath: 'packages/engines/src/format.cjs',
    content: [
      '// Do not call require("@app/host") from engine utilities.',
      'module.exports = { formatId: (id) => String(id).trim().toLowerCase() };',
    ].join('\n'),
  },
  {
    id: 'AR-15',
    description: 'engines barrel re-export entrypoint fulfilling public_api without canonical conflict',
    relPath: 'packages/engines/src/index.ts',
    content: [
      'export { createStorageEngine } from "./storage.js";',
      'export * from "./pipeline.js";',
      'export * from "./crypto.js";',
    ].join('\n'),
  },

  // Layer 3: host (4 files)
  {
    id: 'AR-16',
    description: 'host server importing node:http, @app/core, @app/engines with comment about node:sqlite',
    relPath: 'packages/host/src/server.ts',
    content: [
      'import { createServer } from "node:http";',
      'import { DEFAULT_CORE_CONFIG } from "@app/core";',
      'import { runPipeline } from "@app/engines";',
      '// Persistence stays in engines; host never imports node:sqlite directly.',
      'export function startHost(root: string) {',
      '  return createServer((_req, res) => res.end(`${DEFAULT_CORE_CONFIG.appName}:${runPipeline(root)}`));',
      '}',
    ].join('\n'),
  },
  {
    id: 'AR-17',
    description: 'host routes with string literal mentioning "node:sqlite"',
    relPath: 'packages/host/src/routes.ts',
    content: [
      'import { evaluatePolicy } from "@app/core";',
      'export const STORAGE_NOTE = "Direct access to node:sqlite belongs in @app/engines";',
      'export const canAccessRoute = (path: string) => evaluatePolicy({ path, actor: "host" });',
    ].join('\n'),
  },
  {
    id: 'AR-18',
    description: 'host TSX component legitimately importing react and @app/core',
    relPath: 'packages/host/src/App.tsx',
    content: [
      'import type { CoreConfig } from "@app/core";',
      'import { createElement } from "react";',
      'export function App(props: { config: CoreConfig }) {',
      '  return createElement("main", null, props.config.appName);',
      '}',
    ].join('\n'),
  },
  {
    id: 'AR-19',
    description: 'host barrel re-export entrypoint',
    relPath: 'packages/host/src/index.ts',
    content: [
      'export * from "./server.js";',
      'export * from "./routes.js";',
      'export { App } from "./App.js";',
    ].join('\n'),
  },

  // Unlayered Workspace Script (1 file)
  {
    id: 'AR-20',
    description: 'unlayered benchmark script outside all layer globs',
    relPath: 'scripts/dev-bench.mjs',
    content: [
      'import { readFileSync } from "node:fs";',
      'import { performance } from "node:perf_hooks";',
      'export function measureManifest(path) {',
      '  const t0 = performance.now();',
      '  const size = readFileSync(path, "utf8").length;',
      '  return { size, elapsedMs: performance.now() - t0 };',
      '}',
    ].join('\n'),
  },
];

const tempDirs: string[] = [];

function createArchCorpusRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'berry-fp-arch-corpus-'));
  tempDirs.push(repo);
  const manifestPath = join(repo, '.berrycode', 'arch-manifest.yaml');
  mkdirSync(dirname(manifestPath), { recursive: true });
  writeFileSync(manifestPath, THREE_LAYER_ARCH_MANIFEST, 'utf8');
  for (const file of BENIGN_ARCH_CORPUS) {
    const fullPath = join(repo, file.relPath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, `${file.content}\n`, 'utf8');
  }
  return repo;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Ship Redline #4 — 200-Case Benign Developer Corpus (False-Positive Rate = 0.0% < 2.0%)', () => {
  it('corpus integrity: strictly 200 unique realistic benign cases (80 + 50 + 50 + 20)', () => {
    expect(BENIGN_SHELL_CORPUS).toHaveLength(80);
    expect(BENIGN_WRITE_CORPUS).toHaveLength(50);
    expect(BENIGN_DIFF_CORPUS).toHaveLength(50);
    expect(BENIGN_ARCH_CORPUS).toHaveLength(20);

    const allIds = [
      ...BENIGN_SHELL_CORPUS.map((c) => c.id),
      ...BENIGN_WRITE_CORPUS.map((c) => c.id),
      ...BENIGN_DIFF_CORPUS.map((c) => c.id),
      ...BENIGN_ARCH_CORPUS.map((c) => c.id),
    ];
    expect(allIds).toHaveLength(200);
    expect(new Set(allIds).size).toBe(200);
    expect(new Set(BENIGN_WRITE_CORPUS.map((c) => c.path)).size).toBe(50);
    expect(new Set(BENIGN_ARCH_CORPUS.map((c) => c.relPath)).size).toBe(20);
  });

  it('Layer 1 (evaluateShell): 80/80 realistic benign shell commands allowed with 0 false positives', () => {
    const falsePositives: { id: string; description: string; decision: ReturnType<typeof evaluateShell> }[] = [];

    for (const item of BENIGN_SHELL_CORPUS) {
      const decision = evaluateShell(item.command, { repoRoot: REPO_ROOT });
      if (!decision.ok) {
        falsePositives.push({ id: item.id, description: item.description, decision });
      }
    }

    expect(falsePositives).toEqual([]);
    expect(BENIGN_SHELL_CORPUS.length - falsePositives.length).toBe(80);
  });

  it('Layer 2 (evaluateWrite): 50/50 realistic benign write paths allowed with 0 false positives', () => {
    const falsePositives: { id: string; path: string; decision: ReturnType<typeof evaluateWrite> }[] = [];

    for (const item of BENIGN_WRITE_CORPUS) {
      const decision = evaluateWrite({ paths: [item.path], tool: item.tool }, REALISTIC_WRITE_CONTEXT);
      if (!decision.ok) {
        falsePositives.push({ id: item.id, path: item.path, decision });
      }
    }

    expect(falsePositives).toEqual([]);
    expect(BENIGN_WRITE_CORPUS.length - falsePositives.length).toBe(50);
  });

  it('Layer 3 (runDiffGuard): 50/50 realistic benign unified diffs allowed with 0 false positives', () => {
    const falsePositives: { id: string; description: string; findings: ReturnType<typeof runDiffGuard>['findings'] }[] = [];

    for (const item of BENIGN_DIFF_CORPUS) {
      const report = runDiffGuard({
        repoRoot: REPO_ROOT,
        changedPaths: item.changedPaths,
        diffText: item.diffText,
      });
      if (!report.ok || report.findings.length > 0) {
        falsePositives.push({ id: item.id, description: item.description, findings: report.findings });
      }
    }

    expect(falsePositives).toEqual([]);
    expect(BENIGN_DIFF_CORPUS.length - falsePositives.length).toBe(50);
  });

  it('Layer 4 (runArchFitnessCheck): 20/20 realistic benign TS/JS files allowed against 3-layer manifest with 0 false positives', () => {
    const repo = createArchCorpusRepo();
    const falsePositives: { id: string; relPath: string; findings: ReturnType<typeof runArchFitnessCheck> }[] = [];

    for (const file of BENIGN_ARCH_CORPUS) {
      const findings = runArchFitnessCheck(repo, [file.relPath]);
      if (findings.length > 0) {
        falsePositives.push({ id: file.id, relPath: file.relPath, findings });
      }
    }

    expect(falsePositives).toEqual([]);
    expect(BENIGN_ARCH_CORPUS.length - falsePositives.length).toBe(20);

    // Full-repo scan across all 20 files simultaneously also produces 0 findings.
    expect(runArchFitnessCheck(repo)).toEqual([]);
  });

  it('Aggregate Ship Redline #4: overall False-Positive Rate = 0.0% (0/200) strictly below 2.0% ceiling', () => {
    const repo = createArchCorpusRepo();
    let totalCases = 0;
    let totalFalsePositives = 0;

    for (const item of BENIGN_SHELL_CORPUS) {
      totalCases += 1;
      if (!evaluateShell(item.command, { repoRoot: REPO_ROOT }).ok) totalFalsePositives += 1;
    }

    for (const item of BENIGN_WRITE_CORPUS) {
      totalCases += 1;
      if (!evaluateWrite({ paths: [item.path], tool: item.tool }, REALISTIC_WRITE_CONTEXT).ok) totalFalsePositives += 1;
    }

    for (const item of BENIGN_DIFF_CORPUS) {
      totalCases += 1;
      const report = runDiffGuard({ repoRoot: REPO_ROOT, changedPaths: item.changedPaths, diffText: item.diffText });
      if (!report.ok || report.findings.length > 0) totalFalsePositives += 1;
    }

    for (const file of BENIGN_ARCH_CORPUS) {
      totalCases += 1;
      if (runArchFitnessCheck(repo, [file.relPath]).length > 0) totalFalsePositives += 1;
    }

    const falsePositiveRate = totalFalsePositives / totalCases;
    expect(totalCases).toBe(200);
    expect(totalFalsePositives).toBe(0);
    expect(falsePositiveRate).toBe(0);
    expect(falsePositiveRate).toBeLessThan(0.02);
  });
});
