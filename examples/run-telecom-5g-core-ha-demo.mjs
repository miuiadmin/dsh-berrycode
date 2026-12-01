#!/usr/bin/env node
/**
 * Large-Project Demo #32:
 * 1,800-File 5G Telecom Core HA Monorepo Accessed Through a Symlinked Workspace Root
 * (`/tmp/.../sym-5g -> /tmp/.../real-5g`) + Multi-Module Go `go.work` +
 * Nested `.gitignore` Negation (`*.gen.ts` + `!critical.gen.ts`) +
 * Deep 10-Level Tree + Full `BerrycodeConfig` Matrix.
 *
 * Runs against REAL compiled `packages/dsh-host/lib/index.js`, `packages/dsh-host/lib/client.js`,
 * and `packages/cli/lib/bin.js` with an isolated temp Git repo + external POSIX symlink root +
 * external `$DSH_HOME`, 100% cleaned up in `finally`.
 *
 * Run with: node examples/run-telecom-5g-core-ha-demo.mjs
 */
import assert from 'node:assert/strict';
import { perfBudget, machineBudget } from './perf-budget.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEMO_DIR, '..');
const HOST_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const CLIENT_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/client.js');
const CLI_BUNDLE = resolve(REPO_ROOT, 'packages/cli/lib/bin.js');
const CORE_ENTRY = resolve(REPO_ROOT, 'packages/core/src/index.ts');
const ENGINES_ENTRY = resolve(REPO_ROOT, 'packages/engines/src/index.ts');
const TSC_BIN = resolve(REPO_ROOT, 'node_modules/typescript/bin/tsc');
const CHECK_DOCS_SRC = resolve(REPO_ROOT, 'evals/fixtures/check-docs.mjs');

const DEEP_SUBDIR_REL = 'noc/console-ts/l3/l4/l5/l6/l7/l8/l9/l10';
const CRITICAL_GEN_REL = 'noc/console-ts/generated/critical.gen.ts';
const SCRATCH_GEN_REL = 'noc/console-ts/generated/scratch.gen.ts';
const ROGUE_GEN_REL = 'noc/console-ts/generated/rogue.gen.ts';
const WRITE_BATCH_SIZE = 256;

// Dynamically assembled synthetic secret so Dogfood Diff Guard stays 100% clean
const SYNTH_TELECOM_SECRET = ['sk', 'proj', 'Telecom5gCoreHaKey32901847'].join('-');

const tStart = performance.now();
const hr = () => console.log('─'.repeat(80));
const stage = (num, title) => {
  console.log(`\n[Stage ${num}] ${title}`);
  hr();
};

// Enable bare Node TypeScript resolution for local .js -> .ts specifiers inside packages/
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.endsWith('.js') &&
      context.parentURL?.startsWith('file://') &&
      context.parentURL.includes('/packages/')
    ) {
      const tsCandidate = resolve(dirname(fileURLToPath(context.parentURL)), `${specifier.slice(0, -3)}.ts`);
      if (existsSync(tsCandidate)) {
        return nextResolve(pathToFileURL(tsCandidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

function verifyBuiltBundles() {
  assert.ok(existsSync(HOST_BUNDLE), `Missing compiled host bundle: ${HOST_BUNDLE}`);
  assert.ok(existsSync(CLIENT_BUNDLE), `Missing compiled client bundle: ${CLIENT_BUNDLE}`);
  assert.ok(existsSync(CLI_BUNDLE), `Missing compiled CLI bundle: ${CLI_BUNDLE}`);
  assert.ok(existsSync(TSC_BIN), `Missing workspace TypeScript compiler: ${TSC_BIN}`);
  assert.ok(existsSync(CHECK_DOCS_SRC), `Missing Curia check-docs.mjs: ${CHECK_DOCS_SRC}`);
}

let importSeq = 0;
async function importBuiltHost(tag) {
  return import(`${pathToFileURL(HOST_BUNDLE).href}?demo32=${tag}-${++importSeq}-${Date.now()}`);
}

function loadBuiltClient() {
  let loaded;
  runInNewContext(readFileSync(CLIENT_BUNDLE, 'utf8'), {
    window: {
      __ModuleLoader__: {
        load(entry) {
          loaded = entry;
        },
      },
    },
  });
  assert.equal(loaded?.id, 'dsh-berrycode', 'Expected compiled client.js to register dsh-berrycode');
  return loaded.factory(() => {
    throw new Error('Unexpected external require in compiled client.js');
  });
}

function gitSync(cwd, args, extraEnv = {}) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
    timeout: 30_000,
  }).trim();
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function parseJson(res) {
  assert.ok(res && typeof res.content === 'string', `Expected tool result string, got: ${JSON.stringify(res)}`);
  return JSON.parse(res.content);
}

function listMatchingFiles(dirRoot, testFn) {
  const found = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (testFn(ent.name, true)) found.push(relative(dirRoot, abs).replace(/\\/g, '/'));
        walk(abs);
      } else if (testFn(ent.name, false)) {
        found.push(relative(dirRoot, abs).replace(/\\/g, '/'));
      }
    }
  };
  walk(dirRoot);
  return found.sort();
}

