import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { orgApi } from '@/api';
import { useSessionStore } from './session';

vi.mock('@/api', () => ({
  authApi: { login: vi.fn(), me: vi.fn(), logout: vi.fn() },
  orgApi: {
    profile: vi.fn(), manager: vi.fn(), subordinates: vi.fn(), colleagues: vi.fn(), preferences: vi.fn(),
    updatePreferences: vi.fn(),
  },
}));
vi.mock('@/stores/im', () => ({ useImStore: () => ({ $reset: vi.fn() }) }));

const user = { userId: '1', loginName: 'fixture', displayName: '旧名' };
const userFixture = { userId: '1', realName: '资料甲', avatarAttachmentRefId: 'avatar-1' };
const managerFixture = { userId: '10', realName: '经理甲', primaryDeptName: '研发部', positionName: '经理' };
const subordinateFixture = { userId: '11', realName: '下属甲', primaryDeptName: '研发部', positionName: '工程师' };
const colleagueFixture = { userId: '12', realName: '同事甲', primaryDeptName: '研发部', positionName: '工程师' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function queueOrgCalls() {
  const calls = {
    profile: [] as Array<ReturnType<typeof deferred<any>>>,
    manager: [] as Array<ReturnType<typeof deferred<any>>>,
    subordinates: [] as Array<ReturnType<typeof deferred<any>>>,
    colleagues: [] as Array<ReturnType<typeof deferred<any>>>,
    preferences: [] as Array<ReturnType<typeof deferred<any>>>,
  };
  for (const name of Object.keys(calls) as Array<keyof typeof calls>) {
    vi.mocked((orgApi as any)[name]).mockImplementation(() => {
      const pending = deferred<any>();
      calls[name].push(pending);
      return pending.promise;
    });
  }
  return calls;
}
const calls = () => ({
  profile: vi.mocked(orgApi.profile).mock.calls.length,
  manager: vi.mocked(orgApi.manager).mock.calls.length,
  subordinates: vi.mocked(orgApi.subordinates).mock.calls.length,
  colleagues: vi.mocked(orgApi.colleagues).mock.calls.length,
  preferences: vi.mocked(orgApi.preferences).mock.calls.length,
});
async function tick() { await Promise.resolve(); await Promise.resolve(); }
function resolveRest(pending: ReturnType<typeof queueOrgCalls>, index: number) {
  pending.manager[index]?.resolve(managerFixture);
  pending.subordinates[index]?.resolve([subordinateFixture]);
  pending.colleagues[index]?.resolve([colleagueFixture]);
  pending.preferences[index]?.resolve({ displayName: '资料甲昵称' });
}
function resolveProfileFixture(avatarAttachmentRefId: string) {
  return { ...userFixture, avatarAttachmentRefId };
}

beforeEach(() => {
  setActivePinia(createPinia());
  vi.resetAllMocks();
  vi.stubGlobal('window', { workforceDesktop: {
    bindCacheAccount: vi.fn(async () => null),
    logoutCache: vi.fn(async () => undefined),
  } });
});
afterEach(() => vi.unstubAllGlobals());

it('同账号初始化未完成时显式刷新：旧 profile 先返回、新 profile 后返回，最终采用新头像', async () => {
  const session = useSessionStore();
  session.user = { ...user } as any;
  const pending = queueOrgCalls();
  const initializing = session.ensureOrgProfile();
  const refreshing = session.loadOrgProfile();
  expect(calls()).toEqual({ profile: 2, manager: 2, subordinates: 2, colleagues: 2, preferences: 2 });

  pending.profile[0].resolve(resolveProfileFixture('avatar-old'));
  await tick();
  pending.profile[1].resolve(resolveProfileFixture('avatar-new'));
  resolveRest(pending, 0);
  resolveRest(pending, 1);
  await Promise.all([initializing, refreshing]);
  expect(calls()).toEqual({ profile: 2, manager: 2, subordinates: 2, colleagues: 2, preferences: 2 });
  expect(session.profile?.avatarAttachmentRefId).toBe('avatar-new');
  expect(session.manager?.realName).toBe('经理甲');
});

it('同账号初始化未完成时显式刷新：新 profile 先返回、旧 profile 后返回，最终仍采用新头像', async () => {
  const session = useSessionStore();
  session.user = { ...user } as any;
  const pending = queueOrgCalls();
  const initializing = session.ensureOrgProfile();
  const refreshing = session.loadOrgProfile();
  pending.profile[1].resolve(resolveProfileFixture('avatar-new'));
  await tick();
  pending.profile[0].resolve(resolveProfileFixture('avatar-old'));
  resolveRest(pending, 0);
  resolveRest(pending, 1);
  await Promise.all([initializing, refreshing]);
  expect(session.profile?.avatarAttachmentRefId).toBe('avatar-new');
  expect(session.manager?.realName).toBe('经理甲');
});

it('初始化 preferences 已返回但通讯录仍在等待时保存的新显示名称不被旧响应覆盖', async () => {
  const session = useSessionStore();
  session.user = { ...user } as any;
  const pending = queueOrgCalls();
  const loading = session.ensureOrgProfile();
  pending.preferences[0].resolve({ displayName: '旧昵称' });
  await tick();
  vi.mocked(orgApi.updatePreferences).mockResolvedValue({ displayName: '新保存昵称' } as any);
  session.personalization = await orgApi.updatePreferences({ displayName: '新保存昵称' });
  pending.profile[0].resolve(resolveProfileFixture('avatar-1'));
  pending.manager[0].resolve(managerFixture);
  pending.subordinates[0].resolve([subordinateFixture]);
  pending.colleagues[0].resolve([colleagueFixture]);
  await loading;
  expect(session.personalization?.displayName).toBe('新保存昵称');
  expect(session.profile?.realName).toBe('资料甲');
});

it('初始化期间用户更新头像后，较晚返回的旧 profile 不覆盖新头像', async () => {
  const session = useSessionStore();
  session.user = { ...user } as any;
  const pending = queueOrgCalls();
  const loading = session.ensureOrgProfile();
  const saved = { ...userFixture, avatarAttachmentRefId: 'avatar-saved' };
  session.profile = saved as any;
  pending.profile[0].resolve(resolveProfileFixture('avatar-old'));
  resolveRest(pending, 0);
  await loading;
  expect(session.profile?.avatarAttachmentRefId).toBe('avatar-saved');
});
