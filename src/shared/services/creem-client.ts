import { getAllConfigs } from '@/shared/models/config';

import {
  assertCreemLive,
  readCreemErrorCode,
  resolveCreemEndpoint,
  type CreemEndpoint,
} from './creem-genai';

export class CreemApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string
  ) {
    super(message);
    this.name = 'CreemApiError';
  }
}

export type CreemRuntime = CreemEndpoint & {
  apiKey: string;
};

export async function getCreemRuntime(): Promise<CreemRuntime> {
  const configs = await getAllConfigs();
  if (configs.creem_enabled !== 'true' || !configs.creem_api_key) {
    throw new CreemApiError('Creem is not configured', 0, 'not_configured');
  }

  const endpoint = resolveCreemEndpoint(
    configs.creem_environment,
    configs.creem_api_key
  );
  assertCreemLive(endpoint);

  return {
    ...endpoint,
    apiKey: configs.creem_api_key,
  };
}

export async function creemRequest<T = unknown>(
  path: string,
  init?: {
    method?: string;
    body?: unknown;
    timeoutMs?: number;
  }
): Promise<T> {
  const runtime = await getCreemRuntime();
  let response: Response;
  try {
    response = await fetch(`${runtime.baseUrl}${path}`, {
      method: init?.method ?? 'GET',
      headers: {
        'x-api-key': runtime.apiKey,
        'content-type': 'application/json',
      },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(init?.timeoutMs ?? 15000),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'network error';
    throw new CreemApiError(`Creem request failed: ${message}`, 0, 'network');
  }

  const text = await response.text();
  let json: unknown = null;
  if (text) {
    try {
      json = JSON.parse(text) as unknown;
    } catch {
      json = null;
    }
  }

  if (!response.ok) {
    const code = readCreemErrorCode(json);
    throw new CreemApiError(
      `Creem API ${response.status}${code ? ` ${code}` : ''}`,
      response.status,
      code
    );
  }

  return json as T;
}
