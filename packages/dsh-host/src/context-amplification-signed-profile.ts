import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { StagedBerryHttpIngressOptions } from './context-amplification-http-ingress.js';
import { createSignedAmplificationHttpRouteReader, type SignedAmplificationHttpRoute } from './context-amplification-signed-route.js';

type Workspace = NonNullable<ReturnType<StagedBerryHttpIngressOptions['resolveWorkspace']>>;
type Selection = NonNullable<Awaited<ReturnType<Workspace['resolveRoute']>>>;
interface SignedHttpProfile {
  readonly workspaceRoot: string;
  readonly journal: string;
  readonly maxRunTokens: number;
  readonly profileId: string;
  readonly keyId: string;
  readonly publicKeyPem: string;
  /** Provisioned outside the Git workspace by the operator. */
  readonly routeProofFile: string;
  readonly transport: Omit<Selection['transport'], 'countUrl' | 'dispatchUrl'>;
  readonly serialize: Selection['proof']['serialize'];
  /** When the host ships a fixed serializer, require its declared revision. */
  readonly serializerRevision?: string;
  readonly policy: Selection['policy'];
  readonly authorize: Workspace['authorize'];
}
const maxProofFileBytes = 16 * 1024;

/** Decode and shape-check the fully read proof-file bytes. */
function parseSignedRouteBytes(bytes: Buffer): SignedAmplificationHttpRoute | null {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) return null;
  const parsed = JSON.parse(text) as Partial<SignedAmplificationHttpRoute> | null;
  if (!parsed || Object.keys(parsed).length !== 3 || typeof parsed.keyId !== 'string' ||
      typeof parsed.payload !== 'string' || typeof parsed.signature !== 'string') return null;
  return { keyId: parsed.keyId, payload: parsed.payload, signature: parsed.signature };
}

/** Read only the bounded regular file at the pinned path. No previous proof
 * is substituted when the current bytes are missing, malformed, or replaced. */
function readSignedFile(file: string): SignedAmplificationHttpRoute | null {
  let fd: number | undefined;
  try {
    const entry = lstatSync(file);
    if (!entry.isFile() || entry.size < 1 || entry.size > maxProofFileBytes) return null;
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const opened = fstatSync(fd);
    if (opened.dev !== entry.dev || opened.ino !== entry.ino || !opened.isFile() || opened.size !== entry.size) return null;
    const bytes = Buffer.alloc(opened.size), end = Buffer.alloc(1);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (n === 0) return null;
      offset += n;
    }
    if (readSync(fd, end, 0, 1, offset) !== 0) return null;
    const current = lstatSync(file);
    if (current.dev !== opened.dev || current.ino !== opened.ino || current.size !== opened.size || current.mtimeMs !== opened.mtimeMs ||
        current.ctimeMs !== opened.ctimeMs) return null;
    return parseSignedRouteBytes(bytes);
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

function directory(input: string): string | null {
  try {
    if (!isAbsolute(input)) return null;
    const path = realpathSync(input);
    return statSync(path).isDirectory() ? path : null;
  } catch { return null; }
}

/** Operator composition only. No registration, file creation, credential
 * discovery or HTTP call occurs when building the options. */
export function createSignedStagedBerryHttpProfile(config: SignedHttpProfile): StagedBerryHttpIngressOptions | null {
  const workspaceRoot = directory(config.workspaceRoot);
  const parent = isAbsolute(config.routeProofFile) ? directory(dirname(config.routeProofFile)) : null;
  const { journal, maxRunTokens, profileId, keyId, publicKeyPem } = config;
  if (!workspaceRoot || !parent || !isAbsolute(journal) || !Number.isSafeInteger(maxRunTokens) || maxRunTokens <= 0) return null;
  // Never let workspace edits act as the operator's proof-file channel.
  const file = join(parent, basename(config.routeProofFile));
  const fromWorkspace = relative(workspaceRoot, file);
  if (fromWorkspace === '' || (fromWorkspace !== '..' && !isAbsolute(fromWorkspace) && !fromWorkspace.startsWith(`..${sep}`))) return null;
  const { serializerRevision } = config;
  const readVerified = createSignedAmplificationHttpRouteReader({ profileId, keyId, publicKeyPem, readSignedRoute: () => readSignedFile(file) });
  const readAttestation = () => {
    const proof = readVerified();
    return proof && (serializerRevision === undefined || proof.serializerRevision === serializerRevision) ? proof : null;
  };
  const transport = Object.freeze({ ...config.transport }), policy = Object.freeze({ ...config.policy });
  const serialize = config.serialize.bind(config), authorize = config.authorize.bind(config);
  const workspace: Workspace = Object.freeze({ journal, maxRunTokens, authorize,
    async resolveRoute(_use: Parameters<Workspace['resolveRoute']>[0], signal?: AbortSignal) {
      if (signal?.aborted) return null;
      const current = readAttestation();
      return current ? { transport: { ...transport, ...current.httpEndpoints }, proof: { readAttestation, serialize }, policy } : null;
    },
  });
  return Object.freeze({ enabled: true, workspaceRoot,
    resolveWorkspace: (caller: Parameters<StagedBerryHttpIngressOptions['resolveWorkspace']>[0]) =>
      directory(caller.workspaceRoot) === workspaceRoot ? workspace : null,
  });
}