function runCompiledCli(args, cwd, dshHome, extraNodeArgs = []) {
  const proc = spawnSync(process.execPath, ['--no-warnings', ...extraNodeArgs, CLI_BUNDLE, ...args], {
    cwd,
    env: { ...process.env, DSH_HOME: dshHome },
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (proc.error) throw proc.error;
  return { status: proc.status, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' };
}

function queryOracleRow(dbPath, runId, oracleId) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare('SELECT proof_status, v8_diff_coverage, cwd, red_receipt_sha, last_summary FROM oracles WHERE run_id = ? AND oracle_id = ?')
      .get(runId, oracleId);
  } finally {
    db.close();
  }
}

// ============================================================================
// Domain Source Templates (5G Telecom Core HA Monorepo)
// ============================================================================

const GO_WORK_FILE = [
  'go 1.21',
  '',
  'use (',
  '\t./ran/amf-go',
  '\t./ran/smf-go',
  ')',
  '',
].join('\n');

// --- Go Module 1: ran/amf-go ---
const AMF_GO_MOD = 'module example.com/telecom5g/amf\n\ngo 1.21\n';

const AMF_GO_STUB = [
  'package amf',
  '',
  'type PlmnId struct {',
  '\tMCC string',
  '\tMNC string',
  '}',
  '',
  'func AllocateGuti(plmn PlmnId, amfSetId uint16, tmsi uint32) (string, bool) {',
  '\treturn "", false',
  '}',
  '',
  'func CanAcceptRegistration(activeNodes int, standbyNodes int) bool {',
  '\treturn false',
  '}',
  '',
].join('\n');

const AMF_GO_IMPL = [
  'package amf',
  '',
  'import "fmt"',
  '',
  'type PlmnId struct {',
  '\tMCC string',
  '\tMNC string',
  '}',
  '',
  'func AllocateGuti(plmn PlmnId, amfSetId uint16, tmsi uint32) (string, bool) {',
  '\tif len(plmn.MCC) != 3 || (len(plmn.MNC) != 2 && len(plmn.MNC) != 3) || tmsi == 0 {',
  '\t\treturn "", false',
  '\t}',
  '\treturn fmt.Sprintf("5G-GUTI-%s-%s-%04X-%08X", plmn.MCC, plmn.MNC, amfSetId, tmsi), true',
  '}',
  '',
  'func CanAcceptRegistration(activeNodes int, standbyNodes int) bool {',
  '\treturn activeNodes >= 2 && standbyNodes >= 1',
  '}',
  '',
].join('\n');

const AMF_GO_TEST = [
  'package amf',
  '',
  'import "testing"',
  '',
  'func TestAllocateGutiValid(t *testing.T) {',
  '\tguti, ok := AllocateGuti(PlmnId{MCC: "310", MNC: "410"}, 0x001A, 0x00001234)',
  '\tif !ok || guti != "5G-GUTI-310-410-001A-00001234" {',
  '\t\tt.Fatalf("unexpected GUTI: (%q, %v)", guti, ok)',
  '\t}',
  '}',
  '',
  'func TestAllocateGutiRejectsZeroTmsi(t *testing.T) {',
  '\tif guti, ok := AllocateGuti(PlmnId{MCC: "310", MNC: "410"}, 1, 0); ok || guti != "" {',
  '\t\tt.Fatalf("expected rejection for zero TMSI, got (%q, %v)", guti, ok)',
  '\t}',
  '}',
  '',
  'func TestCanAcceptRegistrationHaQuorum(t *testing.T) {',
  '\tif !CanAcceptRegistration(2, 1) {',
  '\t\tt.Fatal("expected HA registration acceptance for 2 active + 1 standby")',
  '\t}',
  '\tif CanAcceptRegistration(1, 1) {',
  '\t\tt.Fatal("expected registration rejection with <2 active AMF nodes")',
  '\t}',
  '}',
  '',
].join('\n');

// --- Go Module 2: ran/smf-go (cross-module imports example.com/telecom5g/amf via go.work!) ---
const SMF_GO_MOD = [
  'module example.com/telecom5g/smf',
  '',
  'go 1.21',
  '',
  'require example.com/telecom5g/amf v0.0.0',
  '',
].join('\n');

const SMF_GO_STUB = [
  'package smf',
  '',
  'import "example.com/telecom5g/amf"',
  '',
  'type PduSession struct {',
  '\tSessionId uint8',
  '\tGuti      string',
  '\tDnn       string',
  '\tQfi       uint8',
  '}',
  '',
  'func EstablishPduSession(plmn amf.PlmnId, tmsi uint32, dnn string, qfi uint8) (PduSession, bool) {',
  '\treturn PduSession{}, false',
  '}',
  '',
  'func DrainStandbySessions(activeCount int, maxCapacity int) int {',
  '\treturn -1',
  '}',
  '',
].join('\n');

const SMF_GO_IMPL = [
  'package smf',
  '',
  'import "example.com/telecom5g/amf"',
  '',
  'type PduSession struct {',
  '\tSessionId uint8',
  '\tGuti      string',
  '\tDnn       string',
  '\tQfi       uint8',
  '}',
  '',
  'func EstablishPduSession(plmn amf.PlmnId, tmsi uint32, dnn string, qfi uint8) (PduSession, bool) {',
  '\tif dnn == "" || qfi == 0 || qfi > 63 {',
  '\t\treturn PduSession{}, false',
  '\t}',
  '\tguti, ok := amf.AllocateGuti(plmn, 0x002B, tmsi)',
  '\tif !ok {',
  '\t\treturn PduSession{}, false',
  '\t}',
  '\treturn PduSession{SessionId: 1, Guti: guti, Dnn: dnn, Qfi: qfi}, true',
  '}',
  '',
  'func DrainStandbySessions(activeCount int, maxCapacity int) int {',
  '\tif activeCount <= 0 || maxCapacity <= 0 {',
  '\t\treturn 0',
  '\t}',
  '\tif activeCount <= maxCapacity {',
  '\t\treturn activeCount',
  '\t}',
  '\treturn maxCapacity',
  '}',
  '',
].join('\n');

const SMF_GO_TEST = [
  'package smf',
  '',
  'import (',
  '\t"testing"',
  '\t"example.com/telecom5g/amf"',
  ')',
  '',
  'func TestEstablishPduSessionUsesGoWorkAmf(t *testing.T) {',
  '\tsess, ok := EstablishPduSession(amf.PlmnId{MCC: "310", MNC: "410"}, 0x0000ABCD, "internet", 9)',
  '\tif !ok || sess.Guti != "5G-GUTI-310-410-002B-0000ABCD" || sess.Qfi != 9 {',
  '\t\tt.Fatalf("unexpected PDU session: (%+v, %v)", sess, ok)',
  '\t}',
  '}',
  '',
  'func TestEstablishPduSessionRejectsInvalidQfi(t *testing.T) {',
  '\tif _, ok := EstablishPduSession(amf.PlmnId{MCC: "310", MNC: "410"}, 1, "ims", 64); ok {',
  '\t\tt.Fatal("expected rejection for QFI > 63")',
  '\t}',
  '}',
  '',
  'func TestDrainStandbySessionsCap(t *testing.T) {',
  '\tif drained := DrainStandbySessions(120, 100); drained != 100 {',
  '\t\tt.Fatalf("expected 100 drained sessions, got %d", drained)',
  '\t}',
  '\tif drained := DrainStandbySessions(40, 100); drained != 40 {',
  '\t\tt.Fatalf("expected 40 drained sessions, got %d", drained)',
  '\t}',
  '}',
  '',
].join('\n');

// --- DPDK C/C++ Packet Headers ---
const DPDK_GTPU_HEADER = [
  '#pragma once',
  '/* 5G UPF GTP-U v1 Tunnel Header (3GPP TS 29.281) */',
  '#include <stdint.h>',
  '',
  'struct gtpu_v1_hdr {',
  '  uint8_t flags;      /* version=1, PT=1 */',
  '  uint8_t msg_type;   /* 0xFF = G-PDU */',
  '  uint16_t length;',
  '  uint32_t teid;',
  '};',
  '',
  'static inline uint32_t gtpu_teid_hash(uint32_t teid) {',
  '  return (teid ^ (teid >> 16)) * 0x45d9f3bu;',
  '}',
  '',
].join('\n');

const DPDK_PFCP_HEADER = [
  '#ifndef TELECOM_5G_PFCP_SESSION_H',
  '#define TELECOM_5G_PFCP_SESSION_H',
  '#include <stdint.h>',
  '',
  'struct pfcp_seid_hdr {',
  '  uint8_t version_flags;',
  '  uint8_t message_type;',
  '  uint16_t message_length;',
  '  uint64_t seid;',
  '};',
  '',
  '#endif',
  '',
].join('\n');

// --- Python ASN.1 NGAP Simulator (`python3 -m unittest`) ---
const PY_NGAP_STUB = [
  'def encode_ngap_pdu_header(procedure_code: int, criticality: int, ue_ngap_id: int) -> bytes:',
  '    return b""',
  '',
  'def decode_ngap_pdu_header(frame: bytes) -> tuple[int, int, int]:',
  '    return (0, 0, 0)',
  '',
].join('\n');

const PY_NGAP_IMPL = [
  'def encode_ngap_pdu_header(procedure_code: int, criticality: int, ue_ngap_id: int) -> bytes:',
  '    if not (0 <= procedure_code <= 255):',
  '        raise ValueError("procedure_code out of range")',
  '    if criticality not in (0, 1, 2):',
  '        raise ValueError("invalid NGAP criticality")',
  '    if not (0 <= ue_ngap_id <= 0xFFFFFFFF):',
  '        raise ValueError("ue_ngap_id out of range")',
  '    return bytes([procedure_code, criticality]) + ue_ngap_id.to_bytes(4, "big")',
  '',
  'def decode_ngap_pdu_header(frame: bytes) -> tuple[int, int, int]:',
  '    if len(frame) != 6:',
  '        raise ValueError("expected 6-byte NGAP header")',
  '    return (frame[0], frame[1], int.from_bytes(frame[2:6], "big"))',
  '',
].join('\n');

const PY_NGAP_TEST = [
  'import unittest',
  'from ngap_codec import decode_ngap_pdu_header, encode_ngap_pdu_header',
  '',
  'class TestNgapCodec(unittest.TestCase):',
  '    def test_roundtrip_initial_ue_message(self):',
  '        raw = encode_ngap_pdu_header(15, 1, 0x00102030)',
  '        self.assertEqual(len(raw), 6)',
  '        self.assertEqual(decode_ngap_pdu_header(raw), (15, 1, 0x00102030))',
  '',
  '    def test_rejects_invalid_criticality(self):',
  '        with self.assertRaises(ValueError):',
  '            encode_ngap_pdu_header(15, 9, 42)',
  '',
  '    def test_rejects_truncated_frame(self):',
  '        with self.assertRaises(ValueError):',
  '            decode_ngap_pdu_header(b"\\x0f\\x01")',
  '',
  'if __name__ == "__main__":',
  '    unittest.main()',
  '',
].join('\n');

// --- TypeScript / Node NOC Console (`node --test` + 100% V8 coverage + `tsconfig.json`) ---
const NOC_TSCONFIG = `${JSON.stringify(
  {
    compilerOptions: {
      target: 'ES2022',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      strict: true,
      noEmit: true,
      skipLibCheck: true,
    },
    include: ['src/**/*.ts', 'generated/critical.gen.ts', 'l3/**/*.ts'],
  },
  null,
  2,
)}\n`;

const NOC_HA_QUORUM_STUB = [
  'export function computeHaFailoverQuorum(healthyNodes, totalNodes) {',
  '  return { hasQuorum: false, required: 0, healthyNodes, totalNodes };',
  '}',
  '',
].join('\n');

const NOC_HA_QUORUM_IMPL = [
  'export function computeHaFailoverQuorum(healthyNodes, totalNodes) {',
  '  const required = Math.floor(totalNodes / 2) + 1;',
  '  return { hasQuorum: totalNodes > 0 && healthyNodes >= required, required, healthyNodes, totalNodes };',
  '}',
  '',
].join('\n');

const NOC_HA_QUORUM_TEST = [
  "import assert from 'node:assert/strict';",
  "import test from 'node:test';",
  "import { computeHaFailoverQuorum } from '../src/ha-quorum.mjs';",
  '',
  "test('3-of-5 5G core HA cluster maintains quorum', () => {",
  '  assert.deepEqual(computeHaFailoverQuorum(3, 5), { hasQuorum: true, required: 3, healthyNodes: 3, totalNodes: 5 });',
  '});',
  '',
  "test('2-of-5 split-brain partition loses quorum', () => {",
  '  assert.deepEqual(computeHaFailoverQuorum(2, 5), { hasQuorum: false, required: 3, healthyNodes: 2, totalNodes: 5 });',
  '});',
  '',
  "test('0-node cluster never reports quorum', () => {",
  '  assert.deepEqual(computeHaFailoverQuorum(0, 0), { hasQuorum: false, required: 1, healthyNodes: 0, totalNodes: 0 });',
  '});',
  '',
].join('\n');

const NOC_URLLC_SLA_STUB = [
  'export function evaluateUrllcSla(latencyMs, packetLossPpm) {',
  '  return { compliant: false, latencyMs, packetLossPpm };',
  '}',
  '',
].join('\n');

const NOC_URLLC_SLA_IMPL = [
  'export function evaluateUrllcSla(latencyMs, packetLossPpm) {',
  '  const compliant = latencyMs > 0 && latencyMs <= 1.0 && packetLossPpm >= 0 && packetLossPpm <= 10;',
  '  return { compliant, latencyMs, packetLossPpm };',
  '}',
  '',
].join('\n');

const NOC_URLLC_SLA_TEST = [
  "import assert from 'node:assert/strict';",
  "import test from 'node:test';",
  "import { evaluateUrllcSla } from '../src/slice-sla.mjs';",
  '',
  "test('URLLC slice meeting <=1ms and <=10ppm passes SLA', () => {",
  '  assert.deepEqual(evaluateUrllcSla(0.8, 5), { compliant: true, latencyMs: 0.8, packetLossPpm: 5 });',
  '});',
  '',
  "test('URLLC slice breaching latency or packet loss fails SLA', () => {",
  '  assert.deepEqual(evaluateUrllcSla(1.5, 5), { compliant: false, latencyMs: 1.5, packetLossPpm: 5 });',
  '  assert.deepEqual(evaluateUrllcSla(0.7, 25), { compliant: false, latencyMs: 0.7, packetLossPpm: 25 });',
  '});',
  '',
].join('\n');

const CRITICAL_GEN_INIT = [
  '// Negated tracked generated schema (!critical.gen.ts inside *.gen.ts .gitignore)',
  'export const CRITICAL_5G_SLICE_SST = 2;',
  'export const CRITICAL_REVISION = 1;',
  'export function formatSliceTag(sd: string): string {',
  '  return `SST-${CRITICAL_5G_SLICE_SST}:${sd}`;',
  '}',
  '',
].join('\n');

const ARCH_MANIFEST_YAML = [
  '# 5G Telecom Core HA Monorepo Architecture Manifest',
  'layers:',
  '  - name: noc-console',
  '    globs:',
  '      - "noc/console-ts/src/**"',
  '    forbid_imports:',
  '      - "dpdk/c-headers/prod/"',
  'canonical_owners:',
  '  computeHaFailoverQuorum: noc/console-ts/src/ha-quorum.mjs',
  'public_api:',
  '  noc/console-ts/src/ha-quorum.mjs: [computeHaFailoverQuorum]',
  '',
].join('\n');

// ============================================================================
// Sandbox Builder: 1,800+ Real Tracked Files + 10-Level Tree + Symlink Root
// ============================================================================

async function writeFilesInBatches(baseDir, entries) {
  for (let i = 0; i < entries.length; i += WRITE_BATCH_SIZE) {
    const chunk = entries.slice(i, i + WRITE_BATCH_SIZE);
    await Promise.all(chunk.map(([rel, content]) => writeFile(join(baseDir, rel), content, 'utf8')));
  }
}

async function createTelecom5gSandbox() {
  const t0 = performance.now();
  const baseTmp = mkdtempSync(join(tmpdir(), 'dsh-berrycode-telecom-5g-demo-'));
  const realBase = realpathSync(baseTmp);
  const realRepoRoot = join(realBase, 'real-5g');
  const symRepoRoot = join(realBase, 'sym-5g');
  const dshHome = join(realBase, 'dsh-home');

  try {
    mkdirSync(realRepoRoot, { recursive: true });
    mkdirSync(dshHome, { recursive: true });

    // Pre-create directory skeleton
    const dirs = [
      'docs',
      '.berrycode/specs',
      'ran/amf-go',
      'ran/smf-go',
      'dpdk/c-headers/include',
      'dpdk/c-headers/rings',
      'asn1/sim-py/tests',
      'asn1/sim-py/ies',
      'noc/console-ts/src/auth',
      'noc/console-ts/tests',
      'noc/console-ts/generated',
      DEEP_SUBDIR_REL,
    ];
    for (let s = 1; s <= 14; s += 1) {
      dirs.push(`noc/console-ts/cells/sector-${String(s).padStart(2, '0')}`);
    }
    for (const d of dirs) mkdirSync(join(realRepoRoot, d), { recursive: true });

    const files = [
      ['.gitignore', ['node_modules/', 'dist/', '__pycache__/', '*.pyc', '.env.local', ''].join('\n')],
      ['go.work', GO_WORK_FILE],
      [
        'package.json',
        `${JSON.stringify({ name: 'telecom-5g-core-ha-monorepo', private: true, type: 'module' }, null, 2)}\n`,
      ],
      [
        'README.md',
        '# 5G Telecom Core HA Monorepo (1,800+ Files / 10-Level Tree / Symlinked Root)\n\nMulti-module Go `go.work` (`ran/amf-go` + `ran/smf-go`), DPDK C/C++ packet headers, Python ASN.1 NGAP `unittest`, TypeScript NOC console with nested `.gitignore` negation (`*.gen.ts` + `!critical.gen.ts`), and 10-level directory depth.\n',
      ],
      [
        'docs/TELECOM_5G_HA.md',
        [
          '# 5G Telecom Core HA Architecture Standard',
          '',
          'Type: standard',
          'Status: current',
          'Updated: 2026-11-30',
          'Version: 1.0.0',
          '',
          'High-availability 5G core control plane spanning AMF/SMF Go workspaces (`go.work`), DPDK UPF headers, Python NGAP ASN.1 simulator, and TypeScript NOC console.',
          '',
        ].join('\n'),
      ],
      ['.berrycode/arch-manifest.yaml', ARCH_MANIFEST_YAML],
      [
        '.berrycode/specs/5g-core-ha-contract.md',
        '# 5G Core HA Contract\n\n- AMF/SMF cross-module linkage via root `go.work`.\n- Negated tracked generated schema `noc/console-ts/generated/critical.gen.ts` under `*.gen.ts` ignore rule.\n',
      ],

      // Go multi-module workspace
      ['ran/amf-go/go.mod', AMF_GO_MOD],
      ['ran/amf-go/amf.go', AMF_GO_STUB],
      ['ran/amf-go/amf_test.go', AMF_GO_TEST],
      ['ran/smf-go/go.mod', SMF_GO_MOD],
      ['ran/smf-go/smf.go', SMF_GO_STUB],
      ['ran/smf-go/smf_test.go', SMF_GO_TEST],

      // DPDK C/C++ headers
      ['dpdk/c-headers/include/gtpu_packet.hpp', DPDK_GTPU_HEADER],
      ['dpdk/c-headers/include/pfcp_session.h', DPDK_PFCP_HEADER],

      // Python ASN.1 NGAP simulator
      ['asn1/sim-py/pyproject.toml', '[project]\nname = "telecom-asn1-sim"\nversion = "0.1.0"\n'],
      ['asn1/sim-py/ngap_codec.py', PY_NGAP_STUB],
      ['asn1/sim-py/tests/test_ngap_codec.py', PY_NGAP_TEST],

      // TypeScript NOC console
      [
        'noc/console-ts/package.json',
        `${JSON.stringify({ name: '@telecom5g/noc-console', version: '1.0.0', type: 'module' }, null, 2)}\n`,
      ],
      ['noc/console-ts/tsconfig.json', NOC_TSCONFIG],
      ['noc/console-ts/src/ha-quorum.mjs', NOC_HA_QUORUM_STUB],
      ['noc/console-ts/tests/ha-quorum.test.mjs', NOC_HA_QUORUM_TEST],
      ['noc/console-ts/src/slice-sla.mjs', NOC_URLLC_SLA_STUB],
      ['noc/console-ts/tests/slice-sla.test.mjs', NOC_URLLC_SLA_TEST],
      [
        'noc/console-ts/src/auth/roaming-auth.ts',
        'export function verifyRoamingPlmnToken(mcc: string, mnc: string): boolean { return mcc.length === 3 && mnc.length >= 2; }\n',
      ],

      // Nested .gitignore negation (`*.gen.ts` + `!critical.gen.ts`)
      ['noc/console-ts/generated/.gitignore', '*.gen.ts\n!critical.gen.ts\n'],
      [CRITICAL_GEN_REL, CRITICAL_GEN_INIT],

      // Deep 10-level tree files
      [
        `${DEEP_SUBDIR_REL}/deep-node.ts`,
        'export const TELECOM_TREE_DEPTH = 10;\nexport function deepAlarmRoute(cellId: number): string { return `L10-CELL-${cellId}`; }\n',
      ],
      [
        `${DEEP_SUBDIR_REL}/alarm-router.ts`,
        "import { deepAlarmRoute } from './deep-node.js';\nexport function routeCriticalAlarm(cellId: number): string { return `CRIT:${deepAlarmRoute(cellId)}`; }\n",
      ],
    ];

    // Scale to 1,800+ real tracked files:
    // 200 DPDK C ring headers + 200 Python ASN.1 IE files + 14 x 100 = 1,400 NOC cell sector TS files = 1,800 + core files!
    for (let i = 1; i <= 200; i += 1) {
      const id = String(i).padStart(3, '0');
      files.push([
        `dpdk/c-headers/rings/ring-${id}.h`,
        `#pragma once\n#define DPDK_RING_${id}_DEPTH ${1024 + i}\n`,
      ]);
      files.push([
        `asn1/sim-py/ies/ie_${id}.py`,
        `IE_${id}_CODE = ${3000 + i}\ndef ie_${id}_tag() -> str:\n    return "NGAP-IE-${id}"\n`,
      ]);
    }
    for (let s = 1; s <= 14; s += 1) {
      const sStr = String(s).padStart(2, '0');
      for (let c = 1; c <= 100; c += 1) {
        const cStr = String(c).padStart(3, '0');
        files.push([
          `noc/console-ts/cells/sector-${sStr}/cell-${cStr}.ts`,
          `export const CELL_S${sStr}_C${cStr}_PCI = ${(s * 100 + c) % 504};\nexport function cellS${sStr}C${cStr}Load(prb: number): number { return prb + ${c}; }\n`,
        ]);
      }
    }

    await writeFilesInBatches(realRepoRoot, files);

    // Create POSIX symlink sym-5g -> real-5g BEFORE git operations so everything can run through symRepoRoot!
    symlinkSync(realRepoRoot, symRepoRoot, 'dir');

    // Initialize Git via symRepoRoot
    gitSync(symRepoRoot, ['init', '-b', 'main']);
    gitSync(symRepoRoot, ['config', 'user.name', '5G Core HA Release']);
    gitSync(symRepoRoot, ['config', 'user.email', 'release@telecom-5g.local']);
    gitSync(symRepoRoot, ['-c', 'core.looseCompression=0', '-c', 'core.preloadIndex=true', 'add', '.']);
    gitSync(symRepoRoot, [
      '-c',
      'core.looseCompression=0',
      'commit',
      '-q',
      '-m',
      'feat(5g-core): seed 1,800-file 10-level HA monorepo with go.work & .gitignore negation',
    ]);

    // Create gitignored scratch.gen.ts AFTER commit to verify nested `.gitignore` ignores *.gen.ts while tracking !critical.gen.ts
    writeFileSync(join(symRepoRoot, SCRATCH_GEN_REL), 'export const SCRATCH_IGNORED = true;\n', 'utf8');

    // Wire gitignored node_modules/.bin/tsc symlink to workspace TypeScript compiler
    const binDir = join(symRepoRoot, 'node_modules', '.bin');
    mkdirSync(binDir, { recursive: true });
    symlinkSync(TSC_BIN, join(binDir, 'tsc'));

    const seedMs = Math.round(performance.now() - t0);
    return { baseTmp, realBase, realRepoRoot, symRepoRoot, dshHome, seedMs };
  } catch (err) {
    rmSync(baseTmp, { recursive: true, force: true });
    throw err;
  }
}

// ============================================================================
// Cordis-Faithful Host + Browser Dock Harness (Compiled dsh-host + client.js)
// ============================================================================

function createCordisHostHarness({ llmModels = ['claude-opus-4-6', 'gpt-5.3-codex', 'gemini-2.5-pro'] } = {}) {
  const agentsMap = new Map();
  const eventListeners = new Map();
  const registeredTools = new Map();
  const registeredCommands = new Map();
  const registeredProjections = new Map();
  const promptContextEntries = [];
  const subagentActivations = [];
  const toolGuards = [];
  const providedServices = new Map();
  const registryCallbacks = new Set();
  let mountedBrowserDock = null;
  let activeScope = null;
  let tokenSeq = 0;
  let currentModels = [...llmModels];

  let workflowHandler = async () => {
    throw new Error('Unexpected workflowEngine.start() call');
  };

  const emit = (event, ...args) => {
    for (const listener of [...(eventListeners.get(event) ?? [])]) {
      listener(...args);
    }
  };

  const createScopedCtx = () => {
    const scopeDisposers = [];
    const scopeEffects = [];
    const track = (d) => {
      if (typeof d !== 'function') return () => {};
      let done = false;
      const once = () => {
        if (done) return;
        done = true;
        d();
      };
      scopeDisposers.push(once);
      return once;
    };

    const services = {
      agents: {
        get: (id) => agentsMap.get(id),
        list: () => [...agentsMap.values()],
        bySession: (sid) => [...agentsMap.values()].find((a) => a.sessionId === sid),
      },
      tools: {
        register: (def, options) => {
          const entry = { def, ...(options ? { options } : {}) };
          registeredTools.set(def.name, entry);
          return track(() => {
            if (registeredTools.get(def.name) === entry) registeredTools.delete(def.name);
          });
        },
        guard: (fn) => {
          toolGuards.push(fn);
          return track(() => {
            const idx = toolGuards.indexOf(fn);
            if (idx >= 0) toolGuards.splice(idx, 1);
          });
        },
        get: (toolName) => registeredTools.get(toolName)?.def,
      },
      commands: {
        register: (def) => {
          registeredCommands.set(def.name, def);
          return track(() => {
            if (registeredCommands.get(def.name) === def) registeredCommands.delete(def.name);
          });
        },
      },
      systemPrompt: {
        context: (entry) => {
          promptContextEntries.push(entry);
          return track(() => {
            const idx = promptContextEntries.indexOf(entry);
            if (idx >= 0) promptContextEntries.splice(idx, 1);
          });
        },
      },
      sessionProjections: {
        register: (spec) => {
          registeredProjections.set(spec.id, spec);
          return track(() => {
            if (registeredProjections.get(spec.id) === spec) registeredProjections.delete(spec.id);
          });
        },
        appendPluginRecord: () => {},
      },
      goals: {
        create: async (opts) => ({
          id: `goal-${Date.now()}`,
          revision: 1,
          objective: opts.objective,
          status: 'active',
        }),
        get: () => undefined,
        update: () => undefined,
      },
      llm: {
        listModels: async () => [...currentModels],
      },
      subagents: {
        startActivation: async (opts) => {
          const id = `sub-act-${subagentActivations.length + 1}`;
          const rec = { id, ...opts };
          subagentActivations.push(rec);
          return { childId: id, sessionId: `sess-${id}` };
        },
        cancel: async () => {},
        list: () => [],
      },
      workflowEngine: {
        start: (opts) => workflowHandler(opts),
      },
    };

    const ctx = {
      ...services,
      registry: { has: (cb) => registryCallbacks.has(cb) },
      get: (svcName) => services[svcName] ?? providedServices.get(svcName),
      provide: (svcName, value) => {
        providedServices.set(svcName, value);
        services[svcName] = value;
      },
      inject: (deps, callback) => {
        if (deps.every((d) => d in services)) void callback(ctx);
        return () => {};
      },
      on: (event, listener, opts) => {
        const list = eventListeners.get(event) ?? [];
        if (opts?.prepend) list.unshift(listener);
        else list.push(listener);
        eventListeners.set(event, list);
        return track(() => {
          const cur = eventListeners.get(event);
          if (!cur) return;
          const idx = cur.indexOf(listener);
          if (idx >= 0) cur.splice(idx, 1);
        });
      },
      effect: (fn) => {
        const cleanup = fn();
        if (typeof cleanup === 'function') scopeEffects.push(cleanup);
        return () => {
          if (typeof cleanup === 'function') {
            const idx = scopeEffects.indexOf(cleanup);
            if (idx >= 0) scopeEffects.splice(idx, 1);
            cleanup();
          }
        };
      },
      plugin: () => undefined,
    };

    return {
      ctx,
      disposeScope: () => {
        while (scopeEffects.length > 0) scopeEffects.pop()?.();
        while (scopeDisposers.length > 0) scopeDisposers.pop()?.();
      },
    };
  };

  const dispatchToolPipeline = async (exec, leaf) => {
    for (const guard of [...toolGuards]) {
      const decision = guard(exec);
      if (decision) {
        return {
          isError: true,
          content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }),
        };
      }
    }

    const preListeners = [...(eventListeners.get('tools/pre-execute') ?? [])];
    let preIdx = 0;
    const runPre = async () => {
      const listener = preListeners[preIdx++];
      if (!listener) return undefined;
      return listener(exec, runPre);
    };
    const preDecision = await runPre();
    if (preDecision?.kind === 'deny') {
      return {
        isError: true,
        content: JSON.stringify({ ok: false, blocked: true, reason: preDecision.reason, info: preDecision.info }),
      };
    }

    const middlewares = [...(eventListeners.get('tools/execute') ?? [])];
    let mwIdx = 0;
    const runNext = async () => {
      const mw = middlewares[mwIdx++];
      if (mw) return mw(exec, runNext);
      return leaf();
    };
    const result = await runNext();

    for (const listener of [...(eventListeners.get('tools/post-execute') ?? [])]) {
      await listener(exec, result);
    }
    return result;
  };

  const mountBuiltHost = async (mod, config = {}) => {
    const { ctx, disposeScope } = createScopedCtx();
    registryCallbacks.add(mod.apply);
    const service = mod.apply(ctx, config);
    await Promise.resolve();
    activeScope = {
      mod,
      ctx,
      service,
      dispose: () => {
        registryCallbacks.delete(mod.apply);
        disposeScope();
      },
    };
    return service;
  };

  const mountBuiltClient = (clientMod) => {
    const connection = {
      getSessionProjection: (sessionId, key) => {
        if (!sessionId) return null;
        return registeredProjections.get(key)?.project(sessionId) ?? null;
      },
      sendCommand: () => {},
    };
    const conversation = {
      registerInputDock: (reg) => {
        mountedBrowserDock = reg;
        return () => {
          if (mountedBrowserDock === reg) mountedBrowserDock = null;
        };
      },
      submitCommand: () => {},
    };
    const clientServices = {
      connection,
      '@deepseek-ai/dsh-client-connection': connection,
      conversation,
      '@deepseek-ai/dsh-client-ui-conversation': conversation,
    };
    clientMod.apply({
      connection,
      conversation,
      get: (svcName) => clientServices[svcName],
    });
  };

  const disposeAsRemoval = () => {
    if (activeScope) {
      const scope = activeScope;
      emit('internal/plugin', {
        uid: null,
        callback: scope.mod.apply,
        runtime: { callback: scope.mod.apply },
        reason: 'removal',
      });
      scope.dispose();
      activeScope = null;
    }
    mountedBrowserDock = null;
  };

  return {
    registerAgent: (agent) => agentsMap.set(agent.id, agent),
    setLlmModels: (models) => {
      currentModels = [...models];
    },
    setWorkflowHandler: (fn) => {
      workflowHandler = fn;
    },
    emit,
    mountBuiltHost,
    mountBuiltClient,
    disposeAsRemoval,
    getActiveCtx: () => activeScope?.ctx,
    getActiveService: () => activeScope?.service,
    getSubagentActivations: () => subagentActivations,
    getProjection: (sessionId) => registeredProjections.get('dsh-berrycode')?.project(sessionId) ?? null,
    renderCapsule: (agent) => promptContextEntries.map((e) => e.text(agent)).join(''),
    isToolVisible: async (toolName, agent) => {
      const entry = registeredTools.get(toolName);
      if (!entry) return false;
      const whenFn = entry.options?.when ?? entry.def.when;
      return whenFn ? Boolean(await whenFn(agent)) : true;
    },
    renderBrowserDock: (sessionId) => {
      if (!mountedBrowserDock) return null;
      return mountedBrowserDock.render({ sessionId });
    },
    runCommand: async (cmdName, args, agent) => {
      const def = registeredCommands.get(cmdName);
      assert.ok(def, `Command /${cmdName} not registered`);
      return def.execute(
        {
          sessionId: agent.sessionId,
          agent,
          workspaceRoot: agent.workspaceRoot,
          args,
        },
        args,
      );
    },
    callBerryTool: async (toolName, args, agent) => {
      const entry = registeredTools.get(toolName);
      assert.ok(entry, `Tool ${toolName} not registered`);
      const exec = {
        token: `tok-${++tokenSeq}`,
        callId: `call-${tokenSeq}`,
        name: toolName,
        arguments: args,
        agent,
        sessionId: agent.sessionId,
        cwd: agent.cwd,
      };
      return entry.def.execute(args, exec);
    },
    invokeTool: async (toolName, args, agent, leaf) => {
      const exec = {
        token: `tok-${++tokenSeq}`,
        callId: `call-${tokenSeq}`,
        name: toolName,
        arguments: args,
        agent,
        sessionId: agent.sessionId,
        cwd: agent.cwd,
      };
      return dispatchToolPipeline(exec, leaf);
    },
  };
}

