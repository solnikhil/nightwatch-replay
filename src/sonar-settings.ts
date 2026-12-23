export const DEFAULT_SONAR_HOST = 'https://sonarcloud.io';

export interface SonarSettingsInput {
  readonly sonarHostUrl?: string;
  readonly sonarProjectKey?: string;
  readonly sonarBranch?: string;
  readonly sonarToken?: string;
}

export interface SonarSettings extends SonarSettingsInput {
  readonly sonarHostUrl: string;
  readonly sonarProjectKey: string;
  readonly sonarBranch: string;
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end--;
  return value.slice(0, end);
}

/** Controller settings only. Never send these credentials to workers or persist them. */
export function resolveSonarSettings(input: SonarSettingsInput = {}): SonarSettings {
  return {
    sonarHostUrl: stripTrailingSlashes(input.sonarHostUrl?.trim() || process.env['SONAR_HOST_URL']?.trim() || DEFAULT_SONAR_HOST),
    sonarProjectKey: input.sonarProjectKey?.trim() || process.env['SONAR_PROJECT_KEY']?.trim() || 'solnikhil_umami',
    sonarBranch: input.sonarBranch?.trim() || process.env['SONAR_BRANCH']?.trim() || 'master',
    sonarToken: input.sonarToken?.trim() || process.env['SONAR_TOKEN']?.trim() || undefined,
  };
}
