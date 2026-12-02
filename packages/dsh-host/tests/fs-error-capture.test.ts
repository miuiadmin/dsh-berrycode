import { describe, expect, it } from 'vitest';
import { BerryFsPermissionError, createFsErrorFactory, fsErrorCtorFrom } from '../src/bridges/fs-error-capture.js';

/** Mirrors @deepseek-ai/dsh-fs 0.2.x: `class FsError extends HarnessError`, name 'FsError', `code` property. */
class HarnessError extends Error {
  constructor(message: string, readonly harnessCode: string, options?: ErrorOptions) {
    super(message, options);
  }
}
class FsError extends HarnessError {
  readonly code: string;
  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, code, options);
    this.name = 'FsError';
    this.code = code;
  }
}

/** dsh-fs-local 0.2.x `resolve`: rejects on an aborted signal (FS_ABORTED) or an empty path (FS_NOT_FOUND) before any I/O. */
function localLikeFs() {
  const calls: Array<{ path: string; aborted: boolean | undefined }> = [];
  return {
    calls,
    async resolve(path: string, opts?: { signal?: AbortSignal }) {
      calls.push({ path, aborted: opts?.signal?.aborted });
      if (opts?.signal?.aborted) throw new FsError('resolve aborted', 'FS_ABORTED');
      if (path.trim().length === 0) throw new FsError('file_path must be a non-empty string', 'FS_NOT_FOUND');
      return { targetKey: path, displayPath: path };
    },
  };
}

describe('FsError capture from ctx.fs', () => {
  it('captures the real FsError constructor with an aborted empty-path resolve and builds FS_PERMISSION_DENIED instances', async () => {
    const fs = localLikeFs();
    const factory = createFsErrorFactory(() => fs);
    await factory.prime();
    expect(factory.captured()).toBe(true);
    expect(fs.calls).toEqual([{ path: '', aborted: true }]);
    const err = factory.denied('R2_OUT_OF_LEASE: nope');
    expect(err).toBeInstanceOf(FsError);
    expect(err).toBeInstanceOf(HarnessError);
    expect(err).not.toBeInstanceOf(BerryFsPermissionError);
    expect(err).toMatchObject({ name: 'FsError', code: 'FS_PERMISSION_DENIED', message: 'R2_OUT_OF_LEASE: nope' });
    await factory.prime();
    expect(fs.calls).toHaveLength(1);
  });

  it('falls back to BerryFsPermissionError when fs is absent, resolve succeeds, or the error is not FsError-shaped', async () => {
    const absent = createFsErrorFactory(() => undefined);
    await absent.prime();
    expect(absent.captured()).toBe(false);
    expect(absent.denied('x')).toBeInstanceOf(BerryFsPermissionError);

    const permissive = createFsErrorFactory(() => ({ resolve: async () => ({ targetKey: '', displayPath: '' }) }));
    await permissive.prime();
    expect(permissive.captured()).toBe(false);

    const plain = createFsErrorFactory(() => ({
      resolve: async () => {
        throw Object.assign(new Error('boom'), { code: 'EIO' });
      },
    }));
    await plain.prime();
    expect(plain.captured()).toBe(false);
    const err = plain.denied('denied');
    expect(err).toBeInstanceOf(BerryFsPermissionError);
    expect(err).toMatchObject({ name: 'FsError', code: 'FS_PERMISSION_DENIED' });

    const throwingGet = createFsErrorFactory(() => {
      throw new Error('cannot get property "fs" without inject');
    });
    await throwingGet.prime();
    expect(throwingGet.denied('y')).toBeInstanceOf(BerryFsPermissionError);
  });

  it('retries capture once fs becomes available, and rejects look-alikes whose constructor misbehaves', async () => {
    let fs: ReturnType<typeof localLikeFs> | undefined;
    const factory = createFsErrorFactory(() => fs);
    await factory.prime();
    expect(factory.denied('early')).toBeInstanceOf(BerryFsPermissionError);
    fs = localLikeFs();
    await factory.prime();
    expect(factory.denied('late')).toBeInstanceOf(FsError);

    class WrongCode extends Error {
      readonly code = 'FS_ABORTED';
      override readonly name = 'FsError';
    }
    expect(fsErrorCtorFrom(new WrongCode('w'))).toBeUndefined();
    class SystemLikeError extends Error {
      readonly code: string;
      constructor(message: string, code: string) {
        super(message);
        this.code = code;
      }
    }
    // A coded error that is not named FsError (e.g. a raw errno wrapper) must never be adopted.
    expect(fsErrorCtorFrom(new SystemLikeError('eio', 'EIO'))).toBeUndefined();
    class Unnamed extends Error {}
    expect(fsErrorCtorFrom(Object.assign(new Unnamed('u'), { name: 'FsError' }))).toBeUndefined();
    expect(fsErrorCtorFrom(new FsError('ok', 'FS_ABORTED'))).toBe(FsError);
  });
});
