import { describe, expect, it, vi } from 'vitest';
import { dispatchAmplification, type AmplificationAdapter } from '../src/context-amplification-budget.js';
import { checkAmplificationRoute, fingerprintAmplificationRoute } from '../src/context-amplification-route-probe.js';

const request = { routeRevision: 'fixture/1', body: '{"input":"原文🧪","max_output":10}', maxOutput: 10 };
const limits = { routeRevision: 'fixture/1', input: 84, total: 100, output: 10, inputGuard: 4, extraReasoning: 6 };
const adapter = () => ({
  currentRouteRevision: vi.fn((): string | null => request.routeRevision),
  countInput: vi.fn<AmplificationAdapter<string>['countInput']>(async () => 80),
  send: vi.fn<AmplificationAdapter<string>['send']>(async () => 'fixture-receipt'),
});

describe('context amplification dispatch budget', () => {
  it('admits exact bounds and counts and sends the same immutable final image', async () => {
    const a = adapter();
    await expect(dispatchAmplification(request, limits, a)).resolves.toEqual({
      status: 'dispatched', value: 'fixture-receipt',
      budget: { inputUpperBound: 80, guardedInput: 84, reservedTokens: 100 },
    });
    expect(a.countInput).toHaveBeenCalledWith(request, undefined);
    expect(a.send).toHaveBeenCalledWith(request, undefined);
    expect(a.send.mock.calls).toHaveLength(1);
    const counted = a.countInput.mock.lastCall;
    expect(a.send.mock.lastCall?.[0]).toBe(counted?.[0]);
    expect(Object.isFrozen(counted?.[0])).toBe(true);
  });

  it.each([
    [{ input: 83 }, 'input-over-limit', 1],
    [{ total: 99 }, 'total-over-window', 1],
    [{ output: 9 }, 'output-over-limit', 0],
    [{ routeRevision: 'fixture/2' }, 'route-mismatch', 0],
    [{ total: undefined }, 'unproved-limits', 0],
    [{ input: null, total: null }, 'unproved-limits', 0],
    [{ inputGuard: -1 }, 'unproved-limits', 0],
  ] as const)('fails closed without sending: %s', async (patch, reason, counts) => {
    const a = adapter();
    // The undefined case models missing runtime configuration despite the type.
    const policy = { ...limits, ...patch } as typeof limits;
    await expect(dispatchAmplification(request, policy, a)).resolves.toEqual({ status: 'blocked', reason });
    expect(a.countInput).toHaveBeenCalledTimes(counts);
    expect(a.send).not.toHaveBeenCalled();
  });

  it.each([{ total: null }, { input: null }])('accepts an explicitly absent limit: %s', async (patch) => {
    await expect(dispatchAmplification(request, { ...limits, ...patch }, adapter())).resolves.toMatchObject({ status: 'dispatched' });
  });

  it('fails closed for unavailable, invalid, and overflowing token measurements', async () => {
    const a = adapter();
    a.countInput.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce(NaN)
      .mockResolvedValueOnce(Number.MAX_SAFE_INTEGER);
    for (const reason of ['count-unavailable', 'count-unavailable', 'token-overflow']) {
      await expect(dispatchAmplification(request, limits, a)).resolves.toEqual({ status: 'blocked', reason });
    }
    expect(a.send).not.toHaveBeenCalled();
  });

  it('snapshots request and limits across asynchronous counting', async () => {
    const image = { ...request }, policy = { ...limits };
    const a = adapter();
    a.countInput.mockImplementationOnce(async () => {
      image.body = 'replaced'; image.routeRevision = 'fixture/2'; image.maxOutput = 100;
      policy.input = 1;
      return 80;
    });
    await expect(dispatchAmplification(image, policy, a)).resolves.toMatchObject({ status: 'dispatched' });
    expect(a.send).toHaveBeenCalledWith(request, undefined);
  });

  it('does not dispatch when the route or limits revision changes during counting', async () => {
    const a = adapter();
    a.currentRouteRevision.mockReturnValueOnce(request.routeRevision).mockReturnValueOnce('fixture/2');
    await expect(dispatchAmplification(request, limits, a)).resolves.toEqual({ status: 'blocked', reason: 'route-mismatch' });
    expect(a.countInput).toHaveBeenCalledTimes(1);
    expect(a.send).not.toHaveBeenCalled();
  });

  it('does not send when cancelled during counting', async () => {
    const a = adapter(), controller = new AbortController();
    a.countInput.mockImplementationOnce(async () => { controller.abort(); return 80; });
    await expect(dispatchAmplification(request, limits, a, controller.signal)).resolves.toEqual({
      status: 'blocked', reason: 'cancelled',
    });
    expect(a.send).not.toHaveBeenCalled();
  });

  it('does not convert an unknown dispatch outcome into a pre-send block or retry', async () => {
    const a = adapter(), failure = new Error('reply lost');
    a.send.mockRejectedValueOnce(failure);
    await expect(dispatchAmplification(request, limits, a)).rejects.toBe(failure);
    expect(a.send).toHaveBeenCalledTimes(1);
  });
});

