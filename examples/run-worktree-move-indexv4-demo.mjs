#!/usr/bin/env node
/**
 * Large-Project Demo #64:
 * 5,000-File Logistics TMS — `git worktree` move/repair/lock + Index v4 +
 * `core.untrackedCache` + `feature.manyFiles` + splitIndex.
 *
 * Architecture:
 *   - A single main repo seeded via `git fast-import` with 5,000+ files and a
 *     25-commit `main` branch (tms-ts TS+vitest, route-go real `go test -json`,
 *     fleet-py real `unittest`), plus a linked worktree `wt-tms-old` on branch
 *     `fleet-ops` that is LOCKED, MOVED to `wt-tms-moved` and REPAIRED while a
 *     BerryCode T2 run is active. Both checkouts share ONE external SQLite DB.
 *
 * Stages:
 *   1. Exotic index formats on the main repo: `git update-index --index-version 4`
 *      + `core.untrackedCache=true` + `feature.manyFiles=true` + `git update-index
 *      --split-index`. Applying the combination VERBATIM trips a real upstream
 *      git 2.54.0 bug (feature.manyFiles implies index.skipHash=true -> the split
 *      shared base is keyed by a zero trailer SHA-1 -> sharedindex.0000...0000 +
 *      corrupted v4 path expansion); the demo characterizes it honestly (the
 *      engine's safe fallback inherits git's phantom enumeration), recovers with
 *      index.skipHash=false + an index rebuild, then characterizes scanIndexClean's
 *      acceptance contract with an independent byte-level classifier: v4 hits the
 *      version gate, the split `link` extension is lowercase, and the skipHash
 *      zero trailer fails the checksum gate — all must fall back SAFELY (ls-files
 *      -v hidden-entry detection still fail-closed); the UNTR extension bytes must
 *      NOT break v2/v3 parsing. O(dirty) snapshot/reconcile with byte-exact
 *      rollback under v4+split, then a hostile mid-dispatch index-version
 *      downgrade (v4+split -> v2): format-only rewrite is digest-invisible by
 *      design, while a downgrade carrying assume-unchanged flags is DETECTED.
 *   2. `git worktree lock` (locked `remove` AND `move` refused) -> unlock ->
 *      `git worktree move` to a new path -> `git worktree repair`. The engine
 *      store is initially keyed by the OLD path: characterize honestly that the
 *      moved checkout resolves the SAME external state.db, that a fresh compiled
 *      CLI `status` now BRIDGES the move (W89 EXPOSED-2 fix: the stranded runs
 *      row is re-keyed to the canonical moved path), that the gitdir backpointer
 *      is repaired, and that a bound-session rebind recovers host dispatch at
 *      the new path.
 *   3. Manual `.git` file corruption on the moved worktree: the control plane
 *      must catch it PRE-repair (inspectGitHead invalid, snapshot throws,
 *      berry_step fails closed CONTROL_PLANE_TAMPERED; CLI check degrades to
 *      non-git mode — characterized). `git worktree repair` restores the .git
 *      file byte-exact and the digest returns to the pre-corruption baseline.
 *   4. T2 closeout at the MOVED worktree (3 real built-in oracles, 0 custom
 *      verifiers, dynamic-secret SECRET_EXPOSURE caught) + compiled CLI
 *      check/status/export --json --curia + real check-docs.mjs --strict
 *      (0 warnings) + purity/cleanup audit.
 *
 * Runs against REAL compiled `packages/dsh-host/lib/index.js`, `packages/dsh-host/lib/client.js`,
 * and `packages/cli/lib/bin.js` with isolated temp repos + external `$DSH_HOME`,
 * 100% cleaned up in `finally`.
 *
 * Run with: node examples/run-worktree-move-indexv4-demo.mjs
 */
import assert from 'node:assert/strict';
import { reviewT2Fixture } from './lib/clarification-fixture.mjs';
import { checkAnalyzerRan, checkAnalyzersGreen, checkAnalyzerState, cliCheckAnalyzersSummary, cliCheckSummary, parseAnalyzerLine } from './lib/cli-check-output.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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
const VITEST_BIN = resolve(REPO_ROOT, 'node_modules/.bin/vitest');
const CHECK_DOCS_SRC = resolve(REPO_ROOT, 'evals/fixtures/check-docs.mjs');

const COMMIT_COUNT = 25;
const CATALOG_PER_SERVICE = 1666; // 3 x 1666 = 4998 catalog files + core/root files => 5000+

// Dynamically assembled synthetic secrets (random per run) so Dogfood Diff Guard stays clean.
const RAND_HEX = randomBytes(8).toString('hex');
const SYNTH_TMS_API_KEY = ['sk', 'proj', `TmsDispatchKey${RAND_HEX}`].join('-');
const SYNTH_ROUTE_TOKEN = ['ghp', `RouteEtaToken${RAND_HEX}`].join('_');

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
  assert.ok(existsSync(VITEST_BIN), `Missing workspace vitest binary: ${VITEST_BIN}`);
  assert.ok(existsSync(CHECK_DOCS_SRC), `Missing Curia check-docs.mjs: ${CHECK_DOCS_SRC}`);
}

let importSeq = 0;
async function importBuiltHost(tag) {
  return import(`${pathToFileURL(HOST_BUNDLE).href}?demo64=${tag}-${++importSeq}-${Date.now()}`);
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

const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Logistics TMS Maintainer',
  GIT_AUTHOR_EMAIL: 'tms@berrycode.local',
  GIT_COMMITTER_NAME: 'Logistics TMS Maintainer',
  GIT_COMMITTER_EMAIL: 'tms@berrycode.local',
  GIT_EDITOR: 'true',
  EDITOR: 'true',
  GIT_SEQUENCE_EDITOR: 'true',
  LC_ALL: 'C',
};

function gitSync(cwd, args, extraEnv = {}, timeout = 120_000) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...process.env, ...GIT_IDENTITY, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    timeout,
  }).trim();
}

/** Non-throwing git for EXPECTED refusals (locked worktree remove/move). */
function gitTry(cwd, args) {
  const r = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...process.env, ...GIT_IDENTITY },
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 60_000,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function parseJson(res) {
  assert.ok(res && typeof res.content === 'string', `Expected tool result string, got: ${JSON.stringify(res)}`);
  return JSON.parse(res.content);
}

function runCompiledCli(args, cwd, dshHome, extraNodeArgs = [], timeout = 60_000) {
  return spawnSync(process.execPath, ['--no-warnings', ...extraNodeArgs, CLI_BUNDLE, ...args], {
    cwd,
    env: { ...process.env, DSH_HOME: dshHome },
    encoding: 'utf8',
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function listMatchingFiles(dirRoot, pred) {
  const found = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (pred(ent.name, true)) found.push(relative(dirRoot, abs).replace(/\\/g, '/'));
        walk(abs);
      } else if (pred(ent.name, false)) {
        found.push(relative(dirRoot, abs).replace(/\\/g, '/'));
      }
    }
  };
  walk(dirRoot);
  return found.sort();
}

// ============================================================================
// Independent byte-level index classifier (mirrors scanIndexClean's acceptance
// contract: DIRC magic, v2/v3 version gate, 62-byte entry walk with extended
// flags + 8-byte padding, UPPERCASE-only length-prefixed extensions, SHA-1
// trailer). Used ONLY to characterize WHY the engine fast path accepts/rejects;
// the engine itself is exercised live through verifyGitControlPlane.
// ============================================================================

function classifyIndexBytes(buf) {
  const out = { ver: 0, count: 0, fastPath: false, reason: 'bad-header', extensions: [], hasUNTR: false, hasLink: false, checksumOk: false };
  if (buf.length < 32 || buf.readUInt32BE(0) !== 0x44495243) return out;
  out.ver = buf.readUInt32BE(4);
  out.count = buf.readUInt32BE(8);
  out.hasUNTR = buf.includes(Buffer.from('UNTR'));
  out.hasLink = buf.includes(Buffer.from('link'));
  const endLimit = buf.length - 20;
  out.checksumOk = createHash('sha1').update(buf.subarray(0, endLimit)).digest().equals(buf.subarray(endLimit));
  if (out.ver !== 2 && out.ver !== 3) {
    // v4 path compression is outside the engine's v2/v3 walker -> version gate.
    out.reason = `version-gate(v${out.ver})`;
    return out;
  }
  let off = 12;
  for (let i = 0; i < out.count; i += 1) {
    if (off + 62 > endLimit) { out.reason = 'entry-walk'; return out; }
    const flags = buf.readUInt16BE(off + 60), ext = (flags & 0x4000) ? 2 : 0;
    if ((flags & 0x8000) || (ext && (out.ver < 3 || off + 64 > endLimit))) { out.reason = 'entry-walk'; return out; }
    const ns = off + 62 + ext, nl = flags & 0x0fff, nul = nl < 0x0fff ? ns + nl : buf.indexOf(0, ns);
    if (nul < ns || nul >= endLimit || buf[nul] !== 0) { out.reason = 'entry-walk'; return out; }
    off += ((nul - off) + 8) & ~7;
  }
  while (off + 8 <= endLimit) {
    const c = buf[off], len = buf.readUInt32BE(off + 4);
    if (c < 65 || c > 90) { out.reason = `lowercase-ext(${String.fromCharCode(c)})`; return out; }
    if (off + 8 + len > endLimit) { out.reason = 'ext-walk'; return out; }
    out.extensions.push(buf.toString('ascii', off, off + 4));
    off += 8 + len;
  }
  if (off !== endLimit || !out.checksumOk) { out.reason = 'trailer'; return out; }
  out.fastPath = true;
  out.reason = 'clean';
  return out;
}

const classifyIndexFile = (indexPath) => classifyIndexBytes(readFileSync(indexPath));

// ============================================================================
// Logistics TMS domain templates (tms-ts vitest / route-go go test -json / fleet-py unittest)
// ============================================================================

const TMS_TS_STUB = [
  'export interface ShipmentLeg {',
  '  readonly laneId: string;',
  '  readonly carrierScac: string;',
  '  readonly weightKg: number;',
  '  readonly distanceKm: number;',
  '}',
  '',
  'export interface DispatchReceipt {',
  '  readonly shipmentId: string;',
  '  readonly totalWeightKg: number;',
  '  readonly totalDistanceKm: number;',
  '  readonly replayed: boolean;',
  '}',
  '',
  'export class TmsManifest {',
  '  dispatch(_shipmentId: string, _legs: readonly ShipmentLeg[]): DispatchReceipt {',
  '    throw new Error("not implemented");',
  '  }',
  '',
  '  laneCount(): number {',
  '    return 0;',
  '  }',
  '}',
  '',
].join('\n');

const TMS_TS_IMPL = [
  'export interface ShipmentLeg {',
  '  readonly laneId: string;',
  '  readonly carrierScac: string;',
  '  readonly weightKg: number;',
  '  readonly distanceKm: number;',
  '}',
  '',
  'export interface DispatchReceipt {',
  '  readonly shipmentId: string;',
  '  readonly totalWeightKg: number;',
  '  readonly totalDistanceKm: number;',
  '  readonly replayed: boolean;',
  '}',
  '',
  'const SCAC_RE = /^[A-Z]{2,4}$/;',
  '',
  'export class TmsManifest {',
  '  readonly #receipts = new Map<string, DispatchReceipt>();',
  '  readonly #lanes = new Set<string>();',
  '',
  '  dispatch(shipmentId: string, legs: readonly ShipmentLeg[]): DispatchReceipt {',
  '    const id = shipmentId.trim();',
  '    if (!id) throw new Error("shipmentId is required");',
  '    const prior = this.#receipts.get(id);',
  '    if (prior) return { ...prior, replayed: true };',
  '    if (legs.length < 2) throw new Error("intermodal dispatch requires at least two legs");',
  '    const seen = new Set<string>();',
  '    let totalWeightKg = 0;',
  '    let totalDistanceKm = 0;',
  '    for (const leg of legs) {',
  '      if (seen.has(leg.laneId)) throw new Error(`duplicate lane in dispatch: ${leg.laneId}`);',
  '      seen.add(leg.laneId);',
  '      if (!SCAC_RE.test(leg.carrierScac)) throw new Error(`invalid carrier SCAC: ${leg.carrierScac}`);',
  '      if (!Number.isSafeInteger(leg.weightKg) || leg.weightKg <= 0) {',
  '        throw new Error("weightKg must be a positive integer");',
  '      }',
  '      if (!Number.isSafeInteger(leg.distanceKm) || leg.distanceKm <= 0) {',
  '        throw new Error("distanceKm must be a positive integer");',
  '      }',
  '      totalWeightKg += leg.weightKg;',
  '      totalDistanceKm += leg.distanceKm;',
  '    }',
  '    for (const lane of seen) this.#lanes.add(lane);',
  '    const receipt: DispatchReceipt = { shipmentId: id, totalWeightKg, totalDistanceKm, replayed: false };',
  '    this.#receipts.set(id, receipt);',
  '    return receipt;',
  '  }',
  '',
  '  laneCount(): number {',
  '    return this.#lanes.size;',
  '  }',
  '}',
  '',
].join('\n');

