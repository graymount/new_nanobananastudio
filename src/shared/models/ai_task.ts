import { and, count, desc, eq, sql } from 'drizzle-orm';

import { db } from '@/core/db';
import { aiTask, credit } from '@/config/db/schema';
import { AITaskStatus } from '@/extensions/ai';
import { appendUserToResult, User } from '@/shared/models/user';
import { shouldReverseDebit } from '@/shared/services/creem-genai';
import { reverseCreemDebit } from '@/shared/services/creem-wallet';

import { CreditStatus } from './credit';

export type AITask = typeof aiTask.$inferSelect & {
  user?: User;
};
export type NewAITask = typeof aiTask.$inferInsert;
export type UpdateAITask = Partial<Omit<NewAITask, 'id' | 'createdAt'>>;

export async function createAITask(newAITask: NewAITask) {
  // Generation spend is a Creem wallet debit made before this insert.
  // costCredits is recorded for display; it is not taken from the local ledger.
  const [taskResult] = await db().insert(aiTask).values(newAITask).returning();
  return taskResult;
}

export async function findAITaskById(id: string) {
  const [result] = await db().select().from(aiTask).where(eq(aiTask.id, id));
  return result;
}

async function reverseCreemDebitIfNeeded(
  existing: typeof aiTask.$inferSelect,
  nextStatus: string
): Promise<Date | null> {
  if (
    !shouldReverseDebit(nextStatus) ||
    !existing.creemDebitId ||
    existing.creemDebitReversedAt
  ) {
    return existing.creemDebitReversedAt ?? null;
  }

  try {
    await reverseCreemDebit(existing.creemDebitId);
    return new Date();
  } catch (error) {
    console.error(
      '[creem] debit reversal failed; needs reconciliation',
      error instanceof Error ? error.message : 'error'
    );
    return null;
  }
}

async function refundLegacyLocalCredits(
  tx: any,
  creditId: string | null | undefined
) {
  if (!creditId) {
    return;
  }

  const [consumedCredit] = await tx
    .select()
    .from(credit)
    .where(eq(credit.id, creditId));
  if (!consumedCredit || consumedCredit.status !== CreditStatus.ACTIVE) {
    return;
  }

  const consumedItems = JSON.parse(consumedCredit.consumedDetail || '[]');
  await Promise.all(
    consumedItems.map((item: any) => {
      if (item && item.creditId && item.creditsConsumed > 0) {
        return tx
          .update(credit)
          .set({
            remainingCredits: sql`${credit.remainingCredits} + ${item.creditsConsumed}`,
          })
          .where(eq(credit.id, item.creditId));
      }
    })
  );

  await tx
    .update(credit)
    .set({
      status: CreditStatus.DELETED,
    })
    .where(eq(credit.id, creditId));
}

export async function updateAITaskById(id: string, updateAITask: UpdateAITask) {
  const [existing] = await db().select().from(aiTask).where(eq(aiTask.id, id));
  if (!existing) {
    return undefined;
  }

  const nextStatus = updateAITask.status || existing.status;
  const reversedAt = await reverseCreemDebitIfNeeded(existing, nextStatus);
  const patch: UpdateAITask = { ...updateAITask };
  if (reversedAt && !existing.creemDebitReversedAt) {
    patch.creemDebitReversedAt = reversedAt;
  }

  const result = await db().transaction(async (tx) => {
    if (shouldReverseDebit(nextStatus)) {
      await refundLegacyLocalCredits(
        tx,
        updateAITask.creditId || existing.creditId
      );
    }

    const [updated] = await tx
      .update(aiTask)
      .set(patch)
      .where(eq(aiTask.id, id))
      .returning();

    return updated;
  });

  return result;
}

export async function getAITasksCount({
  userId,
  status,
  mediaType,
  provider,
}: {
  userId?: string;
  status?: string;
  mediaType?: string;
  provider?: string;
}): Promise<number> {
  const [result] = await db()
    .select({ count: count() })
    .from(aiTask)
    .where(
      and(
        userId ? eq(aiTask.userId, userId) : undefined,
        mediaType ? eq(aiTask.mediaType, mediaType) : undefined,
        provider ? eq(aiTask.provider, provider) : undefined,
        status ? eq(aiTask.status, status) : undefined
      )
    );

  return result?.count || 0;
}

export async function getAITasks({
  userId,
  status,
  mediaType,
  provider,
  page = 1,
  limit = 30,
  getUser = false,
}: {
  userId?: string;
  status?: string;
  mediaType?: string;
  provider?: string;
  page?: number;
  limit?: number;
  getUser?: boolean;
}): Promise<AITask[]> {
  const result = await db()
    .select()
    .from(aiTask)
    .where(
      and(
        userId ? eq(aiTask.userId, userId) : undefined,
        mediaType ? eq(aiTask.mediaType, mediaType) : undefined,
        provider ? eq(aiTask.provider, provider) : undefined,
        status ? eq(aiTask.status, status) : undefined
      )
    )
    .orderBy(desc(aiTask.createdAt))
    .limit(limit)
    .offset((page - 1) * limit);

  if (getUser) {
    return appendUserToResult(result);
  }

  return result;
}

export async function deleteAITask(id: string, userId: string) {
  // Only delete if the task belongs to the user
  const [result] = await db()
    .delete(aiTask)
    .where(and(eq(aiTask.id, id), eq(aiTask.userId, userId)))
    .returning();

  return result;
}
