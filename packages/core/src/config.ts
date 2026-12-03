/**
 * Run-pinned plugin configuration (V2-R6 item 2).
 *
 * DSH hands a plugin its config object by reference and re-applies the plugin on every config change (HMR
 * replacement). Every policy read used to go through that live reference lazily, so an in-run config change
 * (mutated object, or a replacement applied while a run was active) switched the policy under a running run.
 *
 * `createRunPinnedConfig` keeps one immutable generation per "run epoch":
 * - the `view` handed to the plugin is a stable proxy that always answers from the *active* generation;
 * - `adopt(candidate)` replaces the active generation only while no run is active; otherwise the candidate is
 *   parked and the run ids that must keep the old generation are remembered (`legacy`);
 * - the parked candidate is adopted as soon as none of the legacy runs is active any more — a policy change
 *   needs a new run (or the end of the current one) to take effect.
 *
 * Mixed case residual: a run started *while* a legacy run is still active is served by the legacy generation until
 * the legacy run ends (conservative: the older, already-running policy wins over a newer one nobody has validated).
 */
export interface RunPinnedConfig<T extends object> {
  /** Stable proxy over the active generation (reads only; never the live caller object). */
  readonly view: T;
  /** Offer a new generation. Adopted immediately when idle, else parked until the legacy runs end. */
  adopt(candidate: T): void;
  /** The generation currently served (a frozen snapshot). */
  current(): Readonly<T>;
  /** Whether a newer generation is parked behind active legacy runs. */
  pending(): boolean;
}

/** Deep JSON snapshot of a config (plugin config is JSON data); falls back to a shallow spread; frozen. */
export function snapshotConfig<T extends object>(config: T): Readonly<T> {
  let copy: T;
  try {
    copy = JSON.parse(JSON.stringify(config)) as T;
  } catch {
    copy = { ...config };
  }
  return Object.freeze(copy);
}

export const RUN_PINNED_CONFIG_SYMBOL = Symbol.for('dsh-berrycode.runPinnedConfig');

type OwnerWithPinnedConfig = object & {
  [RUN_PINNED_CONFIG_SYMBOL]?: RunPinnedConfig<object>;
};

export function createRunPinnedConfig<T extends object>(
  owner: object,
  initial: T,
  activeRunIds: () => Iterable<string>,
): RunPinnedConfig<T> {
  let active: Readonly<T> = snapshotConfig(initial);
  let parked: Readonly<T> | null = null;
  let legacy: ReadonlySet<string> = new Set();

  const settle = (): void => {
    if (parked === null) return;
    for (const id of activeRunIds()) {
      if (legacy.has(id)) return;
    }
    active = parked;
    parked = null;
    legacy = new Set();
  };
  const target: T = Object.create(null) as T;
  const view = new Proxy(target, {
    get: (_t, prop) => {
      settle();
      return (active as Record<string | symbol, unknown>)[prop];
    },
    has: (_t, prop) => {
      settle();
      return prop in (active as object);
    },
    ownKeys: () => Reflect.ownKeys(active as object),
    // The frozen snapshot's non-configurable descriptors cannot be reported through a proxy target that lacks the key.
    getOwnPropertyDescriptor: (_t, prop) => {
      const desc = Object.getOwnPropertyDescriptor(active as object, prop);
      return desc ? { ...desc, configurable: true } : undefined;
    },
  });

  const pin: RunPinnedConfig<T> = {
    view,
    adopt: (candidate: T) => {
      const snapshot = snapshotConfig(candidate);
      const running = [...activeRunIds()];
      if (running.length === 0) {
        active = snapshot;
        parked = null;
        legacy = new Set();
        return;
      }
      parked = snapshot;
      legacy = new Set(running);
    },
    current: () => {
      settle();
      return active;
    },
    pending: () => parked !== null,
  };
  (owner as OwnerWithPinnedConfig)[RUN_PINNED_CONFIG_SYMBOL] = pin as RunPinnedConfig<object>;
  return pin;
}

/** The pin registered for `owner` (the plugin's retained runtime state), if `apply` has run. */
export function getRunPinnedConfig<T extends object>(owner: object): RunPinnedConfig<T> | undefined {
  return (owner as OwnerWithPinnedConfig)[RUN_PINNED_CONFIG_SYMBOL] as RunPinnedConfig<T> | undefined;
}

/**
 * R8 defaults table (run-pinned `DshPluginConfig` keys whose policy read lives outside the host):
 * - `allowRepoWideLeases` (default `false`): `lock_plan` / `refine_sketch` reject a unit whose `allowedWriteGlobs` carries a bare
 *   repo-wide glob with `REPO_WIDE_WRITE_SCOPE`; `true` restores the R7 non-blocking `scopeWarning`.
 */
export const DEFAULT_ALLOW_REPO_WIDE_LEASES = false;