const TMS_VITEST_TS = [
  "import { describe, expect, it } from 'vitest';",
  "import { TmsManifest } from '../src/manifest.ts';",
  '',
  "describe('TmsManifest logistics invariants', () => {",
  "  it('dispatches multi-leg intermodal shipments and totals weight/distance', () => {",
  '    const tms = new TmsManifest();',
  "    const r = tms.dispatch('SHP-2026-0001', [",
  "      { laneId: 'LANE-SHA-RTM', carrierScac: 'MSKU', weightKg: 18000, distanceKm: 920 },",
  "      { laneId: 'LANE-RTM-HAM', carrierScac: 'HLCU', weightKg: 18000, distanceKm: 480 },",
  "      { laneId: 'LANE-HAM-OSL', carrierScac: 'MAEU', weightKg: 18000, distanceKm: 710 },",
  '    ]);',
  "    expect(r).toEqual({ shipmentId: 'SHP-2026-0001', totalWeightKg: 54000, totalDistanceKm: 2110, replayed: false });",
  '    expect(tms.laneCount()).toBe(3);',
  '  });',
  '',
  "  it('rejects duplicate lanes without mutating the lane registry', () => {",
  '    const tms = new TmsManifest();',
  '    expect(() =>',
  "      tms.dispatch('SHP-BAD-01', [",
  "        { laneId: 'LANE-A', carrierScac: 'MSKU', weightKg: 1000, distanceKm: 100 },",
  "        { laneId: 'LANE-A', carrierScac: 'HLCU', weightKg: 1000, distanceKm: 100 },",
  '      ]),',
  '    ).toThrow(/duplicate lane/);',
  '    expect(tms.laneCount()).toBe(0);',
  '  });',
  '',
  "  it('enforces idempotent replay without double dispatch', () => {",
  '    const tms = new TmsManifest();',
  '    const legs = [',
  "      { laneId: 'LANE-X', carrierScac: 'CMAU', weightKg: 7500, distanceKm: 300 },",
  "      { laneId: 'LANE-Y', carrierScac: 'OOLU', weightKg: 7500, distanceKm: 450 },",
  '    ];',
  "    const first = tms.dispatch('SHP-IDEM-77', legs);",
  "    const replay = tms.dispatch('SHP-IDEM-77', legs);",
  '    expect(first.replayed).toBe(false);',
  '    expect(replay.replayed).toBe(true);',
  '    expect(tms.laneCount()).toBe(2);',
  '  });',
  '});',
  '',
].join('\n');

const GO_ROUTE_STUB = [
  'package route',
  '',
  'import "errors"',
  '',
  '// Leg is a single transport leg between two UN/LOCODE nodes.',
  'type Leg struct {',
  '\tOriginUN     string',
  '\tDestUN       string',
  '\tDistanceKm   int64',
  '\tFuelBurnLiters int64',
  '}',
  '',
  '// RoutePlan summarizes total distance, fuel reserve and refuel escalation.',
  'type RoutePlan struct {',
  '\tTotalDistanceKm int64',
  '\tReserveLiters   int64',
  '\tRequiresRefuel  bool',
  '}',
  '',
  '// EvaluateRoute computes total distance and the refuel escalation threshold.',
  'func EvaluateRoute(legs []Leg, fuelCapLiters int64) (RoutePlan, error) {',
  '\treturn RoutePlan{}, errors.New("not implemented")',
  '}',
  '',
].join('\n');

const GO_ROUTE_IMPL = [
  'package route',
  '',
  'import "errors"',
  '',
  '// Leg is a single transport leg between two UN/LOCODE nodes.',
  'type Leg struct {',
  '\tOriginUN     string',
  '\tDestUN       string',
  '\tDistanceKm   int64',
  '\tFuelBurnLiters int64',
  '}',
  '',
  '// RoutePlan summarizes total distance, fuel reserve and refuel escalation.',
  'type RoutePlan struct {',
  '\tTotalDistanceKm int64',
  '\tReserveLiters   int64',
  '\tRequiresRefuel  bool',
  '}',
  '',
  '// EvaluateRoute computes total distance and the refuel escalation threshold.',
  'func EvaluateRoute(legs []Leg, fuelCapLiters int64) (RoutePlan, error) {',
  '\tif len(legs) == 0 {',
  '\t\treturn RoutePlan{}, errors.New("route must not be empty")',
  '\t}',
  '\tif fuelCapLiters <= 0 {',
  '\t\treturn RoutePlan{}, errors.New("fuel cap must be positive")',
  '\t}',
  '\tvar distance, burn int64',
  '\tfor _, leg := range legs {',
  '\t\tif leg.DistanceKm <= 0 || leg.FuelBurnLiters <= 0 {',
  '\t\t\treturn RoutePlan{}, errors.New("leg distance and fuel burn must be positive")',
  '\t\t}',
  '\t\tif leg.OriginUN == "" || leg.DestUN == "" || leg.OriginUN == leg.DestUN {',
  '\t\t\treturn RoutePlan{}, errors.New("distinct non-empty UN/LOCODE nodes required")',
  '\t\t}',
  '\t\tdistance += leg.DistanceKm',
  '\t\tburn += leg.FuelBurnLiters',
  '\t}',
  '\treserve := (burn + 9) / 10',
  '\treturn RoutePlan{',
  '\t\tTotalDistanceKm: distance,',
  '\t\tReserveLiters:   reserve,',
  '\t\tRequiresRefuel:  burn >= fuelCapLiters,',
  '\t}, nil',
  '}',
  '',
].join('\n');

const GO_ROUTE_TEST = [
  'package route',
  '',
  'import "testing"',
  '',
  'func TestEvaluateRouteWithinReserve(t *testing.T) {',
  '\tplan, err := EvaluateRoute([]Leg{',
  '\t\t{OriginUN: "CNSHA", DestUN: "NLRTM", DistanceKm: 920, FuelBurnLiters: 12000},',
  '\t\t{OriginUN: "NLRTM", DestUN: "DEHAM", DistanceKm: 480, FuelBurnLiters: 8000},',
  '\t}, 50000)',
  '\tif err != nil {',
  '\t\tt.Fatalf("unexpected error: %v", err)',
  '\t}',
  '\tif plan.TotalDistanceKm != 1400 || plan.ReserveLiters != 2000 || plan.RequiresRefuel {',
  '\t\tt.Fatalf("unexpected route plan: %+v", plan)',
  '\t}',
  '}',
  '',
  'func TestEvaluateRouteEscalatesRefuel(t *testing.T) {',
  '\tplan, err := EvaluateRoute([]Leg{',
  '\t\t{OriginUN: "USLAX", DestUN: "USNYC", DistanceKm: 4500, FuelBurnLiters: 75000},',
  '\t}, 50000)',
  '\tif err != nil {',
  '\t\tt.Fatalf("unexpected error: %v", err)',
  '\t}',
  '\tif !plan.RequiresRefuel || plan.ReserveLiters != 7500 {',
  '\t\tt.Fatalf("expected refuel escalation, got %+v", plan)',
  '\t}',
  '}',
  '',
  'func TestEvaluateRouteRejectsSelfLeg(t *testing.T) {',
  '\tif _, err := EvaluateRoute([]Leg{{OriginUN: "CNSHA", DestUN: "CNSHA", DistanceKm: 10, FuelBurnLiters: 100}}, 5000); err == nil {',
  '\t\tt.Fatal("expected error for identical origin/destination nodes")',
  '\t}',
  '}',
  '',
  'func TestEvaluateRouteRejectsEmpty(t *testing.T) {',
  '\tif _, err := EvaluateRoute(nil, 5000); err == nil {',
  '\t\tt.Fatal("expected error for empty route")',
  '\t}',
  '}',
  '',
].join('\n');

const PY_FLEET_STUB = [
  '"""Fleet maintenance screener (stub)."""',
  '',
  '',
  'def schedule_maintenance(odometer_km, fault_codes, region):',
  '    raise NotImplementedError("not implemented")',
  '',
].join('\n');

const PY_FLEET_IMPL = [
  '"""Fleet maintenance screener."""',
  '',
  'RECALL_PREFIX = "RECALL-"',
  'HIGH_MILEAGE_KM = 120_000',
  '',
  '',
  'def schedule_maintenance(odometer_km, fault_codes, region):',
  '    reasons = []',
  '    score = 10',
  '    recalls = [f for f in fault_codes if f.startswith(RECALL_PREFIX)]',
  '    if recalls:',
  '        return {"decision": "IMMOBILIZE", "risk_score": 100, "reasons": recalls}',
  '    if "BRAKE_WEAR" in fault_codes:',
  '        score += 40',
  '        reasons.append("brake_wear")',
  '    if odometer_km >= HIGH_MILEAGE_KM:',
  '        score += 35',
  '        reasons.append("high_mileage_service")',
  '    if region in ("EU", "US", "CN"):',
  '        score += 5',
  '    if score >= 70:',
  '        return {"decision": "SERVICE_DUE", "risk_score": score, "reasons": reasons}',
  '    return {"decision": "APPROVE", "risk_score": score, "reasons": reasons}',
  '',
].join('\n');

const PY_FLEET_TEST = [
  'import unittest',
  '',
  'from fleet.rules import schedule_maintenance',
  '',
  '',
  'class TestFleetMaintenance(unittest.TestCase):',
  '    def test_standard_vehicle_approved(self):',
  '        res = schedule_maintenance(50_000, [], "EU")',
  '        self.assertEqual(res["decision"], "APPROVE")',
  '        self.assertEqual(res["risk_score"], 15)',
  '        self.assertEqual(res["reasons"], [])',
  '',
  '    def test_brake_wear_and_high_mileage_requires_service(self):',
  '        res = schedule_maintenance(150_000, ["BRAKE_WEAR"], "CN")',
  '        self.assertEqual(res["decision"], "SERVICE_DUE")',
  '        self.assertEqual(res["risk_score"], 90)',
  '        self.assertIn("brake_wear", res["reasons"])',
  '        self.assertIn("high_mileage_service", res["reasons"])',
  '',
  '    def test_recall_hit_immobilizes(self):',
  '        res = schedule_maintenance(10_000, ["RECALL-4412"], "US")',
  '        self.assertEqual(res["decision"], "IMMOBILIZE")',
  '        self.assertEqual(res["risk_score"], 100)',
  '        self.assertEqual(res["reasons"], ["RECALL-4412"])',
  '',
  '',
  'if __name__ == "__main__":',
  '    unittest.main()',
  '',
].join('\n');

const ROOT_PACKAGE_JSON = `${JSON.stringify(
  { name: 'logistics-tms', private: true, type: 'module' },
  null,
  2,
)}\n`;

const VITEST_CONFIG_MJS = [
  'export default {',
  '  test: {',
  '    globals: true,',
  "    environment: 'node',",
  "    pool: 'threads',",
  "    include: ['services/tms-ts/tests/**/*.test.ts'],",
  '  },',
  '};',
  '',
].join('\n');

const TMS_TSCONFIG_JSON = `${JSON.stringify(
  {
    compilerOptions: {
      target: 'ES2022',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      strict: true,
      noEmit: true,
      skipLibCheck: true,
    },
    include: ['src/**/*.ts'],
  },
  null,
  2,
)}\n`;

// ============================================================================
// 5,000+ File / 25-Commit Fast-Import Sandbox Builder
// ============================================================================

