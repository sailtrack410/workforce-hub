import { afterEach, expect, it, vi } from 'vitest';
import { controlTransfer, refreshTransfers, startDriveUpload, transferRecords } from './transfers';
import { uploadEmployeeFile } from '@/composables/useUpload';

const session = vi.hoisted(() => ({ user: { userId: 'same-user' } }));
vi.mock('@/stores/session', () => ({ useSessionStore: () => session }));
vi.mock('@/composables/useUpload', () => ({ uploadEmployeeFile: vi.fn() }));

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function row(id: string, status: string, direction: 'upload' | 'download' = 'download', extra: Record<string, unknown> = {}) {
  return { id, direction, status, fileName: `${id}.txt`, mimeType: 'text/plain', ownerType: 'PERSONAL_FILE', fileSize: 12, createdAt: 1, ...extra };
}
function controlledDesktop(initialContext: string, stores: Record<string, any[]>) {
  let context = initialContext;
  let hold = false;
  const entered = deferred<void>();
  const delayed = deferred<string>();
  const desktop = {
    cacheContext: vi.fn(async () => {
      if (hold) { hold = false; entered.resolve(); return delayed.promise; }
      return context;
    }),
    uploads: vi.fn(async () => []),
    downloads: vi.fn(async (ctx: string) => stores[ctx] ?? []),
    controlDownload: vi.fn(async () => undefined),
    discardUpload: vi.fn(async () => undefined),
    discardDownload: vi.fn(async () => undefined),
  };
  vi.stubGlobal('window', { workforceDesktop: desktop });
  return {
    desktop,
    arm() { hold = true; return { entered: entered.promise, release: (value: string) => delayed.resolve(value) }; },
    setContext(value: string) { context = value; },
  };
}
const snapshot = () => transferRecords.value.map(item => [item.id, item.status, item.fileName ?? null]);

