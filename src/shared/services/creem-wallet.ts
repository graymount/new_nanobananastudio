import { eq, inArray } from 'drizzle-orm';

import { db } from '@/core/db';
import { user } from '@/config/db/schema';

import { CreemApiError, creemRequest } from './creem-client';
import {
  creemExternalId,
  findGenerationAccountId,
  GENERATION_WALLET_NAME,
  migrationCreditAmount,
  migrationCreditIdempotencyKey,
  normalizeCreditAmount,
  parseCreditBalance,
  type DebitRequestBody,
} from './creem-genai';

type BillingUser = {
  id: string;
  email: string;
  name: string;
  creemCustomerId: string | null;
  creemCreditAccountId: string | null;
};

export type GenerationWallet = {
  customerId: string;
  accountId: string;
};

async function loadBillingUser(userId: string): Promise<BillingUser> {
  const [row] = await db()
    .select({
      id: user.id,
      email: user.email,
      name: user.name,
      creemCustomerId: user.creemCustomerId,
      creemCreditAccountId: user.creemCreditAccountId,
    })
    .from(user)
    .where(eq(user.id, userId));

  if (!row?.email) {
    throw new CreemApiError('user email is required for Creem', 0, 'no_email');
  }

  return row;
}

async function saveWalletIds(
  userId: string,
  customerId: string,
  accountId: string
) {
  await db()
    .update(user)
    .set({
      creemCustomerId: customerId,
      creemCreditAccountId: accountId,
    })
    .where(eq(user.id, userId));
}

type CreemCustomer = {
  id?: string;
  email?: string;
  external_id?: string | null;
};

async function findCustomerByEmail(
  email: string
): Promise<CreemCustomer | null> {
  try {
    return await creemRequest<CreemCustomer>(
      `/v1/customers?email=${encodeURIComponent(email)}`
    );
  } catch (error) {
    if (error instanceof CreemApiError && error.status === 404) {
      return null;
    }
    throw error;
  }
}

async function resolveCustomer(
  row: BillingUser,
  write: boolean
): Promise<string | null> {
  if (row.creemCustomerId) {
    return row.creemCustomerId;
  }

  const externalId = creemExternalId(row.id);
  const existing = await findCustomerByEmail(row.email);

  if (!existing?.id) {
    if (!write) {
      return null;
    }
    const created = await creemRequest<CreemCustomer>('/v1/customers', {
      method: 'POST',
      body: {
        email: row.email,
        name: row.name?.trim() ? row.name : undefined,
        external_id: externalId,
      },
    });
    if (!created.id) {
      throw new CreemApiError(
        'Creem customer was not created',
        0,
        'no_customer'
      );
    }
    return created.id;
  }

  if (existing.external_id && existing.external_id !== externalId) {
    throw new CreemApiError(
      'Creem customer external_id belongs to a different user',
      409,
      'external_id_conflict'
    );
  }

  if (!existing.external_id && write) {
    await creemRequest('/v1/customers', {
      method: 'PATCH',
      body: {
        customer_id: existing.id,
        external_id: externalId,
      },
    });
  }

  return existing.id;
}

async function resolveGenerationAccount(
  customerId: string,
  write: boolean
): Promise<string | null> {
  const listed = await creemRequest(
    `/v1/customer-credits/accounts?customer_id=${encodeURIComponent(customerId)}&limit=100`
  );
  const existing = findGenerationAccountId(listed);
  if (existing || !write) {
    return existing;
  }

  try {
    const created = await creemRequest<{ id?: string }>(
      '/v1/customer-credits/accounts',
      {
        method: 'POST',
        body: {
          customer_id: customerId,
          name: GENERATION_WALLET_NAME,
          unit_label: 'credits',
        },
      }
    );
    if (!created.id) {
      throw new CreemApiError(
        'Creem generation wallet was not created',
        0,
        'no_account'
      );
    }
    return created.id;
  } catch (error) {
    if (error instanceof CreemApiError && error.status === 409) {
      const again = await creemRequest(
        `/v1/customer-credits/accounts?customer_id=${encodeURIComponent(customerId)}&limit=100`
      );
      const accountId = findGenerationAccountId(again);
      if (accountId) {
        return accountId;
      }
    }
    throw error;
  }
}

export async function ensureGenerationWallet(
  userId: string
): Promise<GenerationWallet> {
  const row = await loadBillingUser(userId);
  if (row.creemCustomerId && row.creemCreditAccountId) {
    return {
      customerId: row.creemCustomerId,
      accountId: row.creemCreditAccountId,
    };
  }

  const customerId = await resolveCustomer(row, true);
  if (!customerId) {
    throw new CreemApiError('Creem customer was not created', 0, 'no_customer');
  }
  const accountId = await resolveGenerationAccount(customerId, true);
  if (!accountId) {
    throw new CreemApiError(
      'Creem generation wallet was not created',
      0,
      'no_account'
    );
  }

  await saveWalletIds(userId, customerId, accountId);
  return { customerId, accountId };
}

export async function getAccountBalance(accountId: string): Promise<number> {
  const body = await creemRequest(
    `/v1/customer-credits/accounts/${encodeURIComponent(accountId)}/balance`,
    { timeoutMs: 8000 }
  );
  return parseCreditBalance(body);
}

