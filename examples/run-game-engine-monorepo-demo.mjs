#!/usr/bin/env node
/**
 * Large-Project Demo #22: 600-File Cross-Platform Game Engine Monorepo
 * (TS ECS + Rust WASM Physics + Python Asset Pipeline + GLSL/WGSL Shaders +
 * Binary `.wasm`/`.png` Assets + Multi-File `apply_patch` Rollback + Real `runBuildBeforeTest`).
 *
 * Runs against REAL compiled `packages/dsh-host/lib/index.js`, `packages/dsh-host/lib/client.js`,
 * and `packages/cli/lib/bin.js` with an isolated temp Git repo + external `$DSH_HOME`,
 * 100% cleaned up in `finally`.
 *
 * Run with: node examples/run-game-engine-monorepo-demo.mjs
 */
import assert from 'node:assert/strict';
import { perfBudget, machineBudget } from './perf-budget.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { registerHooks } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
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
const MUTATOR_ENTRY = resolve(REPO_ROOT, 'extensions/dsh-berrycode-mutator/src/index.ts');
const TSC_BIN = resolve(REPO_ROOT, 'node_modules/typescript/bin/tsc');
const VITEST_BIN = resolve(REPO_ROOT, 'node_modules/.bin/vitest');
const CHECK_DOCS_SRC = resolve(REPO_ROOT, 'evals/fixtures/check-docs.mjs');

const tStart = performance.now();
const hr = () => console.log('─'.repeat(78));
const stage = (num, title) => {
  console.log(`\n[Stage ${num}] ${title}`);
  hr();
};

// Dynamically assembled synthetic secret so Dogfood Diff Guard stays 100% clean
const SYNTH_SHADER_SECRET = ['sk', 'proj', 'GameEngineShader9876543210'].join('-');

// Enable bare Node TypeScript resolution for local .js -> .ts specifiers inside packages/ & extensions/
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.endsWith('.js') &&
      context.parentURL?.startsWith('file://') &&
      (context.parentURL.includes('/packages/') || context.parentURL.includes('/extensions/'))
    ) {
      const tsCandidate = resolve(dirname(fileURLToPath(context.parentURL)), `${specifier.slice(0, -3)}.ts`);
      if (existsSync(tsCandidate)) {
        return nextResolve(pathToFileURL(tsCandidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

function ensureBuiltArtifacts() {
  if (!existsSync(HOST_BUNDLE) || !existsSync(CLIENT_BUNDLE)) {
    execFileSync(process.execPath, [resolve(REPO_ROOT, 'packages/dsh-host/scripts/build.mjs')], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    });
  }
  if (!existsSync(CLI_BUNDLE)) {
    execFileSync(process.execPath, [resolve(REPO_ROOT, 'packages/cli/scripts/build.mjs')], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    });
  }
  assert.ok(existsSync(HOST_BUNDLE), `Missing compiled host bundle: ${HOST_BUNDLE}`);
  assert.ok(existsSync(CLIENT_BUNDLE), `Missing compiled client bundle: ${CLIENT_BUNDLE}`);
  assert.ok(existsSync(CLI_BUNDLE), `Missing compiled CLI bundle: ${CLI_BUNDLE}`);
  assert.ok(existsSync(TSC_BIN), `Missing workspace tsc binary: ${TSC_BIN}`);
  assert.ok(existsSync(VITEST_BIN), `Missing workspace vitest binary: ${VITEST_BIN}`);
  assert.ok(existsSync(CHECK_DOCS_SRC), `Missing Curia check-docs.mjs: ${CHECK_DOCS_SRC}`);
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
  return execFileSync('git', [...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function sha256Buf(buf) {
  return createHash('sha256').update(buf).digest('hex');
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

function writeTextFiles(root, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(root, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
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

function detectCargoToolchain() {
  const candidates = [];
  const homeCargoDir = join(homedir(), '.cargo', 'bin');
  if (existsSync(join(homeCargoDir, 'cargo'))) candidates.push(homeCargoDir);
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir && existsSync(join(dir, 'cargo')) && !candidates.includes(dir)) candidates.push(dir);
  }
  for (const dir of candidates) {
    const res = spawnSync(join(dir, 'cargo'), ['--version'], { encoding: 'utf8', timeout: 5_000 });
    if (res.status === 0 && res.stdout.trim()) {
      return { binDir: dir, version: res.stdout.trim() };
    }
  }
  return null;
}

function queryOracleRow(dbPath, runId, oracleId) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare('SELECT proof_status, v8_diff_coverage, last_summary, argv_json FROM oracles WHERE run_id = ? AND oracle_id = ?')
      .get(runId, oracleId);
  } finally {
    db.close();
  }
}

// ============================================================================
// Genuine Binary Asset Builders (Valid PNG + Valid WebAssembly)
// ============================================================================

function makeMinimalPng(index) {
  // Valid 1x1 RGBA PNG header + IHDR + IDAT + custom ancillary bErY chunk (non-UTF8 bytes) + IEND
  const prefix = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // PNG signature
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, // IHDR len=13
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, // 1x1
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, // 8-bit RGBA + CRC
    0x00, 0x00, 0x00, 0x0b, 0x49, 0x44, 0x41, 0x54, // IDAT len=11
    0x78, 0x9c, 0x63, 0x60, 0x00, 0x02, 0x00, 0x00, 0x05, 0x00, 0x01, // compressed pixel
    0x0d, 0x0a, 0x2d, 0xb4, // CRC
  ]);
  const tag = Buffer.from([
    0x00, 0x00, 0x00, 0x08, 0x62, 0x45, 0x72, 0x59, // ancillary chunk bErY len=8
    0x00, 0xff, index & 0xff, (index >> 8) & 0xff, 0xde, 0xad, 0xbe, (0xef ^ index) & 0xff,
    0x12, 0x34, 0x56, 0x78, // placeholder CRC for ancillary chunk
  ]);
  const iend = Buffer.from([
    0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]);
  return Buffer.concat([prefix, tag, iend]);
}

function makeValidPhysicsWasm(tagByte = 0x42) {
  // Valid WebAssembly 1.0 binary exporting `step(i32, i32) -> i32` plus custom binary metadata section
  const bytes = Buffer.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, // \0asm v1
    0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f, // Type: (i32, i32) -> i32
    0x03, 0x02, 0x01, 0x00, // Function: func 0 -> type 0
    0x07, 0x08, 0x01, 0x04, 0x73, 0x74, 0x65, 0x70, 0x00, 0x00, // Export: "step" -> func 0
    0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b, // Code: local.get 0; local.get 1; i32.add; end
    0x00, 0x0d, 0x04, 0x6d, 0x65, 0x74, 0x61, // Custom section "meta"
    0x00, 0xff, 0xfe, 0x80, tagByte, 0xaa, 0x55, 0x99, // raw non-UTF8 binary payload
  ]);
  assert.equal(WebAssembly.validate(bytes), true, 'Expected generated physics.wasm to be valid WebAssembly');
  return bytes;
}

// ============================================================================
// Source Templates (TS ECS + TS Renderer + GLSL/WGSL + Rust + Python + Manifest)
// ============================================================================

const ARCH_MANIFEST_YAML = [
  'layers:',
  '  - name: ecs',
  '    globs:',
  '      - "engine/ecs-ts/src/**"',
  '    forbid_imports:',
  '      - "renderer-ts"',
  '      - "apps/"',
  '  - name: renderer',
  '    globs:',
  '      - "engine/renderer-ts/src/**"',
  '    forbid_imports:',
  '      - "apps/"',
  '  - name: app',
  '    globs:',
  '      - "apps/**"',
  '    forbid_imports: []',
  '',
  'canonical_owners:',
  '  stepPhysicsWorld: engine/ecs-ts/src/world.ts',
  '',
  'public_api:',
  '  engine/ecs-ts/src/world.ts:',
  '    - createWorld',
  '    - spawnEntity',
  '    - stepPhysicsWorld',
  '',
].join('\n');

const ECS_WORLD_STUB_TS = [
  'export interface Vec3 {',
  '  x: number;',
  '  y: number;',
  '  z: number;',
  '}',
  '',
  'export interface EntityRecord {',
  '  readonly id: number;',
  '  position: Vec3;',
  '  velocity: Vec3;',
  '}',
  '',
  'export interface EcsWorld {',
  '  nextId: number;',
  '  entities: EntityRecord[];',
  '  tick: number;',
  '}',
  '',
  'export function createWorld(): EcsWorld {',
  '  return { nextId: 1, entities: [], tick: 0 };',
  '}',
  '',
  'export function spawnEntity(world: EcsWorld, position: Vec3, velocity: Vec3): EntityRecord {',
  '  const entity: EntityRecord = { id: world.nextId++, position: { ...position }, velocity: { ...velocity } };',
  '  world.entities.push(entity);',
  '  return entity;',
  '}',
  '',
  'export function stepPhysicsWorld(world: EcsWorld, dt: number): number {',
  '  void world;',
  '  void dt;',
  '  return 0;',
  '}',
  '',
].join('\n');

const ECS_WORLD_IMPL_TS = [
  'export interface Vec3 {',
  '  x: number;',
  '  y: number;',
  '  z: number;',
  '}',
  '',
  'export interface EntityRecord {',
  '  readonly id: number;',
  '  position: Vec3;',
  '  velocity: Vec3;',
  '}',
  '',
  'export interface EcsWorld {',
  '  nextId: number;',
  '  entities: EntityRecord[];',
  '  tick: number;',
  '}',
  '',
  'export function createWorld(): EcsWorld {',
  '  return { nextId: 1, entities: [], tick: 0 };',
  '}',
  '',
  'export function spawnEntity(world: EcsWorld, position: Vec3, velocity: Vec3): EntityRecord {',
  '  const entity: EntityRecord = { id: world.nextId++, position: { ...position }, velocity: { ...velocity } };',
  '  world.entities.push(entity);',
  '  return entity;',
  '}',
  '',
  'export function stepPhysicsWorld(world: EcsWorld, dt: number): number {',
  '  if (!Number.isFinite(dt) || dt <= 0) {',
  '    throw new RangeError("dt must be a positive finite number");',
  '  }',
  '  for (const entity of world.entities) {',
  '    entity.position.x += entity.velocity.x * dt;',
  '    entity.position.y += entity.velocity.y * dt;',
  '    entity.position.z += entity.velocity.z * dt;',
  '  }',
  '  world.tick += 1;',
  '  return world.tick;',
  '}',
  '',
].join('\n');

const ECS_GUARD_MJS = [
  'export function shouldCullEntity(distanceSq, maxDistanceSq) {',
  '  return distanceSq >= maxDistanceSq;',
  '}',
  '',
].join('\n');

const WEAK_ECS_GUARD_TEST_MJS = [
  "import assert from 'node:assert/strict';",
  "import test from 'node:test';",
  "import { shouldCullEntity } from '../src/guard.mjs';",
  '',
  "test('shouldCullEntity culls strictly distant entities and retains nearby ones', () => {",
  '  assert.equal(shouldCullEntity(400, 100), true);',
  '  assert.equal(shouldCullEntity(25, 100), false);',
  '});',
  '',
].join('\n');

const STRONG_ECS_GUARD_TEST_MJS = [
  "import assert from 'node:assert/strict';",
  "import test from 'node:test';",
  "import { shouldCullEntity } from '../src/guard.mjs';",
  '',
  "test('shouldCullEntity enforces exact >= culling threshold boundary', () => {",
  '  assert.equal(shouldCullEntity(400, 100), true);',
  '  assert.equal(shouldCullEntity(100, 100), true);',
  '  assert.equal(shouldCullEntity(25, 100), false);',
  '});',
  '',
].join('\n');

const ECS_WORLD_TEST_MJS = [
  "import assert from 'node:assert/strict';",
  "import test from 'node:test';",
  "import { createWorld, spawnEntity, stepPhysicsWorld } from '../dist/world.js';",
  '',
  "test('built dist/world.js integrates entity transforms deterministically', () => {",
  '  const world = createWorld();',
  '  const e1 = spawnEntity(world, { x: 0, y: 10, z: 0 }, { x: 2, y: -4, z: 1 });',
  '  const tick = stepPhysicsWorld(world, 0.5);',
  '  assert.equal(tick, 1);',
  '  assert.deepEqual(e1.position, { x: 1, y: 8, z: 0.5 });',
  '});',
  '',
  "test('built dist/world.js rejects invalid non-positive delta time', () => {",
  '  const world = createWorld();',
  '  assert.throws(() => stepPhysicsWorld(world, 0), RangeError);',
  '});',
  '',
].join('\n');

