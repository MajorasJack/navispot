import 'server-only';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { SelfHostedConfig } from './config';
import { ACCESS_CODE_HEADER } from './types';

export { ACCESS_CODE_HEADER };

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

/**
 * Compares the request's access code header with the configured code in constant time.
 * An empty configured code never matches.
 */
export const hasValidAccessCode = (request: Request, accessCode: string): boolean =>
  accessCode !== '' &&
  timingSafeEqual(digest(request.headers.get(ACCESS_CODE_HEADER) ?? ''), digest(accessCode));

/**
 * Returns a 404 when self-hosted mode is off, a 401 when the access code is missing or wrong,
 * and null when the request may proceed.
 */
export const guardSelfHostedRoute = (request: Request, config: SelfHostedConfig): Response | null => {
  if (!config.enabled) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }

  return hasValidAccessCode(request, config.accessCode)
    ? null
    : Response.json({ error: 'Access code required' }, { status: 401 });
};
