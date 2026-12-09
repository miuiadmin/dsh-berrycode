import { realpathSync, statSync } from 'node:fs';
import { openLocalAmplificationPublicationJournal } from './context-amplification-publication.js';
import { isAbsolute } from 'node:path';
import { verifyStagedPublication } from './context-amplification-publication-audit.js';
import { createGitAmplificationSnapshot } from './context-amplification-git-source.js';
import { prepareAmplificationCanaryChallenge } from './context-amplification-canary-challenge.js';
import { probeStagedBerryHttpIngress } from './context-amplification-http-ingress.js';
import { createSignedStagedBerryHttpProfile } from './context-amplification-signed-profile.js';
import {
  createSignedUsageAuthority,
  hasAmplificationAccountingTrust,
  matchAmplificationMeterReceipt,
  maxPublicationMeters,
  verifyAmplificationMeterReceipt,
  verifyAmplificationPublicationMeters,
} from './context-amplification-signed-usage.js';
import {
  composeAmplificationStagingCanary,
  isExternalAmplificationOperatorFile,
  parseAmplificationOperatorRoute,
  readAmplificationOperatorJson,
} from './context-amplification-operator-config.js';
import { inspectAmplificationReception, provisionAmplificationJournal, provisionAmplificationReceiverStore } from './context-amplification-journal-init.js';

export const preflightUsage = 'Usage: node packages/dsh-host/scripts/amplification-preflight.mjs (--check | --count) /absolute/operator-config.json\n' +
  '       node packages/dsh-host/scripts/amplification-preflight.mjs --check-sources /absolute/operator-config.json\n' +
  '       node packages/dsh-host/scripts/amplification-preflight.mjs (--canary-challenge | --verify-publication) /absolute/operator-config.json <run-id>\n' +
  '       node packages/dsh-host/scripts/amplification-preflight.mjs --verify-canary /absolute/operator-config.json <run-id> /absolute/objective.json /absolute/receipts.json\n' +
  '       node packages/dsh-host/scripts/amplification-preflight.mjs --verify-publication-source /absolute/operator-config.json <run-id> /absolute/objective.json\n' +
  '       node packages/dsh-host/scripts/amplification-preflight.mjs --holds /absolute/operator-config.json <run-id> [cursor]\n' +
  '       node packages/dsh-host/scripts/amplification-preflight.mjs --audit-budget /absolute/operator-config.json <run-id> <publication-id> [cursor]\n' +
  '       node packages/dsh-host/scripts/amplification-preflight.mjs (--settle | --verify-meter) /absolute/operator-config.json <run-id> /absolute/receipt.json\n' +
  '       node packages/dsh-host/scripts/amplification-preflight.mjs (--init-journal | --init-inbox | --init-artifacts) /absolute/operator-config.json\n' +
  '       node packages/dsh-host/scripts/amplification-preflight.mjs --verify-publication-meter /absolute/operator-config.json <run-id> <publication-id> /absolute/receipts.json\n' +
  'Initialization creates a new .sqlite file outside workspaceRoot; never overwrites.\n' +
  '--init-journal reads journal; --init-inbox reads inbox {path, receiverId, revision, remaining};\n' +
  '--init-artifacts reads artifacts {path, maxArtifactBytes, maxStoredBytes}.\n' +
  '--holds is read-only; --settle updates the local ledger only with a signed final receipt. Neither contacts the gateway.\n' +
  '--verify-meter is read-only and requires a signed dispatch/cost receipt matching a settled reservation.\n' +
  '--settle and the meter checks require workspaceRoot, journal, profileId, usageKeyId and usagePublicKeyPem in operator config.\n' +
  'A canary config also requires usageKeyId and an Ed25519 usagePublicKeyPem for --check, --count and --canary-challenge.\n' +
  'Required JSON keys for --check/--count: workspaceRoot, journal, routeProofFile, profileId, keyId, publicKeyPem, maxRunTokens.\n' +
  'If inbox or artifacts is declared, --check/--count require both and verify the existing stores read-only.\n' +
  'Optional: requireAuthorization (reads BERRY_AMPLIFICATION_PREFLIGHT_AUTHORIZATION only with --count).\n' +
  'Requires signed serializer revision berry-work-json/v1. --check is offline; --count sends only a synthetic count request.';