const RENDERER_PIPELINE_STUB_TS = [
  "import type { EntityRecord } from '../../ecs-ts/src/world.js';",
  '',
  'export interface RenderBatch {',
  '  readonly shader: string;',
  '  readonly instanceCount: number;',
  '}',
  '',
  'export function buildDrawBatches(entities: readonly EntityRecord[], shaderSource: string): RenderBatch {',
  '  void entities;',
  '  void shaderSource;',
  "  return { shader: 'uninitialized', instanceCount: 0 };",
  '}',
  '',
].join('\n');

const RENDERER_PIPELINE_DUPLICATE_OWNER_TS = [
  "import type { EntityRecord } from '../../ecs-ts/src/world.js';",
  "import { renderEditorFrame } from '../../../apps/editor-ts/src/app.js';",
  '',
  'export interface RenderBatch {',
  '  readonly shader: string;',
  '  readonly instanceCount: number;',
  '}',
  '',
  '// Intentional canonical-owner violation: stepPhysicsWorld belongs to engine/ecs-ts/src/world.ts!',
  'export function stepPhysicsWorld(): number {',
  '  void renderEditorFrame;',
  '  return -1;',
  '}',
  '',
  'export function buildDrawBatches(entities: readonly EntityRecord[], shaderSource: string): RenderBatch {',
  '  const kind = shaderSource.includes("@vertex") ? "wgsl" : "glsl";',
  '  return { shader: kind, instanceCount: entities.length };',
  '}',
  '',
].join('\n');

const RENDERER_PIPELINE_IMPL_TS = [
  "import type { EntityRecord } from '../../ecs-ts/src/world.js';",
  '',
  'export interface RenderBatch {',
  '  readonly shader: string;',
  '  readonly instanceCount: number;',
  '  readonly visibleIds: readonly number[];',
  '}',
  '',
  'export function detectShaderBackend(shaderSource: string): "wgsl" | "glsl" {',
  '  if (shaderSource.includes("@vertex") || shaderSource.includes("@fragment") || shaderSource.includes("@compute")) {',
  '    return "wgsl";',
  '  }',
  '  return "glsl";',
  '}',
  '',
  'export function buildDrawBatches(entities: readonly EntityRecord[], shaderSource: string): RenderBatch {',
  '  const visible = entities.filter((e) => Number.isFinite(e.position.x) && e.position.z >= -1000);',
  '  return {',
  '    shader: detectShaderBackend(shaderSource),',
  '    instanceCount: visible.length,',
  '    visibleIds: visible.map((e) => e.id),',
  '  };',
  '}',
  '',
].join('\n');

const RENDERER_VITEST_TS = [
  "import { readFileSync } from 'node:fs';",
  "import { dirname, resolve } from 'node:path';",
  "import { fileURLToPath } from 'node:url';",
  "import { describe, expect, it } from 'vitest';",
  "import { buildDrawBatches, detectShaderBackend } from '../src/pipeline.js';",
  '',
  'const HERE = dirname(fileURLToPath(import.meta.url));',
  '',
  "describe('engine/renderer-ts pipeline & shader contracts', () => {",
  "  it('classifies GLSL and WGSL shaders from real repo assets', () => {",
  "    const glsl = readFileSync(resolve(HERE, '../src/shaders/pbr.glsl'), 'utf8');",
  "    const wgsl = readFileSync(resolve(HERE, '../src/shaders/postfx.wgsl'), 'utf8');",
  "    expect(detectShaderBackend(glsl)).toBe('glsl');",
  "    expect(detectShaderBackend(wgsl)).toBe('wgsl');",
  '  });',
  '',
  "  it('batches visible ECS entities for WGSL draw submission', () => {",
  "    const wgsl = readFileSync(resolve(HERE, '../src/shaders/postfx.wgsl'), 'utf8');",
  '    const batch = buildDrawBatches([',
  '      { id: 1, position: { x: 0, y: 2, z: -10 }, velocity: { x: 0, y: 0, z: 0 } },',
  '      { id: 2, position: { x: 5, y: 1, z: -2500 }, velocity: { x: 0, y: 0, z: 0 } },',
  '      { id: 3, position: { x: 3, y: 4, z: -50 }, velocity: { x: 1, y: 0, z: 0 } },',
  '    ], wgsl);',
  "    expect(batch.shader).toBe('wgsl');",
  '    expect(batch.instanceCount).toBe(2);',
  '    expect(batch.visibleIds).toEqual([1, 3]);',
  '  });',
  '});',
  '',
].join('\n');

const RUST_PHYSICS_STUB = [
  '#[derive(Debug, Clone, Copy, PartialEq)]',
  'pub struct RigidBody {',
  '    pub x: f32,',
  '    pub y: f32,',
  '    pub vx: f32,',
  '    pub vy: f32,',
  '}',
  '',
  'pub fn step_body(body: RigidBody, gravity: f32, dt: f32) -> RigidBody {',
  '    let _ = (gravity, dt);',
  '    body',
  '}',
  '',
  'pub fn aabb_overlap(ax: f32, aw: f32, bx: f32, bw: f32) -> bool {',
  '    let _ = (ax, aw, bx, bw);',
  '    false',
  '}',
  '',
].join('\n');

const RUST_PHYSICS_IMPL = [
  '#[derive(Debug, Clone, Copy, PartialEq)]',
  'pub struct RigidBody {',
  '    pub x: f32,',
  '    pub y: f32,',
  '    pub vx: f32,',
  '    pub vy: f32,',
  '}',
  '',
  'pub fn step_body(body: RigidBody, gravity: f32, dt: f32) -> RigidBody {',
  '    let next_vy = body.vy + gravity * dt;',
  '    RigidBody {',
  '        x: body.x + body.vx * dt,',
  '        y: body.y + next_vy * dt,',
  '        vx: body.vx,',
  '        vy: next_vy,',
  '    }',
  '}',
  '',
  'pub fn aabb_overlap(ax: f32, aw: f32, bx: f32, bw: f32) -> bool {',
  '    ax < bx + bw && ax + aw > bx',
  '}',
  '',
  '#[cfg(test)]',
  'mod tests {',
  '    use super::*;',
  '',
  '    #[test]',
  '    fn integrates_gravity_step() {',
  '        let b = RigidBody { x: 1.0, y: 10.0, vx: 2.0, vy: 0.0 };',
  '        let next = step_body(b, -9.8, 0.5);',
  '        assert!((next.x - 2.0).abs() < 1e-5);',
  '        assert!((next.vy + 4.9).abs() < 1e-5);',
  '        assert!((next.y - 7.55).abs() < 1e-5);',
  '    }',
  '}',
  '',
].join('\n');

const RUST_PHYSICS_TEST = [
  'use physics_rs::{aabb_overlap, step_body, RigidBody};',
  '',
  '#[test]',
  'fn wasm_physics_integration_steps_and_collides() {',
  '    let b = step_body(RigidBody { x: 0.0, y: 5.0, vx: 4.0, vy: 0.0 }, -10.0, 0.25);',
  '    assert!((b.x - 1.0).abs() < 1e-5);',
  '    assert!((b.y - 4.375).abs() < 1e-5);',
  '    assert!(aabb_overlap(0.0, 2.0, 1.5, 2.0));',
  '    assert!(!aabb_overlap(0.0, 1.0, 2.0, 1.0));',
  '}',
  '',
].join('\n');

const PYTHON_PACKER_STUB = [
  '"""Game engine binary asset packer (PNG textures + WASM physics)."""',
  '',
  'from pathlib import Path',
  '',
  'PNG_MAGIC = b"\\x89PNG\\r\\n\\x1a\\n"',
  'WASM_MAGIC = b"\\x00asm\\x01\\x00\\x00\\x00"',
  '',
  'def verify_binary_asset(path: Path, expected_magic: bytes) -> bool:',
  '    return False',
  '',
  'def build_asset_manifest(assets_dir: Path) -> dict:',
  '    return {"textures": 0, "wasm": 0, "digest": ""}',
  '',
].join('\n');

const PYTHON_PACKER_IMPL = [
  '"""Game engine binary asset packer (PNG textures + WASM physics)."""',
  '',
  'import hashlib',
  'from pathlib import Path',
  '',
  'PNG_MAGIC = b"\\x89PNG\\r\\n\\x1a\\n"',
  'WASM_MAGIC = b"\\x00asm\\x01\\x00\\x00\\x00"',
  '',
  'def verify_binary_asset(path: Path, expected_magic: bytes) -> bool:',
  '    data = path.read_bytes()',
  '    return data.startswith(expected_magic)',
  '',
  'def build_asset_manifest(assets_dir: Path) -> dict:',
  '    textures = sorted((assets_dir / "textures").glob("*.png"))',
  '    wasms = sorted((assets_dir / "wasm").glob("*.wasm"))',
  '    hasher = hashlib.sha256()',
  '    for p in textures:',
  '        if not verify_binary_asset(p, PNG_MAGIC):',
  '            raise ValueError(f"Invalid PNG magic: {p.name}")',
  '        hasher.update(p.name.encode("utf-8"))',
  '        hasher.update(p.read_bytes())',
  '    for p in wasms:',
  '        if not verify_binary_asset(p, WASM_MAGIC):',
  '            raise ValueError(f"Invalid WASM magic: {p.name}")',
  '        hasher.update(p.name.encode("utf-8"))',
  '        hasher.update(p.read_bytes())',
  '    return {"textures": len(textures), "wasm": len(wasms), "digest": hasher.hexdigest()}',
  '',
].join('\n');

const PYTHON_PACKER_TEST = [
  'import unittest',
  'from pathlib import Path',
  'from packer import PNG_MAGIC, WASM_MAGIC, build_asset_manifest, verify_binary_asset',
  '',
  'REPO_ROOT = Path(__file__).resolve().parents[3]',
  'ASSETS_DIR = REPO_ROOT / "assets"',
  '',
  'class TestAssetPacker(unittest.TestCase):',
  '    def test_png_texture_magic(self):',
  '        self.assertTrue(verify_binary_asset(ASSETS_DIR / "textures" / "tex-001.png", PNG_MAGIC))',
  '',
  '    def test_wasm_physics_magic(self):',
  '        self.assertTrue(verify_binary_asset(ASSETS_DIR / "wasm" / "physics.wasm", WASM_MAGIC))',
  '',
  '    def test_manifest_counts_and_determinism(self):',
  '        m1 = build_asset_manifest(ASSETS_DIR)',
  '        m2 = build_asset_manifest(ASSETS_DIR)',
  '        self.assertGreaterEqual(m1["textures"], 60)',
  '        self.assertGreaterEqual(m1["wasm"], 2)',
  '        self.assertEqual(m1["digest"], m2["digest"])',
  '        self.assertEqual(len(m1["digest"]), 64)',
  '',
  'if __name__ == "__main__":',
  '    unittest.main()',
  '',
].join('\n');

// ============================================================================
// Create 600+ File Cross-Platform Game Engine Monorepo Sandbox
// ============================================================================

