/** Explicit staging composition API. Importing it does not activate BerryCode,
 * register a DSH command, choose a route, or provision local data. */
export { createSignedAmplificationCanaryProfile } from './context-amplification-canary-profile.js';
export { createSignedStagedBerryHttpProfile } from './context-amplification-signed-profile.js';
export { probeStagedBerryHttpIngress, registerStagedBerryHttpIngress, type StagedBerryHttpIngressOptions } from './context-amplification-http-ingress.js';
export { loadAmplificationStagingCanary } from './context-amplification-operator-config.js';
