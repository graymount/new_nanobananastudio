/**
 * Copy existing local credit balances into Creem generation wallets once.
 *
 * Safe order (product AI generation credits are already saved):
 *
 * 1. Leave the Creem product settings as they are. Starter grants 50, Pro 300,
 *    and Max 1000 generation credits per period, and unused credits reset each
 *    billing period. Do not edit, disable, or re-save those products for this
 *    migration. Creem already adds those credits on payment.
 * 2. Add the Creem columns in the app schema (DB_SCHEMA, production:
 *    nanobananastudio_new). APPLY_SCHEMA=true runs the ALTER TABLE statements
 *    in this script. SQL files are gitignored in this repo, so this flag is
 *    the migration.
 * 3. Deploy the app change that stops writing purchase credits into the local
 *    ledger and spends the Creem wallet instead.
 * 4. Immediately run this script, before customers buy or generate:
 *      DRY_RUN=true pnpm migrate:creem-balances
 *      DRY_RUN=false pnpm migrate:creem-balances
 *    Each user is credited max(0, localRemaining - currentWalletBalance) with
 *    idempotency key migrate_local_balance_<userId>. A wallet balance Creem
 *    already holds for the same purchases is not added again.
 * 5. Do not run this before the deploy. A purchase in that window is granted
 *    by Creem and by the old webhook.
 * 6. Do not clear creem_local_balance_migrated_at and run again after people
 *    have spent. Local rows are no longer reduced on generation, so a second
 *    copy would credit credits that were already used.
 *
 * The script talks only to the live Creem API. A creem_test_ key is refused.
 * DRY_RUN defaults to true. Set DRY_RUN=false to credit wallets.
 */

import { eq, inArray, sql } from 'drizzle-orm';

import { envConfigs } from '../../src/config';
import { user } from '../../src/config/db/schema';
import { db } from '../../src/core/db';
import { listLocalRemainingCredits } from '../../src/shared/models/credit';
import { previewBalanceMigration } from '../../src/shared/services/creem-wallet';

const SCHEMA_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function schemaName(): string {
  const name = (envConfigs.db_schema || 'public').trim();
  if (!SCHEMA_PATTERN.test(name)) {
    throw new Error('DB_SCHEMA is not a safe identifier');
  }
  return name;
}

function rowsOf(result: unknown): unknown[] {
  if (Array.isArray(result)) {
    return result;
  }
  if (
    result &&
    typeof result === 'object' &&
    Array.isArray((result as { rows?: unknown[] }).rows)
  ) {
    return (result as { rows: unknown[] }).rows;
  }
  return [];
}

async function columnReady(): Promise<boolean> {
  const schema = schemaName();
  const result = await db().execute(sql`
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = ${schema}
      AND table_name = 'user'
      AND column_name = 'creem_local_balance_migrated_at'
    LIMIT 1
  `);
  return rowsOf(result).length > 0;
}

async function applySchema() {
  const schema = schemaName();
  const statements = [
    `ALTER TABLE "${schema}"."user" ADD COLUMN IF NOT EXISTS creem_customer_id text`,
    `ALTER TABLE "${schema}"."user" ADD COLUMN IF NOT EXISTS creem_credit_account_id text`,
    `ALTER TABLE "${schema}"."user" ADD COLUMN IF NOT EXISTS creem_local_balance_migrated_at timestamp`,
    `ALTER TABLE "${schema}".ai_task ADD COLUMN IF NOT EXISTS creem_moderation_id text`,
    `ALTER TABLE "${schema}".ai_task ADD COLUMN IF NOT EXISTS creem_debit_id text`,
    `ALTER TABLE "${schema}".ai_task ADD COLUMN IF NOT EXISTS creem_debit_reversed_at timestamp`,
    `CREATE INDEX IF NOT EXISTS idx_user_creem_customer_id ON "${schema}"."user" (creem_customer_id)`,
  ];
  for (const statement of statements) {
    await db().execute(sql.raw(statement));
  }
  console.log(`Applied Creem credit columns in schema ${schema}.`);
}

async function main() {
  const dryRun = process.env.DRY_RUN !== 'false';
  const apply = process.env.APPLY_SCHEMA === 'true';

  console.log(
    `Creem balance migration (${dryRun ? 'dry run' : 'write'}) schema=${schemaName()}`
  );

  if (!(await columnReady())) {
    if (!apply) {
      console.error(
        'Missing creem_local_balance_migrated_at. Re-run with APPLY_SCHEMA=true to add the Creem columns in this schema.'
      );
      process.exitCode = 1;
      return;
    }
    await applySchema();
  } else if (apply) {
    await applySchema();
  }

  const balances = await listLocalRemainingCredits();
  if (balances.length === 0) {
    console.log('No positive local balances to copy.');
    return;
  }

  const users = await db()
    .select({
      id: user.id,
      migratedAt: user.creemLocalBalanceMigratedAt,
    })
    .from(user)
    .where(
      inArray(
        user.id,
        balances.map((row) => row.userId)
      )
    );

  const migrated = new Set(
    users.filter((row) => row.migratedAt).map((row) => row.id)
  );

  let creditedUsers = 0;
  let creditedAmount = 0;
  let skipped = 0;
  let unchanged = 0;
  let failed = 0;

  for (const row of balances) {
    if (migrated.has(row.userId)) {
      skipped += 1;
      continue;
    }

    try {
      const plan = await previewBalanceMigration({
        userId: row.userId,
        localRemaining: row.remainingCredits,
        write: !dryRun,
      });

      console.log(
        [
          row.userId,
          `local=${row.remainingCredits}`,
          `wallet=${plan.walletBalance}`,
          `credit=${plan.creditAmount}`,
          plan.idempotentReplay
            ? 'idempotent-replay'
            : dryRun
              ? 'dry-run'
              : plan.credited
                ? 'credited'
                : 'unchanged',
        ].join(' ')
      );

      if (plan.walletBalance > row.remainingCredits) {
        console.log(
          `${row.userId} wallet is already higher than the local remainder; no debit is made and nothing extra is credited.`
        );
      }

      if (!dryRun) {
        await db()
          .update(user)
          .set({ creemLocalBalanceMigratedAt: new Date() })
          .where(eq(user.id, row.userId));
        if (plan.credited) {
          creditedUsers += 1;
          creditedAmount += plan.creditAmount;
        } else {
          unchanged += 1;
        }
      }
    } catch (error) {
      failed += 1;
      console.error(
        `${row.userId} failed: ${error instanceof Error ? error.message : 'error'}`
      );
    }
  }

  console.log(
    dryRun
      ? `Dry run finished. ${balances.length} local balances, ${skipped} already migrated, ${failed} failed. No wallets were credited.`
      : `Finished. creditedUsers=${creditedUsers} creditedAmount=${creditedAmount} unchanged=${unchanged} skipped=${skipped} failed=${failed}`
  );

  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'migration failed');
  process.exitCode = 1;
});
