/**
 * Pure Creem Gen AI rules: live environment, moderation gating, generation
 * debits, and the local-balance migration amount. No network or database.
 *
 * Plan amounts stay Starter 50, Pro 300, Max 1000. Those credits are granted
 * by the Creem products, not by this module.
 */

export const GENERATION_WALLET_NAME = 'generation';

export const CREEM_LIVE_API = 'https://api.creem.io';
export const CREEM_TEST_API = 'https://test-api.creem.io';

const EXTERNAL_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,255}$/;

const USER_TEXT_OPTION_KEYS = [
  'prompt',
  'lyrics',
  'style',
  'title',
  'negativePrompt',
  'negative_prompt',
] as const;

export type CreemEndpoint = {
  baseUrl: string;
  live: boolean;
};

export class GenerationChargeError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'moderation_blocked'
      | 'moderation_unavailable'
      | 'insufficient_credits'
      | 'debit_failed'
  ) {
    super(message);
    this.name = 'GenerationChargeError';
  }
}

export type DebitRequestBody = {
  amount: string;
  reference: string;
  idempotency_key: string;
  moderation_id: string;
};

export function resolveCreemEndpoint(
  environment: string | undefined,
  apiKey: string
): CreemEndpoint {
  const testKey = apiKey.startsWith('creem_test_');
  if (environment === 'production' && testKey) {
    throw new Error(
      'Creem is set to production but the API key is a sandbox key. Generation credits require the live Creem environment.'
    );
  }

  if (testKey) {
    return { baseUrl: CREEM_TEST_API, live: false };
  }

  // Live keys always use the production API. A sandbox setting does not
  // redirect a live key to the test host.
  return { baseUrl: CREEM_LIVE_API, live: true };
}

export function assertCreemLive(endpoint: CreemEndpoint) {
  if (!endpoint.live) {
    throw new Error(
      'Creem generation credits require the live production environment'
    );
  }
}

export function creemExternalId(userId: string): string {
  const id = userId.trim();
  if (!EXTERNAL_ID_PATTERN.test(id)) {
    throw new Error('user id cannot be stored as a Creem external_id');
  }
  return id;
}

export function moderationExternalId(
  userId: string,
  generationId: string
): string {
  return `user_${creemExternalId(userId)}:gen_${generationId}`;
}

export function generationDebitIdempotencyKey(generationId: string): string {
  return `debit_${generationId}`;
}

export function migrationCreditIdempotencyKey(userId: string): string {
  return `migrate_local_balance_${creemExternalId(userId)}`;
}

/**
 * Purchased generation credits are added by Creem when the product is paid.
 * Writing them into the local ledger as well would grant the same purchase twice.
 * Non-Creem providers still use the local ledger.
 */
export function shouldGrantLocalPurchaseCredits(
  provider: string | null | undefined
): boolean {
  return provider !== 'creem';
}

/**
 * Credits to copy into a generation wallet.
 * Subtract the balance Creem already holds so product grants that were also
 * recorded locally are not deposited again. Never returns a negative amount,
 * and never debits a wallet that is already higher than the local remainder.
 */
export function migrationCreditAmount(
  localRemaining: number,
  walletBalance: number
): number {
  const local = normalizeCreditAmount(localRemaining);
  const wallet = normalizeCreditAmount(walletBalance);
  return Math.max(0, local - wallet);
}

export function normalizeCreditAmount(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return 0;
  }
  return Math.floor(parsed);
}

export function parseCreditBalance(value: unknown): number {
  if (value && typeof value === 'object' && 'balance' in value) {
    return normalizeCreditAmount((value as { balance: unknown }).balance);
  }
  return normalizeCreditAmount(value);
}

export function readCreemErrorCode(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') {
    return undefined;
  }
  const record = body as Record<string, unknown>;
  if (typeof record.code === 'string') {
    return record.code;
  }
  const error = record.error;
  if (
    error &&
    typeof error === 'object' &&
    typeof (error as { code?: unknown }).code === 'string'
  ) {
    return (error as { code: string }).code;
  }
  return undefined;
}

export function extractListItems(body: unknown): unknown[] {
  if (Array.isArray(body)) {
    return body;
  }
  if (!body || typeof body !== 'object') {
    return [];
  }
  const record = body as Record<string, unknown>;
  if (Array.isArray(record.data)) {
    return record.data;
  }
  if (Array.isArray(record.items)) {
    return record.items;
  }
  const result = record.result;
  if (result && typeof result === 'object') {
    const items = (result as { items?: unknown }).items;
    if (Array.isArray(items)) {
      return items;
    }
  }
  return [];
}

