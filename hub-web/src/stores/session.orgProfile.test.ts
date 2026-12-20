import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { authApi, orgApi } from '@/api';
import { useSessionStore } from './session';

vi.mock('@/api', () => ({
  authApi: { login: vi.fn(), me: vi.fn(), logout: vi.fn() },
  orgApi: {
    profile: vi.fn(), manager: vi.fn(), subordinates: vi.fn(), colleagues: vi.fn(), preferences: vi.fn(),
  },
}));
vi.mock('@/stores/im', () => ({ useImStore: () => ({ $reset: vi.fn() }) }));

const userA = { userId: '1', loginName: 'fixture-a', displayName: 'A' };
const userA2 = { userId: '1', loginName: 'fixture-a', displayName: 'A2' };
const userB = { userId: '2', loginName: 'fixture-b', displayName: 'B' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const profileFixture = (realName: string, avatarAttachmentRefId = 'avatar-1') => ({ userId: '1', realName, avatarAttachmentRefId } as any);
const managerFixture = (userId: string, realName: string) => ({ userId, realName, primaryDeptName: '研发部', positionName: '经理' } as any);

function queueOrgCalls() {
  const calls = {
    profile: [] as Array<ReturnType<typeof deferred<any>>>,
    manager: [] as Array<ReturnType<typeof deferred<any>>>,
    subordinates: [] as Array<ReturnType<typeof deferred<any>>>,
    colleagues: [] as Array<ReturnType<typeof deferred<any>>>,
    preferences: [] as Array<ReturnType<typeof deferred<any>>>,
  };
  const names = Object.keys(calls) as Array<keyof typeof calls>;
  for (const name of names) {
    vi.mocked((orgApi as any)[name]).mockImplementation(() => {
      const pending = deferred<any>();
      calls[name].push(pending);
      return pending.promise;
    });
  }
  return calls;
}
const apiCalls = () => ({
  profile: vi.mocked(orgApi.profile).mock.calls.length,
  manager: vi.mocked(orgApi.manager).mock.calls.length,
  subordinates: vi.mocked(orgApi.subordinates).mock.calls.length,
  colleagues: vi.mocked(orgApi.colleagues).mock.calls.length,
  preferences: vi.mocked(orgApi.preferences).mock.calls.length,
});
async function tick() { await Promise.resolve(); await Promise.resolve(); }

beforeEach(() => {
  setActivePinia(createPinia());
  vi.resetAllMocks();
  vi.stubGlobal('window', { workforceDesktop: {
    bindCacheAccount: vi.fn(async () => null),
    logoutCache: vi.fn(async () => undefined),
  } });
  vi.mocked(authApi.logout).mockResolvedValue(undefined as any);
});
afterEach(() => vi.unstubAllGlobals());

it('同一次首屏初始化共享在途请求并在成功后不再重复；显式刷新仍重新拉取', async () => {
  const session = useSessionStore();
  session.user = { ...userA } as any;
  const pending = queueOrgCalls();
  const first = session.ensureOrgProfile();
  const second = session.ensureOrgProfile();
  expect(apiCalls()).toEqual({ profile: 1, manager: 1, subordinates: 1, colleagues: 1, preferences: 1 });
  pending.profile[0].resolve(profileFixture('甲', 'avatar-a'));
  await tick();
  expect(session.profile?.realName).toBe('甲');
  expect(apiCalls()).toEqual({ profile: 1, manager: 1, subordinates: 1, colleagues: 1, preferences: 1 });
  pending.manager[0].resolve(managerFixture('10', '经理'));
  pending.subordinates[0].resolve([managerFixture('11', '下属')]);
  pending.colleagues[0].resolve([managerFixture('12', '同事')]);
  pending.preferences[0].resolve({ displayName: '甲昵称' });
  await Promise.all([first, second]);
  expect(session.profile?.realName).toBe('甲');
  expect(session.manager?.realName).toBe('经理');
  expect(session.subordinates[0]?.realName).toBe('下属');
  expect(session.colleagues[0]?.realName).toBe('同事');
  expect(session.personalization?.displayName).toBe('甲昵称');
  expect(apiCalls()).toEqual({ profile: 1, manager: 1, subordinates: 1, colleagues: 1, preferences: 1 });
  await session.ensureOrgProfile();
  expect(apiCalls()).toEqual({ profile: 1, manager: 1, subordinates: 1, colleagues: 1, preferences: 1 });

  const refresh = session.loadOrgProfile();
  expect(apiCalls()).toEqual({ profile: 2, manager: 2, subordinates: 2, colleagues: 2, preferences: 2 });
  pending.profile[1].resolve(profileFixture('甲新', 'avatar-new'));
  pending.manager[1].resolve(managerFixture('20', '新经理'));
  pending.subordinates[1].resolve([]);
  pending.colleagues[1].resolve([]);
  pending.preferences[1].resolve({ displayName: '新昵称' });
  await refresh;
  expect(session.profile?.realName).toBe('甲新');
  expect(session.manager?.realName).toBe('新经理');
  expect(session.personalization?.displayName).toBe('新昵称');
});

it('任一接口失败后下一次首屏初始化会重试，成功后不再重复', async () => {
  const session = useSessionStore();
  session.user = { ...userA } as any;
  const pending = queueOrgCalls();
  const first = session.ensureOrgProfile();
  pending.profile[0].resolve(profileFixture('甲'));
  pending.manager[0].resolve(managerFixture('10', '经理'));
  pending.subordinates[0].resolve([]);
  pending.colleagues[0].reject(new Error('network'));
  pending.preferences[0].resolve({ displayName: '昵称' });
  await first;
  expect(session.profile?.realName).toBe('甲');
  expect(apiCalls()).toEqual({ profile: 1, manager: 1, subordinates: 1, colleagues: 1, preferences: 1 });

  const retry = session.ensureOrgProfile();
  expect(apiCalls()).toEqual({ profile: 2, manager: 2, subordinates: 2, colleagues: 2, preferences: 2 });
  pending.profile[1].resolve(profileFixture('甲恢复'));
  pending.manager[1].resolve(managerFixture('10', '经理'));
  pending.subordinates[1].resolve([]);
  pending.colleagues[1].resolve([managerFixture('12', '同事')]);
  pending.preferences[1].resolve({ displayName: '恢复昵称' });
  await retry;
  expect(session.colleagues[0]?.realName).toBe('同事');
  expect(session.personalization?.displayName).toBe('恢复昵称');
  await session.ensureOrgProfile();
  expect(apiCalls()).toEqual({ profile: 2, manager: 2, subordinates: 2, colleagues: 2, preferences: 2 });
});

it('换头像期间旧资料晚到不覆盖新头像，资料仍独立先返回', async () => {
  const session = useSessionStore();
  session.user = { ...userA } as any;
  const pending = queueOrgCalls();
  const loading = session.ensureOrgProfile();
  const newProfile = profileFixture('新头像', 'avatar-new');
  session.profile = newProfile;
  pending.profile[0].resolve(profileFixture('旧头像', 'avatar-old'));
  pending.manager[0].resolve(managerFixture('10', '经理'));
  pending.subordinates[0].resolve([]);
  pending.colleagues[0].resolve([]);
  pending.preferences[0].resolve(null);
  await loading;
  expect(session.profile).toEqual(newProfile);
  expect(session.manager?.realName).toBe('经理');
});

it('退出重登同一账号和切换账号都会重新初始化；旧请求的响应与 finally 不影响新请求', async () => {
  const session = useSessionStore();
  vi.mocked(authApi.login).mockResolvedValue({ userId: '1', loginName: 'fixture-a', displayName: 'A' } as any);
  vi.mocked(authApi.me).mockResolvedValueOnce(userA as any).mockResolvedValueOnce(userA2 as any).mockResolvedValueOnce(userB as any);
  await session.login('fixture-a', 'Fixture@2026');
  const pending = queueOrgCalls();
  const oldLoad = session.ensureOrgProfile();
  expect(apiCalls()).toEqual({ profile: 1, manager: 1, subordinates: 1, colleagues: 1, preferences: 1 });

  await session.logout();
  await session.login('fixture-a', 'Fixture@2026');
  const newLoad = session.ensureOrgProfile();
  expect(apiCalls()).toEqual({ profile: 2, manager: 2, subordinates: 2, colleagues: 2, preferences: 2 });

  pending.profile[0].resolve(profileFixture('旧账号资料', 'avatar-old'));
  pending.manager[0].resolve(managerFixture('10', '旧经理'));
  pending.subordinates[0].resolve([]);
  pending.colleagues[0].resolve([]);
  pending.preferences[0].resolve({ displayName: '旧昵称' });
  await oldLoad;
  expect(session.profile).toBeNull();
  expect(session.manager).toBeNull();
  const shared = session.ensureOrgProfile();
  expect(apiCalls()).toEqual({ profile: 2, manager: 2, subordinates: 2, colleagues: 2, preferences: 2 });

  pending.profile[1].resolve(profileFixture('新资料', 'avatar-new'));
  pending.manager[1].resolve(managerFixture('20', '新经理'));
  pending.subordinates[1].resolve([]);
  pending.colleagues[1].resolve([]);
  pending.preferences[1].resolve({ displayName: '新昵称' });
  await Promise.all([newLoad, shared]);
  expect(session.profile?.realName).toBe('新资料');
  expect(session.manager?.realName).toBe('新经理');
  expect(session.personalization?.displayName).toBe('新昵称');

  await session.logout();
  await session.login('fixture-b', 'Fixture@2026');
  expect(session.profile).toBeNull();
  const otherLoad = session.ensureOrgProfile();
  expect(apiCalls()).toEqual({ profile: 3, manager: 3, subordinates: 3, colleagues: 3, preferences: 3 });
  pending.profile[2].resolve({ userId: '2', realName: '乙', avatarAttachmentRefId: 'avatar-b' } as any);
  pending.manager[2].resolve(null);
  pending.subordinates[2].resolve([]);
  pending.colleagues[2].resolve([]);
  pending.preferences[2].resolve(null);
  await otherLoad;
  expect(session.profile?.realName).toBe('乙');
});