async function inspectCanarySources(workspaceRoot: string,
  canary: NonNullable<ReturnType<typeof composeAmplificationStagingCanary>>['canary'], signal?: AbortSignal) {
  try {
    const snapshot = createGitAmplificationSnapshot({ runId: 'source-preflight', workspaceRoot, commit: canary.baselineCommit,
      sources: canary.sources, maxSourceBytes: canary.bounds.maxSourceBytes, maxInputBytes: canary.bounds.maxInputBytes });
    const metadata = await snapshot.inspectMetadata(signal);
    return metadata ? { ...metadata, sourcePlanDigest: snapshot.sourcePlanDigest } : null;
  } catch { return null; }
}

const report = (status: string, exitCode: number) => ({ exitCode, text: JSON.stringify({ status }) });
const id = (value: string | undefined): value is string => !!value && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
const runFlags = ['--canary-challenge', '--verify-publication', '--settle', '--verify-meter', '--verify-publication-source',
  '--verify-canary', '--verify-publication-meter', '--holds', '--audit-budget'] as const;
type RunFlag = (typeof runFlags)[number];

/** Argument shapes per flag family, all ending in the config path. */
function holdsShape(args: readonly string[]): boolean {
  const runId = args[2], after = args[3];
  return (args.length === 3 || args.length === 4) && id(runId) && (after === undefined || id(after));
}
function runOnlyShape(args: readonly string[]): boolean {
  return (args[0] === '--canary-challenge' || args[0] === '--verify-publication') && args.length === 3 && id(args[2]);
}
function runAndFileShape(args: readonly string[]): boolean {
  const runId = args[2], after = args[3];
  return (args[0] === '--settle' || args[0] === '--verify-meter' || args[0] === '--verify-publication-source') &&
    args.length === 4 && id(runId) && !!after && isAbsolute(after);
}
function verifyCanaryShape(args: readonly string[]): boolean {
  const runId = args[2], after = args[3], auditCursor = args[4];
  return args[0] === '--verify-canary' && args.length === 5 && id(runId) && !!after && isAbsolute(after) &&
    !!auditCursor && isAbsolute(auditCursor);
}
function publicationMeterShape(args: readonly string[]): boolean {
  const runId = args[2], after = args[3], auditCursor = args[4];
  return args[0] === '--verify-publication-meter' && args.length === 5 && id(runId) && id(after) && !!auditCursor && isAbsolute(auditCursor);
}
function auditBudgetShape(args: readonly string[]): boolean {
  const runId = args[2], after = args[3], auditCursor = args[4];
  return args[0] === '--audit-budget' && (args.length === 4 || args.length === 5) && id(runId) && id(after) &&
    (auditCursor === undefined || id(auditCursor));
}
function storeShape(args: readonly string[]): boolean {
  return args.length === 2 && (args[0] === '--check' || args[0] === '--check-sources' || args[0] === '--count' ||
    args[0] === '--init-journal' || args[0] === '--init-inbox' || args[0] === '--init-artifacts');
}
function argShapeValid(flag: string | undefined, args: readonly string[]): boolean {
  if (flag === '--holds') return holdsShape(args);
  if (runOnlyShape(args) && (flag === '--canary-challenge' || flag === '--verify-publication')) return true;
  if (runAndFileShape(args) && (flag === '--settle' || flag === '--verify-meter' || flag === '--verify-publication-source')) return true;
  if (verifyCanaryShape(args) && flag === '--verify-canary') return true;
  if (publicationMeterShape(args) && flag === '--verify-publication-meter') return true;
  if (auditBudgetShape(args) && flag === '--audit-budget') return true;
  return storeShape(args);
}

/** Publication readback verification (storage, source, or canary audit). */
async function verifyPublicationCli(flag: string, path: string, data: Record<string, unknown>, runId: string,
  after: string | undefined, auditCursor: string | undefined, signal?: AbortSignal) {
  const sourceAudit = flag !== '--verify-publication', canaryAudit = flag === '--verify-canary';
  const result = await verifyStagedPublication(path, data, runId, signal, sourceAudit ? after! : undefined, canaryAudit ? auditCursor! : undefined);
  const success = canaryAudit ? 'canary-evidence-verified' : sourceAudit ? 'evidence-source-verified' : 'evidence-storage-verified';
  return { exitCode: result.status === success ? 0
    : result.status === 'invalid-config' || result.status === 'invalid-objective-file' ? 2 : 1,
    text: JSON.stringify(result) };
}