afterEach(() => {
  session.user = { userId: 'same-user' };
  vi.mocked(uploadEmployeeFile).mockReset();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('ReviewN1 同账号重登未刷新且延迟查询返回旧 A：startDriveUpload 旧意图失效', async () => {
  const scopeA = 'wh-dl12r1-n1-a';
  const scopeB = 'wh-dl12r1-n1-b';
  const stores: Record<string, any[]> = {
    [scopeA]: [row('a-pending', 'pending')],
    [scopeB]: [row('b-pending', 'pending')],
  };
  const env = controlledDesktop(scopeA, stores);
  await refreshTransfers();
  expect(snapshot()).toEqual([['a-pending', 'pending', 'a-pending.txt']]);
  vi.mocked(uploadEmployeeFile).mockResolvedValue({ attachmentRefId: '123' });
  const previousUserId = session.user.userId;

  const gate = env.arm();
  const pending = startDriveUpload({ name: 'held.txt', type: 'text/plain', size: 12 } as File, null);
  await gate.entered;
  session.user = { ...session.user };
  expect(session.user.userId).toBe(previousUserId);
  env.setContext(scopeB);
  gate.release(scopeA);
  await expect(pending).rejects.toThrow('登录状态已变化，请稍后重试');
  expect(vi.mocked(uploadEmployeeFile)).not.toHaveBeenCalled();
  expect(snapshot()).toEqual([['a-pending', 'pending', 'a-pending.txt']]);
  expect(stores[scopeB].map(item => [item.id, item.status])).toEqual([['b-pending', 'pending']]);

  vi.mocked(uploadEmployeeFile).mockResolvedValueOnce({ attachmentRefId: '124' });
  await startDriveUpload({ name: 'b-upload.txt', type: 'text/plain', size: 12 } as File, null);
  expect(vi.mocked(uploadEmployeeFile)).toHaveBeenCalledTimes(1);
  expect(transferRecords.value.find(item => item.fileName === 'b-upload.txt')).toMatchObject({ status: 'done', received: 12 });
});

it('ReviewN2 同账号重登未刷新且延迟查询直接返回 B：startDriveUpload 旧意图失效', async () => {
  const scopeA = 'wh-dl12r1-n2-a';
  const scopeB = 'wh-dl12r1-n2-b';
  const stores: Record<string, any[]> = {
    [scopeA]: [row('a-pending', 'pending')],
    [scopeB]: [row('b-pending', 'pending')],
  };
  const env = controlledDesktop(scopeA, stores);
  await refreshTransfers();
  vi.mocked(uploadEmployeeFile).mockResolvedValue({ attachmentRefId: '123' });

  const gate = env.arm();
  const pending = startDriveUpload({ name: 'held.txt', type: 'text/plain', size: 12 } as File, null);
  await gate.entered;
  session.user = { ...session.user };
  env.setContext(scopeB);
  gate.release(scopeB);
  await expect(pending).rejects.toThrow('登录状态已变化，请稍后重试');
  expect(vi.mocked(uploadEmployeeFile)).not.toHaveBeenCalled();
  expect(transferRecords.value.some(item => item.fileName === 'held.txt')).toBe(false);
  expect(stores[scopeB].map(item => [item.id, item.status])).toEqual([['b-pending', 'pending']]);

  await refreshTransfers();
  expect(snapshot()).toEqual([['b-pending', 'pending', 'b-pending.txt']]);
  vi.mocked(uploadEmployeeFile).mockResolvedValueOnce({ attachmentRefId: '124' });
  await startDriveUpload({ name: 'b-upload.txt', type: 'text/plain', size: 12 } as File, null);
  expect(vi.mocked(uploadEmployeeFile)).toHaveBeenCalledTimes(1);
  expect(transferRecords.value.find(item => item.fileName === 'b-upload.txt')).toMatchObject({ status: 'done', received: 12 });
});

it('ReviewN3 不同用户切号未刷新且延迟查询返回 B：controlTransfer(rowA) 不派发控制', async () => {
  const scopeA = 'wh-dl12r1-n3-a';
  const scopeB = 'wh-dl12r1-n3-b';
  const stores: Record<string, any[]> = {
    [scopeA]: [row('a-pending', 'pending')],
    [scopeB]: [row('b-pending', 'pending')],
  };
  session.user = { userId: 'user-a' };
  const env = controlledDesktop(scopeA, stores);
  await refreshTransfers();
  const rowA = transferRecords.value[0]!;

  const gate = env.arm();
  const pending = controlTransfer(rowA, 'pause');
  await gate.entered;
  session.user = { userId: 'user-b' };
  env.setContext(scopeB);
  gate.release(scopeB);
  await expect(pending).rejects.toThrow('下载记录不可用');
  expect(env.desktop.controlDownload).not.toHaveBeenCalled();
  expect(transferRecords.value.some(item => item.id === 'a-pending')).toBe(false);
  expect(stores[scopeB].map(item => [item.id, item.status])).toEqual([['b-pending', 'pending']]);

  await refreshTransfers();
  expect(snapshot()).toEqual([['b-pending', 'pending', 'b-pending.txt']]);
  await controlTransfer(transferRecords.value[0]!, 'pause');
  expect(env.desktop.controlDownload).toHaveBeenCalledWith(scopeB, 'b-pending', 'pause');
});

it('ReviewN4 稳定会话下并发正常手动上传不被会话校验误拒', async () => {
  const scope = 'wh-dl12r1-n4';
  const stores: Record<string, any[]> = { [scope]: [row('a-pending', 'pending')] };
  const env = controlledDesktop(scope, stores);
  await refreshTransfers();
  vi.mocked(uploadEmployeeFile).mockResolvedValue({ attachmentRefId: '123' });

  const gate = env.arm();
  const first = startDriveUpload({ name: 'first.txt', type: 'text/plain', size: 12 } as File, null);
  await gate.entered;
  await startDriveUpload({ name: 'second.txt', type: 'text/plain', size: 12 } as File, null);
  gate.release(scope);
  await first;
  expect(vi.mocked(uploadEmployeeFile)).toHaveBeenCalledTimes(2);
  expect(transferRecords.value.filter(item => item.direction === 'upload').map(item => [item.fileName, item.status])).toEqual([
    ['first.txt', 'done'],
    ['second.txt', 'done'],
  ]);
});

it('ReviewN5 稳定会话正常首次进入未绑定账号时首次上传可用', async () => {
  vi.resetModules();
  const fresh = await import('./transfers');
  const scope = 'wh-dl12r1-n5';
  controlledDesktop(scope, { [scope]: [] });
  vi.mocked(uploadEmployeeFile).mockImplementationOnce(async request => { request.onProgress?.(12); return { attachmentRefId: '123' }; });
  await fresh.startDriveUpload({ name: 'first.txt', type: 'text/plain', size: 12 } as File, null);
  expect(vi.mocked(uploadEmployeeFile)).toHaveBeenCalledTimes(1);
  expect(fresh.transferRecords.value.find(item => item.fileName === 'first.txt')).toMatchObject({ status: 'done', received: 12 });
});

it('PR24-R03 同账号重登时忽略此前尚未读取完成的暂存上传', async () => {
  const old = 'session-old-qa', next = 'session-new-qa';
  const startup = deferred<void>(), held = deferred<any>();
  const env = controlledDesktop(old, { [old]: [], [next]: [] });
  const saved = row('existing-upload', 'paused', 'upload');
  Object.assign(env.desktop, {
    uploads: vi.fn(async () => [{ ...saved }]),
    readUpload: vi.fn(async () => { startup.resolve(); return held.promise; }),
  });
  vi.mocked(uploadEmployeeFile).mockResolvedValue({ attachmentRefId: '6767' });
  await refreshTransfers();
  const record = transferRecords.value.find(r => r.id === saved.id)!;
  expect(record.status).toBe('paused');
  const pending = controlTransfer(record, 'resume').catch(() => undefined);
  await startup.promise;
  session.user = { ...session.user };
  env.setContext(next);
  await refreshTransfers();
  held.resolve({ ...saved, bytes: [65] });
  await pending;
  expect({ initiated: vi.mocked(uploadEmployeeFile).mock.calls.length, visible: transferRecords.value.find(r => r.id === saved.id)?.status }).toEqual({ initiated: 0, visible: 'paused' });
});


it('PR24-R03b 切换账号后迟到读取不启动上传且新账号记录保持原状', async () => {
  const scopeA = 'session-r03b-a', scopeB = 'session-r03b-b';
  const held = deferred<any>();
  const env = controlledDesktop(scopeA, { [scopeA]: [], [scopeB]: [] });
  const saved = row('switch-upload', 'paused', 'upload');
  Object.assign(env.desktop, {
    uploads: vi.fn(async (ctx: string) => ctx === scopeA ? [{ ...saved }] : [{ ...saved, fileName: 'new-account.txt' }]),
    readUpload: vi.fn(async () => held.promise),
  });
  vi.mocked(uploadEmployeeFile).mockResolvedValue({ attachmentRefId: '6868' });
  await refreshTransfers();
  const pending = controlTransfer(transferRecords.value.find(r => r.id === saved.id)!, 'resume').catch(() => undefined);
  await vi.waitFor(() => expect((env.desktop as { readUpload?: { mock?: unknown } }).readUpload).toBeDefined());
  env.setContext(scopeB);
  await refreshTransfers();
  held.resolve({ ...saved, bytes: [66] });
  await pending;
  expect({ initiated: vi.mocked(uploadEmployeeFile).mock.calls.length, status: transferRecords.value.find(r => r.id === saved.id)?.status }).toEqual({ initiated: 0, status: 'paused' });
});

it('PR24-R03c 读取异常时保持暂停且不启动上传，恢复后同一登录只发起一次', async () => {
  const scope = 'session-r03c';
  const env = controlledDesktop(scope, { [scope]: [] });
  const saved = row('error-upload', 'paused', 'upload');
  Object.assign(env.desktop, {
    uploads: vi.fn(async () => [{ ...saved }]),
    readUpload: vi.fn(async () => { throw new Error('temporary read failure'); }),
  });
  vi.mocked(uploadEmployeeFile).mockResolvedValue({ attachmentRefId: '6969' });
  await refreshTransfers();
  await expect(controlTransfer(transferRecords.value.find(r => r.id === saved.id)!, 'resume')).resolves.toBeUndefined();
  expect({ initiated: vi.mocked(uploadEmployeeFile).mock.calls.length, status: transferRecords.value.find(r => r.id === saved.id)?.status }).toEqual({ initiated: 0, status: 'paused' });
  Object.assign(env.desktop, {
    uploads: vi.fn(async () => [{ ...saved }]),
    readUpload: vi.fn(async () => ({ ...saved, bytes: [67] })),
  });
  await controlTransfer(transferRecords.value.find(r => r.id === saved.id)!, 'resume');
  expect(vi.mocked(uploadEmployeeFile)).toHaveBeenCalledTimes(1);
});
