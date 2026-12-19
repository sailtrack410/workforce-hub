import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { effectScope, reactive, type EffectScope } from 'vue';
import { imApi } from '@/api';
import { ApiError } from '@/api/http';
import { useImStore } from '@/stores/im';
import type { CurrentUserResponse, ImMessageResponse } from '@/api/types';
import { useImSocket } from './useImSocket';

vi.mock('@/api', () => ({ imApi: { messages: vi.fn(), conversations: vi.fn() } }));
vi.mock('@/stores/session', () => ({ useSessionStore: () => session }));
vi.mock('@/services/sync', () => ({ durableRequest: vi.fn(), pendingOperations: vi.fn(async () => []) }));
vi.mock('@/services/desktopMessages', () => ({ listCachedMessages: vi.fn(async () => []), cacheMessages: vi.fn(async () => undefined) }));

class FakeSocket {
  static OPEN = 1;
  static last: FakeSocket;
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() { FakeSocket.last = this; }
  open() { this.readyState = FakeSocket.OPEN; this.onopen?.(); }
  close() { this.readyState = 3; this.onclose?.(); }
  send() {}
  receive(payload: ImMessageResponse) {
    this.onmessage?.({ data: JSON.stringify({ eventType: 'IM_MESSAGE_CREATED', conversationId: payload.conversationId, payload }) });
  }
}

let session: { user: CurrentUserResponse | null; readonly isAuthenticated: boolean };
let scope: EffectScope;
let socket: ReturnType<typeof useImSocket>;
const account = (userId = '1') => ({ userId, loginName: 'fixture', displayName: 'fixture' });
const message = (seqNo: number, conversationId = '9'): ImMessageResponse => ({
  messageId: String(seqNo), conversationId, seqNo, senderType: 'USER', messageType: 'TEXT', status: 'NORMAL',
});
const unavailable = () => new ApiError('暂时不可用', { status: 503 });

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.mocked(imApi.messages).mockReset();
  vi.mocked(imApi.conversations).mockReset();
  setActivePinia(createPinia());
  session = reactive({ user: account(), get isAuthenticated() { return this.user !== null; } });
  vi.stubGlobal('window', { location: { protocol: 'http:', host: 'localhost' }, setTimeout, clearTimeout, setInterval, clearInterval });
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.mocked(imApi.conversations).mockResolvedValue([]);
  const im = useImStore();
  im.activeConversationId = '9';
  im.messagesByConversation['9'] = [message(1)];
  im.syncedMessageSeq['9'] = 1;
  scope = effectScope();
  socket = scope.run(() => useImSocket({ onMessage: vi.fn() }))!;
});

afterEach(() => {
  socket.close();
  scope.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('既有连接可以自动补回暂时失败的会话，不刷新成功会话且不重复实时消息', async () => {
  const im = useImStore();
  im.messagesByConversation['10'] = [message(1, '10')];
  vi.mocked(imApi.messages)
    .mockRejectedValueOnce(unavailable()).mockResolvedValueOnce([message(1, '10')])
    .mockResolvedValueOnce([message(1), message(2), message(3)]);
  socket.connect(); FakeSocket.last.open();
  await vi.advanceTimersByTimeAsync(0);
  expect(im.syncedMessageSeq['9']).toBe(1);
  expect(im.messagesByConversation['9']).toEqual([message(1)]);
  FakeSocket.last.receive(message(3));
  expect(im.syncedMessageSeq['9']).toBe(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(im.messagesByConversation['9']).toEqual([message(1), message(2), message(3)]);
  expect(im.syncedMessageSeq['9']).toBe(3);
  expect(im.messageErrors['9']).toBeUndefined();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(vi.mocked(imApi.messages).mock.calls.map(([id]) => id)).toEqual(['9', '10', '9']);
  expect(imApi.conversations).toHaveBeenCalledTimes(1);
});

it('补拉重试对连续暂时失败限制为三次', async () => {
  vi.mocked(imApi.messages).mockRejectedValue(new TypeError('网络暂不可用'));
  socket.connect(); FakeSocket.last.open();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(imApi.messages).toHaveBeenCalledTimes(4);
  expect(useImStore().syncedMessageSeq['9']).toBe(1);
});

it('不会自动重试 401', async () => {
  vi.mocked(imApi.messages).mockRejectedValue(new ApiError('未登录', { status: 401 }));
  socket.connect(); FakeSocket.last.open();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(imApi.messages).toHaveBeenCalledTimes(1);
});

it.each(['断开', '关闭', '退出', '切换账号'])('%s 后取消上一连接的补拉重试', async state => {
  vi.mocked(imApi.messages).mockRejectedValue(unavailable());
  socket.connect(); FakeSocket.last.open();
  await vi.advanceTimersByTimeAsync(0);
  expect(imApi.messages).toHaveBeenCalledTimes(1);
  if (state === '断开') FakeSocket.last.close();
  else if (state === '关闭') socket.close();
  else session.user = state === '退出' ? null : account('2');
  await vi.advanceTimersByTimeAsync(15_000);
  expect(imApi.messages).toHaveBeenCalledTimes(1);
});

it('手动补拉先恢复时，不再发已安排的自动重试', async () => {
  vi.mocked(imApi.messages).mockRejectedValueOnce(unavailable()).mockResolvedValue([message(1), message(2)]);
  socket.connect(); FakeSocket.last.open();
  await vi.advanceTimersByTimeAsync(0);
  await useImStore().loadMessages('9');
  await vi.advanceTimersByTimeAsync(15_000);
  expect(imApi.messages).toHaveBeenCalledTimes(2);
});

it('重连撞上进行中的消息加载时，等待排队的补拉后只重试暂时失败', async () => {
  let finish!: (items: ImMessageResponse[]) => void;
  vi.mocked(imApi.messages).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockRejectedValueOnce(unavailable()).mockResolvedValue([message(1), message(2)]);
  const inProgress = useImStore().loadMessages('9');
  await vi.advanceTimersByTimeAsync(0);
  socket.connect(); FakeSocket.last.open();
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(imApi.messages).toHaveBeenCalledTimes(1);
  finish([message(1)]);
  await inProgress;
  await vi.advanceTimersByTimeAsync(1000);
  expect(imApi.messages).toHaveBeenCalledTimes(3);
  expect(useImStore().messagesByConversation['9']).toEqual([message(1), message(2)]);
});

it('断开时取消等待手动加载的补拉，不留下排队请求', async () => {
  let finish!: (items: ImMessageResponse[]) => void;
  vi.mocked(imApi.messages).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const inProgress = useImStore().loadMessages('9');
  await vi.advanceTimersByTimeAsync(0);
  socket.connect(); FakeSocket.last.open();
  await vi.advanceTimersByTimeAsync(0);
  FakeSocket.last.close();
  finish([message(1)]);
  await inProgress;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(imApi.messages).toHaveBeenCalledTimes(1);
});