/** Offline canary source metadata check. */
async function checkSourcesCli(path: string, data: Record<string, unknown>, signal?: AbortSignal) {
  const route = parseAmplificationOperatorRoute(data);
  if (!route || !isExternalAmplificationOperatorFile(route.workspaceRoot, path)) return report('invalid-config', 2);
  const scoped = composeAmplificationStagingCanary(data, route, { async countReply(): Promise<number> { throw new Error('source-metadata-only'); } });
  if (!scoped) return report('invalid-config', 2);
  const inspected = await inspectCanarySources(route.workspaceRoot, scoped.canary, signal);
  if (signal?.aborted) return report('cancelled', 1);
  if (!inspected) return report('source-metadata-unproved', 1);
  return { exitCode: 0, text: JSON.stringify({ status: 'source-metadata-verified', ...inspected }) };
}

/** Unsigned canary challenge preparation. */
async function canaryChallengeCli(path: string, data: Record<string, unknown>, runId: string, signal?: AbortSignal) {
  const result = await prepareAmplificationCanaryChallenge(path, data, runId, signal);
  return { exitCode: result.status === 'unsigned-canary-challenge' ? 0
    : result.status === 'invalid-config' || result.status === 'accounting-trust-unproved' ? 2 : 1,
    text: JSON.stringify(result) };
}

/** Store initialization flags; each provisions one new file. */
function initStoreCli(flag: string, data: Record<string, unknown>, signal?: AbortSignal) {
  if (signal?.aborted) return report('cancelled', 1);
  if (flag === '--init-journal') {
    const status = provisionAmplificationJournal(data.workspaceRoot, data.journal);
    return report(status, status === 'journal-created' ? 0 : status === 'invalid-config' ? 2 : 1);
  }
  const kind = flag === '--init-inbox' ? 'inbox' : 'artifacts';
  const status = provisionAmplificationReceiverStore(kind, data.workspaceRoot, data[kind]);
  return report(status, status.endsWith('-created') ? 0 : status === 'invalid-config' ? 2 : 1);
}

/** Read-only budget/holds audit against the local journal. */
function holdsAuditCli(flag: string, identity: { runId: string; workspaceRoot: string }, after: string | undefined,
  auditCursor: string | undefined, journal: string) {
  try {
    const db = openLocalAmplificationPublicationJournal(journal, true);
    try {
      if (flag === '--audit-budget' && after) {
        const page = db.listPublicationRequestBudgets(identity, after, auditCursor);
        return page ? { exitCode: 0, text: JSON.stringify({ status: 'budget-audit', ...page }) } : report('budget-audit-unavailable', 1);
      }
      const page = db.listHeldRunTokens(identity, after);
      return page ? { exitCode: 0, text: JSON.stringify({ status: 'holds', ...page }) } : report('holds-unavailable', 1);
    } finally { db.close(); }
  } catch { return report('journal-unavailable', 1); }
}

/** Settle or verify meter receipts against a settled reservation. */
async function settleMeterCli(flag: string, data: Record<string, unknown>, identity: { runId: string; workspaceRoot: string },
  runId: string, after: string | undefined, auditCursor: string | undefined, journal: string, signal?: AbortSignal) {
  const { profileId, usageKeyId, usagePublicKeyPem } = data;
  if (typeof profileId !== 'string' || typeof usageKeyId !== 'string' || typeof usagePublicKeyPem !== 'string') return report('invalid-config', 2);
  const trust = { profileId, keyId: usageKeyId, publicKeyPem: usagePublicKeyPem };
  if (flag === '--verify-publication-meter') return verifyPublicationMeterCli(trust, identity, runId, after, auditCursor, journal);
  let envelope: unknown;
  try { envelope = readAmplificationOperatorJson(after!); }
  catch { return report('receipt-unproved', 1); }
  if (flag === '--verify-meter') return verifyMeterCli(trust, envelope, identity, runId, journal);
  const receipt = createSignedUsageAuthority(envelope, trust);
  if (!receipt || receipt.runId !== runId) return report('receipt-unproved', 1);
  try {
    const db = openLocalAmplificationPublicationJournal(journal, false, true);
    try {
      const status = await db.reconcileRunTokens(identity, receipt.reservationId, receipt.authority, signal);
      return report(status, status === 'settled' ? 0 : 1);
    } finally { db.close(); }
  } catch { return report('journal-unavailable', 1); }
}

