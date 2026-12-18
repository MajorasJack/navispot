import 'server-only';
import type { SelfHostedConfig } from './config';

const REDACTED = '[redacted]';

const SUBSONIC_CREDENTIAL_PARAMETERS = /([?&](?:u|t|s|p)=)[^&#\s]*/g;

/**
 * Replaces every occurrence of each secret in the message with `[redacted]`, and the values of the
 * Subsonic credential parameters (`u`, `t`, `s` and `p`) in any URL it contains. Empty secrets are ignored.
 */
export const redactSecrets = (message: string, secrets: readonly string[]): string =>
  secrets
    .filter((secret) => secret !== '')
    .reduce((redacted, secret) => redacted.split(secret).join(REDACTED), message)
    .replace(SUBSONIC_CREDENTIAL_PARAMETERS, `$1${REDACTED}`);

/**
 * Returns the secrets in an enabled self-hosted configuration: the Navidrome password, the Lidarr
 * API key and the access code, skipping empty values.
 */
export const selfHostedSecrets = (config: Extract<SelfHostedConfig, { enabled: true }>): string[] =>
  [config.navidrome.password, config.lidarr?.apiKey ?? '', config.accessCode].filter((secret) => secret !== '');