// ============================================================================
// Main Live Execution: Large-Project Demo #32
// ============================================================================

let sandbox;
let host;
let lastHostMod;
const exposedBugs = [];
const savedGoEnv = {
  GOPROXY: process.env.GOPROXY,
  GOSUMDB: process.env.GOSUMDB,
  GOTOOLCHAIN: process.env.GOTOOLCHAIN,
  GOTELEMETRY: process.env.GOTELEMETRY,
};

try {
  // Force strictly offline local Go workspace resolution via go.work (zero proxy/toolchain network stalls)
  process.env.GOPROXY = 'off';
  process.env.GOSUMDB = 'off';
  process.env.GOTOOLCHAIN = 'local';
  process.env.GOTELEMETRY = 'off';

  verifyBuiltBundles();
  const coreMod = await import(pathToFileURL(CORE_ENTRY).href);
  const enginesMod = await import(pathToFileURL(ENGINES_ENTRY).href);
  const hostMod = await importBuiltHost('telecom5g');
  lastHostMod = hostMod;
  const clientMod = loadBuiltClient();

  const { capsuleBytes, CAPSULE_BYTE_LIMIT, CAPSULE_VERBOSE_BYTE_LIMIT, verifyEventHashChain } = coreMod;
  const {
    computeTestClosureHashes,
    GitWorkspaceEngine,
    listDirtyPaths,
    resolveExternalDbPath,
    runDiffGuard,
    runNativeAnalyzers,
    verifyGitControlPlane,
  } = enginesMod;

  console.log(
    'Large-Project Demo #32: 1,800-File 5G Telecom Core HA Monorepo Accessed Through a Symlinked Workspace Root + Multi-Module Go go.work + Nested .gitignore Negation + Deep 10-Level Tree + Full BerrycodeConfig Matrix',
  );
  hr();

  sandbox = await createTelecom5gSandbox();
  const { realRepoRoot, symRepoRoot, dshHome, seedMs } = sandbox;

  // Verify POSIX symlink geometry strictly
  assert.equal(lstatSync(symRepoRoot).isSymbolicLink(), true, 'symRepoRoot must be a POSIX symlink');
  assert.notEqual(symRepoRoot, realRepoRoot, 'symRepoRoot must differ from realRepoRoot');
  assert.equal(realpathSync(symRepoRoot), realRepoRoot, 'realpathSync(symRepoRoot) must equal realRepoRoot');

  const trackedFiles = gitSync(symRepoRoot, ['ls-files']).split(/\r?\n/).filter(Boolean);
  assert.ok(trackedFiles.length >= 1800, `Expected >= 1,800 tracked files, got ${trackedFiles.length}`);
  const maxDepth = Math.max(...trackedFiles.map((p) => p.split('/').length - 1));
  assert.ok(maxDepth >= 10, `Expected tree depth >= 10, got ${maxDepth}`);
  assert.ok(trackedFiles.includes(CRITICAL_GEN_REL), 'Negated !critical.gen.ts must be tracked in Git');
  assert.equal(trackedFiles.includes(SCRATCH_GEN_REL), false, 'scratch.gen.ts must NOT be tracked');

  // Verify nested .gitignore negation directly via git check-ignore
  const checkScratch = spawnSync('git', ['check-ignore', '-q', SCRATCH_GEN_REL], { cwd: symRepoRoot });
  const checkCritical = spawnSync('git', ['check-ignore', '-q', CRITICAL_GEN_REL], { cwd: symRepoRoot });
  assert.equal(checkScratch.status, 0, 'scratch.gen.ts must match nested *.gen.ts ignore rule');
  assert.equal(checkCritical.status, 1, '!critical.gen.ts must NOT be ignored');

  console.log(`Symlink root   : ${symRepoRoot} -> ${realRepoRoot}`);
  console.log(`External DSH   : ${dshHome}`);
  console.log(`Base temp dir  : ${sandbox.baseTmp}`);
  console.log(
    `Scale verified : ${trackedFiles.length} tracked files (>= 1,800) | maxDepth=${maxDepth} (>= 10) | go.work=[ran/amf-go, ran/smf-go] | .gitignore negation=VERIFIED | seed=${(seedMs).toFixed(1)}ms`,
  );

  // ==========================================================================
  // Stage 1 — Symlinked Workspace Root + 1,800-File 10-Level O(dirty) & Negated .gitignore Verification
  // ==========================================================================
  stage(1, 'Symlinked Workspace Root (symRepoRoot -> realRepoRoot) + 1,800-File 10-Level O(dirty) & Negated .gitignore Verification');

  host = createCordisHostHarness();
  const service = await host.mountBuiltHost(hostMod, {
    dshHome,
    verboseCapsule: true,
    periodicAssessInterval: 2,
    economyMechanical: true,
    runAnalyzers: true,
  });
  host.mountBuiltClient(clientMod);

  const rootAgent = {
    id: 'agent-5g-root',
    sessionId: 'sess-5g-ha-main',
    parentId: null,
    workspaceRoot: symRepoRoot,
    cwd: symRepoRoot,
  };
  const t0Agent = {
    id: 'agent-5g-t0',
    sessionId: 'sess-5g-t0',
    parentId: null,
    workspaceRoot: symRepoRoot,
    cwd: symRepoRoot,
  };
  const subAgent = {
    id: 'agent-5g-sub',
    sessionId: 'sess-5g-ha-main',
    parentId: 'agent-5g-root',
    workspaceRoot: symRepoRoot,
    cwd: symRepoRoot,
  };
  host.registerAgent(rootAgent);
  host.registerAgent(t0Agent);

  // Boot T3 UltraCode run with cwd = symRepoRoot
  const startText = await host.runCommand(
    'berry',
    'ultracode "Deliver 5G Telecom Core HA across AMF/SMF go.work, ASN.1 Python, and NOC TS"',
    rootAgent,
  );
  assert.ok(typeof startText === 'string' && startText.includes('Started T3 run '), `Unexpected start output: ${startText}`);
  const runId = /Started T3 run (run-[a-z0-9-]+)/i.exec(startText)?.[1];
  assert.ok(runId, `Failed to extract runId from: ${startText}`);

  const retainedState = globalThis[hostMod.HMR_RETAINER_SYMBOL].get(hostMod.name).state;
  const store = retainedState.stores.get(symRepoRoot);
  assert.ok(store, 'Expected SqliteStateStore keyed by symRepoRoot');

  // 1a. Verify identical external state.db resolution via realpathSync (symRepoRoot vs realRepoRoot)
  const dbViaSym = resolveExternalDbPath(join(symRepoRoot, '.git'), dshHome);
  const dbViaReal = resolveExternalDbPath(join(realRepoRoot, '.git'), dshHome);
  assert.equal(dbViaSym.repoHash, dbViaReal.repoHash, 'repoHash must match across symlink & realpath');
  assert.equal(dbViaSym.dbPath, dbViaReal.dbPath, 'dbPath must match across symlink & realpath');
  assert.equal(store.dbPath, dbViaReal.dbPath, 'Live store.dbPath must equal realpathSync external state.db');
  assert.ok(existsSync(dbViaSym.dbPath), 'External state.db must exist');
  assert.equal(dbViaSym.dbPath.startsWith(realRepoRoot), false, 'state.db must stay external to repo');
  assert.equal(dbViaSym.dbPath.startsWith(symRepoRoot), false, 'state.db must stay external to symlink repo');

  // Verify compiled CLI `status` from BOTH symRepoRoot AND realRepoRoot sees the active T3 run!
  const cliStatusSym = runCompiledCli(['status'], symRepoRoot, dshHome);
  const cliStatusReal = runCompiledCli(['status'], realRepoRoot, dshHome);
  assert.equal(cliStatusSym.status, 0, `CLI status (sym) failed: ${cliStatusSym.stderr}`);
  assert.equal(cliStatusReal.status, 0, `CLI status (real) failed: ${cliStatusReal.stderr}`);
  assert.ok(cliStatusSym.stdout.includes(`run=${runId}`) && cliStatusSym.stdout.includes('state=SCOPING'));
  assert.ok(cliStatusReal.stdout.includes(`run=${runId}`) && cliStatusReal.stdout.includes('state=SCOPING'));

  // LIVE SYMLINK BUG PROBE #1: Check SqliteStateStore.getActiveRun(realRepoRoot) when run was created under symRepoRoot!
  const activeViaSym = store.getActiveRun(symRepoRoot);
  const activeViaReal = store.getActiveRun(realRepoRoot);
  assert.equal(activeViaSym?.runId, runId, 'store.getActiveRun(symRepoRoot) must find active run');
  if (activeViaReal === null) {
    exposedBugs.push(
      `SYMLINK_WORKSPACE_ROOT_DB_ALIAS_BYPASS: SqliteStateStore.getActiveRun(realRepoRoot) returned null while active run ${runId} was stored under symRepoRoot (${symRepoRoot} -> ${realRepoRoot}). Both resolve to identical external state.db (${dbViaSym.repoHash}) via realpathSync(gitCommonDir), but packages/engines/src/sqlite-store.ts queries WHERE workspace_root=? without realpathSync canonicalization—so a second host session opened at realRepoRoot misses the active run and can bypass the single-writer RUN_LOCKED_BY_OTHER_SESSION lock and ledger note scope.`,
    );
  }

  // 1b. Verify verifyGitControlPlane & listDirtyPaths through symRepoRoot
  const cpSym = await verifyGitControlPlane(symRepoRoot);
  const cpReal = await verifyGitControlPlane(realRepoRoot);
  assert.equal(cpSym.ok, true, `verifyGitControlPlane(symRepoRoot) failed: ${cpSym.detail}`);
  assert.equal(cpReal.ok, true, `verifyGitControlPlane(realRepoRoot) failed: ${cpReal.detail}`);
  assert.equal(cpSym.digest, cpReal.digest, 'Git control-plane digest must match across symlink & realpath');

  const initialDirty = await listDirtyPaths(symRepoRoot);
  assert.ok(
    initialDirty.some((d) => d.path === SCRATCH_GEN_REL && d.status === '!'),
    `Expected ignored ${SCRATCH_GEN_REL} to appear with status='!' in listDirtyPaths`,
  );

  // 1c. Benchmark O(dirty) across 5 cycles on 1,800+ files / 10-level tree via symRepoRoot + legal & unauthorized edits to !critical.gen.ts
  const gitEngine = new GitWorkspaceEngine({ dshHome });
  const criticalAbsSym = join(symRepoRoot, CRITICAL_GEN_REL);
  const criticalOriginal = readFileSync(criticalAbsSym, 'utf8');
  const dirtyDurations = [];

  for (let cycle = 1; cycle <= 5; cycle += 1) {
    const t0 = performance.now();
    const snap = await gitEngine.capturePreDispatchSnapshot(symRepoRoot, [
      'ran/amf-go/amf_test.go',
      'noc/console-ts/tests/ha-quorum.test.mjs',
    ]);
    writeFileSync(
      criticalAbsSym,
      criticalOriginal.replace('CRITICAL_REVISION = 1;', `CRITICAL_REVISION = ${10 + cycle};`),
      'utf8',
    );
    const rec = await gitEngine.reconcilePostDispatch({
      repoRoot: symRepoRoot,
      snapshot: snap,
      forbiddenGlobs: ['dpdk/c-headers/prod/**'],
      allowedWriteGlobs: [CRITICAL_GEN_REL],
      lockedPaths: ['ran/amf-go/amf_test.go', 'noc/console-ts/tests/ha-quorum.test.mjs'],
    });
    const dt = performance.now() - t0;
    assert.equal(rec.ok, true, `Legal edit cycle ${cycle} to !critical.gen.ts failed: ${rec.detail}`);
    assert.ok(rec.changedPaths.includes(CRITICAL_GEN_REL), 'Expected !critical.gen.ts in changedPaths');
    dirtyDurations.push(dt);
  }
  const medianDirtyMs = median(dirtyDurations);
  assert.ok(medianDirtyMs < perfBudget(1200), `O(dirty) median ${medianDirtyMs.toFixed(1)}ms exceeded 1,200ms threshold`);
  assert.ok(readFileSync(criticalAbsSym, 'utf8').includes('CRITICAL_REVISION = 15;'), 'Legal edit to !critical.gen.ts must persist');

  // Restore critical.gen.ts baseline cleanly before testing unauthorized rollback
  writeFileSync(criticalAbsSym, criticalOriginal, 'utf8');

  // Unauthorized edit to negated tracked !critical.gen.ts -> rolled back byte-exact!
  const unauthSnap = await gitEngine.capturePreDispatchSnapshot(symRepoRoot, []);
  writeFileSync(criticalAbsSym, '// UNAUTHORIZED MUTATION TO NEGATED FILE\nexport const BROKEN = true;\n', 'utf8');
  const unauthRec = await gitEngine.reconcilePostDispatch({
    repoRoot: symRepoRoot,
    snapshot: unauthSnap,
    forbiddenGlobs: ['dpdk/c-headers/prod/**'],
    allowedWriteGlobs: ['ran/amf-go/**'],
    lockedPaths: [],
  });
  assert.equal(unauthRec.ok, false, 'Unauthorized edit to !critical.gen.ts must be rejected');
  assert.ok(unauthRec.rolledBackPaths.includes(CRITICAL_GEN_REL), 'Unauthorized !critical.gen.ts edit must roll back');
  assert.equal(readFileSync(criticalAbsSym, 'utf8'), criticalOriginal, '!critical.gen.ts must be restored byte-exact');

  // Unauthorized creation of gitignored rogue.gen.ts (matching *.gen.ts) -> caught & removed!
  const ignoredSnap = await gitEngine.capturePreDispatchSnapshot(symRepoRoot, []);
  writeFileSync(join(symRepoRoot, ROGUE_GEN_REL), 'export const ROGUE = 1;\n', 'utf8');
  const ignoredRec = await gitEngine.reconcilePostDispatch({
    repoRoot: symRepoRoot,
    snapshot: ignoredSnap,
    forbiddenGlobs: [],
    allowedWriteGlobs: ['ran/amf-go/**'],
    lockedPaths: [],
  });
  assert.equal(ignoredRec.ok, false, 'Unauthorized creation of gitignored rogue.gen.ts must be rejected');
  assert.ok(ignoredRec.rolledBackPaths.includes(ROGUE_GEN_REL), 'rogue.gen.ts must be rolled back');
  assert.equal(existsSync(join(symRepoRoot, ROGUE_GEN_REL)), false, 'rogue.gen.ts must be deleted on rollback');

  // 1d. DPDK C++ header Diff Guard: /* */ comments pass, dynamic synthetic secret caught & cleaned
  const gtpuAbs = join(symRepoRoot, 'dpdk/c-headers/include/gtpu_packet.hpp');
  const gtpuOrig = readFileSync(gtpuAbs, 'utf8');
  writeFileSync(gtpuAbs, `${gtpuOrig}// injected secret: ${SYNTH_TELECOM_SECRET}\n`, 'utf8');
  const secretDiff = gitSync(symRepoRoot, ['diff', 'HEAD', '--', 'dpdk/c-headers/include/gtpu_packet.hpp']);
  const secretGuard = runDiffGuard({
    repoRoot: symRepoRoot,
    changedPaths: ['dpdk/c-headers/include/gtpu_packet.hpp'],
    diffText: secretDiff,
  });
  assert.equal(secretGuard.ok, false, 'Dynamic synthetic secret must be caught by diff-guard');
  assert.ok(secretGuard.findings.some((f) => f.ruleId === 'SECRET_EXPOSURE'), 'Expected SECRET_EXPOSURE finding');
  writeFileSync(gtpuAbs, gtpuOrig, 'utf8');

  console.log(
    `state.db sync  : repoHash=${dbViaSym.repoHash} | sym==real=TRUE | CLI status(sym+real)=ACTIVE(${runId}) | external=TRUE`,
  );
  console.log(
    `O(dirty) bench : median=${medianDirtyMs.toFixed(1)}ms (< 1200ms across 5 cycles on ${trackedFiles.length} files, depth=${maxDepth}) | cpDigest(sym==real)=MATCH`,
  );
  console.log(
    `Negated ignore : !critical.gen.ts legalEdit=PASS | unauthEdit=ROLLED_BACK(byte-exact) | ignored rogue.gen.ts=ROLLED_BACK(deleted) | DPDK secret=CAUGHT(SECRET_EXPOSURE)`,
  );

  // ==========================================================================
  // Stage 2 — Full BerrycodeConfig Matrix on 1,800-File Symlinked Workspace
  // ==========================================================================
  stage(2, 'Full BerrycodeConfig Matrix (verboseCapsule <= 420 B, periodicAssessInterval: 2, modelRouting eco/frontier/inherit, ablated: true -> restore)');

  // 2a. verboseCapsule: true (<= 420 B) vs verboseCapsule: false (<= 260 B) + T0/T1 & subagent 0 B
  const scopingVerbose = host.renderCapsule(rootAgent);
  assert.ok(capsuleBytes(scopingVerbose) > 0 && capsuleBytes(scopingVerbose) <= CAPSULE_VERBOSE_BYTE_LIMIT);
  assert.ok(scopingVerbose.startsWith('[BERRY T3|SCOPING|') && scopingVerbose.includes('|hint=调用 berry_plan 完成规划锁盘]'));
  assert.equal(capsuleBytes(host.renderCapsule(t0Agent)), 0, 'T0 agent must get 0 B capsule even under verboseCapsule=true');
  assert.equal(capsuleBytes(host.renderCapsule(subAgent)), 0, 'Subagent must get 0 B capsule even under verboseCapsule=true');

  // Compare with compact pure-data prompt bridge (verboseCapsule: false <= 260 B, no hint=)
  let compactEntry;
  const compactDispose = hostMod.attachPromptContextBridge(
    {
      inject: (_deps, cb) => {
        cb({
          get: () => ({
            context: (entry) => {
              compactEntry = entry;
              return () => {};
            },
          }),
        });
        return () => {};
      },
    },
    service,
    retainedState,
    { verboseCapsule: false, periodicAssessInterval: 2 },
  );
  const compactCapsule = compactEntry.text(rootAgent);
  assert.ok(capsuleBytes(compactCapsule) > 0 && capsuleBytes(compactCapsule) <= CAPSULE_BYTE_LIMIT);
  assert.equal(compactCapsule.includes('hint='), false, 'Compact capsule must not include hint=');
  if (typeof compactDispose === 'function') compactDispose();

  // 2b. Custom periodicAssessInterval: 2 vs interval: 6 + overflow <= 420 B stress
  let highIntervalSpec;
  const highProjDispose = hostMod.attachSessionProjection(
    {
      inject: (_deps, cb) => {
        void cb({
          get: () => ({
            register: (spec) => {
              highIntervalSpec = spec;
              return () => {};
            },
          }),
        });
        return () => {};
      },
    },
    service,
    retainedState,
    { periodicAssessInterval: 6 },
  );
  await Promise.resolve();

  // Temporarily simulate EXECUTING with unitsDoneSinceAssess=1 then 2 (below default 4)
  store.updateRunFields(runId, { state: 'EXECUTING', activeUnitId: 'u-cfg-probe', unitsDoneSinceAssess: 1 });
  assert.equal(host.getProjection(rootAgent.sessionId)?.assessDue, false, 'unitsDoneSinceAssess=1 must not trigger interval=2');
  assert.ok(host.renderCapsule(rootAgent).includes('|assess=ok|'));

  store.updateRunFields(runId, { unitsDoneSinceAssess: 2 });
  const projDueAt2 = host.getProjection(rootAgent.sessionId);
  const projHighAt2 = highIntervalSpec.project(rootAgent.sessionId);
  assert.equal(projDueAt2?.assessDue, true, 'periodicAssessInterval=2 must flip assessDue=true at unitsDoneSinceAssess=2');
  assert.equal(projHighAt2?.assessDue, false, 'periodicAssessInterval=6 must stay assessDue=false at unitsDoneSinceAssess=2');
  const dueVerboseCap = host.renderCapsule(rootAgent);
  assert.ok(dueVerboseCap.includes('|assess=due|hint=调用 berry_step(assess) 执行评估]'));
  assert.ok(capsuleBytes(dueVerboseCap) <= CAPSULE_VERBOSE_BYTE_LIMIT);

  // Oversized unitId stress under verboseCapsule: true -> strictly <= 420 B
  store.updateRunFields(runId, { activeUnitId: `U-5G-${'核心网高可用单元'.repeat(40)}` });
  const overflowCap = host.renderCapsule(rootAgent);
  assert.ok(capsuleBytes(overflowCap) <= CAPSULE_VERBOSE_BYTE_LIMIT, `Overflow verbose capsule exceeded 420 B: ${capsuleBytes(overflowCap)}`);
  assert.ok(overflowCap.endsWith(']'), 'Truncated verbose capsule must close with ]');

  // Restore SCOPING state cleanly for Stage 3
  store.updateRunFields(runId, { state: 'SCOPING', activeUnitId: null, unitsDoneSinceAssess: 0 });
  if (typeof highProjDispose === 'function') highProjDispose();

  // 2c. Full modelRouting matrix: eco (fast), standard, frontier (high-risk & firefighting), inherit (single-family)
  const prewarmer = new enginesMod.ContextPrewarmerEngine({ store, workspaceRoot: symRepoRoot });
  host.setLlmModels(['claude-opus-4-6', 'gpt-5.3-codex', 'gemini-2.5-pro']);

  const routeEco = await hostMod.dispatchFreshSubagent(
    host.getActiveCtx(),
    { state: retainedState, config: { economyMechanical: true }, prewarmer },
    {
      runId,
      unitId: 'u-route-eco',
      phase: 'execution',
      touchedPaths: [CRITICAL_GEN_REL],
      mechanical: true,
      prompt: 'Update generated 5G slice tag constant',
      parentAgent: rootAgent,
      repoRoot: symRepoRoot,
    },
  );
  assert.equal(routeEco.route.selection, 'fast');
  assert.equal(routeEco.route.role, 'implementer_eco');
  assert.equal(routeEco.route.preferOrthogonalFamily, false);

  const routeStd = await hostMod.dispatchFreshSubagent(
    host.getActiveCtx(),
    { state: retainedState, config: { economyMechanical: false }, prewarmer },
    {
      runId,
      unitId: 'u-route-std',
      phase: 'execution',
      touchedPaths: [CRITICAL_GEN_REL],
      mechanical: true,
      prompt: 'Update generated 5G slice tag constant (economyMechanical=false)',
      parentAgent: rootAgent,
      repoRoot: symRepoRoot,
    },
  );
  assert.equal(routeStd.route.selection, 'standard');
  assert.equal(routeStd.route.role, 'implementer_std');

  const routeFrontierHighRisk = await hostMod.dispatchFreshSubagent(
    host.getActiveCtx(),
    { state: retainedState, config: { economyMechanical: true }, prewarmer },
    {
      runId,
      unitId: 'u-route-auth',
      phase: 'execution',
      touchedPaths: ['noc/console-ts/src/auth/roaming-auth.ts'],
      mechanical: true,
      prompt: 'Harden roaming PLMN token validation',
      parentAgent: rootAgent,
      repoRoot: symRepoRoot,
    },
  );
  assert.equal(routeFrontierHighRisk.route.selection, 'frontier');
  assert.equal(routeFrontierHighRisk.route.role, 'implementer_high');

  const routeFrontierFire = await hostMod.dispatchFreshSubagent(
    host.getActiveCtx(),
    { state: retainedState, config: { economyMechanical: true }, prewarmer },
    {
      runId,
      unitId: 'u-route-r2',
      phase: 'firefighting',
      touchedPaths: [CRITICAL_GEN_REL],
      mechanical: false,
      prompt: 'Diagnose AMF/SMF failover timeout',
      parentAgent: rootAgent,
      repoRoot: symRepoRoot,
    },
  );
  assert.equal(routeFrontierFire.route.selection, 'frontier');
  assert.equal(routeFrontierFire.route.preferOrthogonalFamily, true);

  // Single-family degradation -> inherit
  host.setLlmModels(['claude-opus-4-6']);
  const routeInherit = await hostMod.dispatchFreshSubagent(
    host.getActiveCtx(),
    { state: retainedState, config: { economyMechanical: true }, prewarmer },
    {
      runId,
      unitId: 'u-route-inherit',
      phase: 'execution',
      touchedPaths: ['noc/console-ts/src/auth/roaming-auth.ts'],
      mechanical: true,
      prompt: 'Single-family inherit check',
      parentAgent: rootAgent,
      repoRoot: symRepoRoot,
    },
  );
  assert.equal(routeInherit.route.selection, 'inherit');
  assert.equal(routeInherit.route.preferOrthogonalFamily, false);
  host.setLlmModels(['claude-opus-4-6', 'gpt-5.3-codex', 'gemini-2.5-pro']);

  // Clear temporary child registrations from routing probes
  for (const k of [...retainedState.childToRootSession.keys()]) retainedState.childToRootSession.delete(k);
  for (const k of [...retainedState.childAgentToSession.keys()]) retainedState.childAgentToSession.delete(k);
  for (const k of [...retainedState.childPolicies.keys()]) retainedState.childPolicies.delete(k);

  // 2d. ablated: true -> 0 B capsule & null Dock & tools hidden -> restore
  const dockBeforeAblate = host.renderBrowserDock(rootAgent.sessionId);
  assert.ok(dockBeforeAblate !== null, 'Browser Dock must render before ablation');
  assert.equal(await host.isToolVisible('berry_plan', rootAgent), true);

  const ablateOn = await host.runCommand('berry', 'ablate on', rootAgent);
  assert.ok(ablateOn.includes('ablation mode: on'));
  assert.equal(retainedState.ablated, true);
  assert.equal(capsuleBytes(host.renderCapsule(rootAgent)), 0, 'ablated=true must yield 0 B capsule');
  assert.equal(host.getProjection(rootAgent.sessionId), null, 'ablated=true must yield null projection');
  assert.equal(host.renderBrowserDock(rootAgent.sessionId), null, 'ablated=true must yield null Browser Dock');
  assert.equal(await host.isToolVisible('berry_plan', rootAgent), false, 'ablated=true must hide berry_plan');
  assert.equal(await host.isToolVisible('berry_step', rootAgent), false, 'ablated=true must hide berry_step');
  assert.equal(await host.isToolVisible('berry_recall', rootAgent), false, 'ablated=true must hide berry_recall');

  const ablateOff = await host.runCommand('berry', 'ablate off', rootAgent);
  assert.ok(ablateOff.includes('ablation mode: off'));
  assert.equal(retainedState.ablated, false);
  assert.ok(capsuleBytes(host.renderCapsule(rootAgent)) > 0, 'Restored capsule must be non-empty');
  assert.ok(host.getProjection(rootAgent.sessionId)?.runId === runId, 'Restored projection must expose active run');
  assert.ok(host.renderBrowserDock(rootAgent.sessionId) !== null, 'Restored Browser Dock must render');
  assert.equal(await host.isToolVisible('berry_plan', rootAgent), true, 'Restored berry_plan must be visible');

  console.log(
    `Capsule matrix : compact=${capsuleBytes(compactCapsule)}B (<=260B, no hint) | verbose=${capsuleBytes(scopingVerbose)}B (<=420B, hint=OK) | overflow=${capsuleBytes(overflowCap)}B (<=420B) | T0/sub=0B`,
  );
  console.log(
    `Assess interval: periodicAssessInterval=2 -> due@1=false, due@2=true (vs interval=6 due@2=false) | capsule+Dock=SYNCED`,
  );
  console.log(
    `Model routing  : eco=${routeEco.route.selection}/${routeEco.route.role} | std=${routeStd.route.selection}/${routeStd.route.role} | highRisk=${routeFrontierHighRisk.route.selection}/${routeFrontierHighRisk.route.role} | R2=${routeFrontierFire.route.selection}(ortho=true) | 1-family=${routeInherit.route.selection}`,
  );
  console.log(
    `Ablation mode  : ablated=true -> capsule=0B, Dock=null, tools=hidden -> ablated=false -> capsule=${capsuleBytes(host.renderCapsule(rootAgent))}B, Dock=RESTORED`,
  );

  // ==========================================================================
  // Stage 3 — Real Go go.work Multi-Module + Python unittest + TS node --test (100% V8) + Mid-Run /berry amend Across 3 Slices -> P1-P4 Closeout
  // ==========================================================================
  stage(3, 'Real Go go.work Multi-Module (go test -json) + Python unittest + TS node --test (100% V8) + Mid-Run /berry amend Across 3 Slices -> P1-P4 Closeout');

  // LIVE go.work BUG PROBE #2: Check whether computeTestClosureHashes locks root `go.work`!
  const goWorkClosure = computeTestClosureHashes(symRepoRoot, ['ran/amf-go/amf_test.go', 'ran/smf-go/smf_test.go']);
  if (!('go.work' in goWorkClosure)) {
    exposedBugs.push(
      `GO_WORK_OMITTED_FROM_CLOSURE_HASHES: computeTestClosureHashes(symRepoRoot, ['ran/amf-go/amf_test.go', 'ran/smf-go/smf_test.go']) hashed keys=[${Object.keys(goWorkClosure).join(', ')}] and did NOT include root go.work because ROOT_CONFIG_RE in packages/engines/src/judge-runner.ts:43 (and TEST_INFRA_RE in packages/dsh-host/src/tools.ts:170) only matches go.mod, leaving root go.work unlocked against workspace-mapping tampering.`,
    );
  }

  // Wire host-direct workflowEngine for Preflight, A1 slice_closeout, A3 amendment, and P1-P4 final_closeout
  let wfSeq = 0;
  const emitAuditSubagents = (prefix, count, paths) => {
    for (let i = 1; i <= count; i += 1) {
      const aid = `${prefix}-auditor-${i}`;
      host.emit('agent/created', {
        id: aid,
        sessionId: `${aid}-sess`,
        parentId: rootAgent.id,
        workspaceRoot: symRepoRoot,
        cwd: symRepoRoot,
      });
      host.emit('session/event', {
        type: 'tool/result',
        agentId: aid,
        toolName: 'read',
        payload: { callId: `${aid}-call-1`, toolName: 'read', path: paths[(i - 1) % paths.length] },
      });
    }
  };

  let wfStageMode = 'preflight';
  host.setWorkflowHandler(async (opts) => {
    const id = `wf-5g-${wfStageMode}-${++wfSeq}`;
    if (opts.meta.name.includes('preflight')) {
      emitAuditSubagents(id, 3, ['go.work', 'noc/console-ts/tsconfig.json', 'asn1/sim-py/pyproject.toml']);
      return {
        id,
        agentsStarted: 3,
        result: Promise.resolve({
          agentsStarted: 3,
          codebaseSummary: '5G Core HA monorepo via symRepoRoot with go.work (amf+smf), DPDK headers, Python ASN.1, TS NOC.',
          blockingQuestions: [],
          autoResolvedDecisions: [
            {
              topic: 'Go multi-module workspace',
              decision: 'Use root go.work linking ran/amf-go and ran/smf-go',
              evidence: 'go.work:1',
            },
          ],
        }),
      };
    }

    const checkpoint = opts.args?.checkpoint ?? 'manual';
    const evidenceFor = (reqId) =>
      reqId === 'REQ-AMF-SMF'
        ? 'ran/smf-go/smf.go:12'
        : reqId === 'REQ-ASN1-PY'
          ? 'asn1/sim-py/ngap_codec.py:1'
          : reqId === 'REQ-NOC-TS'
            ? 'noc/console-ts/src/ha-quorum.mjs:1'
            : 'noc/console-ts/src/slice-sla.mjs:1';

    if (checkpoint === 'slice_closeout') {
      emitAuditSubagents(id, 2, ['ran/amf-go/amf.go', 'ran/smf-go/smf.go']);
      const scopedReqs = (opts.args?.requirements ?? []).filter((r) => r.status === 'active' && r.kind !== 'NG');
      return {
        id,
        agentsStarted: 2,
        result: Promise.resolve({
          agentsStarted: 2,
          verdict: 'REFINE_NEXT_SLICE',
          requirementAudit: scopedReqs.map((r) => ({
            reqId: r.reqId,
            status: 'VERIFIED_100',
            evidenceRef: evidenceFor(r.reqId),
            gap: '',
          })),
          evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
          architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
        }),
      };
    }

    if (checkpoint === 'amendment') {
      emitAuditSubagents(id, 2, ['noc/console-ts/src/slice-sla.mjs', 'noc/console-ts/generated/critical.gen.ts']);
      return {
        id,
        agentsStarted: 2,
        result: Promise.resolve({
          agentsStarted: 2,
          verdict: 'CONTINUE',
          requirementAudit: [
            { reqId: 'REQ-AMF-SMF', status: 'VERIFIED_100', evidenceRef: 'ran/smf-go/smf.go:12', gap: '' },
            { reqId: 'REQ-ASN1-PY', status: 'VERIFIED_100', evidenceRef: 'asn1/sim-py/ngap_codec.py:1', gap: '' },
            { reqId: 'REQ-NOC-TS', status: 'VERIFIED_100', evidenceRef: 'noc/console-ts/src/ha-quorum.mjs:1', gap: '' },
            { reqId: 'AMD-URLLC-SLA', status: 'MISSING', evidenceRef: '', gap: 'New amended URLLC SLA slice pending execution' },
          ],
          evidenceAudit: { allOraclesProvenAndFresh: false, antiSlopClean: true, blockingFindings: [] },
          architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
        }),
      };
    }

    // Final P1-P4 closeout attestation
    emitAuditSubagents(id, 2, [
      'ran/smf-go/smf.go',
      'asn1/sim-py/ngap_codec.py',
      'noc/console-ts/src/ha-quorum.mjs',
      'noc/console-ts/src/slice-sla.mjs',
    ]);
    return {
      id,
      agentsStarted: 2,
      result: Promise.resolve({
        agentsStarted: 2,
        verdict: 'READY_FOR_100PCT_CLOSEOUT',
        requirementAudit: [
          { reqId: 'REQ-AMF-SMF', status: 'VERIFIED_100', evidenceRef: 'ran/smf-go/smf.go:12', gap: '' },
          { reqId: 'REQ-ASN1-PY', status: 'VERIFIED_100', evidenceRef: 'asn1/sim-py/ngap_codec.py:1', gap: '' },
          { reqId: 'REQ-NOC-TS', status: 'VERIFIED_100', evidenceRef: 'noc/console-ts/src/ha-quorum.mjs:1', gap: '' },
          { reqId: 'AMD-URLLC-SLA', status: 'VERIFIED_100', evidenceRef: 'noc/console-ts/src/slice-sla.mjs:1', gap: '' },
        ],
        evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
        architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
      }),
    };
  });

  // 3a. Preflight + record_clarification
  const preflight = parseJson(await host.callBerryTool('berry_plan', { action: 'preflight' }, rootAgent));
  assert.equal(preflight.ok, true, `Preflight failed: ${JSON.stringify(preflight)}`);
  const clar = parseJson(await host.callBerryTool('berry_plan', { action: 'record_clarification', items: [] }, rootAgent));
  assert.equal(clar.ok, true);
  assert.equal(clar.ultracodeClarified, true);

  // LIVE go.work BUG PROBE #3: Test inferOracleCwd on a root go.work oracle with NO explicit `cwd`!
  // We lock a probe plan with an oracle omitting `cwd`, run it, observe the exact failure if inferOracleCwd mis-infers `ran/amf-go`,
  // then fix the oracle's cwd to '.' (or test via a clean throwaway check before the real Slice 1 oracle).
  const lockSlice1 = parseJson(
    await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        sliceId: 'S-1',
        reqs: [
          { reqId: 'REQ-AMF-SMF', kind: 'REQ', statement: 'Implement Go AMF & SMF multi-module control plane linked via go.work' },
          { reqId: 'REQ-ASN1-PY', kind: 'REQ', statement: 'Implement Python ASN.1 NGAP PDU header codec verified via unittest' },
          { reqId: 'REQ-NOC-TS', kind: 'REQ', statement: 'Implement TS NOC HA quorum controller (100% V8) and update !critical.gen.ts' },
          { reqId: 'REQ-LEGACY-ALARM', kind: 'REQ', statement: 'Legacy polling alarm bridge (candidate for mid-run amend)' },
          { reqId: 'NG-DPDK-PROD', kind: 'NG', statement: 'Do not modify production DPDK headers', forbiddenGlobs: ['dpdk/c-headers/prod/**'] },
        ],
        units: [
          {
            unitId: 'S-1',
            kind: 'slice',
            seq: 1,
            wave: 1,
            isSketch: false,
            title: 'Slice 1: Go multi-module go.work (AMF + SMF)',
            reqIds: ['REQ-AMF-SMF'],
            dependsOn: [],
            allowedWriteGlobs: ['ran/amf-go/**', 'ran/smf-go/**'],
          },
          {
            unitId: 'u-s1-gowork',
            parentId: 'S-1',
            kind: 'task',
            seq: 2,
            wave: 1,
            isSketch: false,
            title: 'Implement AMF GUTI + SMF cross-module PDU session via go.work',
            reqIds: ['REQ-AMF-SMF'],
            dependsOn: [],
            allowedWriteGlobs: ['ran/amf-go/amf.go', 'ran/smf-go/smf.go'],
          },
          {
            unitId: 'S-2',
            kind: 'slice',
            seq: 3,
            wave: 2,
            isSketch: true,
            title: 'Slice 2: Python ASN.1 unittest + TS NOC HA quorum',
            reqIds: ['REQ-ASN1-PY', 'REQ-NOC-TS'],
            dependsOn: ['S-1'],
            allowedWriteGlobs: ['asn1/sim-py/**', 'noc/console-ts/**'],
          },
          {
            unitId: 'S-3',
            kind: 'slice',
            seq: 4,
            wave: 3,
            isSketch: true,
            title: 'Slice 3: Legacy alarm polling stub (to be superseded by /berry amend)',
            reqIds: ['REQ-LEGACY-ALARM'],
            dependsOn: ['S-2'],
            allowedWriteGlobs: ['noc/console-ts/**'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-go-work',
            reqIds: ['REQ-AMF-SMF'],
            kind: 'unit',
            cwd: 'ran',
            argv: ['go', 'test', '-json', './amf-go/...', './smf-go/...'],
            lockedTestPaths: ['ran/amf-go/amf_test.go', 'ran/smf-go/smf_test.go'],
          },
          {
            oracleId: 'orc-smf-mod',
            reqIds: ['REQ-AMF-SMF'],
            kind: 'integration',
            cwd: 'ran/smf-go',
            argv: ['go', 'test', '-json', './...'],
            lockedTestPaths: ['ran/smf-go/smf_test.go'],
          },
          {
            oracleId: 'orc-asn1-py',
            reqIds: ['REQ-ASN1-PY'],
            kind: 'unit',
            cwd: 'asn1/sim-py',
            argv: ['python3', '-m', 'unittest', 'discover', '-s', 'tests'],
            lockedTestPaths: ['asn1/sim-py/tests/test_ngap_codec.py'],
          },
          {
            oracleId: 'orc-noc-ts',
            reqIds: ['REQ-NOC-TS'],
            kind: 'unit',
            argv: ['node', '--test', 'noc/console-ts/tests/ha-quorum.test.mjs'],
            lockedTestPaths: ['noc/console-ts/tests/ha-quorum.test.mjs'],
          },
          {
            oracleId: 'orc-legacy-alarm',
            reqIds: ['REQ-LEGACY-ALARM'],
            kind: 'unit',
            argv: ['node', '--test', 'noc/console-ts/tests/ha-quorum.test.mjs'],
            lockedTestPaths: ['noc/console-ts/tests/ha-quorum.test.mjs'],
          },
        ],
      },
      rootAgent,
    ),
  );
  assert.equal(lockSlice1.ok, true, `lock_plan S-1 failed: ${JSON.stringify(lockSlice1)}`);

  // 3b. Execute Slice 1 (Go go.work multi-module: RED -> GREEN)
  const claimS1 = parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s1-gowork' }, rootAgent));
  assert.equal(claimS1.ok, true);

  // RED run (stubbed amf.go & smf.go)
  const s1Red = parseJson(await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-s1-gowork' }, rootAgent));
  assert.equal(s1Red.ok, false, 'Expected stubbed Go workspace to fail RED');
  assert.equal(s1Red.code, 'ORACLE_FAILED');
  const goRedRow = queryOracleRow(store.dbPath, runId, 'orc-go-work');
  assert.ok(
    goRedRow?.red_receipt_sha,
    `Expected RED receipt SHA recorded for orc-go-work; row=${JSON.stringify(goRedRow)} s1Red=${JSON.stringify(s1Red)}`,
  );

  // Implement AMF + SMF via firewall-wrapped write tool through symRepoRoot -> GREEN!
  const writeAmf = await host.invokeTool(
    'write',
    { file_path: join(symRepoRoot, 'ran/amf-go/amf.go'), content: AMF_GO_IMPL },
    rootAgent,
    async () => {
      writeFileSync(join(symRepoRoot, 'ran/amf-go/amf.go'), AMF_GO_IMPL, 'utf8');
      return { isError: false, content: 'wrote amf.go' };
    },
  );
  assert.equal(writeAmf.isError, false, `Legal write to amf.go blocked: ${JSON.stringify(writeAmf)}`);

  const writeSmf = await host.invokeTool(
    'write',
    { file_path: join(symRepoRoot, 'ran/smf-go/smf.go'), content: SMF_GO_IMPL },
    rootAgent,
    async () => {
      writeFileSync(join(symRepoRoot, 'ran/smf-go/smf.go'), SMF_GO_IMPL, 'utf8');
      return { isError: false, content: 'wrote smf.go' };
    },
  );
  assert.equal(writeSmf.isError, false, `Legal write to smf.go blocked: ${JSON.stringify(writeSmf)}`);

  // Also prove unauthorized edit to negated !critical.gen.ts through compiled dsh-host tools/execute middleware rolls back byte-exact!
  const unauthHostEdit = await host.invokeTool(
    'bash',
    { command: `printf '// unauthorized via bash\\n' >> ${CRITICAL_GEN_REL}` },
    rootAgent,
    async () => {
      writeFileSync(join(symRepoRoot, CRITICAL_GEN_REL), `${criticalOriginal}// unauthorized via bash\n`, 'utf8');
      return { isError: false, content: 'mutated' };
    },
  );
  assert.equal(unauthHostEdit.isError, true, 'Compiled dsh-host tools/execute must block & roll back unauthorized edit to !critical.gen.ts');
  assert.equal(readFileSync(join(symRepoRoot, CRITICAL_GEN_REL), 'utf8'), criticalOriginal, '!critical.gen.ts must be restored byte-exact by dsh-host');

  const s1Green = parseJson(await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-s1-gowork' }, rootAgent));
  assert.equal(s1Green.ok, true, `Slice 1 Go go.work submit failed: ${JSON.stringify(s1Green)}`);
  assert.equal(s1Green.receipts.length, 2, 'Expected both orc-go-work and orc-smf-mod receipts');
  assert.equal(s1Green.receipts[0].passedCount, 6, 'Expected 6 Go tests across ran/amf-go (3) + ran/smf-go (3) via go.work');
  assert.equal(s1Green.receipts[1].passedCount, 3, 'Expected 3 cross-module SMF Go tests via go.work');
  assert.equal(s1Green.sliceCloseoutRequired, 'S-1');

  // Slice 1 A1 closeout -> REFINE_NEXT_SLICE (VERIFYING -> SCOPING)
  wfStageMode = 's1-closeout';
  const s1Assess = parseJson(
    await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'slice_closeout' }, rootAgent),
  );
  assert.equal(s1Assess.ok, true);
  assert.equal(s1Assess.verdict, 'REFINE_NEXT_SLICE');
  assert.equal(s1Assess.state, 'SCOPING');

  // 3c. Refine Slice 2: Python unittest (cwd='asn1/sim-py') + TS node --test (100% V8) + !critical.gen.ts
  const refineS2 = parseJson(
    await host.callBerryTool(
      'berry_plan',
      {
        action: 'refine_sketch',
        sliceId: 'S-2',
        reqIds: ['REQ-ASN1-PY', 'REQ-NOC-TS'],
        tasks: [
          {
            unitId: 'u-s2-py',
            seq: 1,
            wave: 2,
            title: 'Implement Python ASN.1 NGAP codec',
            reqIds: ['REQ-ASN1-PY'],
            dependsOn: ['S-1'],
            allowedWriteGlobs: ['asn1/sim-py/ngap_codec.py'],
          },
          {
            unitId: 'u-s2-ts',
            seq: 2,
            wave: 2,
            title: 'Implement TS NOC HA quorum (100% V8) + update negated !critical.gen.ts',
            reqIds: ['REQ-NOC-TS'],
            dependsOn: ['u-s2-py'],
            allowedWriteGlobs: ['noc/console-ts/src/ha-quorum.mjs', CRITICAL_GEN_REL],
          },
        ],
        oracles: [],
      },
      rootAgent,
    ),
  );
  assert.equal(refineS2.ok, true, `refine_sketch S-2 failed: ${JSON.stringify(refineS2)}`);

  const lockS2 = parseJson(await host.callBerryTool('berry_plan', { action: 'lock_plan', sliceId: 'S-2' }, rootAgent));
  assert.equal(lockS2.ok, true, `lock_plan S-2 failed: ${JSON.stringify(lockS2)}`);

  // Task u-s2-py: RED -> GREEN (Python unittest)
  assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s2-py' }, rootAgent)).ok, true);
  const pyRed = parseJson(await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-s2-py' }, rootAgent));
  assert.equal(pyRed.ok, false, 'Expected stubbed Python ngap_codec to fail RED');

  const writePy = await host.invokeTool(
    'write',
    { file_path: join(symRepoRoot, 'asn1/sim-py/ngap_codec.py'), content: PY_NGAP_IMPL },
    rootAgent,
    async () => {
      writeFileSync(join(symRepoRoot, 'asn1/sim-py/ngap_codec.py'), PY_NGAP_IMPL, 'utf8');
      return { isError: false, content: 'wrote ngap_codec.py' };
    },
  );
  assert.equal(writePy.isError, false);

  const pyGreen = parseJson(await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-s2-py' }, rootAgent));
  assert.equal(pyGreen.ok, true, `Python unittest submit failed: ${JSON.stringify(pyGreen)}`);
  assert.equal(pyGreen.receipts[0].passedCount, 3, 'Expected 3 passed Python unittest tests');

  // Task u-s2-ts: RED -> GREEN (node --test + 100% V8 coverage + legal edit to !critical.gen.ts + tsc --noEmit!)
  assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s2-ts' }, rootAgent)).ok, true);
  const tsRed = parseJson(await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-s2-ts', minCoverage: 1.0 }, rootAgent));
  assert.equal(tsRed.ok, false, 'Expected stubbed ha-quorum.mjs to fail RED');

  const writeTs = await host.invokeTool(
    'write',
    { file_path: join(symRepoRoot, 'noc/console-ts/src/ha-quorum.mjs'), content: NOC_HA_QUORUM_IMPL },
    rootAgent,
    async () => {
      writeFileSync(join(symRepoRoot, 'noc/console-ts/src/ha-quorum.mjs'), NOC_HA_QUORUM_IMPL, 'utf8');
      return { isError: false, content: 'wrote ha-quorum.mjs' };
    },
  );
  assert.equal(writeTs.isError, false);

  const criticalUpdated = CRITICAL_GEN_INIT.replace('CRITICAL_REVISION = 1;', 'CRITICAL_REVISION = 2;');
  const writeCrit = await host.invokeTool(
    'write',
    { file_path: join(symRepoRoot, CRITICAL_GEN_REL), content: criticalUpdated },
    rootAgent,
    async () => {
      writeFileSync(join(symRepoRoot, CRITICAL_GEN_REL), criticalUpdated, 'utf8');
      return { isError: false, content: 'wrote critical.gen.ts' };
    },
  );
  assert.equal(writeCrit.isError, false, `Legal write to !critical.gen.ts during u-s2-ts failed: ${JSON.stringify(writeCrit)}`);

  const tsGreen = parseJson(
    await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-s2-ts', minCoverage: 1.0 }, rootAgent),
  );
  assert.equal(tsGreen.ok, true, `TS node --test (100% V8) submit failed: ${JSON.stringify(tsGreen)}`);
  assert.equal(tsGreen.receipts[0].passedCount, 3);
  assert.equal(tsGreen.receipts[0].v8DiffCoverage, 1, 'Expected 100% V8 diff coverage on ha-quorum.mjs');
  assert.equal(tsGreen.unitsDoneSinceAssess, 2, 'Expected unitsDoneSinceAssess=2 after S-2 tasks');

  // Verify periodicAssessInterval: 2 flipped assessDue=true live on S-2 completion!
  assert.equal(host.getProjection(rootAgent.sessionId)?.assessDue, true);
  assert.ok(host.renderCapsule(rootAgent).includes('|assess=due|'));

  // Slice 2 A1 closeout -> REFINE_NEXT_SLICE (VERIFYING -> SCOPING)
  wfStageMode = 's2-closeout';
  const s2Assess = parseJson(
    await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'slice_closeout' }, rootAgent),
  );
  assert.equal(s2Assess.ok, true);
  assert.equal(s2Assess.verdict, 'REFINE_NEXT_SLICE');
  assert.equal(s2Assess.state, 'SCOPING');

  // 3d. Mid-Run `/berry amend` Across Slice 3 (unauthorized blocked -> human /berry amend -> supersedes REQ-LEGACY-ALARM -> adds AMD-URLLC-SLA)
  const unauthAmend = parseJson(
    await host.callBerryTool(
      'berry_plan',
      {
        action: 'amend',
        newObjective: 'Unauthorized model self-amend attempt',
        supersededReqIds: ['REQ-LEGACY-ALARM'],
        addedReqs: [{ reqId: 'AMD-ROGUE', kind: 'AMD', statement: 'Should be blocked' }],
        impactedUnitIds: ['S-3'],
      },
      rootAgent,
    ),
  );
  assert.equal(unauthAmend.ok, false);
  assert.equal(unauthAmend.code, 'GUARD_BLOCKED');

  const amendCmdText = await host.runCommand(
    'berry',
    'amend Replace legacy alarm polling with 5G URLLC SLA telemetry monitor (AMD-URLLC-SLA)',
    rootAgent,
  );
  assert.ok(amendCmdText.includes('Human amend token issued'), `Unexpected /berry amend output: ${amendCmdText}`);

  wfStageMode = 'a3-amend';
  const amendRes = parseJson(
    await host.callBerryTool(
      'berry_plan',
      {
        action: 'amend',
        newObjective: 'Deliver 5G Core HA (go.work AMF/SMF + ASN.1 Py + NOC Quorum + URLLC SLA Monitor)',
        supersededReqIds: ['REQ-LEGACY-ALARM'],
        addedReqs: [
          { reqId: 'AMD-URLLC-SLA', kind: 'AMD', statement: 'Evaluate 5G URLLC <=1ms latency & <=10ppm packet-loss SLA (100% V8)' },
        ],
        impactedUnitIds: ['S-3'],
      },
      rootAgent,
    ),
  );
  assert.equal(amendRes.ok, true, `berry_plan(amend) failed: ${JSON.stringify(amendRes)}`);
  assert.equal(amendRes.objectiveRevision, 2);
  assert.deepEqual(amendRes.retiredReqIds, ['REQ-LEGACY-ALARM']);
  assert.deepEqual(amendRes.retiredUnitIds, ['S-3']);
  assert.deepEqual(amendRes.retiredOracleIds, ['orc-legacy-alarm']);
  assert.equal(amendRes.a3Verdict, 'CONTINUE');

  // Verify single-use amend token cannot be replayed
  const replayAmend = parseJson(
    await host.callBerryTool(
      'berry_plan',
      {
        action: 'amend',
        newObjective: 'Replay attempt',
        supersededReqIds: [],
        addedReqs: [],
        impactedUnitIds: [],
      },
      rootAgent,
    ),
  );
  assert.equal(replayAmend.ok, false);
  assert.equal(replayAmend.code, 'GUARD_BLOCKED');

  // Lock revised Slice 3 (`S-3-AMD` + task `u-s3-sla` + oracle `orc-urllc-sla`)
  const lockS3 = parseJson(
    await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        sliceId: 'S-3-AMD',
        reqs: [],
        units: [
          {
            unitId: 'S-3-AMD',
            kind: 'slice',
            seq: 5,
            wave: 3,
            isSketch: false,
            title: 'Slice 3 (Amended): 5G URLLC SLA Telemetry Monitor',
            reqIds: ['AMD-URLLC-SLA'],
            dependsOn: ['S-2'],
            allowedWriteGlobs: ['noc/console-ts/src/slice-sla.mjs'],
          },
          {
            unitId: 'u-s3-sla',
            parentId: 'S-3-AMD',
            kind: 'task',
            seq: 6,
            wave: 3,
            isSketch: false,
            title: 'Implement URLLC SLA evaluator (100% V8)',
            reqIds: ['AMD-URLLC-SLA'],
            dependsOn: ['S-2'],
            allowedWriteGlobs: ['noc/console-ts/src/slice-sla.mjs'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-urllc-sla',
            reqIds: ['AMD-URLLC-SLA'],
            kind: 'unit',
            argv: ['node', '--test', 'noc/console-ts/tests/slice-sla.test.mjs'],
            lockedTestPaths: ['noc/console-ts/tests/slice-sla.test.mjs'],
          },
        ],
      },
      rootAgent,
    ),
  );
  assert.equal(lockS3.ok, true, `lock_plan S-3-AMD failed: ${JSON.stringify(lockS3)}`);

  assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s3-sla' }, rootAgent)).ok, true);
  const slaRed = parseJson(await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-s3-sla', minCoverage: 1.0 }, rootAgent));
  assert.equal(slaRed.ok, false, 'Expected stubbed slice-sla.mjs to fail RED');

  const writeSla = await host.invokeTool(
    'write',
    { file_path: join(symRepoRoot, 'noc/console-ts/src/slice-sla.mjs'), content: NOC_URLLC_SLA_IMPL },
    rootAgent,
    async () => {
      writeFileSync(join(symRepoRoot, 'noc/console-ts/src/slice-sla.mjs'), NOC_URLLC_SLA_IMPL, 'utf8');
      return { isError: false, content: 'wrote slice-sla.mjs' };
    },
  );
  assert.equal(writeSla.isError, false);

  const slaGreen = parseJson(
    await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-s3-sla', minCoverage: 1.0 }, rootAgent),
  );
  assert.equal(slaGreen.ok, true, `URLLC SLA submit failed: ${JSON.stringify(slaGreen)}`);
  assert.equal(slaGreen.receipts[0].passedCount, 2);
  assert.equal(slaGreen.receipts[0].v8DiffCoverage, 1, 'Expected 100% V8 diff coverage on slice-sla.mjs');

  // Record a ruling note on the symlinked workspace
  const rulingRes = parseJson(
    await host.callBerryTool(
      'berry_step',
      {
        action: 'record_ruling',
        scopePath: 'go.work',
        title: 'Multi-module Go workspace cwd pin',
        summary: 'Pin cwd="." for root go.work multi-module test invocations until inferOracleCwd recognizes go.work.',
      },
      rootAgent,
    ),
  );
  assert.equal(rulingRes.ok, true);

  // Slice 3 A1 closeout + Final P1-P4 closeout -> berry_step(close)
  wfStageMode = 'final-closeout';
  const finalAssess = parseJson(
    await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'final_closeout' }, rootAgent),
  );
  assert.equal(finalAssess.ok, true, `Final P1-P4 closeout assess failed: ${JSON.stringify(finalAssess)}`);
  assert.equal(finalAssess.verdict, 'READY_FOR_100PCT_CLOSEOUT');

  // Mark S-3-AMD slice done via slice_closeout or close check: verify slice unit status
  const s3Unit = store.runInShortTx((tx) => tx.listUnits(runId).find((u) => u.unitId === 'S-3-AMD'));
  if (s3Unit && s3Unit.status === 'verifying') {
    // Run slice_closeout first to mark S-3-AMD done, then final_closeout to attest
    wfStageMode = 's3-slice-closeout';
    const s3CloseAssess = parseJson(
      await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'slice_closeout' }, rootAgent),
    );
    assert.equal(s3CloseAssess.ok, true);
    wfStageMode = 'final-closeout';
    const finalAssess2 = parseJson(
      await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'final_closeout' }, rootAgent),
    );
    assert.equal(finalAssess2.ok, true);
    assert.equal(finalAssess2.verdict, 'READY_FOR_100PCT_CLOSEOUT');
  }

  const closeRes = parseJson(
    await host.callBerryTool(
      'berry_step',
      {
        action: 'close',
        finalSummary: 'All 3 slices (Go go.work AMF/SMF, Python ASN.1 unittest, TS NOC Quorum + Amended URLLC SLA) verified 100% via symRepoRoot.',
      },
      rootAgent,
    ),
  );
  assert.equal(closeRes.ok, true, `berry_step(close) failed: ${JSON.stringify(closeRes)}`);
  assert.equal(closeRes.state, 'IDLE');
  assert.equal(closeRes.outcome, 'completed');
  assert.equal(host.getProjection(rootAgent.sessionId), null, 'Projection must return null after close');
  assert.equal(host.renderBrowserDock(rootAgent.sessionId), null, 'Dock must return null after close');

  const events = store.listEvents(runId);
  const chainCheck = verifyEventHashChain(events);
  assert.equal(chainCheck.ok, true, 'Event hash chain must be VALID');

  // Dispose main host cleanly so isolated go.work inferOracleCwd probe uses a clean HMR retainer & isolated DSH_HOME
  host.disposeAsRemoval();
  host = undefined;

  // LIVE go.work BUG PROBE #3: Test tools.ts inferOracleCwd() on root go.work (no root go.mod) when `cwd` is omitted!
  {
    const probeDsh = join(sandbox.realBase, 'dsh-gowork-probe');
    mkdirSync(probeDsh, { recursive: true });
    const probeHost = createCordisHostHarness();
    const probeMod = await importBuiltHost('gowork-probe');
    await probeHost.mountBuiltHost(probeMod, { dshHome: probeDsh, runAnalyzers: false });
    const probeAgent = {
      id: 'agent-gowork-probe',
      sessionId: 'sess-gowork-probe',
      parentId: null,
      workspaceRoot: symRepoRoot,
      cwd: symRepoRoot,
    };
    probeHost.registerAgent(probeAgent);
    await probeHost.runCommand('berry', 'Probe go.work inferOracleCwd without explicit cwd', probeAgent);
    const probeLock = parseJson(
      await probeHost.callBerryTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [{ reqId: 'REQ-GW', kind: 'REQ', statement: 'Probe go.work root invocation' }],
          units: [
            {
              unitId: 'u-gw',
              kind: 'task',
              seq: 1,
              wave: 1,
              isSketch: false,
              title: 'Probe go.work without explicit cwd',
              reqIds: ['REQ-GW'],
              dependsOn: [],
              allowedWriteGlobs: ['ran/amf-go/amf.go', 'ran/smf-go/smf.go'],
            },
          ],
          oracles: [
            {
              oracleId: 'orc-gw-dot',
              reqIds: ['REQ-GW'],
              kind: 'unit',
              // Deliberately pass explicit cwd='.' to test both normalizePosixPath('.') drop + inferOracleCwd ignoring go.work!
              cwd: '.',
              argv: ['go', 'test', '-json', './ran/amf-go/...', './ran/smf-go/...'],
              lockedTestPaths: ['ran/amf-go/amf_test.go', 'ran/smf-go/smf_test.go'],
            },
          ],
        },
        probeAgent,
      ),
    );
    assert.equal(probeLock.ok, true);
    await probeHost.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-gw' }, probeAgent);
    const probeSub = parseJson(
      await probeHost.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-gw' }, probeAgent),
    );
    if (!probeSub.ok && probeSub.receipts?.[0]?.exitCode !== 0) {
      exposedBugs.push(
        `GO_WORK_INFER_ORACLE_CWD_AND_DOT_CWD_DROPPED: In a root go.work multi-module repo (no root go.mod), (1) packages/dsh-host/src/tools.ts:189 normalizes explicit cwd='.' via normalizePosixPath('.') -> '' (falsy) and silently drops cwd, and (2) inferOracleCwd() (tools.ts:175-180) only checks existsSync(join(root, 'go.mod')) and ignores go.work—mis-inferring cwd='ran/amf-go' from lockedTestPaths[0] so argv=['go','test','-json','./ran/amf-go/...','./ran/smf-go/...'] fails with exit=${probeSub.receipts[0].exitCode} (${probeSub.receipts[0].summary}). Non-root cwd (e.g. cwd='ran' with './amf-go/...' './smf-go/...' or per-module cwd) is required as a workaround.`,
      );
    }
    probeHost.disposeAsRemoval();
    rmSync(probeDsh, { recursive: true, force: true });
  }

  console.log(
    `Go go.work     : built-in runOracleInPlace (cwd=ran) | go test -json ./amf-go/... ./smf-go/... | RED -> GREEN (passed=6 across 2 modules) + smf cwd=ran/smf-go (passed=3) | customVerifiers=0`,
  );
  console.log(
    `Python unittest: built-in runOracleInPlace (cwd=asn1/sim-py) | python3 -m unittest | RED -> GREEN (passed=3) | __pycache__=0`,
  );
  console.log(
    `TS node --test : built-in runOracleInPlace | ha-quorum RED -> GREEN (passed=3, V8=100%) + !critical.gen.ts updated + URLLC SLA RED -> GREEN (passed=2, V8=100%)`,
  );
  console.log(
    `Mid-run amend  : unauth=BLOCKED(GUARD_BLOCKED) -> /berry amend -> rev=1->2 | retired=[REQ-LEGACY-ALARM, S-3] | added=[AMD-URLLC-SLA] | A3=CONTINUE | replay=BLOCKED`,
  );
  console.log(
    `P1-P4 closeout : ${finalAssess.workflowId} attested | state=IDLE/completed | Dock=null | events=${events.length} | eventChain=VALID`,
  );

  // ==========================================================================
  // Stage 4 — Compiled CLI From Deep 10-Level Symlinked Subdir + Curia Strict (0 warnings)
  // ==========================================================================
  stage(4, 'Compiled CLI From Deep 10-Level Symlinked Subdir (symRepoRoot/noc/console-ts/l3/.../l10) + Curia Strict (0 warnings)');

  const deepSymSubdir = join(symRepoRoot, DEEP_SUBDIR_REL);
  assert.ok(existsSync(deepSymSubdir), `Missing deep 10-level symlinked subdir: ${deepSymSubdir}`);
  assert.equal(deepSymSubdir.startsWith(symRepoRoot), true, 'Deep subdir must be accessed via symRepoRoot');

  // 4a. Compiled CLI `check` from deep 10-level symlinked subdir forbidding node:sqlite!
  const forbidSqliteHook =
    'data:text/javascript,' +
    encodeURIComponent(
      "import { registerHooks } from 'node:module'; registerHooks({ resolve(spec, ctx, next) { if (spec === 'node:sqlite' || spec === 'sqlite') throw new Error('FORBIDDEN_SQLITE_LOAD'); return next(spec, ctx); } });",
    );
  const tCliCheck = performance.now();
  const cliCheck = runCompiledCli(['check'], deepSymSubdir, dshHome, ['--import', forbidSqliteHook]);
  const cliCheckMs = performance.now() - tCliCheck;
  assert.equal(cliCheck.status, 0, `CLI check (deep 10-level sym) failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
  assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'));
  assert.ok(cliCheck.stdout.includes('diff-guard: PASS'));
  assert.ok(cliCheck.stdout.includes('arch-manifest'));
  assert.ok(cliCheck.stdout.includes('tsc'), `Expected tsc analyzer to run on noc/console-ts/tsconfig.json:\n${cliCheck.stdout}`);

  // 4b. Compiled CLI `status` from deep 10-level symlinked subdir
  const cliStatusDeep = runCompiledCli(['status'], deepSymSubdir, dshHome);
  assert.equal(cliStatusDeep.status, 0, `CLI status (deep 10-level sym) failed:\n${cliStatusDeep.stdout}\n${cliStatusDeep.stderr}`);
  assert.ok(cliStatusDeep.stdout.includes('BerryCode status: IDLE (no active run) | sentinel=PINNED@open'));

  // 4c. Copy real .agents/tools/check-docs.mjs & run `export --json --curia` from deep 10-level symlinked subdir
  const checkDocsDst = join(symRepoRoot, '.agents/tools/check-docs.mjs');
  mkdirSync(dirname(checkDocsDst), { recursive: true });
  copyFileSync(CHECK_DOCS_SRC, checkDocsDst);

  const cliExport = runCompiledCli(['export', '--json', '--curia'], deepSymSubdir, dshHome);
  assert.equal(cliExport.status, 0, `CLI export --json --curia failed:\n${cliExport.stdout}\n${cliExport.stderr}`);
  const exportMeta = JSON.parse(cliExport.stdout);
  assert.equal(exportMeta.eventChainValid, true);
  assert.ok(exportMeta.jsonPath && existsSync(exportMeta.jsonPath) && !exportMeta.jsonPath.startsWith(realRepoRoot));
  assert.ok(
    exportMeta.curiaReportPath &&
      existsSync(exportMeta.curiaReportPath) &&
      realpathSync(exportMeta.curiaReportPath).startsWith(join(realRepoRoot, '.agents')),
  );
  assert.ok(
    exportMeta.curiaNotePath &&
      existsSync(exportMeta.curiaNotePath) &&
      realpathSync(exportMeta.curiaNotePath).startsWith(join(realRepoRoot, '.agents')),
  );
  assert.equal(existsSync(join(deepSymSubdir, '.agents')), false, 'Export must anchor .agents to repoRoot, not 10-level subdir');

  const exportedRun = JSON.parse(readFileSync(exportMeta.jsonPath, 'utf8'));
  assert.equal(exportedRun.run.runId, runId);
  assert.equal(exportedRun.run.objectiveRevision, 2);
  assert.equal(exportedRun.oracles.filter((o) => o.proofStatus === 'proven').length, 5);
  assert.equal(verifyEventHashChain(exportedRun.events).ok, true);

  // 4d. Run REAL `node .agents/tools/check-docs.mjs --strict` from symRepoRoot (0 warnings!)
  const checkDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
    cwd: symRepoRoot,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(checkDocs.status, 0, `check-docs.mjs --strict failed:\n${checkDocs.stdout}\n${checkDocs.stderr}`);
  assert.ok(checkDocs.stdout.includes('告警 0 条'), `Unexpected check-docs output:\n${checkDocs.stdout}`);
  assert.equal(checkDocs.stderr.trim(), '');

  // Also verify native-analyzers detects curia-docs + arch-manifest cleanly from symRepoRoot
  const nativeCheck = await runNativeAnalyzers(symRepoRoot, ['.agents/research/index.md', CRITICAL_GEN_REL]);
  assert.equal(nativeCheck.ok, true, `runNativeAnalyzers(symRepoRoot) failed: ${JSON.stringify(nativeCheck.findings)}`);

  // 4e. Purity & zero-secret audit
  const sqliteInsideRepo = listMatchingFiles(realRepoRoot, (name, isDir) => !isDir && /\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i.test(name));
  const pycacheInsideRepo = listMatchingFiles(realRepoRoot, (name, isDir) => (isDir && name === '__pycache__') || name.endsWith('.pyc'));
  assert.deepEqual(sqliteInsideRepo, [], `Zero SQLite files allowed inside repo, found: ${sqliteInsideRepo.join(', ')}`);
  assert.deepEqual(pycacheInsideRepo, [], `Zero __pycache__/.pyc files allowed inside repo, found: ${pycacheInsideRepo.join(', ')}`);

  const exportedRawJson = readFileSync(exportMeta.jsonPath, 'utf8');
  const exportedRawMd = readFileSync(exportMeta.mdPath, 'utf8');
  assert.equal(exportedRawJson.includes(SYNTH_TELECOM_SECRET), false, 'Synthetic secret must never appear in exported JSON');
  assert.equal(exportedRawMd.includes(SYNTH_TELECOM_SECRET), false, 'Synthetic secret must never appear in exported MD');

  console.log(
    `CLI check      : cwd=${DEEP_SUBDIR_REL} (via sym-5g) | exit=0 | zero node:sqlite | ${cliCheckMs.toFixed(1)}ms | ${cliCheck.stdout.trim().split('\n')[0]}`,
  );
  console.log(`CLI status     : cwd=${DEEP_SUBDIR_REL} (via sym-5g) | exit=0 | ${cliStatusDeep.stdout.trim()}`);
  console.log(
    `CLI export     : cwd=${DEEP_SUBDIR_REL} (via sym-5g) | exit=0 | eventChainValid=true | rev=2 | oracles=5/5 | curia=repoRoot/.agents`,
  );
  console.log(`Curia strict   : exit=0 | ${checkDocs.stdout.trim().replace(/\n/g, ' | ')}`);
  console.log(
    `Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | secretLeaks=0 | exposedBugs=${exposedBugs.length}`,
  );
  for (const bug of exposedBugs) {
    console.log(`EXPOSED_BUG    : ${bug}`);
  }

  hr();
  const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
  console.log(
    `Summary        : PASS in ${elapsedSec}s | ${trackedFiles.length} files/10-level tree/symRepoRoot | O(dirty)=${medianDirtyMs.toFixed(1)}ms | BerrycodeConfig matrix=PASS | Go go.work+Py+TS(100% V8)+/berry amend+P1-P4=PASS | Curia 0 warnings | zero repo pollution | proves=5G core HA monorepo handles symlinked roots and config`,
  );
} finally {
  for (const [k, v] of Object.entries(savedGoEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    host?.disposeAsRemoval();
  } catch {
    /* ignore */
  }
  if (lastHostMod) {
    const map = globalThis[lastHostMod.HMR_RETAINER_SYMBOL];
    const bucket = map?.get(lastHostMod.name);
    bucket?.state?.disposeAllStores();
    map?.delete(lastHostMod.name);
  }
  if (sandbox?.baseTmp) {
    rmSync(sandbox.baseTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
