import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CREEM_LIVE_API,
  CREEM_TEST_API,
  findGenerationAccountId,
  GenerationChargeError,
  generationDebitBody,
  migrationCreditAmount,
  promptToScreen,
  resolveCreemEndpoint,
  screenAndDebitGeneration,
  shouldGrantLocalPurchaseCredits,
  shouldReverseDebit,
} from './creem-genai';

test('live keys use the production API even when the setting says sandbox', () => {
  const endpoint = resolveCreemEndpoint('sandbox', 'creem_live_example');
  assert.equal(endpoint.baseUrl, CREEM_LIVE_API);
  assert.equal(endpoint.live, true);
});

test('a production setting rejects a sandbox key', () => {
  assert.throws(
    () => resolveCreemEndpoint('production', 'creem_test_example'),
    /live Creem environment/
  );
});

test('a sandbox key stays on the test API', () => {
  const endpoint = resolveCreemEndpoint('sandbox', 'creem_test_example');
  assert.equal(endpoint.baseUrl, CREEM_TEST_API);
  assert.equal(endpoint.live, false);
});

test('Creem purchases are not also written to the local ledger', () => {
  assert.equal(shouldGrantLocalPurchaseCredits('creem'), false);
  assert.equal(shouldGrantLocalPurchaseCredits('stripe'), true);
  assert.equal(shouldGrantLocalPurchaseCredits('paypal'), true);
});

test('migration credits the local remainder that Creem does not already hold', () => {
  assert.equal(migrationCreditAmount(40, 0), 40);
  assert.equal(migrationCreditAmount(50, 50), 0);
  assert.equal(migrationCreditAmount(40, 50), 0);
  assert.equal(migrationCreditAmount(45, 5), 40);
  assert.equal(migrationCreditAmount(-5, 10), 0);
});

test('user text is screened, and an empty prompt still has scene text', () => {
  assert.equal(
    promptToScreen({
      prompt: '  a poster that says OPEN  ',
      scene: 'text-to-image',
    }),
    'a poster that says OPEN'
  );

  assert.equal(
    promptToScreen({
      prompt: '',
      scene: 'text-to-music',
      options: { lyrics: 'city lights', style: 'jazz', title: 'Night' },
    }),
    'city lights\njazz\nNight'
  );

  assert.equal(
    promptToScreen({
      prompt: '   ',
      scene: 'image-to-video',
      options: { image_input: ['https://example.com/a.png'] },
    }),
    'image-to-video generation'
  );
});

test('a generation debit stores the moderation id and one idempotency key', () => {
  assert.deepEqual(
    generationDebitBody({
      generationId: 'gen-1',
      costCredits: 8,
      moderationId: 'mod_123',
    }),
    {
      amount: '8',
      reference: 'gen:gen-1',
      idempotency_key: 'debit_gen-1',
      moderation_id: 'mod_123',
    }
  );
});

test('flag, deny, and screen errors do not debit', async () => {
  let debits = 0;
  const debit = async () => {
    debits += 1;
    return { id: 'cct_should_not_exist' };
  };

  await assert.rejects(
    () =>
      screenAndDebitGeneration({
        promptText: 'a prompt',
        externalId: 'user_1:gen_1',
        generationId: 'gen_1',
        costCredits: 1,
        screen: async () => ({ id: 'mod_flag', decision: 'flag' }),
        debit,
      }),
    (error: unknown) =>
      error instanceof GenerationChargeError &&
      error.code === 'moderation_blocked'
  );

  await assert.rejects(
    () =>
      screenAndDebitGeneration({
        promptText: 'a prompt',
        externalId: 'user_1:gen_1',
        generationId: 'gen_1',
        costCredits: 1,
        screen: async () => ({ id: 'mod_deny', decision: 'deny' }),
        debit,
      }),
    (error: unknown) =>
      error instanceof GenerationChargeError &&
      error.code === 'moderation_blocked'
  );

  await assert.rejects(
    () =>
      screenAndDebitGeneration({
        promptText: 'a prompt',
        externalId: 'user_1:gen_1',
        generationId: 'gen_1',
        costCredits: 1,
        screen: async () => {
          throw new Error('timeout');
        },
        debit,
      }),
    (error: unknown) =>
      error instanceof GenerationChargeError &&
      error.code === 'moderation_unavailable'
  );

  assert.equal(debits, 0);
});

test('only an allow decision debits, and the moderation id is the one returned', async () => {
  let body: unknown;
  const charged = await screenAndDebitGeneration({
    promptText: 'a watercolor fox',
    externalId: 'user_1:gen_9',
    generationId: 'gen_9',
    costCredits: 6,
    screen: async () => ({ id: 'mod_allow', decision: 'allow' }),
    debit: async (debitBody) => {
      body = debitBody;
      return { id: 'cct_1' };
    },
  });

  assert.equal(charged.moderationId, 'mod_allow');
  assert.equal(charged.debitId, 'cct_1');
  assert.equal((body as { moderation_id: string }).moderation_id, 'mod_allow');
  assert.equal(
    (body as { idempotency_key: string }).idempotency_key,
    'debit_gen_9'
  );
});

test('insufficient balance is not treated as a successful debit', async () => {
  await assert.rejects(
    () =>
      screenAndDebitGeneration({
        promptText: 'a prompt',
        externalId: 'user_1:gen_1',
        generationId: 'gen_1',
        costCredits: 10,
        screen: async () => ({ id: 'mod_allow', decision: 'allow' }),
        debit: async () => {
          throw Object.assign(new Error('no credits'), {
            code: 'insufficient_balance',
          });
        },
      }),
    (error: unknown) =>
      error instanceof GenerationChargeError &&
      error.code === 'insufficient_credits'
  );
});

test('failed and canceled generations are the ones that get a debit reversal', () => {
  assert.equal(shouldReverseDebit('failed'), true);
  assert.equal(shouldReverseDebit('canceled'), true);
  assert.equal(shouldReverseDebit('success'), false);
  assert.equal(shouldReverseDebit('processing'), false);
});

test('generation wallet lookup accepts the documented list shapes', () => {
  assert.equal(
    findGenerationAccountId({
      items: [
        { id: 'cca_other', name: 'loyalty' },
        { id: 'cca_gen', name: 'generation' },
      ],
    }),
    'cca_gen'
  );
  assert.equal(
    findGenerationAccountId({ data: [{ id: 'cca_gen', name: 'generation' }] }),
    'cca_gen'
  );
  assert.equal(findGenerationAccountId({ items: [] }), null);
});
