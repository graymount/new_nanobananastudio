import { PERMISSIONS } from '@/core/rbac';
import { respData, respErr } from '@/shared/lib/resp';
import { getRemainingCredits } from '@/shared/models/credit';
import { getUserInfo } from '@/shared/models/user';
import { hasPermission } from '@/shared/services/rbac';

export async function POST(req: Request) {
  try {
    // get sign user info
    const user = await getUserInfo();
    if (!user) {
      return respErr('no auth, please sign in');
    }

    // check if user is admin
    const isAdmin = await hasPermission(user.id, PERMISSIONS.ADMIN_ACCESS);

    // Creem wallet balance. A read failure still returns the profile so the
    // session is not dropped; the generator then asks the server before spending.
    let remainingCredits: number | null = null;
    try {
      remainingCredits = await getRemainingCredits(user.id);
    } catch (error) {
      console.error(
        '[creem] balance read failed',
        error instanceof Error ? error.message : 'error'
      );
    }

    return respData({ ...user, isAdmin, credits: { remainingCredits } });
  } catch (e) {
    console.log('get user info failed:', e);
    return respErr('get user info failed');
  }
}