export function findGenerationAccountId(body: unknown): string | null {
  for (const item of extractListItems(body)) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const account = item as { id?: unknown; name?: unknown };
    if (
      account.name === GENERATION_WALLET_NAME &&
      typeof account.id === 'string' &&
      account.id
    ) {
      return account.id;
    }
  }
  return null;
}

function readOptionText(options: unknown): string[] {
  let record: Record<string, unknown> | null = null;
  if (typeof options === 'string') {
    try {
      const parsed = JSON.parse(options) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        record = parsed as Record<string, unknown>;
      }
    } catch {
      return [];
    }
  } else if (
    options &&
    typeof options === 'object' &&
    !Array.isArray(options)
  ) {
    record = options as Record<string, unknown>;
  }

  if (!record) {
    return [];
  }

  const parts: string[] = [];
  for (const key of USER_TEXT_OPTION_KEYS) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) {
      parts.push(value.trim());
    }
  }
  return parts;
}

/**
 * Text sent to moderation. User-written text is screened as-is.
 * When a generation has no user text (upload-only image-to-video,
 * video-to-video, or instrumental music), screen the scene that drives it.
 */
export function promptToScreen(input: {
  prompt?: unknown;
  mediaType?: unknown;
  scene?: unknown;
  options?: unknown;
}): string {
  const parts: string[] = [];
  if (typeof input.prompt === 'string' && input.prompt.trim()) {
    parts.push(input.prompt.trim());
  }

  for (const part of readOptionText(input.options)) {
    if (!parts.includes(part)) {
      parts.push(part);
    }
  }

  if (parts.length > 0) {
    return parts.join('\n');
  }

  const scene =
    (typeof input.scene === 'string' && input.scene.trim()) ||
    (typeof input.mediaType === 'string' && input.mediaType.trim()) ||
    'generation';
  return `${scene} generation`;
}

export function generationDebitBody(input: {
  generationId: string;
  costCredits: number;
  moderationId: string;
}): DebitRequestBody {
  const amount = normalizeCreditAmount(input.costCredits);
  if (amount <= 0) {
    throw new Error('generation cost must be positive');
  }
  if (!input.moderationId) {
    throw new Error('moderation id is required');
  }
  return {
    amount: String(amount),
    reference: `gen:${input.generationId}`,
    idempotency_key: generationDebitIdempotencyKey(input.generationId),
    moderation_id: input.moderationId,
  };
}

export function shouldReverseDebit(status: string | null | undefined): boolean {
  return status === 'failed' || status === 'canceled';
}

function errorCode(error: unknown): string | undefined {
  if (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    typeof (error as { code?: unknown }).code === 'string'
  ) {
    return (error as { code: string }).code;
  }
  return undefined;
}

/**
 * Screen first, and debit only after an allow decision.
 * Flag, deny, an empty moderation id, and screen errors never debit.
 * A failed debit leaves the moderation result unused.
 */
export async function screenAndDebitGeneration(input: {
  promptText: string;
  externalId: string;
  generationId: string;
  costCredits: number;
  screen: (
    prompt: string,
    externalId: string
  ) => Promise<{ id?: string; decision?: string }>;
  debit: (body: DebitRequestBody) => Promise<{ id?: string }>;
}): Promise<{ moderationId: string; debitId: string }> {
  if (!input.promptText.trim()) {
    throw new GenerationChargeError(
      'moderation requires text',
      'moderation_unavailable'
    );
  }

  let moderation: { id?: string; decision?: string };
  try {
    moderation = await input.screen(input.promptText, input.externalId);
  } catch {
    throw new GenerationChargeError(
      'moderation unavailable',
      'moderation_unavailable'
    );
  }

  if (moderation.decision !== 'allow' || !moderation.id) {
    throw new GenerationChargeError(
      'moderation blocked generation',
      'moderation_blocked'
    );
  }

  const body = generationDebitBody({
    generationId: input.generationId,
    costCredits: input.costCredits,
    moderationId: moderation.id,
  });

  let debit: { id?: string };
  try {
    debit = await input.debit(body);
  } catch (error) {
    if (errorCode(error) === 'insufficient_balance') {
      throw new GenerationChargeError(
        'insufficient credits',
        'insufficient_credits'
      );
    }
    throw new GenerationChargeError('credit debit failed', 'debit_failed');
  }

  if (!debit.id) {
    throw new GenerationChargeError('credit debit failed', 'debit_failed');
  }

  return { moderationId: moderation.id, debitId: debit.id };
}
