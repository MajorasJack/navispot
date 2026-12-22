import 'server-only';
import path from 'node:path';

export interface NavidromeConnection {
  url: string;
  username: string;
  password: string;
}

export interface LidarrAddPreferences {
  rootFolder: string | null;
  qualityProfile: string | null;
  metadataProfile: string | null;
}

export interface LidarrConnection {
  url: string;
  apiKey: string;
  preferences: LidarrAddPreferences;
}

export type SelfHostedConfig =
  | { enabled: false; problem?: string }
  | {
      enabled: true;
      navidrome: NavidromeConnection;
      lidarr: LidarrConnection | null;
      harmonyUrl: string;
      accessCode: string;
      dataDir: string;
      trustProxy: boolean;
    };

export const MIN_ACCESS_CODE_LENGTH = 12;

export const HARMONY_DEFAULT_URL = 'https://harmony.pulsewidth.org.uk';

const NAVIDROME_VARIABLES = ['NAVIDROME_URL', 'NAVIDROME_USERNAME', 'NAVIDROME_PASSWORD'] as const;

const readValue = (env: Record<string, string | undefined>, name: string): string =>
  env[name]?.trim() ?? '';

const readOptionalValue = (env: Record<string, string | undefined>, name: string): string | null =>
  readValue(env, name) || null;

const isHttpsUrl = (value: string): boolean => {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
};

const stripTrailingSlashes = (url: string): string => url.replace(/\/+$/, '');

const isHttpUrl = (value: string): boolean => {
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
};

/**
 * Reads the self-hosted configuration from the given environment.
 *
 * Self-hosted mode is enabled only when the three Navidrome variables and
 * NAVISPOT_ACCESS_CODE are all valid. A partial or invalid setup returns a
 * plain-English `problem`; no Navidrome variables at all returns no problem.
 * `HARMONY_URL` is optional, defaults to the public Harmony instance and must be an https URL.
 * Lidarr is optional and enabled only when both of its variables are set; its
 * root folder and profile preferences are optional and trimmed, with empty meaning null.
 * `trustProxy` is true only when NAVISPOT_TRUSTED_PROXY is `true`, ignoring case.
 */
export const readSelfHostedConfig = (
  env: Record<string, string | undefined>,
  cwd: string = process.cwd(),
): SelfHostedConfig => {
  const navidromeUrl = readValue(env, 'NAVIDROME_URL');
  const navidromeUsername = readValue(env, 'NAVIDROME_USERNAME');
  const navidromePassword = readValue(env, 'NAVIDROME_PASSWORD');
  const accessCode = readValue(env, 'NAVISPOT_ACCESS_CODE');

  const navidromeValues = [navidromeUrl, navidromeUsername, navidromePassword];
  if (navidromeValues.every((value) => value === '')) {
    return { enabled: false };
  }

  const missingNavidrome = NAVIDROME_VARIABLES.filter((_, index) => navidromeValues[index] === '');
  if (missingNavidrome.length > 0) {
    return {
      enabled: false,
      problem: `Self-hosted mode needs all of NAVIDROME_URL, NAVIDROME_USERNAME and NAVIDROME_PASSWORD. Missing: ${missingNavidrome.join(', ')}.`,
    };
  }

  if (!isHttpUrl(navidromeUrl)) {
    return {
      enabled: false,
      problem: 'NAVIDROME_URL must start with http:// or https://.',
    };
  }

  if (accessCode === '') {
    return {
      enabled: false,
      problem: 'Self-hosted mode needs NAVISPOT_ACCESS_CODE to be set.',
    };
  }

  if (accessCode.length < MIN_ACCESS_CODE_LENGTH) {
    return {
      enabled: false,
      problem: `NAVISPOT_ACCESS_CODE must be at least ${MIN_ACCESS_CODE_LENGTH} characters long.`,
    };
  }

  const harmonyUrl = readValue(env, 'HARMONY_URL');
  if (harmonyUrl !== '' && !isHttpsUrl(harmonyUrl)) {
    return { enabled: false, problem: 'HARMONY_URL must be an https URL.' };
  }

  const lidarrUrl = readValue(env, 'LIDARR_URL');
  const lidarrApiKey = readValue(env, 'LIDARR_API_KEY');
  const dataDirectory = readValue(env, 'NAVISPOT_DATA_DIR');

  return {
    enabled: true,
    navidrome: {
      url: stripTrailingSlashes(navidromeUrl),
      username: navidromeUsername,
      password: navidromePassword,
    },
    lidarr:
      lidarrUrl !== '' && lidarrApiKey !== ''
        ? {
            url: stripTrailingSlashes(lidarrUrl),
            apiKey: lidarrApiKey,
            preferences: {
              rootFolder: readOptionalValue(env, 'LIDARR_ROOT_FOLDER'),
              qualityProfile: readOptionalValue(env, 'LIDARR_QUALITY_PROFILE'),
              metadataProfile: readOptionalValue(env, 'LIDARR_METADATA_PROFILE'),
            },
          }
        : null,
    harmonyUrl: stripTrailingSlashes(harmonyUrl !== '' ? harmonyUrl : HARMONY_DEFAULT_URL),
    accessCode,
    dataDir: dataDirectory !== '' ? dataDirectory : path.join(cwd, 'data'),
    trustProxy: readValue(env, 'NAVISPOT_TRUSTED_PROXY').toLowerCase() === 'true',
  };
};