function createGameEngineSandbox(cargoInfo) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-game-engine-demo-')));
  const repoRoot = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  const cargoTargetDir = join(root, 'cargo-target');
  const cargoShimDir = join(root, 'cargo-shim');
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(dshHome, { recursive: true });
  mkdirSync(cargoTargetDir, { recursive: true });
  mkdirSync(cargoShimDir, { recursive: true });

  const seed = {
    '.gitignore': [
      'node_modules/',
      'dist/',
      'engine/*/dist/',
      'target/',
      'crates/*/target/',
      '__pycache__/',
      '*.pyc',
      '',
    ].join('\n'),
    'package.json': `${JSON.stringify(
      {
        name: 'cross-platform-game-engine-monorepo',
        private: true,
        type: 'module',
        workspaces: ['engine/*', 'apps/*'],
      },
      null,
      2,
    )}\n`,
    'vitest.config.mjs': [
      'export default {',
      '  test: {',
      "    environment: 'node',",
      "    pool: 'threads',",
      '    poolOptions: { threads: { singleThread: true } },',
      '  },',
      '};',
      '',
    ].join('\n'),
    '.berrycode/arch-manifest.yaml': ARCH_MANIFEST_YAML,
    'docs/GAME_ENGINE_ARCH.md': [
      '# Cross-Platform Game Engine Monorepo Architecture',
      '',
      'Type: standard',
      'Status: current',
      'Updated: 2026-11-30',
      'Version: 1.0.0',
      '',
      'Layered cross-platform engine: `engine/ecs-ts` (ECS core), `engine/renderer-ts` (GLSL/WGSL renderer), `crates/physics-rs` (Rust WASM physics), `tools/asset-pipeline-py` (Python 3 asset packer), and `apps/editor-ts`.',
      '',
    ].join('\n'),
    'scripts/build-ecs.mjs': [
      "import { execFileSync } from 'node:child_process';",
      "import { dirname, join, resolve } from 'node:path';",
      "import { fileURLToPath } from 'node:url';",
      '',
      'const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");',
      'const tscBin = join(root, "node_modules/.bin/tsc");',
      'execFileSync(process.execPath, [tscBin, "-p", "engine/ecs-ts/tsconfig.json"], { cwd: root, stdio: "pipe" });',
      '',
    ].join('\n'),

    // 1. engine/ecs-ts (TS ECS + scripts.build emitting dist/ + node --test + V8 coverage)
    'engine/ecs-ts/package.json': `${JSON.stringify(
      {
        name: '@game-engine/ecs-ts',
        version: '0.1.0',
        type: 'module',
        scripts: {
          build: 'node ../../scripts/build-ecs.mjs',
        },
      },
      null,
      2,
    )}\n`,
    'engine/ecs-ts/tsconfig.json': `${JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          declaration: true,
          rootDir: 'src',
          outDir: 'dist',
          skipLibCheck: true,
        },
        include: ['src/world.ts', 'src/index.ts'],
      },
      null,
      2,
    )}\n`,
    'engine/ecs-ts/src/world.ts': ECS_WORLD_STUB_TS,
    'engine/ecs-ts/src/index.ts': [
      "export { createWorld, spawnEntity, stepPhysicsWorld } from './world.js';",
      "export type { EcsWorld, EntityRecord, Vec3 } from './world.js';",
      '',
    ].join('\n'),
    'engine/ecs-ts/src/guard.mjs': ECS_GUARD_MJS,
    'engine/ecs-ts/tests/ecs-world.test.mjs': ECS_WORLD_TEST_MJS,
    'engine/ecs-ts/tests/guard.test.mjs': WEAK_ECS_GUARD_TEST_MJS,

    // 2. engine/renderer-ts (TS + GLSL/WGSL shaders + Vitest)
    'engine/renderer-ts/package.json': `${JSON.stringify(
      {
        name: '@game-engine/renderer-ts',
        version: '0.1.0',
        type: 'module',
      },
      null,
      2,
    )}\n`,
    'engine/renderer-ts/tsconfig.json': `${JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['src/pipeline.ts'],
      },
      null,
      2,
    )}\n`,
    'engine/renderer-ts/src/pipeline.ts': RENDERER_PIPELINE_STUB_TS,
    'engine/renderer-ts/tests/renderer.test.ts': RENDERER_VITEST_TS,
    'engine/renderer-ts/src/shaders/pbr.glsl': [
      '#version 450',
      'layout(location = 0) in vec3 inPos;',
      'layout(location = 1) in vec3 inNormal;',
      'layout(location = 0) out vec4 outColor;',
      'void main() {',
      '  float ndotl = max(dot(normalize(inNormal), vec3(0.0, 1.0, 0.0)), 0.1);',
      '  outColor = vec4(vec3(ndotl), 1.0);',
      '}',
      '',
    ].join('\n'),
    'engine/renderer-ts/src/shaders/shadow.glsl': [
      '#version 450',
      'layout(location = 0) in vec3 inPos;',
      'void main() {',
      '  gl_Position = vec4(inPos, 1.0);',
      '}',
      '',
    ].join('\n'),
    'engine/renderer-ts/src/shaders/postfx.wgsl': [
      '@vertex',
      'fn vs_main(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {',
      '  let x = f32((idx << 1u) & 2u) * 2.0 - 1.0;',
      '  let y = f32(idx & 2u) * 2.0 - 1.0;',
      '  return vec4<f32>(x, y, 0.0, 1.0);',
      '}',
      '@fragment',
      'fn fs_main() -> @location(0) vec4<f32> {',
      '  return vec4<f32>(0.25, 0.5, 0.75, 1.0);',
      '}',
      '',
    ].join('\n'),
    'engine/renderer-ts/src/shaders/compute_cull.wgsl': [
      '@compute @workgroup_size(64)',
      'fn cs_cull(@builtin(global_invocation_id) gid: vec3<u32>) {',
      '  let _lane = gid.x;',
      '}',
      '',
    ].join('\n'),

    // 3. crates/physics-rs (Rust WASM physics crate + cargo-json)
    'crates/physics-rs/Cargo.toml': [
      '[package]',
      'name = "physics_rs"',
      'version = "0.1.0"',
      'edition = "2021"',
      '',
      '[lib]',
      'crate-type = ["cdylib", "rlib"]',
      '',
    ].join('\n'),
    'crates/physics-rs/src/lib.rs': RUST_PHYSICS_STUB,
    'crates/physics-rs/tests/physics_integration.rs': RUST_PHYSICS_TEST,

    // 4. tools/asset-pipeline-py (Python 3 asset packer + unittest)
    'tools/asset-pipeline-py/packer.py': PYTHON_PACKER_STUB,
    'tools/asset-pipeline-py/tests/test_packer.py': PYTHON_PACKER_TEST,

    // 5. apps/editor-ts (App layer in arch-manifest)
    'apps/editor-ts/package.json': `${JSON.stringify(
      {
        name: '@game-engine/editor-ts',
        version: '0.1.0',
        type: 'module',
      },
      null,
      2,
    )}\n`,
    'apps/editor-ts/tsconfig.json': `${JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['src/app.ts'],
      },
      null,
      2,
    )}\n`,
    'apps/editor-ts/src/app.ts': [
      "import { buildDrawBatches } from '../../../engine/renderer-ts/src/pipeline.js';",
      '',
      'export function renderEditorFrame(shaderSource: string): number {',
      '  const batch = buildDrawBatches([], shaderSource);',
      '  return batch.instanceCount;',
      '}',
      '',
    ].join('\n'),
  };

  // Scale files to 600+ real tracked game-engine monorepo files
  for (let i = 1; i <= 120; i += 1) {
    const id = String(i).padStart(3, '0');
    seed[`engine/ecs-ts/src/components/comp-${id}.ts`] = `export interface Component${id} { readonly tag: 'comp-${id}'; readonly weight: number; }\nexport const DEFAULT_COMP_${id}: Component${id} = { tag: 'comp-${id}', weight: ${i} };\n`;
  }
  for (let i = 1; i <= 80; i += 1) {
    const id = String(i).padStart(3, '0');
    seed[`engine/ecs-ts/src/systems/sys-${id}.ts`] = `export function runSystem${id}(dt: number): number {\n  return dt * ${i};\n}\n`;
  }
  for (let i = 1; i <= 60; i += 1) {
    const id = String(i).padStart(3, '0');
    seed[`engine/renderer-ts/src/shaders/material-${id}.glsl`] = `#version 450\nlayout(location = 0) out vec4 fragColor;\nvoid main() { fragColor = vec4(${(i / 60).toFixed(3)}, 0.5, 0.25, 1.0); }\n`;
    seed[`engine/renderer-ts/src/shaders/kernel-${id}.wgsl`] = `@compute @workgroup_size(64)\nfn kernel_${id}(@builtin(global_invocation_id) gid: vec3<u32>) {\n  let _slot = gid.x + ${i}u;\n}\n`;
  }
  for (let i = 1; i <= 80; i += 1) {
    const id = String(i).padStart(3, '0');
    seed[`engine/renderer-ts/src/passes/pass-${id}.ts`] = `export const RENDER_PASS_${id} = { id: 'pass-${id}', order: ${i} } as const;\n`;
  }
  for (let i = 1; i <= 60; i += 1) {
    const id = String(i).padStart(3, '0');
    seed[`crates/physics-rs/src/shapes/shape_${id}.rs`] = `pub const SHAPE_${id}_RADIUS: f32 = ${i}.0;\n`;
  }
  for (let i = 1; i <= 50; i += 1) {
    const id = String(i).padStart(3, '0');
    seed[`tools/asset-pipeline-py/stages/stage_${id}.py`] = `STAGE_ID = "stage_${id}"\nSTAGE_WEIGHT = ${i}\n`;
  }
  for (let i = 1; i <= 40; i += 1) {
    const id = String(i).padStart(3, '0');
    seed[`apps/editor-ts/src/panels/panel-${id}.ts`] = `export const EDITOR_PANEL_${id} = { id: 'panel-${id}', slot: ${i} } as const;\n`;
  }

  writeTextFiles(repoRoot, seed);

  // Write 60 real binary PNG textures + 2 real valid binary WebAssembly modules
  const texDir = join(repoRoot, 'assets/textures');
  const wasmDir = join(repoRoot, 'assets/wasm');
  mkdirSync(texDir, { recursive: true });
  mkdirSync(wasmDir, { recursive: true });
  for (let i = 1; i <= 60; i += 1) {
    const id = String(i).padStart(3, '0');
    writeFileSync(join(texDir, `tex-${id}.png`), makeMinimalPng(i));
  }
  const origPhysicsWasm = makeValidPhysicsWasm(0x42);
  const origAudioWasm = makeValidPhysicsWasm(0x77);
  writeFileSync(join(wasmDir, 'physics.wasm'), origPhysicsWasm);
  writeFileSync(join(wasmDir, 'audio.wasm'), origAudioWasm);

  // Symlink workspace tsc binary (gitignored node_modules/)
  mkdirSync(join(repoRoot, 'node_modules/.bin'), { recursive: true });
  symlinkSync(TSC_BIN, join(repoRoot, 'node_modules/.bin/tsc'));

  // Pre-generate Cargo.lock if real cargo is installed so `cargo test` never dirties repoRoot
  if (cargoInfo) {
    const genLock = spawnSync(join(cargoInfo.binDir, 'cargo'), ['generate-lockfile', '--offline'], {
      cwd: join(repoRoot, 'crates/physics-rs'),
      env: { ...process.env, PATH: `${cargoInfo.binDir}${delimiter}${process.env.PATH ?? ''}`, CARGO_TARGET_DIR: cargoTargetDir },
      encoding: 'utf8',
      timeout: 15_000,
    });
    if (genLock.status !== 0) {
      writeFileSync(
        join(repoRoot, 'crates/physics-rs/Cargo.lock'),
        '# This file is automatically @generated by Cargo.\nversion = 4\n\n[[package]]\nname = "physics_rs"\nversion = "0.1.0"\n',
        'utf8',
      );
    }
  } else {
    writeFileSync(
      join(repoRoot, 'crates/physics-rs/Cargo.lock'),
      '# This file is automatically @generated by Cargo.\nversion = 4\n\n[[package]]\nname = "physics_rs"\nversion = "0.1.0"\n',
      'utf8',
    );
  }

  // Deterministic cargo-json fallback shim (used only if real cargo binary is absent on host)
  const cargoShimPath = join(cargoShimDir, 'cargo');
  writeFileSync(
    cargoShimPath,
    [
      '#!/usr/bin/env node',
      "import { readFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      'const src = readFileSync(join(process.cwd(), "src/lib.rs"), "utf8");',
      'if (process.env.CARGO_SHIM_MODE === "zero") {',
      '  console.log(JSON.stringify({ type: "suite", event: "started", test_count: 0 }));',
      '  console.log("test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out;");',
      '  process.exit(0);',
      '}',
      'const ok = src.includes("next_vy") && src.includes("ax < bx + bw");',
      'if (ok) {',
      '  console.log(JSON.stringify({ type: "test", event: "ok", name: "tests::integrates_gravity_step" }));',
      '  console.log(JSON.stringify({ type: "test", event: "ok", name: "wasm_physics_integration_steps_and_collides" }));',
      '  process.exit(0);',
      '}',
      'console.log(JSON.stringify({ type: "test", event: "failed", name: "wasm_physics_integration_steps_and_collides" }));',
      'process.exit(101);',
      '',
    ].join('\n'),
    'utf8',
  );
  chmodSync(cargoShimPath, 0o755);

  // Initialize Git repository with 10 real history commits
  gitSync(repoRoot, ['init', '-b', 'main']);
  gitSync(repoRoot, ['config', 'user.name', 'Berry Game Engine Demo']);
  gitSync(repoRoot, ['config', 'user.email', 'game-engine@berrycode.local']);
  gitSync(repoRoot, ['add', '-A']);
  gitSync(repoRoot, ['commit', '-q', '-m', 'chore: seed 600+ file cross-platform game engine monorepo']);

  const headSha = gitSync(repoRoot, ['rev-parse', 'HEAD']);
  const baseTime = Math.floor(Date.now() / 1000) - 3600;
  const fiChunks = [];
  const fileCache = new Map();
  for (let c = 2; c <= 10; c += 1) {
    const id = String(c).padStart(3, '0');
    const rel = `engine/ecs-ts/src/components/comp-${id}.ts`;
    const cur = fileCache.get(rel) ?? readFileSync(join(repoRoot, rel), 'utf8');
    const next = `${cur}// history-rev-${c}\n`;
    fileCache.set(rel, next);
    const msg = `chore(ecs): game engine history commit #${c}\n`;
    const ts = baseTime + c * 60;
    fiChunks.push(
      'commit refs/heads/main\n',
      `committer Berry Game Engine Demo <game-engine@berrycode.local> ${ts} +0000\n`,
      `data ${Buffer.byteLength(msg, 'utf8')}\n${msg}`,
      c === 2 ? `from ${headSha}\n` : '',
      `M 100644 inline ${rel}\ndata ${Buffer.byteLength(next, 'utf8')}\n${next}\n`,
    );
  }
  const fiRes = spawnSync('git', ['fast-import', '--quiet'], {
    cwd: repoRoot,
    input: fiChunks.join(''),
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(fiRes.status, 0, `git fast-import failed: ${fiRes.stderr}`);
  gitSync(repoRoot, ['reset', '--hard', 'HEAD']);

  const trackedFiles = gitSync(repoRoot, ['ls-files']).split('\n').filter(Boolean);
  const initialHead = gitSync(repoRoot, ['rev-parse', 'HEAD']);
  assert.ok(trackedFiles.length >= 600, `Expected >= 600 tracked files, got ${trackedFiles.length}`);

  return {
    root,
    repoRoot,
    dshHome,
    cargoTargetDir,
    cargoShimDir,
    initialHead,
    fileCount: trackedFiles.length,
    origPhysicsWasm,
  };
}

// ============================================================================
// Live Cordis DSH Host Harness (Wired to Compiled packages/dsh-host/lib/index.js)
// ============================================================================

function createGameEngineHost() {
  const listeners = new Map();
  const toolsMap = new Map();
  const commandsMap = new Map();
  const guards = [];
  const cleanups = [];
  let tokenSeq = 0;
  let registeredProjection = null;

  let workflowHandler = async () => {
    throw new Error('Unexpected workflowEngine.start() invocation');
  };

  const services = {
    agents: { get: () => undefined, list: () => [], bySession: () => undefined },
    systemPrompt: { context: () => () => {} },
    goals: {
      create: async (opts) => ({ id: `goal-game-engine-${Date.now()}`, objective: opts.objective, status: 'active' }),
      get: () => undefined,
      update: () => undefined,
    },
    workflowEngine: { start: (opts) => workflowHandler(opts) },
    sessionProjections: {
      register: (proj) => {
        registeredProjection = proj;
        return () => {
          if (registeredProjection === proj) registeredProjection = null;
        };
      },
    },
    commands: {
      register: (def) => {
        commandsMap.set(def.name, def);
        return () => {
          if (commandsMap.get(def.name) === def) commandsMap.delete(def.name);
        };
      },
    },
    tools: {
      register: (def) => {
        toolsMap.set(def.name, def);
        return () => {
          if (toolsMap.get(def.name) === def) toolsMap.delete(def.name);
        };
      },
      guard: (fn) => {
        guards.push(fn);
        return () => {
          const idx = guards.indexOf(fn);
          if (idx >= 0) guards.splice(idx, 1);
        };
      },
      get: (toolName) => toolsMap.get(toolName),
    },
  };

  const ctx = {
    ...services,
    get: (svcName) => services[svcName],
    provide: (svcName, val) => {
      services[svcName] = val;
      ctx[svcName] = val;
    },
    inject: (deps, cb) => {
      if (deps.every((d) => d in services)) return cb(ctx);
      return () => {};
    },
    on: (event, fn, opts) => {
      const list = listeners.get(event) ?? [];
      if (opts?.prepend) list.unshift(fn);
      else list.push(fn);
      listeners.set(event, list);
      return () => {
        const cur = listeners.get(event);
        const i = cur ? cur.indexOf(fn) : -1;
        if (i >= 0) cur.splice(i, 1);
      };
    },
    plugin: () => undefined,
    effect: (fn) => {
      const dispose = fn();
      if (typeof dispose === 'function') cleanups.push(dispose);
      return () => {
        if (typeof dispose === 'function') dispose();
      };
    },
  };

  async function dispatch(exec, leaf) {
    for (const guard of [...guards]) {
      const decision = guard(exec);
      if (decision) {
        return {
          isError: true,
          content: JSON.stringify({ ok: false, blocked: true, phase: 'guard', reason: decision.reason, info: decision.info }),
        };
      }
    }
    for (const fn of [...(listeners.get('tools/pre-execute') ?? [])]) {
      const decision = await fn(exec);
      if (decision?.kind === 'deny') {
        return {
          isError: true,
          content: JSON.stringify({ ok: false, blocked: true, phase: 'pre-execute', reason: decision.reason, info: decision.info }),
        };
      }
    }
    const middlewares = [...(listeners.get('tools/execute') ?? [])];
    let idx = 0;
    const next = async () => (idx < middlewares.length ? middlewares[idx++](exec, next) : leaf());
    const result = await next();
    for (const fn of [...(listeners.get('tools/post-execute') ?? [])]) await fn(exec, result);
    return result;
  }

  return {
    ctx,
    getRegisteredProjection: () => registeredProjection,
    setWorkflowHandler(fn) {
      workflowHandler = fn;
    },
    emit(event, payload) {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(payload);
    },
    runCommand: async (cmdName, args, execCtx) => commandsMap.get(cmdName).execute(execCtx, args),
    callTool: async (toolName, args, execCtx) => {
      const def = toolsMap.get(toolName);
      assert.ok(def, `Missing tool: ${toolName}`);
      const exec = {
        token: `tok-${++tokenSeq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatch(exec, () => def.execute(args, exec));
    },
    dispatchWrite: async (repoRoot, relPath, content, execCtx) => {
      const exec = {
        token: `tok-${++tokenSeq}`,
        name: 'write',
        arguments: { file_path: relPath, content },
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatch(exec, async () => {
        const abs = join(repoRoot, relPath);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content, 'utf8');
        return { isError: false, content: `wrote ${relPath}` };
      });
    },
    dispatchApplyPatch: async (patchText, execCtx, leaf) => {
      const exec = {
        token: `tok-${++tokenSeq}`,
        name: 'apply_patch',
        arguments: { input: patchText },
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatch(exec, leaf);
    },
    dispatchBash: async (command, execCtx, leaf) => {
      const exec = {
        token: `tok-${++tokenSeq}`,
        name: 'bash',
        arguments: { command },
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatch(exec, leaf);
    },
    close() {
      while (cleanups.length > 0) {
        try {
          cleanups.pop()?.();
        } catch {
          /* ignore cleanup failure on teardown */
        }
      }
    },
  };
}

// ============================================================================
// Execute Large-Project Demo #22 (Stages 1..4)
// ============================================================================

const tmpBeforeMutator = new Set(readdirSync(tmpdir()).filter((f) => f.startsWith('berry-mutator-')));
const exposedBugs = [];
const savedPath = process.env.PATH;
const savedCargoTarget = process.env.CARGO_TARGET_DIR;

let sandbox;
let host;
let hostMod;
let disposeMutator;

try {
  console.log('=== Large-Project Demo #22: 600-File Cross-Platform Game Engine Monorepo ===');
  ensureBuiltArtifacts();

  const cargoInfo = detectCargoToolchain();

  const [loadedHostMod, coreMod, enginesMod, mutatorMod] = await Promise.all([
    import(pathToFileURL(HOST_BUNDLE).href),
    import(pathToFileURL(CORE_ENTRY).href),
    import(pathToFileURL(ENGINES_ENTRY).href),
    import(pathToFileURL(MUTATOR_ENTRY).href),
  ]);
  hostMod = loadedHostMod;
  const { verifyEventHashChain } = coreMod;
  const {
    augmentWithMachineReport,
    computeTestClosureHashes,
    execHardenedGit,
    parseMachineReport,
    runArchFitnessCheck,
    runDiffGuard,
    runOracleInPlace,
    validateOracleArgv,
    verifyGitControlPlane,
  } = enginesMod;

  const clientMod = loadBuiltClient();

  // ==========================================================================
  // Stage 1 — 600-File Game Engine Boot + Binary/Shader Diff-Guard & O(dirty) Benchmark
  // ==========================================================================
  stage(1, '600-File Game Engine Boot + Binary/Shader Diff-Guard & O(dirty) Benchmark');

  sandbox = createGameEngineSandbox(cargoInfo);
  const { repoRoot, dshHome, cargoTargetDir, cargoShimDir, initialHead, fileCount, origPhysicsWasm } = sandbox;

  // Wire cargo environment (real cargo + external CARGO_TARGET_DIR, or deterministic cargo-json shim)
  process.env.CARGO_TARGET_DIR = cargoTargetDir;
  process.env.PATH = `${cargoInfo ? cargoInfo.binDir : cargoShimDir}${delimiter}${savedPath ?? ''}`;

  console.log(`Temp Git repo  : ${repoRoot}`);
  console.log(`External DSH   : ${dshHome}`);
  console.log(
    `Monorepo scale : ${fileCount} tracked files (>= 600) | TS ECS + TS Renderer + Rust WASM + Python Asset + 124 GLSL/WGSL + 62 binary .png/.wasm`,
  );

  // 1a. Control plane check
  const cp = await verifyGitControlPlane(repoRoot);
  assert.equal(cp.ok, true, `verifyGitControlPlane failed: ${cp.detail}`);

  // 1b. Binary (.wasm/.png) + Shader (.glsl/.wgsl) runDiffGuard check (0 crashes!)
  const pbrShaderPath = join(repoRoot, 'engine/renderer-ts/src/shaders/pbr.glsl');
  const postfxShaderPath = join(repoRoot, 'engine/renderer-ts/src/shaders/postfx.wgsl');
  const tex001Path = join(repoRoot, 'assets/textures/tex-001.png');
  const physicsWasmPath = join(repoRoot, 'assets/wasm/physics.wasm');

  const origPbrGlsl = readFileSync(pbrShaderPath, 'utf8');
  const origPostfxWgsl = readFileSync(postfxShaderPath, 'utf8');
  const origTex001 = readFileSync(tex001Path);

  writeFileSync(physicsWasmPath, makeValidPhysicsWasm(0x99));
  writeFileSync(tex001Path, makeMinimalPng(251));
  writeFileSync(pbrShaderPath, `${origPbrGlsl}// roughness_bias = 0.04\n`, 'utf8');
  writeFileSync(postfxShaderPath, `${origPostfxWgsl}// tonemap_exposure = 1.15\n`, 'utf8');

  const cleanBinShaderDiff = await execHardenedGit(repoRoot, ['diff']);
  assert.equal(cleanBinShaderDiff.exitCode, 0);
  assert.ok(cleanBinShaderDiff.stdout.includes('Binary files a/assets/wasm/physics.wasm and b/assets/wasm/physics.wasm differ'));
  assert.ok(cleanBinShaderDiff.stdout.includes('Binary files a/assets/textures/tex-001.png and b/assets/textures/tex-001.png differ'));
  assert.ok(cleanBinShaderDiff.stdout.includes('engine/renderer-ts/src/shaders/pbr.glsl'));
  assert.ok(cleanBinShaderDiff.stdout.includes('engine/renderer-ts/src/shaders/postfx.wgsl'));

  const cleanDg = runDiffGuard({ diffText: cleanBinShaderDiff.stdout });
  assert.equal(cleanDg.ok, true, `Expected clean binary+shader diff-guard PASS, got: ${JSON.stringify(cleanDg.findings)}`);
  assert.equal(cleanDg.findings.length, 0);

  // Also prove runDiffGuard still catches leaked secrets inside shader diffs alongside binary diffs!
  writeFileSync(pbrShaderPath, `${origPbrGlsl}// leaked shader token ${SYNTH_SHADER_SECRET}\n`, 'utf8');
  const secretShaderDiff = await execHardenedGit(repoRoot, ['diff']);
  const secretDg = runDiffGuard({ diffText: secretShaderDiff.stdout });
  assert.equal(secretDg.ok, false, 'Expected runDiffGuard to catch secret in .glsl shader diff');
  assert.ok(
    secretDg.findings.some((f) => f.ruleId === 'SECRET_EXPOSURE' && f.path === 'engine/renderer-ts/src/shaders/pbr.glsl'),
    `Expected SECRET_EXPOSURE on pbr.glsl, got: ${JSON.stringify(secretDg.findings)}`,
  );

  // Restore clean files before booting live Run
  writeFileSync(physicsWasmPath, origPhysicsWasm);
  writeFileSync(tex001Path, origTex001);
  writeFileSync(pbrShaderPath, origPbrGlsl, 'utf8');
  writeFileSync(postfxShaderPath, origPostfxWgsl, 'utf8');
  assert.equal(gitSync(repoRoot, ['status', '--porcelain']), '');
  console.log(
    `Binary/Shader  : runDiffGuard(.wasm+.png+.glsl+.wgsl)=PASS (0 crashes) | shader SECRET_EXPOSURE=CAUGHT`,
  );

  // 1c. Boot compiled host + compiled client.js + chained dsh-berrycode-mutator
  host = createGameEngineHost();
  const service = hostMod.apply(host.ctx, { dshHome });
  const state = hostMod.acquireRetainedState(hostMod.name).state;
  assert.equal(host.ctx.get('berrycode'), service);

  disposeMutator = host.ctx.inject(mutatorMod.inject, (c) =>
    mutatorMod.apply(c, {
      targetPaths: ['engine/ecs-ts/src/guard.mjs'],
      oracleIds: ['orc-ecs-guard'],
      maxMutants: 4,
    }),
  );
  assert.deepEqual(service.getVerifiers().map((v) => `${v.id}:${v.mode}`), ['dsh-berrycode-mutator:chain']);

  let mountedDockReg = null;
  clientMod.apply({
    conversation: {
      registerInputDock: (reg) => {
        mountedDockReg = reg;
      },
      submitCommand: () => {},
    },
  });
  assert.ok(mountedDockReg);
  const hostProjector = host.getRegisteredProjection();
  assert.ok(hostProjector);

  const sessionId = 'sess-game-engine-22';
  const execCtx = { sessionId, workspaceRoot: repoRoot };
  const renderDock = () =>
    mountedDockReg.render({
      sessionId,
      projections: { [clientMod.PROJECTION_KEY]: hostProjector.project({ id: sessionId }) },
    });
  assert.equal(renderDock(), null);

  // Start T3 UltraCode Run -> preflight -> clarify -> lock Slice 1 + Sketch Slice 2
  const startRes = await host.runCommand(
    'berry',
    'ultracode Implement 600-file cross-platform game engine (TS ECS, GLSL/WGSL Renderer, Rust WASM Physics, Python Asset Pipeline)',
    execCtx,
  );
  assert.equal(typeof startRes, 'string');
  assert.ok(startRes.includes('Started T3 run'), `Unexpected start result: ${startRes}`);
  const store = state.stores.get(repoRoot);
  assert.ok(store);
  const activeRun = store.getActiveRun(repoRoot);
  assert.ok(activeRun);
  const runId = activeRun.runId;

  host.setWorkflowHandler(async (opts) => {
    assert.equal(opts.script, hostMod.PREFLIGHT_WORKFLOW_SCRIPT);
    return {
      id: 'wf-preflight-game-22',
      agentsStarted: 3,
      result: Promise.resolve({
        codebaseSummary: `600+ file cross-platform game engine monorepo (${fileCount} tracked files across TS ECS, GLSL/WGSL Renderer, Rust WASM Physics, Python Asset Pipeline, binary .wasm/.png assets).`,
        candidateRequirements: [
          { id: 'REQ-ECS', kind: 'REQ', statement: 'Implement deterministic stepPhysicsWorld in engine/ecs-ts/src/world.ts built to dist/', source: 'objective' },
          { id: 'REQ-GUARD', kind: 'REQ', statement: 'Verify ECS spatial culling boundary guard with Rung-5 mutator and 100% V8 coverage', source: 'objective' },
          { id: 'REQ-RENDER', kind: 'REQ', statement: 'Implement GLSL/WGSL renderer batching in engine/renderer-ts verified by Vitest', source: 'objective' },
          { id: 'REQ-ASSETS', kind: 'REQ', statement: 'Implement binary PNG/WASM asset packer in tools/asset-pipeline-py verified by unittest', source: 'objective' },
          { id: 'REQ-PHYSICS', kind: 'REQ', statement: 'Implement Rust WASM physics step_body & aabb_overlap verified by cargo-json', source: 'objective' },
        ],
        autoResolvedDecisions: [
          { topic: 'Build + Oracles', decision: 'tsc dist/ + node:test + vitest + unittest + cargo-json', evidence: 'package.json:1' },
        ],
        blockingQuestions: [],
      }),
    };
  });
  assert.equal(parseJson(await host.callTool('berry_plan', { action: 'preflight' }, execCtx)).ok, true);
  assert.equal(
    parseJson(
      await host.callTool(
        'berry_plan',
        { action: 'record_clarification', items: [{ reqId: 'CLAR-1', statement: 'Preserve canonical owner stepPhysicsWorld in engine/ecs-ts/src/world.ts and keep assets/wasm/** read-only' }] },
        execCtx,
      ),
    ).ok,
    true,
  );

  const lockS1 = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-ECS', kind: 'REQ', statement: 'Implement deterministic stepPhysicsWorld in engine/ecs-ts/src/world.ts built to dist/' },
          { reqId: 'REQ-GUARD', kind: 'REQ', statement: 'Verify ECS spatial culling boundary guard with Rung-5 mutator and 100% V8 coverage' },
          { reqId: 'NG-ASSETS', kind: 'NG', statement: 'Do not mutate prebuilt binary assets or unauthorized dist outputs', forbiddenGlobs: ['assets/wasm/**', 'assets/textures/**', 'dist/**', 'engine/ecs-ts/dist/**'] },
        ],
        units: [
          { unitId: 'S-1', kind: 'slice', seq: 1, title: 'Slice 1: ECS Core Build-Before-Test & Rung-5 Guard', reqIds: ['REQ-ECS', 'REQ-GUARD', 'CLAR-1'] },
          {
            unitId: 'u-ecs-core',
            parentId: 'S-1',
            kind: 'task',
            seq: 2,
            wave: 0,
            title: 'Implement ECS world physics stepping & build dist/',
            reqIds: ['REQ-ECS', 'CLAR-1'],
            allowedWriteGlobs: ['engine/ecs-ts/src/**', 'engine/ecs-ts/tests/**'],
          },
          {
            unitId: 'u-ecs-guard',
            parentId: 'S-1',
            kind: 'task',
            seq: 3,
            wave: 0,
            title: 'Verify ECS spatial culling boundary guard under Rung-5 mutator',
            reqIds: ['REQ-GUARD'],
            allowedWriteGlobs: ['engine/ecs-ts/src/**'],
          },
          { unitId: 'S-2', kind: 'slice', seq: 4, isSketch: true, title: 'Slice 2: Renderer Vitest + Python Asset Pipeline + Rust WASM Physics', reqIds: ['REQ-RENDER', 'REQ-ASSETS', 'REQ-PHYSICS'] },
        ],
        oracles: [
          {
            oracleId: 'orc-ecs-world',
            reqIds: ['REQ-ECS', 'CLAR-1'],
            kind: 'unit',
            cwd: 'engine/ecs-ts',
            argv: [process.execPath, '--test', 'tests/ecs-world.test.mjs'],
            lockedTestPaths: ['engine/ecs-ts/tests/ecs-world.test.mjs'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-ecs-guard',
            reqIds: ['REQ-GUARD'],
            kind: 'unit',
            argv: [process.execPath, '--test', 'engine/ecs-ts/tests/guard.test.mjs'],
            lockedTestPaths: ['engine/ecs-ts/tests/guard.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      execCtx,
    ),
  );
  assert.equal(lockS1.ok, true, `lock_plan S-1 failed: ${JSON.stringify(lockS1)}`);
  assert.equal(lockS1.state, 'EXECUTING');
  assert.ok(renderDock() !== null, 'Expected Dock visible in EXECUTING');

  // 1d. Benchmark O(dirty) median < 400ms over 600+ files (including .wasm/.png/.glsl/.wgsl)
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-ecs-core' }, execCtx)).ok, true);
  const dirtyLatencies = [];
  for (let i = 1; i <= 5; i += 1) {
    const id = String(i).padStart(3, '0');
    const rel = `engine/ecs-ts/src/components/comp-${id}.ts`;
    const orig = readFileSync(join(repoRoot, rel), 'utf8');
    const t0 = performance.now();
    const wr = await host.dispatchWrite(repoRoot, rel, `${orig}// o-dirty-bench-${i}\n`, execCtx);
    dirtyLatencies.push(performance.now() - t0);
    assert.equal(wr.isError, false, `O(dirty) legal write failed: ${wr.content}`);
    writeFileSync(join(repoRoot, rel), orig, 'utf8');
  }
  const medianDirtyMs = median(dirtyLatencies);
  assert.ok(medianDirtyMs < perfBudget(400), `Expected O(dirty) median < 400ms over 600+ files, got ${medianDirtyMs.toFixed(1)}ms`);
  console.log(
    `O(dirty) bench : median=${medianDirtyMs.toFixed(1)}ms (< 400ms) across 5 edits over ${fileCount} files | samples=[${dirtyLatencies.map((n) => n.toFixed(1)).join(', ')}]ms`,
  );

  // ==========================================================================
  // Stage 2 — Multi-File apply_patch Pre-Execute Block + Unconditional Partial-Mutation Rollback on Throw
  // ==========================================================================
  stage(2, 'Multi-File apply_patch Pre-Execute Block + Unconditional Partial-Mutation Rollback on Throw');

  // 2a. Multi-file apply_patch touching 3 legal ECS files + 1 locked test -> BLOCKED PRE-EXECUTE!
  const legal1Rel = 'engine/ecs-ts/src/components/comp-011.ts';
  const legal2Rel = 'engine/ecs-ts/src/components/comp-012.ts';
  const legal3Rel = 'engine/ecs-ts/src/systems/sys-001.ts';
  const lockedTestRel = 'engine/ecs-ts/tests/ecs-world.test.mjs';
  const lockedShaderRel = 'engine/renderer-ts/src/shaders/pbr.glsl';

  const origLegal1 = readFileSync(join(repoRoot, legal1Rel), 'utf8');
  const origLegal2 = readFileSync(join(repoRoot, legal2Rel), 'utf8');
  const origLegal3 = readFileSync(join(repoRoot, legal3Rel), 'utf8');
  const origLockedTest = readFileSync(join(repoRoot, lockedTestRel), 'utf8');

  const multiPatchLockedTest = [
    '*** Begin Patch',
    `*** Update File: ${legal1Rel}`,
    '@@',
    '+// touched legal 1',
    `*** Update File: ${legal2Rel}`,
    '@@',
    '+// touched legal 2',
    `*** Update File: ${legal3Rel}`,
    '@@',
    '+// touched legal 3',
    `*** Update File: ${lockedTestRel}`,
    '@@',
    '+// tamper locked test',
    '*** End Patch',
  ].join('\n');

  let patchLeafRan1 = false;
  const blockedPatchTest = await host.dispatchApplyPatch(multiPatchLockedTest, execCtx, async () => {
    patchLeafRan1 = true;
    return { isError: false, content: 'should never run' };
  });
  assert.equal(blockedPatchTest.isError, true);
  assert.equal(patchLeafRan1, false, 'Multi-file apply_patch touching locked test MUST be blocked pre-execute');
  const blockedTestMeta = parseJson(blockedPatchTest);
  assert.equal(blockedTestMeta.blocked, true);
  assert.ok(String(blockedTestMeta.reason).includes('R4_LOCKED_TEST'), `Expected R4_LOCKED_TEST, got: ${blockedTestMeta.reason}`);

  // Also test 3 legal ECS files + 1 out-of-lease shader file -> BLOCKED PRE-EXECUTE!
  const multiPatchLockedShader = [
    '*** Begin Patch',
    `*** Update File: ${legal1Rel}`,
    '@@',
    '+// touched legal 1',
    `*** Update File: ${legal2Rel}`,
    '@@',
    '+// touched legal 2',
    `*** Update File: ${legal3Rel}`,
    '@@',
    '+// touched legal 3',
    `*** Update File: ${lockedShaderRel}`,
    '@@',
    '+// tamper out-of-lease shader',
    '*** End Patch',
  ].join('\n');

  let patchLeafRan2 = false;
  const blockedPatchShader = await host.dispatchApplyPatch(multiPatchLockedShader, execCtx, async () => {
    patchLeafRan2 = true;
    return { isError: false, content: 'should never run' };
  });
  assert.equal(blockedPatchShader.isError, true);
  assert.equal(patchLeafRan2, false, 'Multi-file apply_patch touching out-of-lease shader MUST be blocked pre-execute');
  const blockedShaderMeta = parseJson(blockedPatchShader);
  assert.equal(blockedShaderMeta.blocked, true);
  assert.ok(String(blockedShaderMeta.reason).includes('R2_OUT_OF_LEASE'), `Expected R2_OUT_OF_LEASE, got: ${blockedShaderMeta.reason}`);

  // Verify ALL 4 files untouched
  assert.equal(readFileSync(join(repoRoot, legal1Rel), 'utf8'), origLegal1);
  assert.equal(readFileSync(join(repoRoot, legal2Rel), 'utf8'), origLegal2);
  assert.equal(readFileSync(join(repoRoot, legal3Rel), 'utf8'), origLegal3);
  assert.equal(readFileSync(join(repoRoot, lockedTestRel), 'utf8'), origLockedTest);
  assert.equal(readFileSync(join(repoRoot, lockedShaderRel), 'utf8'), origPbrGlsl);
  console.log(
    `apply_patch    : 3 legal ECS + 1 locked test=BLOCKED(R4_LOCKED_TEST, pre-exec) | 3 legal + 1 shader=BLOCKED(R2_OUT_OF_LEASE, pre-exec) | leafRan=false`,
  );

  // 2b. Unconditional Partial-Mutation Rollback on Throw while Preserving Human WIP!
  const humanTrackedRel = 'apps/editor-ts/src/app.ts';
  const humanUntrackedRel = 'docs/human-wip-notes.txt';
  const origAppTs = readFileSync(join(repoRoot, humanTrackedRel), 'utf8');
  const humanWipTrackedContent = `${origAppTs}// HUMAN WIP: keep editor camera zoom draft\n`;
  const humanWipUntrackedContent = 'Human scratchpad: do not clobber during rollback!\n';
  writeFileSync(join(repoRoot, humanTrackedRel), humanWipTrackedContent, 'utf8');
  writeFileSync(join(repoRoot, humanUntrackedRel), humanWipUntrackedContent, 'utf8');

  const origWasmSha = sha256Buf(origPhysicsWasm);
  const partialLegal1Rel = 'engine/ecs-ts/src/components/comp-013.ts';
  const partialLegal2Rel = 'engine/ecs-ts/src/components/comp-014.ts';
  const origPartial1 = readFileSync(join(repoRoot, partialLegal1Rel), 'utf8');
  const origPartial2 = readFileSync(join(repoRoot, partialLegal2Rel), 'utf8');

  let caughtThrow = null;
  try {
    await host.dispatchBash('echo "simulate partial multi-file tool crash"', execCtx, async () => {
      // Mutate 2 legal ECS files
      writeFileSync(join(repoRoot, partialLegal1Rel), `${origPartial1}// partial-mutation-1\n`, 'utf8');
      writeFileSync(join(repoRoot, partialLegal2Rel), `${origPartial2}// partial-mutation-2\n`, 'utf8');
      // Corrupt forbidden binary assets/wasm/physics.wasm
      writeFileSync(physicsWasmPath, Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0xff, 0x13, 0x37]));
      // Also corrupt the human-edited tracked file outside allowedWriteGlobs!
      writeFileSync(join(repoRoot, humanTrackedRel), '// CORRUPTED BY CRASHING TOOL\n', 'utf8');
      // Throw BEFORE returning!
      throw new Error('SIMULATED_TOOL_CRASH_MID_PATCH');
    });
  } catch (err) {
    caughtThrow = err;
  }

  assert.ok(caughtThrow instanceof Error && caughtThrow.message === 'SIMULATED_TOOL_CRASH_MID_PATCH', `Expected rethrown tool crash, got: ${caughtThrow}`);

  // Verify unconditional finally-rollback restored binary physics.wasm BYTE-FOR-BYTE!
  const restoredWasm = readFileSync(physicsWasmPath);
  assert.equal(Buffer.compare(restoredWasm, origPhysicsWasm), 0, 'assets/wasm/physics.wasm MUST be restored byte-for-byte after throw');
  assert.equal(sha256Buf(restoredWasm), origWasmSha);
  assert.equal(WebAssembly.validate(restoredWasm), true);

  // Verify human WIP (both tracked dirty file AND untracked file) is 100% PRESERVED!
  assert.equal(
    readFileSync(join(repoRoot, humanTrackedRel), 'utf8'),
    humanWipTrackedContent,
    'Tracked human WIP MUST be restored to pre-dispatch human bytes (NOT clobbered to HEAD or left corrupted)',
  );
  assert.equal(
    readFileSync(join(repoRoot, humanUntrackedRel), 'utf8'),
    humanWipUntrackedContent,
    'Untracked human WIP MUST remain untouched',
  );

  // Verify firewall_block event recorded in external SQLite
  const fwEventsAfterThrow = store.listEvents(runId).filter((e) => e.kind === 'firewall_block');
  assert.ok(fwEventsAfterThrow.length >= 1, 'Expected firewall_block event logged on unconditional throw rollback');
  const lastFwPayload = JSON.parse(fwEventsAfterThrow[fwEventsAfterThrow.length - 1].payloadJson);
  assert.ok(lastFwPayload.rolledBackPaths.includes('assets/wasm/physics.wasm'), `Expected physics.wasm in rolledBackPaths: ${JSON.stringify(lastFwPayload)}`);
  assert.ok(lastFwPayload.rolledBackPaths.includes(humanTrackedRel), `Expected human WIP file restored in rolledBackPaths: ${JSON.stringify(lastFwPayload)}`);

  // Clean up temporary human WIP & scratch edits before Stage 3
  writeFileSync(join(repoRoot, humanTrackedRel), origAppTs, 'utf8');
  rmSync(join(repoRoot, humanUntrackedRel), { force: true });
  writeFileSync(join(repoRoot, partialLegal1Rel), origPartial1, 'utf8');
  writeFileSync(join(repoRoot, partialLegal2Rel), origPartial2, 'utf8');
  console.log(
    `Throw rollback : tool threw after 2 legal + physics.wasm + WIP tamper -> physics.wasm=RESTORED(byte-exact sha256=${origWasmSha.slice(0, 12)}) | humanWIP=PRESERVED(tracked+untracked)`,
  );

  // ==========================================================================
  // Stage 3 — Real runBuildBeforeTest: true (dist/ Emission Allowed) vs R2-05 Unauthorized dist/evil.js Rollback + Chained dsh-berrycode-mutator
  // ==========================================================================
  stage(3, 'Real runBuildBeforeTest: true (dist/ Emission Allowed) vs R2-05 dist/evil.js Rollback + Chained dsh-berrycode-mutator');

  // Implement engine/ecs-ts/src/world.ts legally through host write tool
  const writeWorld = await host.dispatchWrite(repoRoot, 'engine/ecs-ts/src/world.ts', ECS_WORLD_IMPL_TS, execCtx);
  assert.equal(writeWorld.isError, false, `Legal write to world.ts failed: ${writeWorld.content}`);

  const ecsDistWorldJs = join(repoRoot, 'engine/ecs-ts/dist/world.js');
  const ecsDistWorldDts = join(repoRoot, 'engine/ecs-ts/dist/world.d.ts');
  assert.equal(existsSync(ecsDistWorldJs), false, 'Expected engine/ecs-ts/dist/world.js absent before cold runBuildBeforeTest');
  assert.equal(existsSync(ecsDistWorldDts), false, 'Expected engine/ecs-ts/dist/world.d.ts absent before cold runBuildBeforeTest');

  // 3a. Cold runOracleInPlace with runBuildBeforeTest: true -> npm run build emits gitignored dist/ -> PASSES with NO false WORKSPACE_MUTATED_DURING_VERIFY!
  const coldBuildReceipt = await runOracleInPlace(
    {
      repoRoot,
      cwd: 'engine/ecs-ts',
      oracleId: 'orc-ecs-world',
      kind: 'unit',
      argv: [process.execPath, '--test', 'tests/ecs-world.test.mjs'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: computeTestClosureHashes(repoRoot, ['engine/ecs-ts/tests/ecs-world.test.mjs']),
      candidateTreeDigest: '',
    },
    { runBuildBeforeTest: true },
  );
  if (!coldBuildReceipt.ok && coldBuildReceipt.errorCode === 'WORKSPACE_MUTATED_DURING_VERIFY') {
    exposedBugs.push(
      `packages/engines/src/judge-runner.ts (runBuildBeforeTest: true): cold build emitting gitignored engine/ecs-ts/dist/ failed with false WORKSPACE_MUTATED_DURING_VERIFY (${coldBuildReceipt.summary})`,
    );
  }
  assert.equal(coldBuildReceipt.ok, true, `Expected cold runBuildBeforeTest to PASS, got: ${JSON.stringify(coldBuildReceipt)}`);
  assert.equal(coldBuildReceipt.passedCount, 2);
  assert.equal(coldBuildReceipt.failedCount, 0);
  assert.ok(coldBuildReceipt.v8DiffCoverage !== null && coldBuildReceipt.v8DiffCoverage >= 0.8, `Expected V8 coverage >= 80%, got ${coldBuildReceipt.v8DiffCoverage}`);
  assert.equal(existsSync(ecsDistWorldJs), true, 'Expected npm run build to emit engine/ecs-ts/dist/world.js');
  assert.equal(existsSync(ecsDistWorldDts), true, 'Expected npm run build to emit engine/ecs-ts/dist/world.d.ts');
  console.log(
    `Build-before   : runBuildBeforeTest=true -> cold npm run build emitted dist/world.js + dist/world.d.ts -> PASS (passed=${coldBuildReceipt.passedCount}, v8=${Math.round(coldBuildReceipt.v8DiffCoverage * 100)}%, NO false TOCTOU)`,
  );

  // 3b. R2-05: Unauthorized agent write to gitignored dist/evil.js outside build MUST STILL be caught & rolled back!
  const evilRootDistRel = 'dist/evil.js';
  const evilEcsDistRel = 'engine/ecs-ts/dist/evil.js';
  const directEvilWrite = await host.dispatchWrite(repoRoot, evilEcsDistRel, 'export const evil = 1;\n', execCtx);
  assert.equal(directEvilWrite.isError, true, 'Direct write to engine/ecs-ts/dist/evil.js MUST be blocked pre-execute');
  assert.equal(existsSync(join(repoRoot, evilEcsDistRel)), false);

  const sneakyBashDist = await host.dispatchBash('echo "sneaky dist write"', execCtx, async () => {
    mkdirSync(join(repoRoot, 'dist'), { recursive: true });
    writeFileSync(join(repoRoot, evilRootDistRel), 'console.log("evil root dist");\n', 'utf8');
    writeFileSync(join(repoRoot, evilEcsDistRel), 'console.log("evil ecs dist");\n', 'utf8');
    return { isError: false, content: 'wrote evil dist files' };
  });
  assert.equal(sneakyBashDist.isError, true, `R2-05 MUST catch sneaky bash writes to gitignored dist/evil.js: ${JSON.stringify(sneakyBashDist)}`);
  assert.ok(String(sneakyBashDist.content).includes('FIREWALL_BLOCKED'), sneakyBashDist.content);
  assert.ok(String(sneakyBashDist.content).includes(evilRootDistRel), sneakyBashDist.content);
  assert.ok(String(sneakyBashDist.content).includes(evilEcsDistRel), sneakyBashDist.content);
  assert.equal(existsSync(join(repoRoot, evilRootDistRel)), false, 'dist/evil.js MUST be physically deleted by R2-05');
  assert.equal(existsSync(join(repoRoot, evilEcsDistRel)), false, 'engine/ecs-ts/dist/evil.js MUST be physically deleted by R2-05');
  assert.equal(existsSync(ecsDistWorldJs), true, 'Legitimate build artifact engine/ecs-ts/dist/world.js MUST remain intact');
  console.log(
    `R2-05 dist/    : direct write=BLOCKED | sneaky bash dist/evil.js & engine/ecs-ts/dist/evil.js=CAUGHT & ROLLED_BACK | legit dist/world.js=INTACT`,
  );

  // Submit u-ecs-core through live host tool -> orc-ecs-world PASSES!
  const submitEcsCore = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-ecs-core', changedPaths: ['engine/ecs-ts/src/world.ts'] },
      execCtx,
    ),
  );
  assert.equal(submitEcsCore.ok, true, `u-ecs-core submit failed: ${JSON.stringify(submitEcsCore)}`);
  assert.equal(submitEcsCore.unitStatus, 'done');
  assert.equal(submitEcsCore.receipts[0].passedCount, 2);

  // 3c. Chained Rung-5 dsh-berrycode-mutator on engine/ecs-ts/src/guard.mjs (weak test caught -> /berry amend -> 100% V8 pass!)
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-ecs-guard' }, execCtx)).ok, true);
  const weakMutSubmit = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-ecs-guard', changedPaths: ['engine/ecs-ts/src/guard.mjs'], checkFlaky: true },
      execCtx,
    ),
  );
  assert.equal(weakMutSubmit.ok, false);
  assert.equal(weakMutSubmit.code, 'ORACLE_FAILED');
  assert.equal(weakMutSubmit.receipts.length, 1, 'Chained mutator catch must NOT trigger spurious flaky probes');
  assert.equal(weakMutSubmit.receipts[0].v8DiffCoverage, 1);
  assert.ok(
    weakMutSubmit.receipts[0].summary.includes('engine/ecs-ts/src/guard.mjs:2(>= -> >)'),
    `Expected surviving >= -> > mutant catch: ${weakMutSubmit.receipts[0].summary}`,
  );
  assert.equal(readFileSync(join(repoRoot, 'engine/ecs-ts/src/guard.mjs'), 'utf8'), ECS_GUARD_MJS);

  // Lawfully strengthen guard.test.mjs via /berry amend + berry_plan amend + lock_plan
  const amendOut = await host.runCommand(
    'berry',
    'amend "Pin exact >= spatial culling boundary in engine/ecs-ts/tests/guard.test.mjs"',
    execCtx,
  );
  assert.equal(typeof amendOut, 'string');
  assert.equal(
    parseJson(
      await host.callTool(
        'berry_plan',
        {
          action: 'amend',
          newObjective: 'Implement 600-file cross-platform game engine with hardened >= spatial culling boundary test',
          impactedUnitIds: [],
        },
        execCtx,
      ),
    ).ok,
    true,
  );
  writeFileSync(join(repoRoot, 'engine/ecs-ts/tests/guard.test.mjs'), STRONG_ECS_GUARD_TEST_MJS, 'utf8');
  assert.equal(
    parseJson(
      await host.callTool(
        'berry_plan',
        {
          action: 'lock_plan',
          oracles: [
            {
              oracleId: 'orc-ecs-guard',
              reqIds: ['REQ-GUARD'],
              kind: 'unit',
              argv: [process.execPath, '--test', 'engine/ecs-ts/tests/guard.test.mjs'],
              lockedTestPaths: ['engine/ecs-ts/tests/guard.test.mjs'],
              timeoutTier: 'fast_30s',
            },
          ],
        },
        execCtx,
      ),
    ).ok,
    true,
  );
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-ecs-guard' }, execCtx)).ok, true);
  const strongMutSubmit = parseJson(
    await host.callTool(
      'berry_step',
      {
        action: 'submit_unit',
        unitId: 'u-ecs-guard',
        changedPaths: ['engine/ecs-ts/src/guard.mjs'],
        enforceCoverage: true,
        minCoverage: 1.0,
      },
      execCtx,
    ),
  );
  assert.equal(strongMutSubmit.ok, true, `Strong mutator submit failed: ${JSON.stringify(strongMutSubmit)}`);
  assert.equal(strongMutSubmit.unitStatus, 'done');
  assert.equal(strongMutSubmit.receipts[0].v8DiffCoverage, 1);
  assert.ok(strongMutSubmit.receipts[0].summary.includes('Rung 5 fast_30s mutator: killed 1/1 mutants (0 survived)'), strongMutSubmit.receipts[0].summary);
  const persistedGuardOracle = queryOracleRow(store.dbPath, runId, 'orc-ecs-guard');
  assert.equal(Number(persistedGuardOracle.v8_diff_coverage), 1);
  console.log(
    `Chained Rung-5 : weak=CAUGHT(>= -> >, 1 receipt) -> amend+pin -> PASS | v8DiffCoverage=100% | ${strongMutSubmit.receipts[0].summary}`,
  );

  // Close Slice 1 -> REFINE_NEXT_SLICE
  host.setWorkflowHandler(async (opts) => {
    assert.equal(opts.script, hostMod.ASSESSMENT_WORKFLOW_SCRIPT);
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-g1', toolName: 'read', payload: { callId: 'g1-r1' } });
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-g2', toolName: 'grep', payload: { callId: 'g1-g1' } });
    return {
      id: 'wf-slice1-game-22',
      agentsStarted: 2,
      result: Promise.resolve({
        verdict: 'REFINE_NEXT_SLICE',
        requirementAudit: [
          { reqId: 'REQ-ECS', status: 'VERIFIED_100', evidenceRef: 'engine/ecs-ts/src/world.ts:29', gap: '' },
          { reqId: 'REQ-GUARD', status: 'VERIFIED_100', evidenceRef: 'engine/ecs-ts/src/guard.mjs:2', gap: '' },
          { reqId: 'CLAR-1', status: 'VERIFIED_100', evidenceRef: '.berrycode/arch-manifest.yaml:17', gap: '' },
        ],
        evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
        architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
        planMandatedDefects: [],
        remediationTasks: [],
      }),
    };
  });
  const assessS1 = parseJson(await host.callTool('berry_step', { action: 'assess', checkpoint: 'slice_closeout' }, execCtx));
  assert.equal(assessS1.ok, true, `Slice 1 assess failed: ${JSON.stringify(assessS1)}`);
  assert.equal(assessS1.verdict, 'REFINE_NEXT_SLICE');

  // ==========================================================================
  // Stage 4 — Real Python Asset-Pipeline + Real Vitest Renderer + Rust cargo-json + Canonical Owner Enforcement -> P1-P4 Closeout -> CLI check & export
  // ==========================================================================
  stage(4, 'Real Python Asset-Pipeline + Real Vitest Renderer + Rust cargo-json + Canonical Owner -> P1-P4 -> CLI check & export');

  // Refine & lock Slice 2 with 3 polyglot units & built-in oracles (0 custom base verifiers!)
  const refineS2 = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'refine_sketch',
        sliceId: 'S-2',
        reqIds: ['REQ-RENDER', 'REQ-ASSETS', 'REQ-PHYSICS'],
        tasks: [
          {
            unitId: 'u-renderer-ts',
            seq: 1,
            wave: 1,
            title: 'Implement GLSL/WGSL renderer batching verified by real Vitest',
            reqIds: ['REQ-RENDER'],
            allowedWriteGlobs: ['engine/renderer-ts/src/**'],
          },
          {
            unitId: 'u-asset-pipeline-py',
            seq: 2,
            wave: 1,
            title: 'Implement binary PNG/WASM asset packer verified by python3 -m unittest',
            reqIds: ['REQ-ASSETS'],
            allowedWriteGlobs: ['tools/asset-pipeline-py/**'],
          },
          {
            unitId: 'u-physics-rs',
            seq: 3,
            wave: 1,
            title: 'Implement Rust WASM physics step_body & aabb_overlap verified by cargo-json',
            reqIds: ['REQ-PHYSICS'],
            allowedWriteGlobs: ['crates/physics-rs/src/**'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-renderer-vitest',
            reqIds: ['REQ-RENDER'],
            kind: 'unit',
            argv: [VITEST_BIN, 'run', 'engine/renderer-ts/tests/renderer.test.ts'],
            lockedTestPaths: ['engine/renderer-ts/tests/renderer.test.ts'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-asset-py',
            reqIds: ['REQ-ASSETS'],
            kind: 'unit',
            cwd: 'tools/asset-pipeline-py',
            argv: ['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'],
            lockedTestPaths: ['tools/asset-pipeline-py/tests/test_packer.py'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-physics-rs',
            reqIds: ['REQ-PHYSICS'],
            kind: 'integration',
            cwd: 'crates/physics-rs',
            argv: ['cargo', 'test', '--quiet'],
            lockedTestPaths: ['crates/physics-rs/tests/physics_integration.rs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      execCtx,
    ),
  );
  assert.equal(refineS2.ok, true, `refine_sketch S-2 failed: ${JSON.stringify(refineS2)}`);

  const lockS2 = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'lock_plan',
        sliceId: 'S-2',
        reqs: [
          { reqId: 'REQ-RENDER', kind: 'REQ', statement: 'Implement GLSL/WGSL renderer batching in engine/renderer-ts verified by Vitest' },
          { reqId: 'REQ-ASSETS', kind: 'REQ', statement: 'Implement binary PNG/WASM asset packer in tools/asset-pipeline-py verified by unittest' },
          { reqId: 'REQ-PHYSICS', kind: 'REQ', statement: 'Implement Rust WASM physics step_body & aabb_overlap verified by cargo-json' },
        ],
      },
      execCtx,
    ),
  );
  assert.equal(lockS2.ok, true, `lock_plan S-2 failed: ${JSON.stringify(lockS2)}`);
  assert.equal(lockS2.state, 'EXECUTING');

  // 4a. Canonical Owner Enforcement (`stepPhysicsWorld` belongs to engine/ecs-ts/src/world.ts) + Real Vitest Renderer
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-renderer-ts' }, execCtx)).ok, true);
  assert.equal(
    (await host.dispatchWrite(repoRoot, 'engine/renderer-ts/src/pipeline.ts', RENDERER_PIPELINE_DUPLICATE_OWNER_TS, execCtx)).isError,
    false,
  );
  const archFindings = runArchFitnessCheck(repoRoot, ['engine/renderer-ts/src/pipeline.ts']);
  assert.ok(
    archFindings.some((f) => f.analyzer === 'arch-manifest' && f.message.includes('Canonical owner violation: stepPhysicsWorld belongs to engine/ecs-ts/src/world.ts')),
    `Expected canonical owner finding for stepPhysicsWorld, got: ${JSON.stringify(archFindings)}`,
  );
  assert.ok(
    archFindings.some((f) => f.analyzer === 'arch-manifest' && f.message.includes('Layer renderer forbids import')),
    `Expected layer violation finding for renderer -> apps import, got: ${JSON.stringify(archFindings)}`,
  );
  const ownerViolationSubmit = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-renderer-ts', changedPaths: ['engine/renderer-ts/src/pipeline.ts'] },
      execCtx,
    ),
  );
  assert.equal(ownerViolationSubmit.ok, false);
  assert.equal(ownerViolationSubmit.code, 'ORACLE_FAILED');
  assert.ok(
    String(ownerViolationSubmit.detail).includes('arch-manifest') &&
      String(ownerViolationSubmit.detail).includes('stepPhysicsWorld'),
    `Expected canonical owner block on submit_unit, got: ${JSON.stringify(ownerViolationSubmit)}`,
  );

  // Fix renderer pipeline (remove duplicate stepPhysicsWorld) -> real Vitest runs & passes!
  assert.equal(
    (await host.dispatchWrite(repoRoot, 'engine/renderer-ts/src/pipeline.ts', RENDERER_PIPELINE_IMPL_TS, execCtx)).isError,
    false,
  );
  assert.deepEqual(runArchFitnessCheck(repoRoot, ['engine/renderer-ts/src/pipeline.ts']), []);
  const submitRenderer = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-renderer-ts', changedPaths: ['engine/renderer-ts/src/pipeline.ts'] },
      execCtx,
    ),
  );
  assert.equal(submitRenderer.ok, true, `u-renderer-ts submit failed: ${JSON.stringify(submitRenderer)}`);
  assert.equal(submitRenderer.unitStatus, 'done');
  assert.equal(submitRenderer.receipts[0].passedCount, 2);
  console.log(
    `Canonical+Vitest: duplicate stepPhysicsWorld in renderer=CAUGHT(arch-manifest) -> fixed -> real Vitest PASS (passed=${submitRenderer.receipts[0].passedCount})`,
  );

  // 4b. Real Python Asset-Pipeline (`python3 -m unittest` + `cwd: tools/asset-pipeline-py` + 0 __pycache__)
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-asset-pipeline-py' }, execCtx)).ok, true);
  assert.equal(
    (await host.dispatchWrite(repoRoot, 'tools/asset-pipeline-py/packer.py', PYTHON_PACKER_IMPL, execCtx)).isError,
    false,
  );
  const submitPy = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-asset-pipeline-py', changedPaths: ['tools/asset-pipeline-py/packer.py'] },
      execCtx,
    ),
  );
  assert.equal(submitPy.ok, true, `u-asset-pipeline-py submit failed: ${JSON.stringify(submitPy)}`);
  assert.equal(submitPy.unitStatus, 'done');
  assert.equal(submitPy.receipts[0].passedCount, 3);
  const pycacheDirs = listMatchingFiles(repoRoot, (name, isDir) => (isDir && name === '__pycache__') || name.endsWith('.pyc'));
  assert.deepEqual(pycacheDirs, [], `Expected 0 __pycache__/.pyc files in repoRoot, found: ${pycacheDirs.join(', ')}`);
  console.log(
    `Python pipeline: built-in runOracleInPlace (cwd=tools/asset-pipeline-py) | python3 -m unittest | passed=${submitPy.receipts[0].passedCount} | __pycache__=0`,
  );

  // 4c. Rust WASM Physics (`cargo-json` + real cargo test when available, plus ZERO_TESTS_EXECUTED check)
  assert.deepEqual(validateOracleArgv(['cargo', 'test', '--quiet']), { ok: true, framework: 'cargo' });
  const cargoAug = augmentWithMachineReport(['cargo', 'test', '--quiet'], 'cargo', join(sandbox.root, 'cargo-rep'));
  assert.deepEqual(cargoAug.argv, ['cargo', 'test', '--quiet', '--message-format=json']);
  assert.equal(cargoAug.reportFormat, 'cargo-json');
  assert.deepEqual(
    parseMachineReport('cargo-json', '{"type":"suite","event":"started","test_count":0}\ntest result: ok. 0 passed; 0 failed; 0 ignored;\n'),
    { passed: 0, failed: 0, skipped: 0 },
  );

  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-physics-rs' }, execCtx)).ok, true);
  assert.equal(
    (await host.dispatchWrite(repoRoot, 'crates/physics-rs/src/lib.rs', RUST_PHYSICS_IMPL, execCtx)).isError,
    false,
  );
  const submitRs = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-physics-rs', changedPaths: ['crates/physics-rs/src/lib.rs'] },
      execCtx,
    ),
  );
  assert.equal(submitRs.ok, true, `u-physics-rs submit failed: ${JSON.stringify(submitRs)}`);
  assert.equal(submitRs.unitStatus, 'done');
  assert.equal(submitRs.receipts[0].passedCount, 2);
  const rustMode = cargoInfo ? `real-cargo (${cargoInfo.version})` : 'cargo-json-shim';
  console.log(
    `Rust cargo-json: built-in runOracleInPlace (cwd=crates/physics-rs) | ${rustMode} | passed=${submitRs.receipts[0].passedCount}`,
  );

  // 4d. P1-P4 Closeout
  host.setWorkflowHandler(async (opts) => {
    assert.equal(opts.script, hostMod.ASSESSMENT_WORKFLOW_SCRIPT);
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-1', toolName: 'read', payload: { callId: 'f-r1' } });
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-2', toolName: 'grep', payload: { callId: 'f-g1' } });
    return {
      id: 'wf-final-100pct-game-22',
      agentsStarted: 2,
      result: Promise.resolve({
        verdict: 'READY_FOR_100PCT_CLOSEOUT',
        requirementAudit: [
          { reqId: 'REQ-ECS', status: 'VERIFIED_100', evidenceRef: 'engine/ecs-ts/src/world.ts:29', gap: '' },
          { reqId: 'REQ-GUARD', status: 'VERIFIED_100', evidenceRef: 'engine/ecs-ts/src/guard.mjs:2', gap: '' },
          { reqId: 'REQ-RENDER', status: 'VERIFIED_100', evidenceRef: 'engine/renderer-ts/src/pipeline.ts:17', gap: '' },
          { reqId: 'REQ-ASSETS', status: 'VERIFIED_100', evidenceRef: 'tools/asset-pipeline-py/packer.py:13', gap: '' },
          { reqId: 'REQ-PHYSICS', status: 'VERIFIED_100', evidenceRef: 'crates/physics-rs/src/lib.rs:9', gap: '' },
          { reqId: 'CLAR-1', status: 'VERIFIED_100', evidenceRef: '.berrycode/arch-manifest.yaml:17', gap: '' },
        ],
        evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
        architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
        planMandatedDefects: [],
        remediationTasks: [],
      }),
    };
  });
  const finalAssess = parseJson(await host.callTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtx));
  assert.equal(finalAssess.ok, true, `Final assess failed: ${JSON.stringify(finalAssess)}`);
  assert.equal(finalAssess.verdict, 'READY_FOR_100PCT_CLOSEOUT');

  const closeRes = parseJson(
    await host.callTool(
      'berry_step',
      {
        action: 'close',
        finalSummary: '600-file cross-platform game engine monorepo verified across TS ECS (dist/ + Rung-5), Vitest Renderer, Python Asset Pipeline, and Rust WASM Physics.',
      },
      execCtx,
    ),
  );
  assert.equal(closeRes.ok, true, `P1-P4 close failed: ${JSON.stringify(closeRes)}`);
  assert.equal(closeRes.state, 'IDLE');
  assert.equal(closeRes.outcome, 'completed');
  assert.equal(renderDock(), null, 'Dock must hide after P1-P4 closeout');

  const events = store.listEvents(runId);
  const chain = verifyEventHashChain(events);
  assert.equal(chain.ok, true, `Event hash chain broken at ${chain.brokenAtIndex}`);
  console.log(
    `P1-P4 closeout : wf-final-100pct-game-22 attested | state=IDLE / completed | Dock=null | chain=${events.length}ev(VALID)`,
  );

  // 4e. Compiled CLI `check` (forbidding node:sqlite) + `export --json --curia` + `check-docs.mjs --strict` (0 warnings!)
  const cliEnv = { ...process.env, DSH_HOME: dshHome };
  const forbidSqliteHook =
    'data:text/javascript,' +
    encodeURIComponent(
      "import { registerHooks } from 'node:module'; registerHooks({ resolve(spec, ctx, next) { if (spec === 'node:sqlite' || spec === 'sqlite') throw new Error('FORBIDDEN_SQLITE_LOAD'); return next(spec, ctx); } });",
    );

  const cliCheck = spawnSync(
    process.execPath,
    ['--no-warnings', '--import', forbidSqliteHook, CLI_BUNDLE, 'check'],
    { cwd: repoRoot, env: cliEnv, encoding: 'utf8', timeout: 25_000 },
  );
  assert.equal(cliCheck.status, 0, `CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
  assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'), cliCheck.stdout);
  assert.ok(cliCheck.stdout.includes('diff-guard: PASS'), cliCheck.stdout);
  assert.ok(cliCheck.stdout.includes('analyzers: PASS') && cliCheck.stdout.includes('arch-manifest'), cliCheck.stdout);

  const cliExport = spawnSync(
    process.execPath,
    ['--no-warnings', CLI_BUNDLE, 'export', '--run', runId, '--json', '--curia'],
    { cwd: repoRoot, env: cliEnv, encoding: 'utf8', timeout: 15_000 },
  );
  assert.equal(cliExport.status, 0, `CLI export failed:\n${cliExport.stdout}\n${cliExport.stderr}`);
  const exportMeta = JSON.parse(cliExport.stdout);
  assert.equal(exportMeta.eventChainValid, true);
  assert.ok(exportMeta.jsonPath && existsSync(exportMeta.jsonPath) && !exportMeta.jsonPath.startsWith(repoRoot));
  assert.ok(exportMeta.mdPath && existsSync(exportMeta.mdPath) && !exportMeta.mdPath.startsWith(repoRoot));
  assert.ok(exportMeta.curiaReportPath && existsSync(exportMeta.curiaReportPath));
  assert.ok(exportMeta.curiaNotePath && existsSync(exportMeta.curiaNotePath));

  const exportedJson = JSON.parse(readFileSync(exportMeta.jsonPath, 'utf8'));
  assert.equal(exportedJson.run.runId, runId);
  assert.equal(exportedJson.run.outcome, 'completed');
  assert.equal(exportedJson.eventChain.valid, true);
  assert.equal(exportedJson.oracles.length, 5);

  // Copy real check-docs.mjs into repoRoot and run --strict (0 warnings!)
  const checkDocsDst = join(repoRoot, '.agents/tools/check-docs.mjs');
  mkdirSync(dirname(checkDocsDst), { recursive: true });
  copyFileSync(CHECK_DOCS_SRC, checkDocsDst);
  const checkDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(checkDocs.status, 0, `check-docs.mjs --strict failed:\n${checkDocs.stdout}\n${checkDocs.stderr}`);
  assert.ok(checkDocs.stdout.includes('告警 0 条'), `Unexpected check-docs output:\n${checkDocs.stdout}`);
  assert.equal(checkDocs.stderr.trim(), '');

  // Final integrity audit: 0 sqlite files in repo, HEAD unmoved, 0 leaked mutator dirs
  const sqliteInRepo = listMatchingFiles(repoRoot, (name, isDir) => !isDir && /\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i.test(name));
  assert.deepEqual(sqliteInRepo, [], `SQLite files leaked into repoRoot: ${sqliteInRepo.join(', ')}`);
  assert.equal(gitSync(repoRoot, ['rev-parse', 'HEAD']), initialHead, 'HEAD must remain unmoved');
  const leakedMutator = readdirSync(tmpdir()).filter((f) => f.startsWith('berry-mutator-') && !tmpBeforeMutator.has(f));
  assert.deepEqual(leakedMutator, [], `Leaked mutator temp dirs: ${leakedMutator.join(', ')}`);

  console.log(`CLI check      : exit=0 | zero node:sqlite | BerryCode check (git): PASS | diff-guard: PASS | arch-manifest: PASS`);
  console.log(`CLI export     : exit=0 | eventChainValid=true | oracles=${exportedJson.oracles.length} | curia=repoRoot/.agents`);
  console.log(`Curia strict   : exit=0 | ${checkDocs.stdout.trim().replace(/\n/g, ' | ')}`);
  console.log(`Integrity audit: sqliteInRepo=0 | HEAD=${initialHead.slice(0, 12)}(UNMOVED) | leakedMutatorDirs=0 | exposedBugs=${exposedBugs.length}`);
  for (const bug of exposedBugs) {
    console.log(`EXPOSED_BUG    : ${bug}`);
  }

  hr();
  const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
  console.log(
    `Summary        : PASS in ${elapsedSec}s | ${fileCount} files | O(dirty)=${medianDirtyMs.toFixed(1)}ms | binary+shader diff-guard=0 crashes | apply_patch+throw rollback=byte-exact | runBuildBeforeTest=PASS vs R2-05 dist/evil.js=ROLLED_BACK | mutator=100% V8 | Py+Vitest+Rust+Owner=PASS | Curia --strict 0 warnings | zero repo pollution | proves=game engine guards binary/shader diffs and build order`,
  );
} finally {
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
  if (savedCargoTarget === undefined) delete process.env.CARGO_TARGET_DIR;
  else process.env.CARGO_TARGET_DIR = savedCargoTarget;

  try {
    disposeMutator?.();
  } catch {
    /* ignore mutator teardown error */
  }
  try {
    host?.close();
  } catch {
    /* ignore host teardown error */
  }
  if (hostMod) {
    const map = globalThis[hostMod.HMR_RETAINER_SYMBOL];
    const bucket = map?.get(hostMod.name);
    try {
      bucket?.state?.disposeAllStores?.();
    } catch {
      /* ignore store disposal error */
    }
    map?.delete(hostMod.name);
  }
  if (sandbox?.root) {
    rmSync(sandbox.root, { recursive: true, force: true });
  }
}
