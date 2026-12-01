#!/usr/bin/env node
/**
 * Scale-Ladder MID tier — 50,000-file 100-service Planetary Telco & Edge Cloud monorepo.
 *
 * Thin entry point over the shared parameterized harness (`examples/lib/scale-ladder.mjs`).
 * Domain flavour: planetary telco edge cloud (services svc-001..svc-100, canonical
 * computeTelcoEdgeDigest) with a dual-language worktree (Go anycast router +
 * Python 5G slice admission policy). 5,000,000 layer-file pairs.
 *
 * Run with: node examples/run-planetary-telco-50k-scale-demo.mjs
 */
import { runScaleTier } from './lib/scale-ladder.mjs';

const SERVICES = 100;
const FILES = 50_000;

await runScaleTier({
  demoNumber: 51,
  key: 'telco',
  title: 'Planetary Telco & Edge Cloud Monorepo (100 services / 5M layer-file pairs / dual-worktree polyglot)',
  files: FILES,
  services: SERVICES,
  filesPerService: FILES / SERVICES,
  languages: ['go', 'py'],
  packedExtras: false,
  indexFormatsProbe: false,
  megaDiffProbe: false,
  scanIndexCleanMaxMs: 120,
  dirtyMedianMaxMs: 4000,
  domain: {
    dir: 'telco',
    serviceNoun: 'service',
    idPad: 3,
    packageScope: '@planetary-telco',
    unitPrefix: 'Telco',
    typeName: 'TelcoSlicePlan',
    canonicalFn: 'computeTelcoEdgeDigest',
    canonicalPrefix: 'telco',
    canonicalRegions: ['leo-edge-pop', 'geo-backbone'],
    worktreeName: 'wt-edge',
    releaseName: 'Planetary Telco Release',
    email: 'release@planetary-telco.local',
    docPath: 'docs/PLANETARY_TELCO_ARCH.md',
    docTitle: 'Planetary Telco & Edge Cloud Architecture Standard',
    contractPath: '.berrycode/specs/planetary-telco-contract.md',
    contractTitle: 'Planetary Telco 100-Layer Contract',
    secret: ['sk', 'proj', 'PlanetaryTelcoEdgeCloudKey5093827461'],
    readme: ({ services, files, filesPerService, pairs }) =>
      [
        `# Planetary Telco & Edge Cloud Monorepo (${files} Files / ${services} Services)`,
        '',
        `${services} planetary telco services (\`telco/svc-001\` .. \`telco/svc-${String(services).padStart(3, '0')}\`) x ${filesPerService} tracked files = ${files} real tracked files, ${services} separate \`tsconfig.json\`s (no root \`tsconfig.json\`), and a ${services}-layer \`.berrycode/arch-manifest.yaml\` (${pairs} layer-file pairs) with a linked \`wt-edge\` worktree sharing one external \`state.db\`.`,
        '',
        'Edge cloud services: Go anycast BGP router and Python 5G network-slice QoS admission policy run as real built-in oracles in the linked worktree.',
        '',
      ].join('\n'),
    doc: () =>
      [
        '# Planetary Telco & Edge Cloud Architecture Standard',
        '',
        'Type: standard',
        'Status: current',
        'Updated: 2026-12-04',
        'Version: 12.0.0',
        '',
        'Strict 100-layer unidirectional planetary telco DAG (`telco/svc-001` through `telco/svc-100`) verified across 50,000 packed tracked files with a linked `wt-edge` worktree, Go anycast router, and Python 5G slice admission policy.',
        '',
      ].join('\n'),
    contract: ({ services, pairs }) =>
      [
        `# Planetary Telco ${services}-Layer Contract`,
        '',
        `- Lower telco services (\`svc-001..svc-${String(services - 1).padStart(3, '0')}\`) must never import from higher services (single-line or multi-line).`,
        '- `computeTelcoEdgeDigest` is canonically owned by `telco/svc-100/src/unit.mjs`.',
        `- ${pairs} layer-file pairs are audited by arch-fitness on every full-repo run.`,
        '- Every telco service maintains an independent `tsconfig.json` without a root `tsconfig.json`.',
        '- Linked `wt-edge` shares a single external `state.db` with the main repo.',
        '',
      ].join('\n'),
  },
});