/** Verify the signed publication meter envelopes for one publication. */
function verifyPublicationMeterCli(trust: { profileId: string; keyId: string; publicKeyPem: string },
  identity: { runId: string; workspaceRoot: string }, runId: string, after: string | undefined,
  auditCursor: string | undefined, journal: string) {
  let envelopes: unknown;
  try { envelopes = readAmplificationOperatorJson(auditCursor!, 1048576); }
  catch { return report('publication-meter-unproved', 1); }
  if (!Array.isArray(envelopes) || !envelopes.length || envelopes.length > maxPublicationMeters) return report('publication-meter-unproved', 1);
  try {
    const db = openLocalAmplificationPublicationJournal(journal, true);
    try {
      const scope = { runId, publicationId: after! };
      const budget = db.listPublicationRequestBudgets(identity, scope.publicationId, undefined, maxPublicationMeters);
      const evidence = verifyAmplificationPublicationMeters(envelopes, trust, scope, budget);
      return { exitCode: evidence.status === 'publication-meter-evidence' ? 0 : 1, text: JSON.stringify(evidence) };
    } finally { db.close(); }
  } catch { return report('journal-unavailable', 1); }
}

/** Verify one signed dispatch/cost meter receipt. */
function verifyMeterCli(trust: { profileId: string; keyId: string; publicKeyPem: string }, envelope: unknown,
  identity: { runId: string; workspaceRoot: string }, runId: string, journal: string) {
  const receipt = verifyAmplificationMeterReceipt(envelope, trust);
  if (!receipt || receipt.runId !== runId) return report('receipt-unproved', 1);
  try {
    const db = openLocalAmplificationPublicationJournal(journal, true);
    try {
      const budget = db.readPublicationRequestBudget(identity, receipt.publicationId, receipt.reservationId);
      const evidence = matchAmplificationMeterReceipt(receipt, budget);
      return evidence ? { exitCode: 0, text: JSON.stringify({ status: 'meter-evidence', ...evidence }) } : report('meter-evidence-unproved', 1);
    } finally { db.close(); }
  } catch { return report('journal-unavailable', 1); }
}

/** Ledger flags: holds/audit reads, settle writes, and meter verification. */
async function ledgerCli(flag: RunFlag, data: Record<string, unknown>, runId: string, after: string | undefined,
  auditCursor: string | undefined, signal?: AbortSignal) {
  if (signal?.aborted) return report('cancelled', 1);
  const { workspaceRoot, journal } = data;
  if (typeof workspaceRoot !== 'string' || !isAbsolute(workspaceRoot) || typeof journal !== 'string' || !isAbsolute(journal)) {
    return report('invalid-config', 2);
  }
  const root = realpathSync(workspaceRoot);
  if (!statSync(root).isDirectory()) return report('invalid-config', 2);
  const identity = { runId, workspaceRoot: root };
  if (flag === '--settle' || flag === '--verify-meter' || flag === '--verify-publication-meter') {
    return settleMeterCli(flag, data, identity, runId, after, auditCursor, journal, signal);
  }
  return holdsAuditCli(flag, identity, after, auditCursor, journal);
}

