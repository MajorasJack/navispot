import 'server-only';

export type JsonBodyResult = { ok: true; body: unknown } | { ok: false };

/**
 * Reads a request body as JSON, returning `{ ok: false }` instead of throwing when it is not JSON.
 */
export const readJsonBody = async (request: Request): Promise<JsonBodyResult> => {
  try {
    return { ok: true, body: await request.json() };
  } catch {
    return { ok: false };
  }
};
