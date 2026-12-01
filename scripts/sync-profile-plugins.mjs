#!/usr/bin/env node
/**
 * Sync plugin dependencies + profile bundles between DSH profiles.
 *
 * DSH profiles are isolated pnpm projects: `dsh plugin --profile desktop add X`
 * installs X only for `desktop`. The same plugin does not exist for `acp`,
 * `headless`, web, etc. This script diffs two profiles and installs the missing
 * ones through the supported CLI (`dsh plugin add`), which also appends the
 * bundle to `dsh.profile.bundles`.
 *
 * Usage:
 *   node scripts/sync-profile-plugins.mjs                     # diff desktop -> acp
 *   node scripts/sync-profile-plugins.mjs --from desktop --to acp
 *   node scripts/sync-profile-plugins.mjs --to all            # every other profile
 *   node scripts/sync-profile-plugins.mjs --apply             # actually install
 *   node scripts/sync-profile-plugins.mjs --json              # machine-readable
 *
 * Safety notes:
 * - Dry-run is the default; nothing is installed without --apply.
 * - ACP reserves stdout for JSON-RPC. A plugin that writes non-protocol bytes to
 *   stdout can corrupt an ACP session, so review the plan before --apply.
 * - Only profiles that already exist on disk are touched.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const DSH_HOME = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh');
const PROFILES_DIR = join(DSH_HOME, 'profiles');

function fail(message) {
  process.stderr.write(`sync-profile-plugins error: ${message}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = { from: 'desktop', to: 'acp', apply: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') opts.apply = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--from') { opts.from = argv[++i]; if (!opts.from) fail('missing value for --from'); }
    else if (arg === '--to') { opts.to = argv[++i]; if (!opts.to) fail('missing value for --to'); }
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write('Usage: node scripts/sync-profile-plugins.mjs [--from <profile>] [--to <profile|all>] [--apply] [--json]\n');
      process.exit(0);
    } else fail(`unknown argument: ${arg}`);
  }
  return opts;
}

function readProfile(name) {
  const dir = join(PROFILES_DIR, name);
  const manifestPath = join(dir, 'package.json');
  if (!existsSync(manifestPath)) return null;
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    fail(`cannot parse ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return {
    name,
    dir,
    dependencies: manifest.dependencies ?? {},
    bundles: manifest.dsh?.profile?.bundles ?? [],
  };
}

/** Plugins present as a dependency but missing from bundles still need enabling. */
function pluginState(profile) {
  const state = new Map();
  for (const [name, spec] of Object.entries(profile.dependencies)) {
    state.set(name, { spec: String(spec), bundled: profile.bundles.includes(name) });
  }
  for (const bundle of profile.bundles) {
    if (!state.has(bundle)) state.set(bundle, { spec: null, bundled: true });
  }
  return state;
}

function listProfiles() {
  if (!existsSync(PROFILES_DIR)) fail(`no profiles directory at ${PROFILES_DIR}`);
  return readdirSync(PROFILES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .filter((name) => existsSync(join(PROFILES_DIR, name, 'package.json')))
    .sort();
}

function planFor(fromProfile, toProfile) {
  const fromState = pluginState(fromProfile);
  const toState = pluginState(toProfile);
  const missing = [];
  for (const [name, entry] of fromState) {
    if (toState.has(name)) continue;
    // In-box bundles resolve from the DSH installation and need no dependency;
    // only plugins with an explicit dependency spec can be installed here.
    if (entry.spec === null) missing.push({ name, spec: null, action: 'enable-bundle' });
    else missing.push({ name, spec: entry.spec, action: 'install' });
  }
  return missing;
}

function install(profileName, entry) {
  if (entry.action !== 'install') {
    return { ok: false, detail: `${entry.name} is an in-box bundle; add it to dsh.profile.bundles by hand` };
  }
  try {
    execFileSync('dsh', ['plugin', '--profile', profileName, 'add', entry.spec], { stdio: 'pipe', encoding: 'utf8' });
    return { ok: true };
  } catch (err) {
    const stderr = err && typeof err === 'object' && 'stderr' in err ? String(err.stderr) : String(err);
    return { ok: false, detail: stderr.trim().split('\n').slice(-3).join(' | ') };
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const fromProfile = readProfile(opts.from);
  if (!fromProfile) fail(`source profile "${opts.from}" not found under ${PROFILES_DIR}`);

  const available = listProfiles();
  const targets = opts.to === 'all' ? available.filter((name) => name !== opts.from) : [opts.to];
  for (const target of targets) {
    if (target !== opts.from && !available.includes(target)) fail(`target profile "${target}" not found (available: ${available.join(', ')})`);
  }

  const report = { dshHome: DSH_HOME, from: opts.from, applied: opts.apply, targets: [] };
  for (const targetName of targets) {
    const targetProfile = readProfile(targetName);
    if (!targetProfile) continue;
    const missing = planFor(fromProfile, targetProfile);
    const results = [];
    for (const entry of missing) {
      if (!opts.apply) { results.push({ ...entry, applied: false }); continue; }
      const outcome = install(targetName, entry);
      results.push({ ...entry, applied: outcome.ok, ...(outcome.detail ? { detail: outcome.detail } : {}) });
      if (outcome.ok) process.stderr.write(`[${opts.from} -> ${targetName}] installed ${entry.name}\n`);
    }
    report.targets.push({ profile: targetName, missing: missing.length, results });
  }

  if (opts.json) { process.stdout.write(`${JSON.stringify(report, null, 2)}\n`); return; }

  const lines = [`DSH_HOME: ${DSH_HOME}`, `source: ${opts.from}`];
  for (const target of report.targets) {
    lines.push('', `-> ${target.profile}: ${target.missing} plugin(s) missing from ${opts.from}`);
    if (target.missing === 0) { lines.push('   up to date'); continue; }
    for (const entry of target.results) {
      const mark = entry.applied ? 'installed' : (entry.action === 'enable-bundle' ? 'bundle-only' : 'missing');
      lines.push(`   [${mark}] ${entry.name}${entry.spec ? ` (${entry.spec})` : ''}${entry.detail ? ` -- ${entry.detail}` : ''}`);
    }
  }
  if (!opts.apply) lines.push('', 'dry run: re-run with --apply to install the entries marked "missing".');
  process.stdout.write(`${lines.join('\n')}\n`);
}

main();
