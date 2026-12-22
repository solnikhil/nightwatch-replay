/** Builds the real CrewTools from the existing tool modules. */
import type { runSingleIsolatedSuiteTrial } from '../../lane-b-flaky-test.js';
import type { CrewTools } from '../crew.js';
import { fixerTools, type FixerDeps } from './fixer-tools.js';
import { publisherTools, type PublisherDeps } from './publisher-tools.js';
import { scoutTools, type ScoutDeps } from './scout-tools.js';
import { ToolState, type CrewToolsConfig } from './shared.js';
import { verifierTools, type VerifierDeps } from './verifier-tools.js';

export type { CrewToolsConfig } from './shared.js';

/** Injection points for tests; a real shift passes none. */
export type CrewToolsDeps = ScoutDeps & FixerDeps & VerifierDeps & PublisherDeps & {
  readonly flakyTrialRunner?: typeof runSingleIsolatedSuiteTrial;
};

export function buildCrewTools(config: CrewToolsConfig, deps: CrewToolsDeps = {}): CrewTools & { close(): void } {
  const state = new ToolState(config.stateDir);
  return {
    scout: scoutTools(config, deps),
    fixer: fixerTools(config, state, deps),
    verifier: verifierTools(config, state, deps),
    publisher: publisherTools(config, state, deps),
    close: () => state.close(),
  };
}
