import { envConfigs } from '@/config';
import { AIMediaType, AITaskStatus } from '@/extensions/ai';
import { getUuid } from '@/shared/lib/hash';
import { respData, respErr } from '@/shared/lib/resp';
import { createAITask, NewAITask } from '@/shared/models/ai_task';
import { getRemainingCredits } from '@/shared/models/credit';
import { getUserInfo } from '@/shared/models/user';
import { getAIService } from '@/shared/services/ai';
import {
  GenerationChargeError,
  moderationExternalId,
  promptToScreen,
  screenAndDebitGeneration,
  shouldReverseDebit,
} from '@/shared/services/creem-genai';
import {
  debitGenerationWallet,
  reverseCreemDebit,
} from '@/shared/services/creem-wallet';
import { moderatePrompt, ModerationError } from '@/shared/services/moderation';

// Increase timeout for AI generation (supports multi-image merge operations)
// Vercel Pro allows up to 300 seconds, Hobby plan allows 60 seconds
export const maxDuration = 120;

const REFUNDED_MESSAGE = 'Generation failed, and your credits were refunded.';
const REVIEW_MESSAGE =
  'Generation failed. Your credits will be refunded after a short review.';

async function reverseDebit(debitId: string): Promise<boolean> {
  try {
    await reverseCreemDebit(debitId);
    return true;
  } catch (error) {
    console.error(
      '[creem] debit reversal failed; needs reconciliation',
      error instanceof Error ? error.message : 'error'
    );
    return false;
  }
}

export async function POST(request: Request) {
  let debitId: string | null = null;
  let debitSettled = false;

  try {
    let { provider, mediaType, model, prompt, options, scene } =
      await request.json();

    if (!provider || !mediaType || !model) {
      throw new Error('invalid params');
    }

    if (!prompt && !options) {
      throw new Error('prompt or options is required');
    }

    const aiService = await getAIService();

    // check generate type
    if (!aiService.getMediaTypes().includes(mediaType)) {
      throw new Error('invalid mediaType');
    }

    // check ai provider
    const aiProvider = aiService.getProvider(provider);
    if (!aiProvider) {
      throw new Error('invalid provider');
    }

    // get current user
    const user = await getUserInfo();
    if (!user) {
      throw new Error('no auth, please sign in');
    }

    // Cost credits per operation (consistent with old site: 1 credit = 1 generation)
    let costCredits = 1;

    if (mediaType === AIMediaType.IMAGE) {
      // generate image - 1 credit per generation (same as old site)
      if (scene === 'image-to-image') {
        costCredits = 1;
      } else if (scene === 'text-to-image') {
        costCredits = 1;
      } else {
        throw new Error('invalid scene');
      }
    } else if (mediaType === AIMediaType.VIDEO) {
      // generate video
      if (scene === 'text-to-video') {
        costCredits = 6;
      } else if (scene === 'image-to-video') {
        costCredits = 8;
      } else if (scene === 'video-to-video') {
        costCredits = 10;
      } else {
        throw new Error('invalid scene');
      }
    } else if (mediaType === AIMediaType.MUSIC) {
      // generate music
      costCredits = 10;
      scene = 'text-to-music';
    } else {
      throw new Error('invalid mediaType');
    }

    const remainingCredits = await getRemainingCredits(user.id);
    if (remainingCredits < costCredits) {
      throw new Error('insufficient credits');
    }

    const generationId = getUuid();
    const promptText = promptToScreen({ prompt, mediaType, scene, options });

    // Screen every generation before the debit or the model call.
    // Only an allow decision is debited, and the moderation id is stored on that debit.
    const charged = await screenAndDebitGeneration({
      promptText,
      externalId: moderationExternalId(user.id, generationId),
      generationId,
      costCredits,
      screen: async (text, externalId) => {
        try {
          return await moderatePrompt({ prompt: text, externalId });
        } catch (error) {
          if (error instanceof ModerationError) {
            console.error('[moderation]', error.cause, error.message);
          }
          throw error;
        }
      },
      debit: (body) => debitGenerationWallet(user.id, body),
    });
    debitId = charged.debitId;

    const callbackUrl = `${envConfigs.app_url}/api/ai/notify/${provider}`;

    const params: any = {
      mediaType,
      model,
      prompt,
      callbackUrl,
      options,
    };

    let result: Awaited<ReturnType<typeof aiProvider.generate>>;
    try {
      result = await aiProvider.generate({ params });
    } catch (error) {
      debitSettled = true;
      const refunded = await reverseDebit(debitId);
      console.error(
        'generate failed after debit',
        error instanceof Error ? error.message : 'error'
      );
      throw new Error(refunded ? REFUNDED_MESSAGE : REVIEW_MESSAGE);
    }

    if (!result?.taskId || shouldReverseDebit(result.taskStatus)) {
      debitSettled = true;
      const refunded = await reverseDebit(debitId);
      if (result?.taskId) {
        await createAITask({
          id: generationId,
          userId: user.id,
          mediaType,
          provider,
          model,
          prompt: typeof prompt === 'string' ? prompt : '',
          scene: scene || '',
          options: options ? JSON.stringify(options) : null,
          status: result.taskStatus || AITaskStatus.FAILED,
          costCredits,
          taskId: result.taskId,
          taskInfo: result.taskInfo ? JSON.stringify(result.taskInfo) : null,
          taskResult: result.taskResult
            ? JSON.stringify(result.taskResult)
            : null,
          creemModerationId: charged.moderationId,
          creemDebitId: debitId,
          creemDebitReversedAt: refunded ? new Date() : null,
        });
      }
      throw new Error(refunded ? REFUNDED_MESSAGE : REVIEW_MESSAGE);
    }

    const newAITask: NewAITask = {
      id: generationId,
      userId: user.id,
      mediaType,
      provider,
      model,
      prompt: typeof prompt === 'string' ? prompt : '',
      scene: scene || '',
      options: options ? JSON.stringify(options) : null,
      status: result.taskStatus,
      costCredits,
      taskId: result.taskId,
      taskInfo: result.taskInfo ? JSON.stringify(result.taskInfo) : null,
      taskResult: result.taskResult ? JSON.stringify(result.taskResult) : null,
      creemModerationId: charged.moderationId,
      creemDebitId: debitId,
    };

    // The model accepted the job. A later failure to save the row must not
    // reverse a generation that already started.
    debitSettled = true;
    try {
      const task = await createAITask(newAITask);
      return respData(task);
    } catch (error) {
      console.error(
        '[creem] generation started but saving the task failed',
        error instanceof Error ? error.message : 'error'
      );
      throw new Error(
        'Generation started, but saving it failed. Your credits were used for this request.'
      );
    }
  } catch (e: any) {
    if (debitId && !debitSettled) {
      await reverseDebit(debitId);
    }
    if (e instanceof GenerationChargeError) {
      if (e.code === 'insufficient_credits') {
        return respErr('insufficient credits');
      }
      if (e.code === 'moderation_blocked') {
        return respErr(
          'Your prompt was blocked by our content policy. Please revise it and try again.'
        );
      }
      if (e.code === 'moderation_unavailable') {
        return respErr(
          'Content moderation is temporarily unavailable. Please try again in a moment.'
        );
      }
      return respErr('Generation could not be started. Please try again.');
    }
    console.log('generate failed', e);
    return respErr(e.message);
  }
}
