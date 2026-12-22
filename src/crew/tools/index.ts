/** Builds the real CrewTools from the existing tool modules. */
import { resolveSonarSettings, type SonarSettings } from '../../sonar-settings.js';
import type { CrewTools } from '../crew.js';
import { fixerTools, type FixerDeps } from './fixer-tools.js';
import { publisherTools, type PublisherDeps } from './publisher-tools.js';
import { scoutTools, type ScoutDeps } from './scout-tools.js';
import { ToolState, type CrewToolsConfig } from './shared.js';
import { verifierTools, type VerifierDeps } from './verifier-tools.js';

export type { CrewToolsConfig } from './shared.js';

/** Injection points for tests; a real shift passes none. */
export type CrewToolsDeps = ScoutDeps & FixerDeps & VerifierDeps & PublisherDeps;

export function buildCrewTools(input: CrewToolsConfig, deps: CrewToolsDeps = {}, sonar: SonarSettings = resolveSonarSettings(input)): CrewTools & { close(): void } {
  const config = { ...input, ...sonar };
  const state = new ToolState(config.stateDir);
  return {
    scout: scoutTools(config, state, deps),
    fixer: fixerTools(config, state, deps),
    verifier: verifierTools(config, state, deps),
    publisher: publisherTools(config, state, deps, sonar),
    close: () => state.close(),
  };
}