export async function getUserGenerationBalance(
  userId: string
): Promise<number> {
  const wallet = await ensureGenerationWallet(userId);
  try {
    return await getAccountBalance(wallet.accountId);
  } catch (error) {
    if (error instanceof CreemApiError && error.status === 404) {
      await db()
        .update(user)
        .set({ creemCreditAccountId: null })
        .where(eq(user.id, userId));
      const repaired = await ensureGenerationWallet(userId);
      return getAccountBalance(repaired.accountId);
    }
    throw error;
  }
}

export async function getGenerationBalances(
  userIds: string[]
): Promise<Map<string, number>> {
  const balances = new Map<string, number>();
  if (userIds.length === 0) {
    return balances;
  }

  const rows = await db()
    .select({
      id: user.id,
      accountId: user.creemCreditAccountId,
    })
    .from(user)
    .where(inArray(user.id, userIds));

  const queue = [...rows];
  const workers = Array.from(
    { length: Math.min(8, queue.length) },
    async () => {
      while (queue.length > 0) {
        const row = queue.shift();
        if (!row) {
          return;
        }
        if (!row.accountId) {
          balances.set(row.id, 0);
          continue;
        }
        try {
          balances.set(row.id, await getAccountBalance(row.accountId));
        } catch (error) {
          console.error(
            '[creem] balance read failed',
            error instanceof Error ? error.message : 'error'
          );
          balances.set(row.id, 0);
        }
      }
    }
  );

  await Promise.all(workers);
  for (const userId of userIds) {
    if (!balances.has(userId)) {
      balances.set(userId, 0);
    }
  }
  return balances;
}

export async function creditGenerationWallet(input: {
  userId: string;
  amount: number;
  idempotencyKey: string;
  reference: string;
}) {
  const amount = normalizeCreditAmount(input.amount);
  if (amount <= 0) {
    return;
  }
  const wallet = await ensureGenerationWallet(input.userId);
  await creemRequest(
    `/v1/customer-credits/accounts/${encodeURIComponent(wallet.accountId)}/credit`,
    {
      method: 'POST',
      body: {
        amount: String(amount),
        reference: input.reference,
        idempotency_key: input.idempotencyKey,
      },
    }
  );
}

export async function debitGenerationWallet(
  userId: string,
  body: DebitRequestBody
): Promise<{ id: string }> {
  const wallet = await ensureGenerationWallet(userId);
  const debit = await creemRequest<{ id?: string }>(
    `/v1/customer-credits/accounts/${encodeURIComponent(wallet.accountId)}/debit`,
    { method: 'POST', body }
  );
  if (!debit.id) {
    throw new CreemApiError('Creem debit did not return an id', 0, 'no_debit');
  }
  return { id: debit.id };
}

export async function reverseCreemDebit(transactionId: string) {
  await creemRequest(
    `/v1/customer-credits/transactions/${encodeURIComponent(transactionId)}/reverse`,
    { method: 'POST' }
  );
}

export async function rememberCreemCustomerId(
  userId: string,
  creemCustomerId: string | null | undefined
) {
  if (!userId || !creemCustomerId) {
    return;
  }

  const [row] = await db()
    .select({ creemCustomerId: user.creemCustomerId })
    .from(user)
    .where(eq(user.id, userId));

  if (!row || row.creemCustomerId === creemCustomerId) {
    return;
  }
  if (row.creemCustomerId) {
    console.error(
      '[creem] payment customer id does not match the stored customer'
    );
    return;
  }

  await db().update(user).set({ creemCustomerId }).where(eq(user.id, userId));
}

export async function previewBalanceMigration(input: {
  userId: string;
  localRemaining: number;
  write: boolean;
}): Promise<{
  walletBalance: number;
  creditAmount: number;
  credited: boolean;
  idempotentReplay: boolean;
}> {
  const row = await loadBillingUser(input.userId);
  const customerId = await resolveCustomer(row, input.write);
  let walletBalance = 0;

  if (customerId) {
    const accountId = row.creemCreditAccountId
      ? row.creemCreditAccountId
      : await resolveGenerationAccount(customerId, input.write);
    if (accountId) {
      if (input.write && accountId !== row.creemCreditAccountId) {
        await saveWalletIds(input.userId, customerId, accountId);
      }
      try {
        walletBalance = await getAccountBalance(accountId);
      } catch (error) {
        if (
          input.write &&
          error instanceof CreemApiError &&
          error.status === 404
        ) {
          await db()
            .update(user)
            .set({ creemCreditAccountId: null })
            .where(eq(user.id, input.userId));
          const repaired = await ensureGenerationWallet(input.userId);
          walletBalance = await getAccountBalance(repaired.accountId);
        } else {
          throw error;
        }
      }
    }
  }

  const creditAmount = migrationCreditAmount(
    input.localRemaining,
    walletBalance
  );

  if (!input.write || creditAmount <= 0) {
    return {
      walletBalance,
      creditAmount,
      credited: false,
      idempotentReplay: false,
    };
  }

  const wallet = await ensureGenerationWallet(input.userId);
  const idempotencyKey = migrationCreditIdempotencyKey(input.userId);
  try {
    await creemRequest(
      `/v1/customer-credits/accounts/${encodeURIComponent(wallet.accountId)}/credit`,
      {
        method: 'POST',
        body: {
          amount: String(creditAmount),
          reference: idempotencyKey,
          idempotency_key: idempotencyKey,
        },
      }
    );
    return {
      walletBalance,
      creditAmount,
      credited: true,
      idempotentReplay: false,
    };
  } catch (error) {
    if (error instanceof CreemApiError && error.status === 409) {
      return {
        walletBalance,
        creditAmount,
        credited: false,
        idempotentReplay: true,
      };
    }
    throw error;
  }
}