describe('dry amplification route probe', () => {
  it('binds numeric limits by value and rejects invalid numbers rather than encoding them as absent caps', () => {
    const fingerprint = fingerprintAmplificationRoute(limits, 10, 10);
    expect(fingerprint).toMatchObject({ routeRevision: request.routeRevision });
    expect(fingerprintAmplificationRoute({ ...limits, inputGuard: limits.inputGuard + 1 }, 10, 10)).not.toEqual(fingerprint);
    expect(fingerprintAmplificationRoute(limits, 10, 9)).not.toEqual(fingerprint);
    expect(fingerprintAmplificationRoute({ ...limits, input: NaN }, 10, 10)).toBeNull();
    expect(fingerprintAmplificationRoute({ ...limits, input: null }, 10, 10)).not.toBeNull();
  });

  it('requires both finalized stages to fit without calling send', async () => {
    const a = adapter();
    const plan = { limits, extractOutput: 10, reduceOutput: 10, meter: {
      ...a, finalizeRequest: (draft: typeof request) => ({ ...draft, body: JSON.stringify({ framing: 'system', draft: draft.body }) }),
    } };
    a.countInput.mockResolvedValueOnce(80).mockResolvedValueOnce(81);
    expect(await checkAmplificationRoute(plan, 100)).toBeNull();
    expect(a.countInput.mock.calls.map(([image]) => JSON.parse(JSON.parse(image.body).draft).stage)).toEqual(['extract', 'reduce']);
    expect(a.send).not.toHaveBeenCalled();
    expect(await checkAmplificationRoute(plan, 100)).toEqual(fingerprintAmplificationRoute(limits, 10, 10));
    expect(a.send).not.toHaveBeenCalled();
  });

  it('won’t accept a stale or unfinalized route candidate', async () => {
    const a = adapter();
    const plan = { limits, extractOutput: 10, reduceOutput: 10, meter: a };
    expect(await checkAmplificationRoute(plan, 100)).toBeNull();
    expect(a.countInput).not.toHaveBeenCalled();
    a.currentRouteRevision.mockReturnValueOnce(request.routeRevision).mockReturnValueOnce('fixture/2');
    expect(await checkAmplificationRoute({ ...plan, meter: { ...a, finalizeRequest: draft => draft } }, 100)).toBeNull();
    expect(a.countInput).toHaveBeenCalledTimes(1);
    expect(a.send).not.toHaveBeenCalled();
  });
});

it('preflights selection using real claim IDs and pins it separately from free-form claim merging', async () => {
  const a = adapter(), plan = { limits, extractOutput: 10, reduceOutput: 10, meter: { ...a, finalizeRequest: (draft: typeof request) => draft } };
  const selection = await checkAmplificationRoute({ ...plan, responseFormat: 'claim-select/v1' }, 100);
  expect(selection).not.toBeNull();
  expect(selection).not.toEqual(fingerprintAmplificationRoute(limits, 10, 10, 'claim-linked/v1'));
  const reduce = JSON.parse(a.countInput.mock.calls[1]![0].body);
  expect(reduce).toMatchObject({ stage: 'reduce', responseFormat: 'claim-select/v1', summaries: [
    { claims: [{ claimId: expect.stringMatching(/^[a-f0-9]{64}$/), statement: 'a' }] },
    { claims: [{ claimId: expect.stringMatching(/^[a-f0-9]{64}$/), statement: 'b' }] },
  ] });
  expect(a.send).not.toHaveBeenCalled();
});

it('preflights only extraction when the union runs on the host', async () => {
  const a = adapter();
  const plan = { limits, extractOutput: 10, reduceOutput: 99, meter: { ...a, finalizeRequest: (draft: typeof request) => draft } };
  const proof = await checkAmplificationRoute({ ...plan, responseFormat: 'claim-union/v1' }, 100);
  expect(proof).not.toBeNull();
  expect(JSON.parse(a.countInput.mock.calls[0]![0].body)).toMatchObject({ stage: 'extract', responseFormat: 'claim-union/v1' });
  expect(a.countInput).toHaveBeenCalledTimes(1);
  expect(a.send).not.toHaveBeenCalled();
  expect(await checkAmplificationRoute({ ...plan, responseFormat: 'claim-select/v1' }, 100)).toBeNull();
});