function buildTmsFileEntries(checkDocsContent) {
  const entries = [];
  const add = (relPath, content, mode = '100644') => {
    entries.push([relPath, Buffer.from(content, 'utf8'), mode]);
  };

  add('.gitignore', ['node_modules/', '__pycache__/', '*.pyc', 'coverage/', '.env*', 'wip/*.log', '.DS_Store', ''].join('\n'));
  add('.agents/tools/check-docs.mjs', checkDocsContent);
  add('package.json', ROOT_PACKAGE_JSON);
  add('vitest.config.mjs', VITEST_CONFIG_MJS);
  add('README.md', '# Logistics TMS — Worktree Move / Index v4 / splitIndex (Demo #64)\n');
  add('AGENTS.md', ['# Logistics TMS Rules', '', 'Curia standards live under `docs/`; run evidence and decision notes live under `.agents/`.', ''].join('\n'));
  add(
    'docs/TMS_STANDARD.md',
    [
      '# Logistics TMS 3-Language Standard',
      '',
      'Type: standard',
      'Status: current',
      'Updated: 2026-12-01',
      'Version: 1.0.0',
      '',
      'Defines the 3-language logistics TMS architecture across the TypeScript intermodal dispatch manifest (`services/tms-ts/`, vitest), the Go route fuel/reserve planner (`services/route-go/`, `go test -json`), and the Python fleet maintenance screener (`services/fleet-py/`, `unittest`).',
      '',
    ].join('\n'),
  );
  add('shared/contracts/tms-contract.json', '{"contract":"TMS-FLEET-2026.1","version":1}\n');

  // Worktree-move / index probe targets (tracked).
  add('notes/dispatch-probe.txt', 'BASE\n');
  add('notes/fleet-ledger.txt', 'fleet ledger rev 0\n');

  // Language #1: tms-ts (vitest)
  add('services/tms-ts/tsconfig.json', TMS_TSCONFIG_JSON);
  add('services/tms-ts/src/manifest.ts', TMS_TS_STUB);
  add('services/tms-ts/tests/manifest.test.ts', TMS_VITEST_TS);
  for (let i = 1; i <= CATALOG_PER_SERVICE; i += 1) {
    const id = String(i).padStart(4, '0');
    add(
      `services/tms-ts/catalog/shipment_form_${id}.json`,
      `{"formId":"SF-${id}","mode":"${['SEA', 'RAIL', 'ROAD', 'AIR'][i % 4]}","rev":1,"teuCap":${1 + (i % 9)}}\n`,
    );
  }

  // Language #2: route-go (real go test -json)
  add('services/route-go/go.mod', ['module berrycode.local/route-go', '', 'go 1.21', ''].join('\n'));
  add('services/route-go/pkg/route/route.go', GO_ROUTE_STUB);
  add('services/route-go/pkg/route/route_test.go', GO_ROUTE_TEST);
  for (let i = 1; i <= CATALOG_PER_SERVICE; i += 1) {
    const id = String(i).padStart(4, '0');
    add(
      `services/route-go/lanes/lane_${id}.json`,
      `{"laneId":"LN-${id}","corridor":"${['ASIA-EU', 'TRANS-PAC', 'INTRA-EU', 'LATAM'][i % 4]}","rev":1,"transitDays":${1 + (i % 40)}}\n`,
    );
  }

  // Language #3: fleet-py (real unittest)
  add('services/fleet-py/fleet/__init__.py', '');
  add('services/fleet-py/fleet/rules.py', PY_FLEET_STUB);
  add('services/fleet-py/tests/test_rules.py', PY_FLEET_TEST);
  for (let i = 1; i <= CATALOG_PER_SERVICE; i += 1) {
    const id = String(i).padStart(4, '0');
    add(
      `services/fleet-py/plans/service_plan_${id}.json`,
      `{"planId":"FP-${id}","depot":"${['SHA-01', 'RTM-02', 'HAM-03', 'LAX-04'][i % 4]}","rev":1,"intervalKm":${5_000 + (i % 12) * 1_000}}\n`,
    );
  }

  return entries;
}

function createFastImportStream(entries) {
  const chunks = [];
  const pushStr = (s) => chunks.push(Buffer.from(s, 'utf8'));
  const baseEpoch = 1_733_000_000;
  const author = (epoch) => `author TMS Bot <tms@berrycode.local> ${epoch} +0000\ncommitter TMS Bot <tms@berrycode.local> ${epoch} +0000\n`;
  const message = (text) => {
    const msg = Buffer.from(`${text}\n`, 'utf8');
    pushStr(`data ${msg.length}\n`);
    chunks.push(msg);
  };
  const putFiles = (files) => {
    for (const [relPath, raw, mode] of files) {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8');
      pushStr(`M ${mode} inline ${relPath}\ndata ${buf.length}\n`);
      chunks.push(buf);
      pushStr('\n');
    }
  };
  const byPath = new Map(entries.map((e) => [e[0], e]));
  const refreshCatalog = (c) => {
    const idx = ((c * 7) % CATALOG_PER_SERVICE) + 1;
    const id = String(idx).padStart(4, '0');
    const out = [];
    for (const rel of [
      `services/tms-ts/catalog/shipment_form_${id}.json`,
      `services/route-go/lanes/lane_${id}.json`,
      `services/fleet-py/plans/service_plan_${id}.json`,
    ]) {
      const json = JSON.parse(byPath.get(rel)[1].toString('utf8'));
      json.rev = c;
      out.push([rel, Buffer.from(`${JSON.stringify(json)}\n`, 'utf8'), '100644']);
    }
    return out;
  };

  // main commit 1: seed everything
  pushStr('commit refs/heads/main\nmark :1\n');
  pushStr(author(baseEpoch));
  message('feat(tms): seed 5,000+ file logistics TMS (tms-ts / route-go / fleet-py)');
  putFiles(entries);

  // main commits 2..25
  for (let c = 2; c <= COMMIT_COUNT; c += 1) {
    pushStr(`\ncommit refs/heads/main\nmark :${c}\n`);
    pushStr(author(baseEpoch + c * 3600));
    message(`chore(catalog): refresh shipment/lane/service forms rev ${c}`);
    pushStr(`from :${c - 1}\n`);
    putFiles(refreshCatalog(c));
  }

  pushStr('\ndone\n');
  return Buffer.concat(chunks);
}

