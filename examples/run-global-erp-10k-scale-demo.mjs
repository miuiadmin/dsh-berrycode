#!/usr/bin/env node
/**
 * Scale-Ladder ENTRY tier — 10,000-file 25-package Global Enterprise ERP monorepo.
 *
 * Thin entry point over the shared parameterized harness (`examples/lib/scale-ladder.mjs`).
 * Domain flavour: global ERP consolidation (modules mod-01..mod-25, canonical
 * computeErpConsolidationHash). This tier additionally carries the ported
 * 5-language polyglot oracles (C++ contract + Python unittest + Go go-test-json +
 * Rust cargo-json + TypeScript V8 100%) and the ported git index-format
 * characterization (feature.manyFiles + splitIndex upstream bug + safe fallback).
 *
 * Run with: node examples/run-global-erp-10k-scale-demo.mjs
 */
import { runScaleTier } from './lib/scale-ladder.mjs';

const SERVICES = 25;
const FILES = 10_000;

await runScaleTier({
  demoNumber: 27,
  key: 'erp',
  title: 'Global Enterprise ERP Monorepo (25 packages / 5-language polyglot / index-format characterization)',
  files: FILES,
  services: SERVICES,
  filesPerService: FILES / SERVICES,
  languages: ['cpp', 'py', 'go', 'rust'],
  packedExtras: false,
  indexFormatsProbe: true,
  megaDiffProbe: false,
  scanIndexCleanMaxMs: 300,
  dirtyMedianMaxMs: 900,
  domain: {
    dir: 'erp',
    serviceNoun: 'package',
    idPad: 2,
    packageScope: '@global-erp',
    unitPrefix: 'Erp',
    typeName: 'ErpModuleRule',
    canonicalFn: 'computeErpConsolidationHash',
    canonicalPrefix: 'erp',
    canonicalRegions: ['fy26-q4', 'emea'],
    worktreeName: 'wt-erp',
    releaseName: 'Global ERP Release',
    email: 'release@global-erp.local',
    docPath: 'docs/ERP_ARCHITECTURE.md',
    docTitle: 'Global Enterprise ERP Architecture Standard',
    contractPath: '.berrycode/specs/global-erp-contract.md',
    contractTitle: 'Global Enterprise ERP 25-Layer Contract',
    secret: ['sk', 'proj', 'GlobalErpEntryTierKey7382910456'],
    readme: ({ services, files, filesPerService, pairs }) =>
      [
        `# Global Enterprise ERP Monorepo (${files} Files / ${services} Packages)`,
        '',
        `${services} workspace packages (\`erp/mod-01\` .. \`erp/mod-${String(services).padStart(2, '0')}\`) x ${filesPerService} tracked files = ${files} real tracked files with ${services} separate \`tsconfig.json\`s (no root \`tsconfig.json\`) and a ${services}-layer \`.berrycode/arch-manifest.yaml\` (${pairs} layer-file pairs).`,
        '',
        'Polyglot ERP edge: C++ pricing perception contract, Python ledger admission policy, Go settlement router, Rust consolidation control loop, and the TypeScript ERP core (V8 100% coverage).',
        '',
      ].join('\n'),
    doc: () =>
      [
        '# Global Enterprise ERP Architecture Standard',
        '',
        'Type: standard',
        'Status: current',
        'Updated: 2026-12-04',
        'Version: 20.0.0',
        '',
        'Strict 25-layer unidirectional ERP DAG (`erp/mod-01` through `erp/mod-25`) with per-package TypeScript projects and canonical global consolidation ownership in `erp/mod-25/src/unit.mjs`.',
        '',
      ].join('\n'),
    contract: ({ services, pairs }) =>
      [
        `# Global Enterprise ERP ${services}-Layer Contract`,
        '',
        `- Lower ERP packages (\`mod-01..mod-${String(services - 1).padStart(2, '0')}\`) must never import from higher packages (single-line or multi-line).`,
        '- `computeErpConsolidationHash` is canonically owned by `erp/mod-25/src/unit.mjs`.',
        `- ${pairs} layer-file pairs are audited by arch-fitness on every full-repo run.`,
        '- Every ERP package maintains an independent `tsconfig.json` without a root `tsconfig.json`.',
        '- Polyglot runners execute through built-in `runOracleInPlace` with 0 custom verifiers.',
        '',
      ].join('\n'),
  },
});
