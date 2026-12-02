#!/usr/bin/env node
/**
 * Scale-Ladder EXTREME tier — 100,000-file 200-service Planetary Space-Ground Network monorepo.
 *
 * Thin entry point over the shared parameterized harness (`examples/lib/scale-ladder.mjs`).
 * Domain flavour: planetary space-ground network (services svc-001..svc-200, canonical
 * computeSpaceGroundLinkDigest) with a linked `wt-ground` worktree (Go ground-link
 * router + Python link-budget QoS). 20,000,000 layer-file pairs, packed
 * multi-pack-index + commit-graph, and the ported mega-diff O(N) linearity checks.
 *
 * Run with: node examples/run-planetary-space-ground-100k-scale-demo.mjs
 */
import { runScaleTier } from './lib/scale-ladder.mjs';

const SERVICES = 200;
const FILES = 100_000;

await runScaleTier({
  demoNumber: 66,
  key: 'space',
  title: 'Planetary Space-Ground Network Monorepo (200 services / 20M layer-file pairs / packed midx + commit-graph / mega-diff linearity)',
  files: FILES,
  services: SERVICES,
  filesPerService: FILES / SERVICES,
  languages: ['go', 'py'],
  packedExtras: true,
  indexFormatsProbe: false,
  megaDiffProbe: true,
  // Tightest clean-control-plane / O(dirty) redlines in the ladder.  Both are
  // ported from the retired 50k tier (which enforced 120ms / 4000ms on half the
  // files); the extreme tier carries them at 2x scale, so they are strictly
  // harder there, not weaker.
  scanIndexCleanMaxMs: 120,
  dirtyMedianMaxMs: 4000,
  domain: {
    dir: 'space',
    serviceNoun: 'service',
    idPad: 3,
    packageScope: '@planetary-space-ground',
    unitPrefix: 'Space',
    typeName: 'SpaceLinkSlice',
    canonicalFn: 'computeSpaceGroundLinkDigest',
    canonicalPrefix: 'ground',
    canonicalRegions: ['leo-polar-ground', 'mars-relay-ground'],
    worktreeName: 'wt-ground',
    releaseName: 'Planetary Space-Ground Release',
    email: 'release@planetary-space-ground.local',
    docPath: 'docs/PLANETARY_SPACE_GROUND_NETWORK_ARCH.md',
    docTitle: 'Planetary Space-Ground Network Architecture Standard',
    contractPath: '.berrycode/specs/planetary-space-ground-network-200layer-contract.md',
    contractTitle: 'Planetary Space-Ground Network 200-Layer Contract',
    secret: ['sk', 'proj', 'PlanetarySpaceGroundNetworkUplinkKey10063184725'],
    readme: ({ services, files, filesPerService, pairs }) =>
      [
        `# Planetary Space-Ground Network Monorepo (${files} Files / ${services} Services / ${pairs} Layer-File Pairs)`,
        '',
        `${services} planetary space-ground services (\`space/svc-001\` .. \`space/svc-${String(services).padStart(3, '0')}\`) x ${filesPerService} tracked files = ${files} real tracked files, ${services} separate \`tsconfig.json\`s (no root \`tsconfig.json\`), and a ${services}-layer \`.berrycode/arch-manifest.yaml\` (${pairs} layer-file pairs), seeded via single-stream \`git fast-import\` + \`git checkout -f HEAD\` + \`git gc --quiet\` + \`git multi-pack-index write\` + \`git commit-graph write --reachable\`, linked \`git worktree\` (\`wt-ground\`), plus Go ground-link router and Python link-budget QoS policy services.`,
        '',
      ].join('\n'),
    doc: () =>
      [
        '# Planetary Space-Ground Network Architecture Standard',
        '',
        'Type: standard',
        'Status: current',
        'Updated: 2026-12-04',
        'Version: 16.0.0',
        '',
        'Strict 200-layer unidirectional planetary space-ground DAG (`space/svc-001` through `space/svc-200`) verified across 100,000 packed tracked files (20,000,000 layer-file pairs) with `multi-pack-index` + `commit-graph` acceleration, linked `wt-ground` worktree sharing one external `state.db`, TypeScript space-ground link digest (`space/svc-200/src/unit.mjs` with 100% V8 diff coverage), Go ground-link router, and Python link-budget QoS admission policy engine.',
        '',
      ].join('\n'),
    contract: ({ services, pairs }) =>
      [
        `# Planetary Space-Ground Network ${services}-Layer Contract`,
        '',
        `- Lower space-ground services (\`svc-001..svc-${String(services - 1).padStart(3, '0')}\`) must never import from higher services (single-line or multi-line).`,
        '- `computeSpaceGroundLinkDigest` is canonically owned by `space/svc-200/src/unit.mjs`.',
        `- ${pairs} layer-file pairs are audited by arch-fitness on every full-repo run.`,
        '- Packed object storage (`git fast-import` + `git gc --quiet` + `git multi-pack-index write` + `git commit-graph write --reachable`) and linked worktrees (`wt-ground`) share a single external `state.db`.',
        '- Mega-diff linearity: a 100k-line TS file / 50k-line diff must stay O(N) under the diff guard.',
        '',
      ].join('\n'),
  },
});