/** Offline canary composition and route/storage reception checks. */
function composeProbeProfile(path: string, data: Record<string, unknown>, route: NonNullable<ReturnType<typeof parseAmplificationOperatorRoute>>):
  { profile: NonNullable<ReturnType<typeof createSignedStagedBerryHttpProfile>>;
    caller: { workspaceRoot: string; sessionId: string };
    scoped: ReturnType<typeof composeAmplificationStagingCanary> } | { failure: { exitCode: number; text: string } } {
  const { workspaceRoot, journal } = route;
  if (data.inbox !== undefined || data.artifacts !== undefined) {
    const reception = inspectAmplificationReception(workspaceRoot, journal, data.inbox, data.artifacts);
    if (reception !== 'configured') return { failure: report(reception, reception === 'invalid-config' ? 2 : 1) };
  }
  if (data.canary !== undefined && !isExternalAmplificationOperatorFile(workspaceRoot, path)) return { failure: report('invalid-config', 2) };
  if (data.canary !== undefined && !hasAmplificationAccountingTrust(data)) return { failure: report('accounting-trust-unproved', 2) };
  const noReply = { async countReply(): Promise<number> { throw new Error('count-only-preflight'); } };
  const scoped = data.canary === undefined ? null : composeAmplificationStagingCanary(data, route, noReply);
  if (data.canary !== undefined && !scoped) return { failure: report('invalid-config', 2) };
  const profile = scoped?.profile ?? createSignedStagedBerryHttpProfile({ ...route, async authorize() { return null; } });
  if (!profile) return { failure: report('invalid-config', 2) };
  return { profile, caller: { workspaceRoot, sessionId: scoped?.sessionId ?? 'operator-preflight' }, scoped };
}

/** Default probe flow: offline --check or synthetic --count via the pinned route. */
async function probeCli(path: string, data: Record<string, unknown>, count: boolean,
  env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  const route = parseAmplificationOperatorRoute(data, count ? () => env.BERRY_AMPLIFICATION_PREFLIGHT_AUTHORIZATION ?? null : undefined);
  if (!route) return report('invalid-config', 2);
  if (signal?.aborted) return report('cancelled', 1);
  const composed = composeProbeProfile(path, data, route);
  if ('failure' in composed) return composed.failure;
  const { profile, caller, scoped } = composed;
  if (count && scoped) {
    // Preserve offline route/storage diagnostics and do not touch credentials
    // or the counter until the pinned source metadata is also proved.
    const offline = await probeStagedBerryHttpIngress(profile, caller, signal, 'check');
    if (offline.status !== 'configured') return { exitCode: 1, text: JSON.stringify(offline) };
    const inspected = await inspectCanarySources(caller.workspaceRoot, scoped.canary, signal);
    if (signal?.aborted) return report('cancelled', 1);
    if (!inspected) return report('source-metadata-unproved', 1);
  }
  const result = await probeStagedBerryHttpIngress(profile, caller, signal, count ? 'count' : 'check');
  return { exitCode: result.status === (count ? 'ready' : 'configured') ? 0 : 1, text: JSON.stringify(result) };
}

/** Route one parsed config to its flag handler. */
async function dispatchPreflightFlag(flag: string, path: string, data: Record<string, unknown>, runId: string | undefined,
  after: string | undefined, auditCursor: string | undefined, count: boolean, env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  if ((flag === '--verify-publication' || flag === '--verify-publication-source' || flag === '--verify-canary') && runId) {
    return verifyPublicationCli(flag, path, data, runId, after, auditCursor, signal);
  }
  if (flag === '--check-sources') return checkSourcesCli(path, data, signal);
  if (flag === '--canary-challenge' && runId) return canaryChallengeCli(path, data, runId, signal);
  if (flag === '--init-journal' || flag === '--init-inbox' || flag === '--init-artifacts') {
    return initStoreCli(flag, data, signal);
  }
  if ((flag === '--holds' || flag === '--settle' || flag === '--audit-budget' || flag === '--verify-meter' ||
      flag === '--verify-publication-meter') && runId) {
    return ledgerCli(flag as RunFlag, data, runId, after, auditCursor, signal);
  }
  return probeCli(path, data, count, env, signal);
}

export async function runAmplificationPreflightCli(args: readonly string[], env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  if (args.length === 1 && args[0] === '--help') return { exitCode: 0, text: preflightUsage };
  const [flag, path, runId, after, auditCursor] = args;
  if (!path || !isAbsolute(path) || !argShapeValid(flag, args)) return report('invalid-arguments', 2);
  const count = flag === '--count';
  try {
    const raw = readAmplificationOperatorJson(path);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return report('invalid-config', 2);
    const data = raw as Record<string, unknown>;
    return await dispatchPreflightFlag(flag!, path, data, runId, after, auditCursor, count, env, signal);
  } catch { return report('invalid-config', 2); }
}
