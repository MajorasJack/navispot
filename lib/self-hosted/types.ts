export const ACCESS_CODE_HEADER = 'X-NaviSpot-Access-Code';

export interface NavidromeCheck {
  reachable: boolean;
  authenticated: boolean;
  admin: boolean;
  error?: string;
}

export interface LidarrCheck {
  reachable: boolean;
  authorised: boolean;
  version?: string;
  error?: string;
}

export type SelfHostedStatus =
  | { enabled: false; problem?: string }
  | {
      enabled: true;
      checks?: {
        navidrome: NavidromeCheck;
        lidarr: LidarrCheck | null;
        store: { ok: boolean; error?: string };
      };
    };

export const CHECK_TIMEOUT_MS = 10_000;
