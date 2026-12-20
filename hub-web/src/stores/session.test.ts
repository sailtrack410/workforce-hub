import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { authApi, orgApi } from '@/api';
import { useSessionStore } from './session';
vi.mock('@/api', () => ({
  authApi: { login: vi.fn(), me: vi.fn() },
  orgApi: { profile: vi.fn(), manager: async () => null, subordinates: async () => [], colleagues: async () => [], preferences: async () => null },
}));
vi.mock('@/stores/im', () => ({ useImStore: () => ({ $reset: vi.fn() }) }));
beforeEach(() => { setActivePinia(createPinia()); vi.resetAllMocks(); vi.stubGlobal('window', { workforceDesktop: { bindCacheAccount: vi.fn(async () => null) } }); });
afterEach(() => vi.unstubAllGlobals());
it('头像更新后，较早的资料请求和网络错误都不会覆盖新头像', async () => {
  const session = useSessionStore();
  session.user = { userId: '1', loginName: 'fixture', displayName: 'fixture' };
  vi.mocked(orgApi.profile).mockResolvedValueOnce({ avatarAttachmentRefId: 'old' });
  const loading = session.loadOrgProfile();
  session.profile = { avatarAttachmentRefId: 'new' };
  await loading;
  expect(session.profile.avatarAttachmentRefId).toBe('new');
  vi.mocked(orgApi.profile).mockRejectedValueOnce(new Error('offline'));
  await session.loadOrgProfile();
  expect(session.profile.avatarAttachmentRefId).toBe('new');
});
it('需要邮箱验证或首次绑定时不标记为已登录、不绑定缓存账号', async () => {
  const session = useSessionStore();
  for (const flag of ['requiresEmailCode', 'requiresEmailBinding']) {
    vi.mocked(authApi.login).mockResolvedValue({ userId: '1', loginName: 'fixture', displayName: 'fixture', [flag]: true });
    const pending = await session.login('fixture', 'Fixture@2026');
    expect(pending[flag as 'requiresEmailCode']).toBe(true); expect(session.isAuthenticated).toBe(false);
    expect(window.workforceDesktop!.bindCacheAccount).not.toHaveBeenCalled();
  }
});
it('邮箱验证通过才建立登录状态，并向后端原样提交验证码和绑定邮箱', async () => {
  const session = useSessionStore();
  vi.mocked(authApi.login).mockResolvedValue({ userId: '1', loginName: 'fixture', displayName: 'fixture' });
  vi.mocked(authApi.me).mockResolvedValue({ userId: '1', loginName: 'fixture', displayName: 'fixture', email: 'fixture@example.test' });
  await session.login('fixture', 'Fixture@2026', { emailCode: 'fixture-code', bindEmail: 'fixture@example.test' });
  expect(authApi.login).toHaveBeenCalledWith('fixture', 'Fixture@2026', { emailCode: 'fixture-code', bindEmail: 'fixture@example.test' });
  expect(session.isAuthenticated).toBe(true); expect(window.workforceDesktop!.bindCacheAccount).toHaveBeenCalledOnce();
  expect(session.user?.email).toBe('fixture@example.test');
});
