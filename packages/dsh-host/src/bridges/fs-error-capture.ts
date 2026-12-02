/**
 * Capture DSH's real `FsError` constructor at runtime (V2-R04).
 *
 * DSH tool code tests `error instanceof FsError` (dsh-tool-fs apply_patch records a per-operation refusal
 * only for FsError instances and otherwise aborts the call; non-FsError errors with a string `code` are
 * re-wrapped as FS_IO_ERROR). The plugin bundle has no runtime dependency on `@deepseek-ai/dsh-fs`, so
 * the class cannot be imported statically. Instead we take it from an error that `ctx.fs` itself raises.
 *
 * Probe: `fs.resolve('', { signal: <already aborted> })`. In dsh-fs-local 0.2.x `resolve` checks
 * `opts.signal.aborted` first and rejects with `FsError('resolve aborted', 'FS_ABORTED')`; an empty path
 * would also reject with `FS_NOT_FOUND` before any I/O. Neither branch touches the filesystem, so the probe
 * reads and writes nothing. The captured constructor is used only after it passes a shape check
 * (name 'FsError', string `code`, accepts `(message, code)`); otherwise the local look-alike is used.
 */
export class BerryFsPermissionError extends Error {
  readonly code = 'FS_PERMISSION_DENIED';
  override readonly name = 'FsError';
  constructor(message: string) {
    super(message);
  }
}

type FsErrorCtor = new (message: string, code: string) => Error & { readonly code: string };

interface ProbeableFs {
  readonly resolve?: (path: string, opts?: { readonly signal?: AbortSignal }) => unknown;
}

export interface FsErrorFactory {
  /** Build a `FS_PERMISSION_DENIED` error: real DSH FsError when captured, else `BerryFsPermissionError`. */
  readonly denied: (message: string) => Error;
  /** Start (or retry) the capture; resolves when the current attempt settles. */
  readonly prime: () => Promise<void>;
  readonly captured: () => boolean;
}

/** Returns the constructor of `err` when it looks like DSH's FsError, else undefined. */
export function fsErrorCtorFrom(err: unknown): FsErrorCtor | undefined {
  if (!(err instanceof Error) || err.name !== 'FsError') return undefined;
  if (typeof (err as { code?: unknown }).code !== 'string') return undefined;
  const Ctor = err.constructor as FsErrorCtor | undefined;
  if (typeof Ctor !== 'function' || (Ctor as unknown) === Error) return undefined;
  try {
    const probe = new Ctor('probe', 'FS_PERMISSION_DENIED');
    if (!(probe instanceof Ctor) || probe.name !== 'FsError' || probe.code !== 'FS_PERMISSION_DENIED') return undefined;
  } catch {
    return undefined;
  }
  return Ctor;
}

function readFs(getFs: () => unknown): ProbeableFs | undefined {
  try {
    const fs = getFs();
    return fs && typeof fs === 'object' ? (fs as ProbeableFs) : undefined;
  } catch {
    return undefined;
  }
}

async function probeFsErrorCtor(fs: ProbeableFs): Promise<FsErrorCtor | undefined> {
  if (typeof fs.resolve !== 'function') return undefined;
  const ac = new AbortController();
  ac.abort();
  try {
    await fs.resolve('', { signal: ac.signal });
  } catch (err) {
    return fsErrorCtorFrom(err);
  }
  return undefined;
}

/**
 * `getFs` is read lazily: when `fs` is not provided yet, the next `denied()` call retries the capture.
 * Once a provider was probed, the outcome (captured or fallback) is final for this factory.
 */
export function createFsErrorFactory(getFs: () => unknown): FsErrorFactory {
  let Ctor: FsErrorCtor | undefined;
  let settled = false;
  let inflight: Promise<void> | undefined;
  const prime = (): Promise<void> => {
    if (settled) return Promise.resolve();
    if (inflight) return inflight;
    const fs = readFs(getFs);
    if (!fs) return Promise.resolve();
    inflight = probeFsErrorCtor(fs).then(
      (found) => {
        Ctor = found;
        settled = true;
        inflight = undefined;
      },
      () => {
        settled = true;
        inflight = undefined;
      },
    );
    return inflight;
  };
  const denied = (message: string): Error => {
    if (!settled) void prime();
    if (!Ctor) return new BerryFsPermissionError(message);
    try {
      return new Ctor(message, 'FS_PERMISSION_DENIED');
    } catch {
      return new BerryFsPermissionError(message);
    }
  };
  return { denied, prime, captured: () => Ctor !== undefined };
}