function createTmsSandbox() {
  const t0 = performance.now();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-worktree-move-indexv4-demo-')));
  try {
    const mainRepo = join(root, 'main-repo');
    const dshHome = join(root, 'dsh-home');
    mkdirSync(mainRepo, { recursive: true });
    mkdirSync(dshHome, { recursive: true });

    gitSync(mainRepo, ['init', '-b', 'main']);
    gitSync(mainRepo, ['config', 'user.name', GIT_IDENTITY.GIT_AUTHOR_NAME]);
    gitSync(mainRepo, ['config', 'user.email', GIT_IDENTITY.GIT_AUTHOR_EMAIL]);
    gitSync(mainRepo, ['config', 'gc.auto', '0']);
    gitSync(mainRepo, ['config', 'core.editor', 'true']);

    const entries = buildTmsFileEntries(readFileSync(CHECK_DOCS_SRC, 'utf8'));
    const seedT0 = performance.now();
    execFileSync('git', ['-c', 'gc.auto=0', '-c', 'core.fsync=none', 'fast-import', '--quiet'], {
      cwd: mainRepo,
      input: createFastImportStream(entries),
      env: { ...process.env, ...GIT_IDENTITY },
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120_000,
    });
    const seedMs = Math.round(performance.now() - seedT0);
    gitSync(mainRepo, ['reset', '--hard', 'HEAD']);

    const trackedFiles = gitSync(mainRepo, ['ls-files']).split('\n').filter(Boolean);
    assert.ok(trackedFiles.length >= 5000, `Expected >= 5000 tracked files, got ${trackedFiles.length}`);
    const mainCommitCount = Number(gitSync(mainRepo, ['rev-list', '--count', 'main']));
    assert.equal(mainCommitCount, COMMIT_COUNT, `Expected exactly ${COMMIT_COUNT} main commits, got ${mainCommitCount}`);
    const mainHeadSha = gitSync(mainRepo, ['rev-parse', 'main']);

    return {
      root,
      mainRepo,
      wtOld: join(root, 'wt-tms-old'),
      wtNew: join(root, 'wt-tms-moved'),
      dshHome,
      trackedCount: trackedFiles.length,
      mainCommitCount,
      mainHeadSha,
      seedMs,
      setupMs: Math.round(performance.now() - t0),
    };
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

// ============================================================================
// Independent Isolated Compiled DSH Host Runtime Harness
// ============================================================================

function createIsolatedDshHost(label) {
  const agentsMap = new Map();
  const eventListeners = new Map();
  const registeredTools = new Map();
  const registeredCommands = new Map();
  const registeredProjections = new Map();
  const toolGuards = [];
  const providedServices = new Map();
  const registryCallbacks = new Set();
  let mountedBrowserDock = null;
  let activeScope = null;
  let isolatedBucket = null;
  let tokenSeq = 0;

  let workflowHandler = async () => {
    throw new Error(`[${label}] Unexpected workflowEngine.start() call`);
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
        context: () => () => {},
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
          id: `goal-${label}-${Date.now()}`,
          revision: 1,
          objective: opts.objective,
          status: 'active',
        }),
        get: () => undefined,
        update: () => undefined,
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
    const retainerMap = globalThis[mod.HMR_RETAINER_SYMBOL];
    retainerMap?.delete(mod.name);
    registryCallbacks.add(mod.apply);
    const service = mod.apply(ctx, config);
    isolatedBucket = mod.acquireRetainedState(mod.name);
    globalThis[mod.HMR_RETAINER_SYMBOL]?.delete(mod.name);
    await Promise.resolve();
    activeScope = {
      mod,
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
    isolatedBucket?.state?.disposeAllStores();
    mountedBrowserDock = null;
  };

  return {
    label,
    registerAgent: (agent) => agentsMap.set(agent.id, agent),
    setWorkflowHandler: (fn) => {
      workflowHandler = fn;
    },
    mountBuiltHost,
    mountBuiltClient,
    renderBrowserDock: (sessionId) => (mountedBrowserDock ? mountedBrowserDock.render({ sessionId }) : null),
    getActiveMod: () => {
      assert.ok(activeScope, `[${label}] No active BerryCode host mounted`);
      return activeScope.mod;
    },
    getService: () => {
      assert.ok(activeScope, `[${label}] No active BerryCode host mounted`);
      return activeScope.service;
    },
    getState: () => {
      assert.ok(isolatedBucket, `[${label}] Host not mounted`);
      return isolatedBucket.state;
    },
    emit,
    runCommandHandler: async (commandName, input, execCtx) => {
      const def = registeredCommands.get(commandName);
      assert.ok(def, `[${label}] Command /${commandName} not registered`);
      return def.handler({
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        input,
        agent: execCtx.agent,
      });
    },
    callBerryTool: async (toolName, args, execCtx) => {
      const entry = registeredTools.get(toolName);
      assert.ok(entry, `[${label}] Tool ${toolName} not registered`);
      const exec = {
        token: `tok-${label}-${++tokenSeq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatchToolPipeline(exec, () => entry.def.execute(args, exec));
    },
    dispatchWriteTool: async (relPath, content, execCtx) => {
      const absPath = join(execCtx.workspaceRoot, relPath);
      const exec = {
        token: `tok-${label}-${++tokenSeq}`,
        name: 'write',
        arguments: { file_path: absPath, content },
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatchToolPipeline(exec, () => {
        mkdirSync(dirname(absPath), { recursive: true });
        writeFileSync(absPath, content, 'utf8');
        return { isError: false, content: `wrote ${relPath}` };
      });
    },
    disposeAsRemoval,
  };
}

// ============================================================================
// Main Live Execution (Index v4/splitIndex + Worktree lock/move/repair + T2)
// ============================================================================

verifyBuiltBundles();
const { verifyEventHashChain } = await import(pathToFileURL(CORE_ENTRY).href);
const {
  GitWorkspaceEngine,
  SqliteStateStore,
  canonWs,
  execHardenedGit,
  inspectGitHead,
  listDirtyPaths,
  resolveExternalDbPath,
  verifyGitControlPlane,
} = await import(pathToFileURL(ENGINES_ENTRY).href);

const exposedBugs = [];
let sandbox = null;
const hosts = [];
let worktreeRemoved = false;

try {
  sandbox = createTmsSandbox();
  const { root, mainRepo, wtOld, wtNew, dshHome, trackedCount, mainCommitCount, mainHeadSha, seedMs } = sandbox;
  const engine = new GitWorkspaceEngine({ dshHome });

  const tmsRel = 'services/tms-ts/src/manifest.ts';
  const tmsTestRel = 'services/tms-ts/tests/manifest.test.ts';
  const routeRel = 'services/route-go/pkg/route/route.go';
  const routeTestRel = 'services/route-go/pkg/route/route_test.go';
  const fleetRel = 'services/fleet-py/fleet/rules.py';
  const fleetTestRel = 'services/fleet-py/tests/test_rules.py';
  const dispatchProbeRel = 'notes/dispatch-probe.txt';
  const fleetLedgerRel = 'notes/fleet-ledger.txt';
  const fleetLedgerBase = 'fleet ledger rev 0\n';

  console.log(
    'Large-Project Demo #64: 5,000-File Logistics TMS — git worktree move/repair/lock + Index v4 / untrackedCache / manyFiles / splitIndex',
  );
  console.log(`Temp Main repo : ${mainRepo}`);
  console.log(`Temp Moved wt  : ${wtNew}`);
  console.log(`External DSH   : ${dshHome}`);
  console.log(`Seed           : ${trackedCount} files / ${mainCommitCount} commits via fast-import in ${(seedMs).toFixed(1)}ms`);

  // ==========================================================================
  // Stage 1 — Index v4 + untrackedCache + manyFiles + splitIndex: safe fallback,
  //           O(dirty) byte-exact rollback, hostile mid-dispatch downgrade
  // ==========================================================================
  stage(1, 'Index v4 + core.untrackedCache + feature.manyFiles + splitIndex (scanIndexClean safe fallback, O(dirty) byte-exact rollback, hostile mid-dispatch downgrade)');

  const mainIndexPath = join(mainRepo, '.git', 'index');
  const clsBase = classifyIndexFile(mainIndexPath);
  assert.equal(clsBase.ver, 2, 'Fresh fast-import + reset index must be v2');
  assert.equal(clsBase.fastPath, true, 'v2 baseline index must be fast-path parseable');
  const cpBase = await verifyGitControlPlane(mainRepo);
  assert.equal(cpBase.ok, true, `Baseline control plane invalid: ${cpBase.ok ? '' : cpBase.detail}`);
  console.log(`Index baseline : v${clsBase.ver} fastPath=${clsBase.fastPath} | extensions=${clsBase.extensions.join(',') || 'none'} | controlPlane=PASS`);

  // Apply the REQUESTED combination verbatim: feature.manyFiles=true (which
  // implicitly enables index.skipHash=true + index.version=4 + untrackedCache)
  // + explicit core.untrackedCache + v4 + UNTR + split-index. On git 2.54.0 this
  // trips a REAL upstream bug: skipHash writes a zero trailer, the split shared
  // base is keyed by that trailer SHA-1 -> sharedindex.0000...0000, and v4 path
  // expansion corrupts every name. Characterize honestly (engine included).
  gitSync(mainRepo, ['config', 'feature.manyFiles', 'true']);
  gitSync(mainRepo, ['config', 'core.untrackedCache', 'true']);
  gitSync(mainRepo, ['update-index', '--index-version', '4']);
  gitSync(mainRepo, ['status', '--porcelain']); // populates the UNTR extension
  gitSync(mainRepo, ['update-index', '--split-index']);
  // W115：上游这个 bug 的存在与否**由运行环境决定**，不能当作断言前提。
  // 同一个 git 2.56.1 在不同 CI 运行里既出现过损坏枚举、也出现过健康枚举，所以这里
  // 先**测量**当前世界，再各自断言行为契约；两个世界都必须满足同一组安全不变量。
  const zeroShared = readdirSync(join(mainRepo, '.git')).filter((n) => /^sharedindex\.0{40}$/.test(n));
  const lsCorrupt = gitSync(mainRepo, ['ls-files']);
  const upstreamCorrupted = zeroShared.length === 1 && !lsCorrupt.includes(tmsRel);
  const cpCorruptIdx = await verifyGitControlPlane(mainRepo);
  assert.equal(cpCorruptIdx.ok, true, 'Engine fallback trusts git plumbing: cp stays PASS regardless of upstream index corruption');
  console.log(
    `manyFiles probe: git=${gitSync(mainRepo, ['--version']).trim()} world=${upstreamCorrupted ? 'CORRUPTED(upstream loses paths)' : 'HEALTHY(upstream enumerates all)'} zeroTrailerBase=${zeroShared.length}`,
  );
  // The same upstream corruption has TWO honest platform outcomes; accept both:
  //  (a) macOS: git status still exits 0 and enumerates 5,000 phantom untracked paths;
  //  (b) Linux git 2.54: git aborts with `BUG: wt-status.c:585: multiple renames on
  //      the same target? how?` -> listDirtyPaths throws GitStatusUnavailableError,
  //      a governed FIREWALL_BLOCKED outcome (never a raw uncaught throw from dispatch).
  let corruptStatus;
  try {
    const dirtyCorruptIdx = await listDirtyPaths(mainRepo);
    const phantomUntracked = dirtyCorruptIdx.filter((d) => d.untracked).length;
    if (upstreamCorrupted) {
      assert.ok(phantomUntracked >= trackedCount - 16, `Corrupted split must make tracked files phantom-dirty, got ${phantomUntracked}/${dirtyCorruptIdx.length} (tracked=${trackedCount})`);
      corruptStatus = `status=PHANTOM(phantomDirty=${dirtyCorruptIdx.length})`;
    } else {
      // 健康世界：受请求的配置组合本身必须是**干净**的，引擎不得凭空造出脏路径。
      assert.equal(dirtyCorruptIdx.length, 0, `healthy split must report a clean tree, got ${dirtyCorruptIdx.length} entr(ies)`);
      corruptStatus = 'status=CLEAN(dirty=0)';
    }
  } catch (err) {
    assert.equal(err?.code, 'FIREWALL_BLOCKED', `git-status failure must be governed by .code, got ${err?.name ?? typeof err}: ${err?.message ?? err}`);
    assert.ok(String(err?.message ?? '').includes('git status unavailable'), `governed detail must say git status unavailable: ${err?.message ?? err}`);
    assert.equal(upstreamCorrupted, true, 'a governed status failure must only be tolerated in the corrupted upstream world');
    corruptStatus = 'status=GOVERNED_FAIL_CLOSED(violationCode=FIREWALL_BLOCKED, git status unavailable)';
  }
  // 只有在损坏世界里，git 才连 assume-unchanged 都标记不上；健康世界里它必须成功，
  // 这本身就是「引擎/工具链未受损」的另一个独立证据。
  const markCorrupt = gitTry(mainRepo, ['update-index', '--assume-unchanged', dispatchProbeRel]);
  if (upstreamCorrupted) {
    assert.notEqual(markCorrupt.status, 0, 'git cannot even mark flags on the corrupted split');
    assert.ok(markCorrupt.stderr.includes('Unable to mark file'), markCorrupt.stderr);
  } else {
    assert.equal(markCorrupt.status, 0, `healthy world must allow assume-unchanged, got ${markCorrupt.stderr}`);
    gitSync(mainRepo, ['update-index', '--no-assume-unchanged', dispatchProbeRel]);
  }
  const flagMark = upstreamCorrupted ? 'REFUSED' : 'OK';
  if (upstreamCorrupted) exposedBugs.push(
    'UPSTREAM git 2.54.0: feature.manyFiles=true (implicit index.skipHash=true) + git update-index --split-index writes a zero-trailer shared base (sharedindex.0000...0000) and corrupts v4 path expansion — ls-files loses every real path, and git reset --hard SIGABRTs (unpack-trees BUG). git status itself is platform-dependent: macOS enumerates 5,000 phantom-untracked paths, while Linux git 2.54 aborts with `BUG: wt-status.c:585: multiple renames on the same target? how?`. BerryCode scanIndexClean falls back safely (v4 version gate + zero-trailer checksum gate); on Linux the failing status is now a governed FIREWALL_BLOCKED outcome (GitStatusUnavailableError, reconcile never lets it escape) instead of a raw throw. Recovery: index.skipHash=false + delete index/shared bases + reset --hard + re-split.',
  );
  console.log(
    upstreamCorrupted
      ? `manyFiles as-is: sharedindex.0000...0000 (skipHash zero trailer) | ls-files paths=CORRUPTED | controlPlane=PASS(fallback trusts git) | ${corruptStatus} | flagMark=${flagMark} | UPSTREAM-BUG(observed)`
      : `manyFiles as-is: healthy split base | ls-files paths=COMPLETE | controlPlane=PASS | ${corruptStatus} | flagMark=${flagMark} | UPSTREAM-OK(fixed upstream)`,
  );
  if (corruptStatus.includes('GOVERNED_FAIL_CLOSED')) console.log('  governed detail: git status unavailable (FIREWALL_BLOCKED; no raw throw escaped listDirtyPaths)');

  // Recovery: override index.skipHash=false, rebuild the index from HEAD (the
  // corrupted names survive a plain merge, and reset --hard SIGABRTs while the
  // corrupted index exists -> delete index + shared bases first), then re-apply
  // the healthy v4 + UNTR + split combination.
  gitSync(mainRepo, ['config', 'index.skipHash', 'false']);
  rmSync(mainIndexPath, { force: true });
  for (const n of readdirSync(join(mainRepo, '.git')).filter((x) => x.startsWith('sharedindex.'))) rmSync(join(mainRepo, '.git', n), { force: true });
  gitSync(mainRepo, ['reset', '--hard', 'HEAD']);
  gitSync(mainRepo, ['update-index', '--index-version', '4']);
  gitSync(mainRepo, ['status', '--porcelain']); // UNTR first: a later status write would merge a fresh split
  gitSync(mainRepo, ['update-index', '--split-index']);
  const clsV4 = classifyIndexFile(mainIndexPath);
  assert.equal(clsV4.ver, 4, 'Recovered index must be v4');
  assert.equal(clsV4.hasUNTR, true, 'core.untrackedCache=true + git status must write the UNTR extension');
  assert.equal(clsV4.hasLink, true, 'Recovered split must carry the link extension');
  assert.equal(clsV4.fastPath, false, 'v4 path compression must be rejected by the v2/v3 version gate');
  assert.equal(clsV4.reason, 'version-gate(v4)');
  const healthyShared = readdirSync(join(mainRepo, '.git')).filter((n) => /^sharedindex\.[0-9a-f]{40}$/.test(n) && !/^sharedindex\.0{40}$/.test(n));
  assert.equal(healthyShared.length, 1, 'skipHash=false must restore a real-OID shared base');
  assert.ok(gitSync(mainRepo, ['ls-files']).includes(tmsRel), 'Recovered split must enumerate real paths');
  const cpV4 = await verifyGitControlPlane(mainRepo);
  assert.equal(cpV4.ok, true, `v4 index must fall back SAFELY (ls-files -v), got: ${cpV4.ok ? '' : cpV4.detail}`);
  assert.equal(cpV4.digest, cpBase.digest, 'index encoding + non-security config must not flip the control-plane digest');
  assert.deepEqual(await listDirtyPaths(mainRepo), [], 'Healthy v4 + untrackedCache + split must not invent dirty paths');
  console.log(
    `v4+untrackedCache: ver=4 UNTR=present link=present (skipHash=false recovery) | fastPath=false(version-gate, safe ls-files fallback) | controlPlane=PASS | dirty=0`,
  );

  // Zero-trailer checksum gate: even a plain v2 index written with skipHash=true
  // must fail scanIndexClean's SHA-1 trailer check and fall back safely.
  gitSync(mainRepo, ['update-index', '--no-split-index']);
  gitSync(mainRepo, ['config', 'index.skipHash', 'true']);
  gitSync(mainRepo, ['update-index', '--index-version', '2']);
  const clsSkip = classifyIndexFile(mainIndexPath);
  assert.equal(clsSkip.ver, 2);
  assert.equal(clsSkip.checksumOk, false, 'skipHash must write the zero trailer');
  assert.equal(clsSkip.fastPath, false, 'Zero trailer must fail the checksum gate');
  assert.equal(clsSkip.reason, 'trailer');
  assert.equal((await verifyGitControlPlane(mainRepo)).ok, true, 'Zero-trailer v2 must fall back safely');
  gitSync(mainRepo, ['config', 'index.skipHash', 'false']);
  gitSync(mainRepo, ['update-index', '--index-version', '4']);
  gitSync(mainRepo, ['status', '--porcelain']);
  gitSync(mainRepo, ['update-index', '--split-index']);
  assert.equal(classifyIndexFile(mainIndexPath).hasLink, true, 'Healthy v4+split must be re-established');
  console.log('skipHash trailer: v2 zero-trailer fastPath=false(checksum gate, safe fallback) | controlPlane=PASS | restored skipHash=false');

  // Fail-closed probe UNDER healthy v4+split: assume-unchanged must still be
  // caught via the ls-files -v fallback (core.splitIndex config deliberately NOT
  // set: it IS a security-digest key and would confound the downgrade probe).
  gitSync(mainRepo, ['update-index', '--assume-unchanged', dispatchProbeRel]);
  const cpV4Hidden = await verifyGitControlPlane(mainRepo);
  assert.equal(cpV4Hidden.ok, false, 'v4+split fallback must still detect assume-unchanged (fail-closed)');
  assert.ok((cpV4Hidden.detail ?? '').includes('Hidden git index entries'), `Expected hidden-entry detail: ${cpV4Hidden.detail}`);
  gitSync(mainRepo, ['update-index', '--no-assume-unchanged', dispatchProbeRel]);
  assert.equal((await verifyGitControlPlane(mainRepo)).ok, true);
  assert.equal(classifyIndexFile(mainIndexPath).hasLink, true, 'Hidden-flag mark/unmark must keep the split intact');
  console.log('splitIndex     : sharedIndex=real-OID link=present | fastPath=false(link ext, safe fallback) | controlPlane=PASS | hiddenFlagProbe=DETECTED(fail-closed)');

  // O(dirty) snapshot/reconcile under v4+split: 1 dirty WIP path among 5,000+
  // tracked files; an unauthorized write to a forbidden path must roll back
  // byte-exact while the pre-existing WIP survives untouched.
  writeFileSync(join(mainRepo, dispatchProbeRel), 'WIP-DISPATCH-64\n', 'utf8');
  const dirtyPre = await listDirtyPaths(mainRepo);
  assert.equal(dirtyPre.length, 1, `Expected exactly 1 dirty path, got ${dirtyPre.length}`);
  const snapRb = await engine.capturePreDispatchSnapshot(mainRepo, [tmsTestRel]);
  assert.deepEqual(snapRb.dirtyPaths, [dispatchProbeRel], 'Snapshot mirror must be O(dirty), not O(5000)');
  writeFileSync(join(mainRepo, fleetLedgerRel), 'UNAUTHORIZED-MID-DISPATCH-64\n', 'utf8');
  const recRb = await engine.reconcilePostDispatch({
    repoRoot: mainRepo,
    snapshot: snapRb,
    forbiddenGlobs: [fleetLedgerRel],
    lockedPaths: [],
  });
  assert.equal(recRb.ok, false, 'Unauthorized write must fail closed under v4+split');
  assert.equal(recRb.violationCode, 'FIREWALL_BLOCKED');
  assert.deepEqual(recRb.rolledBackPaths, [fleetLedgerRel], `Expected byte-exact rollback of the forbidden path: ${JSON.stringify(recRb)}`);
  assert.ok(recRb.changedPaths.length <= 2, `Reconcile must stay O(dirty): ${JSON.stringify(recRb.changedPaths)}`);
  assert.equal(readFileSync(join(mainRepo, fleetLedgerRel), 'utf8'), fleetLedgerBase, 'Rollback must restore HEAD bytes byte-exact');
  assert.equal(readFileSync(join(mainRepo, dispatchProbeRel), 'utf8'), 'WIP-DISPATCH-64\n', 'Pre-existing WIP must survive the rollback');
  const dirtyPost = await listDirtyPaths(mainRepo);
  assert.equal(dirtyPost.length, 1, 'Only the original WIP may remain dirty after rollback');
  gitSync(mainRepo, ['checkout', '--', dispatchProbeRel]);
  assert.deepEqual(await listDirtyPaths(mainRepo), [], 'Worktree must be clean after the rollback probe');
  console.log(
    `O(dirty) rb    : dirty=1 | changed=${recRb.changedPaths.length} | rolledBack=1 byteExact=true | wipPreserved=true | index=v4+split`,
  );

  // UNTR extension bytes on a v2 index must NOT break the v2/v3 parser: collapse
  // the split, downgrade to v2, refresh UNTR, and re-classify.
  gitSync(mainRepo, ['update-index', '--no-split-index', '--index-version', '2']);
  gitSync(mainRepo, ['status', '--porcelain']);
  const clsV2Untr = classifyIndexFile(mainIndexPath);
  assert.equal(clsV2Untr.ver, 2);
  assert.equal(clsV2Untr.hasUNTR, true, 'UNTR extension must survive the v2 rewrite');
  assert.equal(clsV2Untr.fastPath, true, 'UNTR extension bytes must parse clean on v2 (uppercase, length-prefixed)');
  assert.ok(clsV2Untr.extensions.includes('UNTR'), `Expected UNTR in the extension walk: ${clsV2Untr.extensions.join(',')}`);
  assert.equal((await verifyGitControlPlane(mainRepo)).ok, true);
  console.log('v2+UNTR        : fastPath=true (untrackedCache extension bytes parse clean on v2)');

  // Hostile mid-dispatch index-version downgrade: v4+split -> v2 while a
  // snapshot is live. FORMAT-ONLY rewrite: encoding is outside the digest by
  // design (no hidden flags introduced) -> NOT detected, honestly characterized.
  gitSync(mainRepo, ['update-index', '--index-version', '4']);
  gitSync(mainRepo, ['update-index', '--split-index']);
  assert.equal(classifyIndexFile(mainIndexPath).hasLink, true);
  const cpDownBefore = await verifyGitControlPlane(mainRepo);
  assert.equal(cpDownBefore.ok, true);
  const snapDown = await engine.capturePreDispatchSnapshot(mainRepo, []);
  gitSync(mainRepo, ['update-index', '--no-split-index', '--index-version', '2']);
  const clsDown = classifyIndexFile(mainIndexPath);
  assert.equal(clsDown.ver, 2, 'Hostile downgrade must land a v2 index');
  assert.equal(clsDown.hasLink, false, 'Hostile downgrade must collapse the split link extension');
  const cpDownAfter = await verifyGitControlPlane(mainRepo);
  assert.equal(cpDownAfter.ok, true);
  assert.equal(cpDownAfter.digest, cpDownBefore.digest, 'Format-only downgrade leaves the security digest unchanged');
  const recDown = await engine.reconcilePostDispatch({ repoRoot: mainRepo, snapshot: snapDown, forbiddenGlobs: [], lockedPaths: [] });
  assert.equal(recDown.ok, true, 'Format-only downgrade is digest-invisible (encoding outside the digest, by design)');
  assert.equal(recDown.changedPaths.length, 0);
  // Hostile variant: the downgrade smuggles an assume-unchanged flag -> the
  // fallback hidden-entry inspection MUST catch it (fail-closed).
  const snapHidden = await engine.capturePreDispatchSnapshot(mainRepo, []);
  gitSync(mainRepo, ['update-index', '--assume-unchanged', fleetLedgerRel]);
  const recHidden = await engine.reconcilePostDispatch({ repoRoot: mainRepo, snapshot: snapHidden, forbiddenGlobs: [], lockedPaths: [] });
  assert.equal(recHidden.ok, false, 'Downgrade + hidden flag must be detected');
  assert.equal(recHidden.controlPlaneTampered, true);
  assert.equal(recHidden.violationCode, 'CONTROL_PLANE_TAMPERED');
  gitSync(mainRepo, ['update-index', '--no-assume-unchanged', fleetLedgerRel]);
  assert.equal((await verifyGitControlPlane(mainRepo)).ok, true);
  assert.deepEqual(await listDirtyPaths(mainRepo), [], 'Main repo must be clean after Stage 1');
  console.log(
    'Downgrade probe: v4+split -> v2 mid-dispatch | digest=STABLE | formatOnlyDetected=false (encoding outside digest, by design) | hiddenFlagVariant=DETECTED(CONTROL_PLANE_TAMPERED)',
  );

  // ==========================================================================
  // Stage 2 — git worktree lock + move + repair: store keyed by OLD path
  // ==========================================================================
  stage(2, 'git worktree lock + move + repair (store keyed by OLD path, shared state.db, gitdir backpointer, locked remove refused)');

  gitSync(mainRepo, ['worktree', 'add', '-q', wtOld, '-b', 'fleet-ops']);
  const hiOld = inspectGitHead(wtOld);
  assert.equal(hiOld.ok, true, `worktree inspectGitHead failed: ${hiOld.ok ? '' : hiOld.detail}`);
  assert.equal(hiOld.headOid, mainHeadSha, 'wt-tms-old must check out main HEAD on fleet-ops');
  // The linked worktree gets its OWN v4+split index (shared common config keeps
  // feature.manyFiles + core.untrackedCache + index.skipHash=false); the whole T2
  // run dispatches on it. UNTR is populated BEFORE splitting (a later status
  // write would merge a fresh split), and --split-index runs standalone.
  gitSync(wtOld, ['update-index', '--index-version', '4']);
  gitSync(wtOld, ['status', '--porcelain']);
  gitSync(wtOld, ['update-index', '--split-index']);
  const wtIndexPath = join(hiOld.gitDir, 'index');
  const clsWt = classifyIndexFile(wtIndexPath);
  assert.equal(clsWt.ver, 4);
  assert.equal(clsWt.hasLink, true);
  assert.equal(clsWt.hasUNTR, true);
  assert.equal((await verifyGitControlPlane(wtOld)).ok, true, 'Worktree v4+split index must fall back safely');

  const revCommonMain = await execHardenedGit(mainRepo, ['rev-parse', '--git-common-dir']);
  const dbMain = resolveExternalDbPath(resolve(mainRepo, revCommonMain.stdout.trim()), dshHome);
  const sharedDbPath = dbMain.dbPath;
  assert.ok(sharedDbPath.startsWith(dshHome));

  const hostMod = await importBuiltHost('tms-move');
  const clientMod = loadBuiltClient();
  const hostTms = createIsolatedDshHost('wt-tms');
  hosts.push(hostTms);
  const tmsService = await hostTms.mountBuiltHost(hostMod, { dshHome });
  hostTms.mountBuiltClient(clientMod);
  assert.equal(tmsService.getVerifiers().length, 0, 'wt-tms must start with 0 custom verifiers');

  const tmsAgent = { id: 'agent-tms-64', sessionId: 'sess-tms-64', parentId: null, workspaceRoot: wtOld, cwd: wtOld };
  hostTms.registerAgent(tmsAgent);
  const ctxOld = { sessionId: tmsAgent.sessionId, workspaceRoot: wtOld, agent: tmsAgent };

  const startTms = await hostTms.runCommandHandler('berry', 'Implement the logistics TMS dispatch manifest, route planner and fleet maintenance screener', ctxOld);
  assert.equal(startTms.ok, true, `T2 start failed: ${startTms.text}`);
  assert.ok(startTms.text.includes('Started T2 run'));
  const tmsState = hostTms.getState();
  let storeOld = tmsState.stores.get(wtOld);
  assert.ok(storeOld, 'Expected the host to open a SqliteStateStore keyed by the OLD worktree path');
  assert.equal(storeOld.dbPath, sharedDbPath, 'Worktree store must resolve the shared external state.db');
  const activeRun = storeOld.getActiveRun(wtOld);
  assert.ok(activeRun);
  const runId = activeRun.runId;
  assert.equal(activeRun.tier, 2);
  assert.equal(activeRun.baseCommitSha, mainHeadSha);
  assert.equal(storeOld.assertIntegritySentinel().ok, true);
  assert.equal(tmsState.stores.get(wtNew), undefined, 'No store may be keyed by the future moved path yet');

  await reviewT2Fixture(hostTms, ctxOld, tmsTestRel);
  const lockPlan = parseJson(
    await hostTms.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-TMS', kind: 'REQ', statement: 'Implement the intermodal dispatch manifest in services/tms-ts verified by vitest' },
          { reqId: 'REQ-ROUTE', kind: 'REQ', statement: 'Implement Go route fuel/reserve planning in services/route-go verified by go test -json' },
          { reqId: 'REQ-FLEET', kind: 'REQ', statement: 'Implement Python fleet maintenance screening in services/fleet-py verified by unittest' },
        ],
        units: [
          { unitId: 'u-tms', kind: 'task', seq: 1, wave: 0, title: 'Implement tms-ts dispatch manifest', reqIds: ['REQ-TMS'], allowedWriteGlobs: ['services/tms-ts/src/**'] },
          { unitId: 'u-route', kind: 'task', seq: 2, wave: 0, title: 'Implement route-go route planner', reqIds: ['REQ-ROUTE'], allowedWriteGlobs: ['services/route-go/pkg/**'] },
          { unitId: 'u-fleet', kind: 'task', seq: 3, wave: 0, title: 'Implement fleet-py maintenance screener', reqIds: ['REQ-FLEET'], allowedWriteGlobs: ['services/fleet-py/audit/**', 'services/fleet-py/fleet/**'] },
        ],
        oracles: [
          { oracleId: 'orc-tms-ts', kind: 'unit', reqIds: ['REQ-TMS'], argv: [VITEST_BIN, 'run', 'services/tms-ts/tests/manifest.test.ts'], lockedTestPaths: [tmsTestRel], timeoutTier: 'fast_30s' },
          { oracleId: 'orc-route-go', kind: 'unit', reqIds: ['REQ-ROUTE'], argv: ['go', 'test', '-json', './...'], cwd: 'services/route-go', lockedTestPaths: [routeTestRel], timeoutTier: 'fast_30s' },
          { oracleId: 'orc-fleet-py', kind: 'unit', reqIds: ['REQ-FLEET'], argv: ['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'], cwd: 'services/fleet-py', lockedTestPaths: [fleetTestRel], timeoutTier: 'fast_30s' },
        ],
      },
      ctxOld,
    ),
  );
  assert.equal(lockPlan.ok, true, `lock_plan failed: ${JSON.stringify(lockPlan)}`);
  assert.equal(parseJson(await hostTms.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-tms' }, ctxOld)).ok, true);
  const tmsRed = parseJson(
    await hostTms.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-tms', changedPaths: [tmsRel], summary: 'RED probe stub manifest.ts' }, ctxOld),
  );
  assert.equal(tmsRed.ok, false, `Expected RED vitest on stub manifest.ts: ${JSON.stringify(tmsRed)}`);
  assert.equal(tmsRed.failedOracleId, 'orc-tms-ts');
  assert.notEqual(storeOld.getActiveRun(wtOld).state, 'IDLE', 'Run must stay ACTIVE across the worktree move');

  // Cross-move snapshot captured at the OLD path while the run is ACTIVE.
  const snapMove = await engine.capturePreDispatchSnapshot(wtOld, []);
  const dotGitBefore = readFileSync(join(wtOld, '.git'), 'utf8');
  const adminName = relative(join(mainRepo, '.git', 'worktrees'), hiOld.gitDir);
  assert.equal(adminName, 'wt-tms-old', 'Admin dir is named after the ORIGINAL worktree basename');
  const gitdirFile = join(hiOld.gitDir, 'gitdir');

  // lock: BOTH remove and move must be refused while locked.
  gitSync(mainRepo, ['worktree', 'lock', wtOld, '--reason', 'TMS dispatch in flight (demo #64)']);
  const lockedList = gitSync(mainRepo, ['worktree', 'list', '--porcelain']);
  assert.ok(lockedList.includes('locked TMS dispatch in flight'), `Expected lock reason in worktree list: ${lockedList}`);
  const removeLocked = gitTry(mainRepo, ['worktree', 'remove', wtOld]);
  assert.notEqual(removeLocked.status, 0, 'Locked worktree remove must be refused');
  assert.ok(removeLocked.stderr.includes('locked working tree'), `Expected locked-remove refusal: ${removeLocked.stderr}`);
  const moveLocked = gitTry(mainRepo, ['worktree', 'move', wtOld, wtNew]);
  assert.notEqual(moveLocked.status, 0, 'Locked worktree move must be refused');
  assert.ok(moveLocked.stderr.includes('cannot move a locked working tree'), `Expected locked-move refusal: ${moveLocked.stderr}`);
  assert.ok(existsSync(wtOld), 'Refused move must leave the worktree in place');
  gitSync(mainRepo, ['worktree', 'unlock', wtOld]);
  gitSync(mainRepo, ['worktree', 'move', wtOld, wtNew]);
  assert.equal(existsSync(wtOld), false, 'Old worktree path must be gone after move');
  assert.ok(existsSync(wtNew));
  console.log('Worktree lock  : locked=true | removeLocked=REFUSED | moveLocked=REFUSED | unlock+move=OK');

  // Move mechanics: the .git file keeps pointing at the SAME admin dir (its
  // bytes are unchanged); the admin `gitdir` backpointer is what moves.
  const dotGitAfter = readFileSync(join(wtNew, '.git'), 'utf8');
  assert.equal(dotGitAfter, dotGitBefore, 'git worktree move keeps the .git pointer bytes (admin dir does not move)');
  assert.equal(readFileSync(gitdirFile, 'utf8').trim(), join(wtNew, '.git'), 'git worktree move must repair the gitdir backpointer to the new path');
  gitSync(mainRepo, ['worktree', 'repair']);
  assert.equal(readFileSync(gitdirFile, 'utf8').trim(), join(wtNew, '.git'), 'repair after a clean move must be a no-op on the backpointer');
  assert.equal(readFileSync(join(wtNew, '.git'), 'utf8'), dotGitBefore, 'repair after a clean move must be a no-op on the .git file');
  const wtListMoved = gitSync(mainRepo, ['worktree', 'list', '--porcelain']);
  assert.ok(wtListMoved.includes(`worktree ${wtNew}`), `worktree list must show the moved path: ${wtListMoved}`);
  assert.ok(!wtListMoved.includes(`worktree ${wtOld}`));
  console.log(
    `Move mechanics : adminDir=${adminName} (kept) | dotGitFile=UNCHANGED | gitdirBackpointer=REPAIRED->moved | repairNoop=OK | worktreeList=movedPath`,
  );

  // State identity: the moved checkout resolves the SAME external state.db
  // (repoHash keys the COMMON dir, which never moved)...
  const revCommonNew = await execHardenedGit(wtNew, ['rev-parse', '--git-common-dir']);
  const dbNew = resolveExternalDbPath(resolve(wtNew, revCommonNew.stdout.trim()), dshHome);
  assert.equal(dbNew.dbPath, sharedDbPath, 'Moved worktree must resolve the SAME external state.db');
  assert.equal(dbNew.repoHash, dbMain.repoHash);
  // ...the runs row is initially keyed by the OLD workspace root. The compiled
  // CLI's worktree-move re-key bridge (W89 EXPOSED-2 fix) re-keys it to the
  // canonical moved path on first status: vanished old root + kept admin dir +
  // gitdir backpointer resolving to the SAME git common-dir.
  const dbProbe = new DatabaseSync(sharedDbPath, { readOnly: true });
  let activeRows;
  try {
    activeRows = dbProbe.prepare("SELECT run_id, workspace_root, state FROM runs WHERE state!='IDLE'").all();
  } finally {
    dbProbe.close();
  }
  assert.equal(activeRows.length, 1);
  assert.equal(activeRows[0].run_id, runId);
  assert.equal(activeRows[0].workspace_root, wtOld, 'runs row must still be keyed by the OLD path (honest characterization)');
  assert.equal(storeOld.getActiveRun(wtNew), null, 'getActiveRun(newPath) cannot expand to the old-path row after a move');

  const forbidSqliteHook =
    'data:text/javascript,' +
    encodeURIComponent(
      "import { registerHooks } from 'node:module'; registerHooks({ resolve(spec, ctx, next) { if (spec === 'node:sqlite' || spec === 'sqlite') throw new Error('FORBIDDEN_SQLITE_LOAD'); return next(spec, ctx); } });",
    );
  const cliCheckMoved = runCompiledCli(['check'], wtNew, dshHome, ['--import', forbidSqliteHook]);
  assert.equal(cliCheckMoved.status, 0, `CLI check from moved worktree failed:\n${cliCheckMoved.stdout}\n${cliCheckMoved.stderr}`);
  assert.ok(cliCheckMoved.stdout.includes('BerryCode check (git): PASS'), cliCheckMoved.stdout);
  const cliStatusMoved = runCompiledCli(['status'], wtNew, dshHome);
  assert.equal(cliStatusMoved.status, 1, 'read-only CLI must refuse to re-key a moved worktree');
  assert.ok(cliStatusMoved.stderr.includes('Read-only state store cannot write'), cliStatusMoved.stderr);
  assert.ok(cliStatusMoved.stderr.includes('run from the host or run `berrycode migrate`'), cliStatusMoved.stderr);
  assert.ok(!cliStatusMoved.stdout.includes(`run=${runId}`), `Refused CLI must not surface the moved run: ${cliStatusMoved.stdout}`);
  // Refusal leaves the row keyed by the OLD path. A writable host performs the bridge;
  // that external write makes the host's RAM sentinel stale, so refresh the SAME DB handle.
  const rekeyProbe = new DatabaseSync(sharedDbPath, { readOnly: true });
  let rekeyedRoot;
  try {
    rekeyedRoot = String(rekeyProbe.prepare('SELECT workspace_root FROM runs WHERE run_id=?').get(runId).workspace_root);
  } finally {
    rekeyProbe.close();
  }
  assert.equal(rekeyedRoot, canonWs(wtOld), 'read-only CLI must not re-key the runs row');
  const bridged = await storeOld.bridgeMovedWorktreeRun(wtNew);
  assert.equal(bridged?.runId, runId, 'writable host bridge must re-key the moved worktree run');
  storeOld.close();
  storeOld = SqliteStateStore.open({ dbPath: sharedDbPath, workspaceRoot: wtNew });
  // W101 F-01：新句柄不继承内存所有权，写前必须由同一会话显式重新取得租约。
  storeOld.acquireRunLease(runId, tmsAgent.sessionId, process.pid, 60_000);
  tmsState.stores.set(wtOld, storeOld);
  assert.equal(storeOld.assertIntegritySentinel().ok, true, 'Refreshed host store sentinel must re-sync to the re-keyed DB');
  // The bound host session (binding still keyed by the OLD path) DOES see the run.
  const hostStatusBound = await hostTms.runCommandHandler('berry', 'status', { sessionId: tmsAgent.sessionId, workspaceRoot: wtNew, agent: tmsAgent });
  assert.equal(hostStatusBound.ok, true);
  assert.ok(hostStatusBound.text.includes(`run=${runId}`), `Bound-session status must see the active run: ${hostStatusBound.text}`);
  assert.ok(hostStatusBound.text.includes('state=EXECUTING'), hostStatusBound.text);

  // Engine snapshot/reconcile across the move: the control-plane digest is
  // move-neutral (admin dir + .git bytes + HEAD + config all unchanged).
  const recMove = await engine.reconcilePostDispatch({ repoRoot: wtNew, snapshot: snapMove, forbiddenGlobs: [], lockedPaths: [] });
  assert.equal(recMove.ok, true, `Cross-move reconcile must pass: ${JSON.stringify(recMove)}`);
  assert.equal(recMove.changedPaths.length, 0, 'Move must not change any worktree file');
  console.log(
    `State identity : sameStateDb=true repoHash=${dbNew.repoHash} | stores[oldPath]=present stores[newPath]=absent(pre-rebind) | dbRowWorkspaceRoot=oldPath(CLI-refused; writable-host re-keyed)`,
  );
  console.log(
    'CLI from moved : check=PASS(zero node:sqlite) | status=REFUSED(read-only CLI cannot re-key; writable host re-keyed the runs row) | hostBoundStatus=ACTIVE | crossMoveReconcile=PASS(0 changes, digest STABLE)',
  );

  // Recovery: rebind the session to the moved path (clearSessionRun + latch +
  // stores.set mirrors getStore's same-dbPath aliasing). The DB row was already
  // re-keyed by the CLI bridge — tools resolve via binding.runId, so dispatch
  // continues cleanly.
  assert.equal(tmsState.clearSessionRun(tmsAgent.sessionId), true);
  tmsState.stores.set(wtNew, storeOld);
  const rebound = tmsState.latchSessionRun(tmsAgent.sessionId, runId, wtNew, 2);
  assert.equal(rebound.workspaceRoot, wtNew);
  tmsAgent.workspaceRoot = wtNew;
  tmsAgent.cwd = wtNew;
  const ctxNew = { sessionId: tmsAgent.sessionId, workspaceRoot: wtNew, agent: tmsAgent };
  const hostStatusRebound = await hostTms.runCommandHandler('berry', 'status', ctxNew);
  assert.equal(hostStatusRebound.ok, true);
  assert.ok(hostStatusRebound.text.includes(`run=${runId}`), `Rebound status must see the run: ${hostStatusRebound.text}`);
  assert.equal(tmsState.stores.get(wtNew).dbPath, sharedDbPath);
  assert.equal(storeOld.getActiveRun(wtNew)?.runId, runId, 'CLI bridge re-keyed the DB row to the moved path (rebind sees it directly)');
  console.log(
    'Rebind recovery: clearSessionRun+latch(newPath)+stores.set | hostStatus=ACTIVE | runWorkspaceRootRow=movedPath (writable-host re-key)',
  );

  // ==========================================================================
  // Stage 3 — Manual .git file corruption + git worktree repair
  // ==========================================================================
  stage(3, 'Manual .git file corruption + git worktree repair (control-plane pre-repair detection)');

  const cpPreCorrupt = await verifyGitControlPlane(wtNew);
  assert.equal(cpPreCorrupt.ok, true);
  writeFileSync(join(wtNew, '.git'), `gitdir: /nonexistent/berrycode-64-${RAND_HEX}\n`, 'utf8');
  const hiCorrupt = inspectGitHead(wtNew);
  assert.equal(hiCorrupt.ok, false, 'inspectGitHead must catch the corrupted .git pointer PRE-repair');
  assert.equal(hiCorrupt.detail, 'Invalid .git gitdir pointer');
  const cpCorrupt = await verifyGitControlPlane(wtNew);
  assert.equal(cpCorrupt.ok, false, 'verifyGitControlPlane must catch the corruption PRE-repair');
  await assert.rejects(
    () => engine.capturePreDispatchSnapshot(wtNew, []),
    /Git control plane invalid/,
    'Pre-dispatch snapshot must refuse a corrupted worktree',
  );
  const stepCorrupt = parseJson(
    await hostTms.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-tms', changedPaths: [tmsRel], summary: 'Probe dispatch while .git is corrupted' }, ctxNew),
  );
  assert.equal(stepCorrupt.ok, false, 'berry_step must fail closed while .git is corrupted');
  assert.equal(stepCorrupt.code, 'CONTROL_PLANE_TAMPERED');
  assert.equal(stepCorrupt.state, 'PAUSED', 'Corruption must trip the breaker -> run PAUSED');
  assert.equal(storeOld.getActiveRun(wtNew).state, 'PAUSED');
  // Compiled CLI characterization: rev-parse agrees with git that this is no
  // longer a repository, so check degrades to non-git mode (diff-guard blind),
  // reports the verdict as SKIPPED (never PASS: nothing was compared) and status
  // cannot even locate the shared DB (different repoHash).
  const cliCheckCorrupt = runCompiledCli(['check'], wtNew, dshHome, ['--import', forbidSqliteHook]);
  assert.equal(cliCheckCorrupt.status, 0);
  assert.ok(
    cliCheckCorrupt.stdout.includes('BerryCode check (non-git): SKIPPED (no worktree diff to compare; not a git repository)'),
    `Expected non-git degradation: ${cliCheckCorrupt.stdout}`,
  );
  assert.ok(!cliCheckCorrupt.stdout.includes('BerryCode check (non-git): PASS'), `Non-git check must never claim PASS: ${cliCheckCorrupt.stdout}`);
  const cliStatusCorrupt = runCompiledCli(['status'], wtNew, dshHome);
  assert.equal(cliStatusCorrupt.status, 0);
  assert.ok(cliStatusCorrupt.stdout.includes('IDLE'), cliStatusCorrupt.stdout);
  console.log(
    'Corruption     : inspectGitHead=INVALID(Invalid .git gitdir pointer) | controlPlane=FAIL(pre-repair) | snapshot=THROWS | berryStep=CONTROL_PLANE_TAMPERED(breaker->PAUSED) | CLIcheck=non-git-degraded | CLIstatus=IDLE(no active run)',
  );

  // git worktree repair (from main, no args) rebuilds the .git file from the
  // intact admin backpointer; the digest returns to the pre-corruption baseline.
  const repairOut = gitTry(mainRepo, ['worktree', 'repair']);
  assert.equal(repairOut.status, 0, `worktree repair failed: ${repairOut.stderr}`);
  assert.equal(readFileSync(join(wtNew, '.git'), 'utf8'), dotGitBefore, 'repair must restore the .git file byte-exact');
  assert.equal(readFileSync(gitdirFile, 'utf8').trim(), join(wtNew, '.git'), 'admin backpointer must stay intact');
  const cpRepaired = await verifyGitControlPlane(wtNew);
  assert.equal(cpRepaired.ok, true, `Control plane must recover after repair: ${cpRepaired.ok ? '' : cpRepaired.detail}`);
  assert.equal(cpRepaired.digest, cpPreCorrupt.digest, 'Repair must restore the exact pre-corruption digest');
  const hiRepaired = inspectGitHead(wtNew);
  assert.equal(hiRepaired.ok, true);
  assert.equal(hiRepaired.headOid, mainHeadSha, 'HEAD must be untouched by corruption + repair');
  console.log(
    'Repair         : git worktree repair (from main) | dotGitFile=RESTORED byteExact | controlPlane=PASS | digest=preCorruptionBaseline | backpointer=INTACT',
  );

  // The corruption probe tripped the breaker (CONTROL_PLANE_TAMPERED -> PAUSED).
  // With the control plane repaired, `/berry resume` must bring the run back to
  // EXECUTING at the MOVED path so Stage 4 can close it out.
  assert.equal(storeOld.getActiveRun(wtNew).state, 'PAUSED', 'Run must be PAUSED after the corruption breaker');
  // V2-R3 S2: a CONTROL_PLANE_TAMPERED pause is never resumable in-session. After the human repaired the control plane they
  // run the TTY-gated offline escape hatch `berrycode rollback --reanchor`, which re-verifies the state DB, clears the
  // TAMPERED pause_reason through a hash-chained `tamper_cleared` transition and re-anchors. The host is offline meanwhile.
  tmsState.disposeAllStores();
  for (const rid of [...tmsState.pauseReasons.keys()]) tmsState.pauseReasons.delete(rid);
  const { runCli } = await import(pathToFileURL(CLI_BUNDLE).href);
  const reanchored = await runCli(['rollback', '--reanchor'], { cwd: wtNew, dshHome, isTty: true, ppidChain: [99999, 88888] });
  assert.equal(reanchored.exitCode, 0, `rollback --reanchor failed: ${reanchored.stderr}`);
  assert.ok(reanchored.stdout.includes('cleared CONTROL_PLANE_TAMPERED'), reanchored.stdout);
  const resumeTms = await hostTms.runCommandHandler('berry', 'resume', ctxNew);
  assert.equal(resumeTms.ok, true, `/berry resume after repair failed: ${JSON.stringify(resumeTms)}`);
  assert.ok(resumeTms.text.includes('Resumed run'), resumeTms.text);
  // The resume reopened the shared external state.db through the host; continue the demo with that fresh handle.
  storeOld = [...tmsState.stores.values()].find((s) => s.dbPath === storeOld.dbPath);
  assert.equal(storeOld.getActiveRun(wtNew).state, 'EXECUTING', 'Resume must restore EXECUTING after repair');
  console.log('Resume         : breaker PAUSED -> /berry resume -> EXECUTING (control plane repaired, moved path)');

  // ==========================================================================
  // Stage 4 — T2 Closeout at the MOVED worktree (3 real oracles) + CLI + Curia
  // ==========================================================================
  stage(4, 'T2 Closeout (tms-ts vitest / route-go go test -json / fleet-py unittest, dynamic-secret SECRET_EXPOSURE caught, 0 custom verifiers) + CLI check/status/export --curia + check-docs --strict (0 warnings) + Purity/Cleanup Audit');

  // Language #1 — tms-ts (vitest): RED -> dynamic secret CAUGHT -> GREEN.
  const leakyTms = `${TMS_TS_IMPL}// tms_api_key="${SYNTH_TMS_API_KEY}"\n`;
  assert.equal((await hostTms.dispatchWriteTool(tmsRel, leakyTms, ctxNew)).isError, false);
  const tmsSecretBlocked = parseJson(
    await hostTms.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-tms', changedPaths: [tmsRel], summary: 'Probe dynamic synthetic TMS API key' }, ctxNew),
  );
  assert.equal(tmsSecretBlocked.ok, false, 'Dynamic synthetic TMS API key must be blocked');
  assert.equal(tmsSecretBlocked.code, 'FIREWALL_BLOCKED');
  assert.ok(String(tmsSecretBlocked.detail).includes('SECRET_EXPOSURE'), `Expected SECRET_EXPOSURE, got: ${tmsSecretBlocked.detail}`);
  assert.equal((await hostTms.dispatchWriteTool(tmsRel, TMS_TS_IMPL, ctxNew)).isError, false);
  const tmsGreen = parseJson(
    await hostTms.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-tms', changedPaths: [tmsRel], summary: 'Verified tms-ts dispatch manifest via vitest' }, ctxNew),
  );
  assert.equal(tmsGreen.ok, true, `u-tms GREEN submit failed: ${JSON.stringify(tmsGreen)}`);
  assert.equal(tmsGreen.receipts[0].passedCount, 3);

  // Language #2 — route-go (real go test -json): RED -> dynamic secret CAUGHT -> GREEN.
  assert.equal(parseJson(await hostTms.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-route' }, ctxNew)).ok, true);
  const routeRed = parseJson(
    await hostTms.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-route', changedPaths: [routeRel], summary: 'RED probe stub route.go' }, ctxNew),
  );
  assert.equal(routeRed.ok, false, `Expected RED go test -json on stub route.go: ${JSON.stringify(routeRed)}`);
  assert.equal(routeRed.failedOracleId, 'orc-route-go');
  const leakyRoute = `${GO_ROUTE_IMPL}// route_token="${SYNTH_ROUTE_TOKEN}"\n`;
  assert.equal((await hostTms.dispatchWriteTool(routeRel, leakyRoute, ctxNew)).isError, false);
  const routeSecretBlocked = parseJson(
    await hostTms.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-route', changedPaths: [routeRel], summary: 'Probe dynamic synthetic route token' }, ctxNew),
  );
  assert.equal(routeSecretBlocked.ok, false, 'Dynamic synthetic route token must be blocked');
  assert.equal(routeSecretBlocked.code, 'FIREWALL_BLOCKED');
  assert.ok(String(routeSecretBlocked.detail).includes('SECRET_EXPOSURE'), `Expected SECRET_EXPOSURE, got: ${routeSecretBlocked.detail}`);
  assert.equal((await hostTms.dispatchWriteTool(routeRel, GO_ROUTE_IMPL, ctxNew)).isError, false);
  const routeGreen = parseJson(
    await hostTms.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-route', changedPaths: [routeRel], summary: 'Verified route-go route planner via go test -json' }, ctxNew),
  );
  assert.equal(routeGreen.ok, true, `u-route GREEN submit failed: ${JSON.stringify(routeGreen)}`);
  assert.equal(routeGreen.receipts[0].passedCount, 4);

  // Language #3 — fleet-py (real unittest): RED -> GREEN (0 __pycache__).
  assert.equal(parseJson(await hostTms.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-fleet' }, ctxNew)).ok, true);
  const fleetRed = parseJson(
    await hostTms.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-fleet', changedPaths: [fleetRel], summary: 'RED probe stub rules.py' }, ctxNew),
  );
  assert.equal(fleetRed.ok, false, `Expected RED Python unittest on stub rules.py: ${JSON.stringify(fleetRed)}`);
  assert.ok(fleetRed.receipts[0].failedCount >= 3);
  assert.equal((await hostTms.dispatchWriteTool(fleetRel, PY_FLEET_IMPL, ctxNew)).isError, false);
  const fleetGreen = parseJson(
    await hostTms.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-fleet', changedPaths: [fleetRel], summary: 'Verified fleet-py maintenance screener via unittest' }, ctxNew),
  );
  assert.equal(fleetGreen.ok, true, `u-fleet GREEN submit failed: ${JSON.stringify(fleetGreen)}`);
  assert.equal(fleetGreen.receipts[0].passedCount, 3);
  assert.deepEqual(listMatchingFiles(wtNew, (name, isDir) => (isDir && name === '__pycache__') || name.endsWith('.pyc')), [], 'Python __pycache__/.pyc leaked into the moved worktree');
  assert.equal(tmsService.getVerifiers().length, 0, 'All 3 built-in runners must use 0 custom verifiers');
  // The whole T2 dispatched on the worktree's v4+split index: every guard used
  // the safe fallback, and the exotic encoding survived to closeout.
  const clsCloseout = classifyIndexFile(wtIndexPath);
  assert.equal(clsCloseout.ver, 4, 'Worktree index must still be v4 at closeout');
  assert.equal(clsCloseout.hasLink, true, 'Worktree split index must survive the whole T2 run');
  console.log(
    `Runner #1 (TS) : tms-ts intermodal dispatch | vitest | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=${tmsGreen.receipts[0].passedCount}) | customVerifiers=0`,
  );
  console.log(
    `Runner #2 (Go) : route-go fuel/reserve planner | built-in runOracleInPlace (cwd=services/route-go) | go test -json | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=${routeGreen.receipts[0].passedCount}) | customVerifiers=0`,
  );
  console.log(
    `Runner #3 (Py) : fleet-py maintenance screener | built-in runOracleInPlace (cwd=services/fleet-py) | python3 -m unittest | RED(fail=${fleetRed.receipts[0].failedCount}) -> GREEN(passed=${fleetGreen.receipts[0].passedCount}, __pycache__=0) | customVerifiers=0`,
  );

  // Close the T2 run (all 3 units done + proven) at the MOVED path.
  const closeTms = parseJson(
    await hostTms.callBerryTool(
      'berry_step',
      {
        action: 'close',
        finalSummary:
          'Demo #64 complete: 5,000+ file logistics TMS with index v4 + core.untrackedCache + feature.manyFiles + splitIndex (scanIndexClean safe fallback characterized, O(dirty) byte-exact rollback, hostile mid-dispatch downgrade probes), a locked worktree moved + repaired mid-run (shared state.db, old-path store keying characterized, bound-session rebind recovery), .git corruption caught pre-repair and restored byte-exact, closed with 3 real built-in oracles (0 custom verifiers).',
      },
      ctxNew,
    ),
  );
  assert.equal(closeTms.ok, true, `berry_step(close) failed: ${JSON.stringify(closeTms)}`);
  assert.equal(closeTms.state, 'IDLE');
  assert.equal(closeTms.outcome, 'completed');
  assert.equal(hostTms.renderBrowserDock(ctxNew.sessionId), null, 'dock must hide after IDLE closeout');
  const finalEvents = storeOld.listEvents(runId);
  assert.equal(verifyEventHashChain(finalEvents).ok, true, 'Event hash chain must be valid');
  const verifyDb = new DatabaseSync(sharedDbPath, { readOnly: true });
  let integrityOk = '';
  try {
    integrityOk = String(verifyDb.prepare('PRAGMA integrity_check').get()?.integrity_check ?? '');
  } finally {
    verifyDb.close();
  }
  assert.equal(integrityOk, 'ok', `Expected PRAGMA integrity_check=ok, got ${integrityOk}`);
  console.log(
    `T2 closeout    : state=IDLE/completed | units=3/3 | oracles=3/3 | events=${finalEvents.length} (chain=VALID) | PRAGMA integrity_check=ok | customVerifiers=0 | wtIndex=v4+split survived`,
  );

  // Compiled CLI check (zero node:sqlite) / status / export --json --curia from the MOVED worktree.
  const cliCheck = runCompiledCli(['check'], wtNew, dshHome, ['--import', forbidSqliteHook]);
  assert.equal(cliCheck.status, 0, `Stage 4 CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
  assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'), cliCheck.stdout);
  assert.ok(cliCheck.stdout.includes('diff-guard: PASS'), cliCheck.stdout);
  // Analyzers: the leg must be green for the moved worktree (the diff-guard line is covered by the
  // headline). The verdict is parsed, never string-matched: which analyzers run depends on host
  // tooling and a "did not run" warn must not count as a run.
  assert.ok(
    checkAnalyzersGreen(cliCheck.stdout),
    `moved-worktree analyzers must be green:\n${cliCheck.stdout}`,
  );
  // arch-manifest runs only when the checkout declares one: assert the report matches the moved
  // worktree's own facts instead of a hard-coded analyzer set (no false green either way).
  assert.equal(
    checkAnalyzerRan(cliCheck.stdout, 'arch-manifest'),
    existsSync(join(wtNew, '.berrycode', 'arch-manifest.yaml')),
    `arch-manifest must run exactly when the checkout declares one:\n${cliCheck.stdout}`,
  );
  const cliStatus = runCompiledCli(['status'], wtNew, dshHome);
  assert.equal(cliStatus.status, 0, `CLI status failed:\n${cliStatus.stdout}\n${cliStatus.stderr}`);
  assert.ok(cliStatus.stdout.includes('BerryCode status: IDLE (no active run) | sentinel=PINNED@open'), cliStatus.stdout);
  const cliExport = runCompiledCli(['export', '--run', runId, '--json', '--curia'], wtNew, dshHome);
  assert.equal(cliExport.status, 0, `CLI export failed:\n${cliExport.stdout}\n${cliExport.stderr}`);
  const exportMeta = JSON.parse(cliExport.stdout);
  assert.equal(exportMeta.eventChainValid, true);
  assert.ok(exportMeta.jsonPath && existsSync(exportMeta.jsonPath) && exportMeta.jsonPath.startsWith(dshHome));
  assert.ok(realpathSync(exportMeta.curiaReportPath).startsWith(`${realpathSync(join(wtNew, '.agents'))}/`));
  assert.ok(realpathSync(exportMeta.curiaNotePath).startsWith(`${realpathSync(join(wtNew, '.agents'))}/`));
  const exportedPayload = JSON.parse(readFileSync(exportMeta.jsonPath, 'utf8'));
  assert.equal(exportedPayload.run.runId, runId);
  assert.equal(exportedPayload.run.outcome, 'completed');
  assert.equal(exportedPayload.units.length, 3);
  assert.equal(exportedPayload.oracles.length, 3);
  assert.equal(verifyEventHashChain(exportedPayload.events).ok, true);
  const exportText = readFileSync(exportMeta.jsonPath, 'utf8') + readFileSync(exportMeta.curiaNotePath, 'utf8');
  assert.ok(!exportText.includes(SYNTH_TMS_API_KEY), 'Dynamic TMS secret leaked into export/curia');
  assert.ok(!exportText.includes(SYNTH_ROUTE_TOKEN), 'Dynamic route secret leaked into export/curia');

  const checkDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
    cwd: wtNew,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(checkDocs.status, 0, `check-docs.mjs --strict failed:\n${checkDocs.stdout}\n${checkDocs.stderr}`);
  assert.ok(checkDocs.stdout.includes('告警 0 条'), `Unexpected check-docs output:\n${checkDocs.stdout}`);
  assert.equal(checkDocs.stderr.trim(), '');
  const cliRecheck = runCompiledCli(['check'], wtNew, dshHome, ['--import', forbidSqliteHook]);
  assert.equal(cliRecheck.status, 0, `Post-export CLI re-check failed:\n${cliRecheck.stdout}\n${cliRecheck.stderr}`);
  // The post-export report is parsed, never substring-matched: it must carry a parsable analyzers
  // line, the leg must be green, and curia-docs must not be reported as skipped while the exported
  // .agents notes are right there (ran or not-selected on this host are both honest states).
  const parsedRecheck = parseAnalyzerLine(cliRecheck.stdout);
  assert.ok(parsedRecheck !== null, `Post-export CLI re-check must print a parsable analyzers line:\n${cliRecheck.stdout}`);
  assert.ok(checkAnalyzersGreen(cliRecheck.stdout), cliRecheck.stdout);
  assert.notEqual(checkAnalyzerState(cliRecheck.stdout, 'curia-docs'), 'skipped', cliRecheck.stdout);
  // Summary rows derive `exit=` from the spawned process and the analyzer facts from the
  // parsed report (see examples/lib/cli-check-output.mjs), so neither the analyzer set nor
  // the verdict wording is hand-copied here.
  console.log(cliCheckSummary('CLI check      : ', [cliCheck]));
  console.log(`CLI status     : exit=${cliStatus.status} | ${cliStatus.stdout.trim().split('\n')[0]}`);
  console.log(
    `CLI export     : exit=${cliExport.status} | eventChainValid=${String(exportMeta.eventChainValid)} | units=${exportedPayload.units.length}/3 | oracles=${exportedPayload.oracles.length}/3 | curia=moved-wt/.agents | secretLeaks=0`,
  );
  console.log(`Curia strict   : exit=${checkDocs.status} | ${checkDocs.stdout.trim().split('\n').pop()}`);
  console.log(`CLI re-check   : exit=${cliRecheck.status} | ${cliCheckAnalyzersSummary(cliRecheck.stdout)} (exported .agents notes strict-clean)`);

  // Final purity audit across both checkouts + clean worktree removal.
  for (const [name, dir] of [['main-repo', mainRepo], ['wt-tms-moved', wtNew]]) {
    assert.deepEqual(listMatchingFiles(dir, (n, isDir) => !isDir && /\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i.test(n)), [], `SQLite leaked into ${name}`);
    assert.deepEqual(listMatchingFiles(dir, (n, isDir) => (isDir && n === '__pycache__') || n.endsWith('.pyc')), [], `__pycache__ leaked into ${name}`);
    assert.equal(existsSync(join(dir, '.dsh')), false, `Unexpected .dsh inside ${name}`);
  }
  const secretHits = listMatchingFiles(mainRepo, (n, isDir) => !isDir && /\.(?:ts|go|py|json|txt|md)$/i.test(n))
    .filter((rel) => { try { const t = readFileSync(join(mainRepo, rel), 'utf8'); return t.includes(SYNTH_TMS_API_KEY) || t.includes(SYNTH_ROUTE_TOKEN); } catch { return false; } });
  assert.deepEqual(secretHits, [], `Dynamic secrets leaked into main-repo files: ${secretHits.join(', ')}`);

  gitSync(mainRepo, ['worktree', 'remove', '--force', wtNew]);
  gitSync(mainRepo, ['worktree', 'prune']);
  worktreeRemoved = true;
  const remainingWts = gitSync(mainRepo, ['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('worktree '));
  assert.equal(remainingWts.length, 1, `Expected 1 worktree after removal, got ${remainingWts.length}`);
  const wtMetaDir = join(mainRepo, '.git', 'worktrees');
  const remainingWtMeta = existsSync(wtMetaDir) ? readdirSync(wtMetaDir) : [];
  assert.deepEqual(remainingWtMeta, [], `Expected 0 leftover .git/worktrees entries, got ${remainingWtMeta.join(', ')}`);
  assert.equal(gitSync(mainRepo, ['rev-parse', 'main']), mainHeadSha, 'main HEAD must remain at the seeded tip');
  console.log(
    `Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | secretLeaks=0 | worktreePruned=true (2->1) | wtMetaLeftovers=0 | mainHEAD=seedTip | exposedBugs=${exposedBugs.length}`,
  );
  for (const bug of exposedBugs) console.log(`EXPOSED_BUG    : ${bug}`);

  hr();
  const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
  console.log(
    `Summary        : PASS in ${elapsedSec}s | ${trackedCount} files/${mainCommitCount} commits | indexV4+untrackedCache+manyFiles+splitIndex (safe fallback, O(dirty) byte-exact rollback, downgrade probes) | worktree lock/move/repair (same state.db, CLI re-key bridge + rebind recovery) | .git corruption caught pre-repair | T2(3-Lang, 0 custom verifiers) | Curia 0 warnings | exposedBugs=${exposedBugs.length} | proves=worktree move and index v4 recover from corruption`,
  );
} finally {
  for (const h of hosts) {
    try {
      h.disposeAsRemoval();
    } catch {
      /* ignore */
    }
  }
  if (sandbox && !worktreeRemoved) {
    for (const wt of [sandbox.wtNew, sandbox.wtOld]) {
      try {
        if (existsSync(wt)) {
          gitTry(sandbox.mainRepo, ['worktree', 'unlock', wt]);
          gitTry(sandbox.mainRepo, ['worktree', 'remove', '--force', wt]);
        }
      } catch {
        /* ignore */
      }
    }
    try {
      gitTry(sandbox.mainRepo, ['worktree', 'prune']);
    } catch {
      /* ignore */
    }
  }
  if (sandbox?.root) {
    rmSync(sandbox.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}