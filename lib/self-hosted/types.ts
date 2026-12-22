export const ACCESS_CODE_HEADER = 'X-NaviSpot-Access-Code';

export interface NavidromeCheck {
  reachable: boolean;
  authenticated: boolean;
  admin: boolean;
  error?: string;
}

export interface ConnectionCheck {
  reachable: boolean;
  error?: string;
}

export interface LidarrCheck extends ConnectionCheck {
  authorised: boolean;
  version?: string;
}

export type SelfHostedStatus =
  | { enabled: false; problem?: string }
  | {
      enabled: true;
      checks?: {
        navidrome: NavidromeCheck;
        lidarr: LidarrCheck | null;
        harmony: ConnectionCheck;
        store: { ok: boolean; error?: string };
      };
      lidarrUrl?: string | null;
      harmonyUrl?: string;
      /** Set while the client is locked out after too many wrong access codes; no checks are sent then. */
      locked?: true;
      /** With `locked`, how many seconds until the client may try access codes again. */
      retryAfterSeconds?: number;
    };

export const CHECK_TIMEOUT_MS = 10_000;
