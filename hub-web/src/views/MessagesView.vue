<script setup lang="ts">
/**
 * hub-web 消息页：对齐最新桌面画布 24:923。
 * 三栏：会话列表 240–360 / 聊天窗口弹性 / 详情栏按需展开。
 * 弹层与细节：新建会话、群管理（资料/公告/成员增删/退出解散）、@提及面板、附件菜单、消息操作菜单。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { onBeforeRouteLeave } from 'vue-router';
import { useRoute, useRouter } from 'vue-router';
import {
  AtSign, BellOff, BookUser, Check, ChevronDown, ChevronRight, Cloud, FileText,
  Image, LogOut, MessageSquare, MoreHorizontal,
  PanelRightClose, PanelRightOpen, Paperclip, Pin, Plus, RefreshCw, Search, Send,
  Trash2, UsersRound, X, Zap,
} from 'lucide-vue-next';
import HubAvatar from '@/components/base/HubAvatar.vue';
import HubDialog from '@/components/base/HubDialog.vue';
import HubButton from '@/components/base/HubButton.vue';
import HubEmpty from '@/components/base/HubEmpty.vue';
import HubToast from '@/components/base/HubToast.vue';
import { useToast } from '@/composables/useToast';
import ImBubble from '@/components/im/ImBubble.vue';
import ImKnowledgeCard from '@/components/im/ImKnowledgeCard.vue';
import ImProcessCard from '@/components/im/ImProcessCard.vue';
import { useSessionStore } from '@/stores/session';
import { useImStore, kindOf, lastMessageText } from '@/stores/im';
import { getMessageScroll, saveMessageScroll, loadMessageScroll } from '@/stores/messageScroll';
import { uploadImAttachment } from '@/composables/useUpload';
import { formatSize } from '@/services/drive';
import { downloadFile } from '@/services/download';
import { currentContext, localStatus } from '@/services/localData';
import { agentApi, contactsApi, fileApi, imApi } from '@/api';
import { ApiError } from '@/api/http';
import type { AgentResponse, EmployeeFileResponse, EntityId, ImConversationSummaryResponse, ImGroupFileResponse, ImGroupNoticeResponse, ImMessageAttachment, ImMessageResponse } from '@/api/types';
import { toMessageView, friendlyTime, isImageAttachment, TIME_DIVIDER_GAP, type MessageView } from '@/utils/message';
import { conversationTime, conversationWidth, resolveConversationId } from '@/utils/imLayout';
import type { ImageViewerItem } from '@/utils/imageViewer';
import { GROUP_FILE_PAGE_SIZE, GROUP_FILE_TYPE_OPTIONS, filterGroupFiles, isAllowedGroupFilePreviewMime, isPreviewableGroupFile, type GroupFileTypeFilter } from '@/utils/groupFiles';

const session = useSessionStore();
const im = useImStore();
const route = useRoute();
const router = useRouter();
const { message: toastMessage, show: showToast } = useToast();

/* ---------- 当前会话 ---------- */
const listLoading = ref(true);
// 首次列表失败后默认恢复未完成：保持到首次拿到有效列表再补一次，用户的显式操作会取消它。
let defaultRestorePending = false;
const targetUserId = computed(() => {
  const value = route.query.targetUserId;
  return typeof value === 'string' ? value.trim() : '';
});
const activeId = computed(() => targetUserId.value ? '' : String(route.params.conversationId ?? ''));

/* 同步状态：放在消息窗口内，加载中用骨架屏占位，不在会话列表上方显示 */
const syncVisible = computed(() => localStatus.offline || Boolean(localStatus.error) || localStatus.pending > 0);
const syncLoading = computed(() => !localStatus.offline && !localStatus.error);
const syncTone = computed(() => (localStatus.error ? 'error' : localStatus.offline ? 'offline' : 'syncing'));
const syncText = computed(() => localStatus.error || (localStatus.offline ? '离线缓存' : '同步中'));
const syncCachedAt = computed(() => (localStatus.cachedAt ? new Date(localStatus.cachedAt).toLocaleString('zh-CN', { hour12: false }) : ''));
const activeConversation = computed<ImConversationSummaryResponse | null>(() =>
  im.conversations.find((c) => String(c.conversationId) === activeId.value) ?? null);
const activeKind = computed(() => (activeConversation.value ? kindOf(activeConversation.value) : 'system'));
const activeDetail = computed(() => (activeId.value ? im.detailsByConversation[activeId.value] ?? null : null));
const groupMembers = computed(() => activeDetail.value?.members ?? []);
/** 后端 senderName 可能为空：用会话成员或通讯录补真实姓名，避免消息上出现「成员」这种无信息文案 */
function resolveSenderName(view: MessageView): string {
  if (view.author && view.author !== '成员') return view.author;
  const id = String(view.senderId ?? '');
  if (!id) return view.author;
  const member = groupMembers.value.find((m) => String(m.memberId) === id);
  if (member?.displayName) return member.displayName;
  const contact = session.contacts.find((c) => String(c.userId) === id);
  return contact?.remarkName || contact?.name || view.author;
}

const activeMessages = computed<MessageView[]>(() =>
  (activeId.value ? im.messagesByConversation[activeId.value] ?? [] : []).map((m) => {
    const view = toMessageView(m, session.user?.userId);
    return { ...view, author: resolveSenderName(view) };
  }),
);
const imageGallery = computed<ImageViewerItem[]>(() => {
  const items: ImageViewerItem[] = [];
  for (const message of activeMessages.value) {
    if (message.recalled) continue;
    for (const attachment of message.attachments ?? []) {
      if (!isImageAttachment(attachment)) continue;
      items.push({
        messageId: String(message.id),
        attachmentRefId: String(attachment.attachmentRefId),
        fileName: attachment.displayName,
        fileSize: attachment.fileSize ?? null,
      });
    }
  }
  return items;
});
const activeTitle = computed(() => activeConversation.value?.title ?? '');
const activeSubtitle = computed(() => {
  const c = activeConversation.value;
  if (!c) return '';
  if (wsConnected.value === false) return '连接已断开';
  // 私聊不标注类型与人数：对方是谁由标题和头像表达，不需要文字解释
  if (activeKind.value === 'team') {
    const count = c.memberCount ?? activeDetail.value?.members?.length;
    return count ? `${count} 人` : '';
  }
  return activeKind.value === 'agent' ? '在线' : '';
});

async function syncConversation(id: string) {
  if (!id || !session.isAuthenticated) return;
  try {
    await Promise.all([
      im.loadMessages(id),
      im.loadDetail(id).catch(() => undefined),
    ]);
    void im.markRead(id);
  } catch (error) {
    showToast(error instanceof Error ? error.message : '消息加载失败');
  }
}

function selectConversation(id: string) {
  const replacingTarget = Boolean(targetUserId.value);
  cancelPrivateLaunch();
  defaultRestorePending = false;
  im.selectConversation(id);
  const location = { name: 'messages-detail', params: { conversationId: id } };
  if (id === activeId.value) {
    if (replacingTarget) void router.replace(location);
    return;
  }
  if (replacingTarget) void router.replace(location);
  else void router.push(location);
}

/* ---------- 通讯录发起私聊：按目标用户 ID 创建/复用会话 ---------- */
let privateLaunchToken = 0;
let activePrivateLaunch: { userId: string; promise: Promise<void> } | null = null;
let suppressDefaultRestore = false;

function cancelPrivateLaunch() {
  privateLaunchToken += 1;
  activePrivateLaunch = null;
}

async function openPrivateConversation(userId: string) {
  const target = userId.trim();
  if (!target) return;
  suppressDefaultRestore = true;
  if (activePrivateLaunch?.userId === target) return activePrivateLaunch.promise;
  const token = ++privateLaunchToken;
  const account = session.user;
  const sameAccount = () => session.user === account && String(session.user?.userId ?? '') === String(account?.userId ?? '');
  const promise = (async () => {
    try {
      const conversation = await imApi.startPrivateConversation(target);
      if (token !== privateLaunchToken || targetUserId.value !== target || !sameAccount()) return;
      const conversationId = String(conversation.conversationId);
      im.upsertConversation(conversation);
      im.selectConversation(conversationId);
      await router.replace({ name: 'messages-detail', params: { conversationId } });
    } catch (error) {
      if (token !== privateLaunchToken || targetUserId.value !== target || !sameAccount()) return;
      showToast(error instanceof Error ? error.message : '私聊创建失败');
      if (targetUserId.value === target) await router.replace({ name: 'messages' });
    } finally {
      if (token === privateLaunchToken && activePrivateLaunch?.userId === target) activePrivateLaunch = null;
    }
  })();
  activePrivateLaunch = { userId: target, promise };
  return promise;
}

/* ---------- 实时 ---------- */
const wsConnected = computed(() => im.socketConnected);
watch(() => im.receivedMessage, (message) => {
  if (!message) return;
  const conversationId = String(message.conversationId);
  if (conversationId === activeId.value) {
    // 浏览历史时不强制跳转；只有本来就在底部才跟随新消息。
    const el = messageStream.value;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 48) scrollToBottom();
    void im.markRead(conversationId);
  } else {
    void im.loadConversations().catch(() => undefined);
  }
});
watch(() => im.loadingConversations[activeId.value], (loading, previous) => {
  if (previous && !loading && activeId.value && !im.messageErrors[activeId.value]) void im.markRead(activeId.value);
});

/* ---------- 聊天头：记录搜索 + 面板切换（画布 3:2303） ---------- */
const recordSearchOpen = ref(false);
const recordKeyword = ref('');
const detailOpen = ref(false);
const listWidth = ref(280);
const resizing = ref(false);
const pageEl = ref<HTMLElement | null>(null);
let resizeCleanup: (() => void) | null = null;

function readListPreference(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function saveListPreference() {
  try {
    localStorage.setItem('hw-conversation-width', String(listWidth.value));
  } catch { /* 隐私模式不阻断 */ }
}
function startListResize(event: PointerEvent) {
  if (event.button !== 0) return;
  event.preventDefault();
  const startX = event.clientX;
  const startWidth = listWidth.value;
  const available = (pageEl.value?.clientWidth ?? 1280) - 480;
  resizing.value = true;
  const onMove = (move: PointerEvent) => {
    listWidth.value = conversationWidth(startWidth, move.clientX - startX, available);
  };
  const onUp = () => {
    resizing.value = false;
    saveListPreference();
    resizeCleanup?.();
  };
  resizeCleanup = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    resizeCleanup = null;
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp, { once: true });
}

const visibleMessages = computed<MessageView[]>(() => {
  const kw = recordKeyword.value.trim();
  if (!kw) return activeMessages.value;
  return activeMessages.value.filter((m) =>
    `${m.body}${m.author}`.includes(kw));
});

/* 时间分隔条（批次⑨）：首条必显示，后续间隔 >5 分钟才显示 */
type StreamItem =
  | { type: 'time'; key: string; label: string }
  | { type: 'unread'; key: string }
  | { type: 'msg'; key: string; message: MessageView; head: boolean };

/** 进入会话时记录已读位点，用于在第一条未读前插入分隔线 */
const unreadFromSeq = ref<number | null>(null);
function captureUnreadMark(id: string) {
  const c = im.conversations.find((item) => String(item.conversationId) === String(id));
  unreadFromSeq.value = c && c.unreadCount > 0 && c.lastReadSeq != null ? Number(c.lastReadSeq) : null;
}

const streamItems = computed<StreamItem[]>(() => {
  const items: StreamItem[] = [];
  let lastTime = 0;
  let prev: MessageView | null = null;
  let unreadMarked = false;
  for (const m of visibleMessages.value) {
    const t = m.sentAt ? new Date(m.sentAt).getTime() : 0;
    const divided = !items.length || Boolean(t && t - lastTime > TIME_DIVIDER_GAP);
    if (divided) {
      const label = friendlyTime(m.sentAt);
      if (label) items.push({ type: 'time', key: `time-${m.id}`, label });
    }
    if (!unreadMarked && unreadFromSeq.value !== null && m.seqNo > unreadFromSeq.value) {
      items.push({ type: 'unread', key: `unread-${m.id}` });
      unreadMarked = true;
    }
    // 分组：同人、同侧、5 分钟内、无卡片/系统消息打断 → 续接上一组，只在组首渲染头像与姓名
    const head = !prev
      || divided
      || prev.side !== m.side
      || prev.senderType !== m.senderType
      || String(prev.senderId ?? '') !== String(m.senderId ?? '')
      || prev.author !== m.author
      || m.side === 'system'
      || Boolean(m.knowledgeCard)
      || Boolean(m.processCard);
    items.push({ type: 'msg', key: m.id, message: m, head });
    prev = m;
    if (t) lastTime = t;
  }
  return items;
});

/* ---------- 会话列表 ---------- */
type ListFilter = '全部' | '@我' | '单聊' | '群组' | 'AI';
const LIST_FILTERS: ListFilter[] = ['全部', '@我', '单聊', '群组', 'AI'];
const validFilters: ListFilter[] = ['全部', '@我', '单聊', '群组', 'AI'];
const activeFilter = ref<ListFilter>(
  validFilters.includes(String(route.query.section) as ListFilter)
    ? (String(route.query.section) as ListFilter)
    : '全部',
);
watch(() => route.query.section, (s) => {
  if (typeof s === 'string' && validFilters.includes(s as ListFilter)) {
    activeFilter.value = s as ListFilter;
  }
});
const keyword = ref(typeof route.query.keyword === 'string' ? route.query.keyword : '');
watch(() => route.query.keyword, (value) => {
  if (typeof value === 'string') keyword.value = value;
});
const filteredConversations = computed(() => {
  const kw = keyword.value.trim().toLowerCase();
  return im.conversations
    .filter((c) => {
      const kind = kindOf(c);
      if (activeFilter.value === '@我' && !c.hasMentionMe) return false;
      if (activeFilter.value === '群组' && kind !== 'team') return false;
      if (activeFilter.value === 'AI' && kind !== 'agent') return false;
      if (activeFilter.value === '单聊' && !(kind === 'private' || kind === 'system')) return false;
      if (kw && !(`${c.title}${lastMessageText(c)}`.toLowerCase().includes(kw))) return false;
      return true;
    })
    // 置顶优先，其次按最后消息时间倒序
    .sort((a, b) => {
      if (Boolean(a.pin) !== Boolean(b.pin)) return a.pin ? -1 : 1;
      return (b.lastMessageAt || '').localeCompare(a.lastMessageAt || '');
    });
});

/* ---------- 消息流滚动 ---------- */
const messageStream = ref<HTMLElement | null>(null);
const messageContent = ref<HTMLElement | null>(null);
const awayFromLatest = ref(false);
let pinnedTop: number | null = null;
async function loadOlderMessages() {
  const id = activeId.value, el = messageStream.value;
  if (!id || !el || im.loadingConversations[id] || im.loadingHistory[id]) return;
  const anchor = [...el.querySelectorAll<HTMLElement>('[data-message-id]')]
    .find(item => item.getBoundingClientRect().bottom > el.getBoundingClientRect().top);
  const offset = anchor ? anchor.getBoundingClientRect().top - el.getBoundingClientRect().top : 0;
  const height = el.scrollHeight, top = el.scrollTop;
  try {
    await im.loadOlderMessages(id);
  } catch (error) {
    if (activeId.value === id) showToast(error instanceof Error ? error.message : '历史消息加载失败');
  }
  await nextTick();
  if (activeId.value !== id || messageStream.value !== el) return;
  const restored = [...el.querySelectorAll<HTMLElement>('[data-message-id]')]
    .find(item => item.dataset.messageId === anchor?.dataset.messageId);
  el.scrollTop = restored ? el.scrollTop + restored.getBoundingClientRect().top - el.getBoundingClientRect().top - offset : top + el.scrollHeight - height;
  updateLatestVisibility();
}
async function retryMessageLoad() {
  if (im.messageErrors[activeId.value]?.history) await loadOlderMessages();
  else await syncConversation(activeId.value);
}
function followsLatest(el: HTMLElement) {
  return pinnedTop !== null && el.scrollTop >= pinnedTop;
}
function updateLatestVisibility(event?: Event) {
  const el = messageStream.value;
  if (!el) return;
  // 程序滚到底部的 scroll 事件可能晚于图片增高，只有向上滚动才解除跟随。
  if (event && (event.target !== el || followsLatest(el))) return;
  const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
  pinnedTop = gap <= 2 ? el.scrollTop : null;
  awayFromLatest.value = gap > 120;
}
function scrollToLatest() {
  scrollToBottom();
  awayFromLatest.value = false;
}
function scrollToBottom() {
  const el = messageStream.value;
  void nextTick(() => requestAnimationFrame(() => {
    if (el && el === messageStream.value) {
      el.scrollTop = el.scrollHeight;
      updateLatestVisibility();
    }
  }));
}
function saveScrollPosition() {
  const el = messageStream.value;
  const id = el?.dataset.conversationId;
  if (!id || !el || !el.querySelector('[data-message-id]')) return;
  const streamTop = el.getBoundingClientRect().top;
  const anchor = [...el.querySelectorAll<HTMLElement>('[data-message-id]')]
    .find((item) => item.getBoundingClientRect().bottom > streamTop);
  saveMessageScroll(id, {
    top: el.scrollTop,
    messageId: anchor?.dataset.messageId ?? '',
    offset: anchor ? anchor.getBoundingClientRect().top - streamTop : 0,
    atBottom: followsLatest(el) || el.scrollHeight - el.scrollTop - el.clientHeight <= 2,
  });
}
function applyScrollPosition(el: HTMLElement, id: string) {
  const saved = getMessageScroll(id);
  const anchor = saved && !saved.atBottom && saved.messageId
    ? [...el.querySelectorAll<HTMLElement>('[data-message-id]')].find(item => item.dataset.messageId === saved.messageId)
    : null;
  if (!saved || !anchor) {
    // 明确离开前位于底部时始终跟随最新内容，不用旧像素位置恢复。
    el.scrollTop = el.scrollHeight;
  } else {
    // 图片等异步内容改变高度后，用原消息锚点修正，保持视口内容不变。
    const offset = anchor.getBoundingClientRect().top - el.getBoundingClientRect().top;
    el.scrollTop += offset - saved.offset;
  }
  updateLatestVisibility();
}
watch([messageStream, () => activeMessages.value.length > 0], ([el, hasMessages], _, onCleanup) => {
  const id = el?.dataset.conversationId;
  if (!id || !el || !hasMessages || !messageContent.value) {
    pinnedTop = null;
    awayFromLatest.value = false;
    return;
  }
  // 不使用 requestAnimationFrame：窗口被遮挡时帧回调可能暂停，恢复会静默丢失。
  applyScrollPosition(el, id);
  if (!getMessageScroll(id)) {
    void loadMessageScroll(id).then(() => {
      if (messageStream.value === el && followsLatest(el) && getMessageScroll(id)) applyScrollPosition(el, id);
    }).catch(() => undefined);
  }
  const observer = new ResizeObserver(() => {
    if (messageStream.value !== el) return;
    if (followsLatest(el)) el.scrollTop = el.scrollHeight;
    updateLatestVisibility();
  });
  observer.observe(el);
  observer.observe(messageContent.value);
  onCleanup(() => observer.disconnect());
}, { flush: 'post' });

/* ---------- 头像 ---------- */
const memberAvatars = computed(() => {
  const avatars = new Map(session.contacts.map(c => [String(c.userId), c.avatarAttachmentRefId]));
  for (const m of groupMembers.value) {
    if (m.memberType === 'USER' && m.avatarAttachmentRefId !== undefined) {
      avatars.set(String(m.memberId), m.avatarAttachmentRefId);
    }
  }
  return avatars;
});
function memberAvatar(id: EntityId | null | undefined, type: string) {
  if (type === 'AGENT') return activeKind.value === 'agent' ? activeConversation.value?.avatarFileId : null;
  if (type !== 'USER' || id == null) return null;
  if (String(id) === String(session.user?.userId)) return session.profile?.avatarAttachmentRefId;
  if (activeKind.value === 'private' && activeConversation.value?.avatarFileId) return activeConversation.value.avatarFileId;
  return memberAvatars.value.get(String(id));
}
function senderAvatar(m: MessageView) {
  return memberAvatar(m.senderId, m.senderType);
}

/* ---------- 引用 ---------- */
const quotedMessage = ref<MessageView | null>(null);
function resolveQuote(id?: EntityId | null) {
  if (id === undefined || id === null) return null;
  const found = activeMessages.value.find((m) => String(m.id) === String(id));
  return found ? { id: found.id, author: found.author, body: found.body || '[附件]' } : null;
}
function jumpToQuoted(id: string) {
  const el = messageStream.value?.querySelector(`[data-message-id="${id}"]`);
  if (!(el instanceof HTMLElement)) return;
  el.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' });
  // 跳转后高亮 1.5s，背景由 --hw-sky 渐隐回透明
  el.classList.add('im-row-flash');
  window.setTimeout(() => el.classList.remove('im-row-flash'), 1500);
}

/* ---------- 发送 ---------- */
const draft = ref('');
let draftConversation = '';
let restoringDraft = false;
watch(draft, (value) => {
  if (!draftConversation || restoringDraft) return;
  const key = `message:${draftConversation}`;
  void currentContext().then(context => context ? window.workforceDesktop?.saveDraft(context, key, value || null) : undefined);
}, { flush: 'sync' });
async function restoreDraft(id: string) {
  draftConversation = id;
  const context = await currentContext();
  const value = context ? await window.workforceDesktop?.readDraft(context, `message:${id}`) : null;
  if (draftConversation !== id) return;
  restoringDraft = true; draft.value = typeof value === 'string' ? value : ''; restoringDraft = false;
  void nextTick(resizeComposer);
}
const sending = computed(() => im.sending);

async function sendMessage() {
  const text = draft.value.trim();
  if (!text || !activeId.value || sending.value) return;
  try {
    await im.sendText(activeId.value, text, {
      quotedMessageId: quotedMessage.value?.id,
      mentionUserIds: mentionedUserIds.value,
    });
    draft.value = '';
    quotedMessage.value = null;
    mentionPanelUserIds.value = new Set();
    unreadFromSeq.value = null;
    scrollToBottom();
    void nextTick(resizeComposer);
  } catch (error) {
    showToast(error instanceof Error ? error.message : '消息发送失败');
  }
}

/* ---------- @提及：文本解析 + 面板 ---------- */
const mentionPanelOpen = ref(false);
const mentionPanelUserIds = ref<Set<string>>(new Set());
const mentionCandidates = computed(() =>
  groupMembers.value.filter((m) => m.memberType !== 'AGENT'),
);
const mentionedUserIds = computed<EntityId[]>(() => {
  const ids: EntityId[] = [...mentionPanelUserIds.value];
  for (const contact of session.contacts) {
    const names = [contact.name, contact.originalName].filter(Boolean) as string[];
    if (names.some((n) => draft.value.includes(`@${n}`))) ids.push(contact.userId);
  }
  return Array.from(new Set(ids));
});
// 供气泡高亮使用的全部可提及名字
const allMentionNames = computed(() =>
  session.contacts.flatMap((c) => [c.name, c.originalName].filter(Boolean) as string[]),
);
function onDraftInput(event: Event) {
  const value = (event.target as HTMLTextAreaElement).value;
  // 光标前刚输入 @ 且当前是群聊 → 弹出成员面板
  mentionPanelOpen.value = activeKind.value === 'team' && /@$/.test(value);
  resizeComposer();
}

/* 输入区自适应：单行起步，逐行展开到 5 行后内部滚动 */
const composerInput = ref<HTMLTextAreaElement | null>(null);
const COMPOSER_MAX = 140;
function resizeComposer() {
  const el = composerInput.value;
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, COMPOSER_MAX)}px`;
}
function insertMention(member: { memberId: EntityId; displayName: string }) {
  draft.value = `${draft.value}${member.displayName} `;
  const next = new Set(mentionPanelUserIds.value);
  next.add(String(member.memberId));
  mentionPanelUserIds.value = next;
  mentionPanelOpen.value = false;
}
function insertAtSymbol() {
  draft.value = `${draft.value}@`;
  mentionPanelOpen.value = activeKind.value === 'team';
}

/* ---------- 附件菜单 ---------- */
const attachMenuOpen = ref(false);
const attachInput = ref<HTMLInputElement | null>(null);
const attachSending = ref(false);
function openAttachMenu() {
  attachMenuOpen.value = !attachMenuOpen.value;
}
function pickAttachFile() {
  attachMenuOpen.value = false;
  attachInput.value?.click();
}
async function handleAttachSelected(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file || !activeId.value || attachSending.value) return;
  const conversationId = activeId.value;
  attachSending.value = true;
  try {
    const uploaded = await uploadImAttachment(file, conversationId);
    if (uploaded.message) im.upsertMessage(uploaded.message);
    if (activeId.value !== conversationId) {
      showToast(uploaded.message?.status === 'PENDING' ? '文件已保存，等待发送' : '文件已发送');
      return;
    }
    if (!uploaded.message) await im.sendFile(conversationId, uploaded.attachmentRefId);
    showToast(uploaded.message?.status === 'PENDING' ? '文件已保存，等待发送' : '文件已发送');
    scrollToBottom();
  } catch (error) {
    showToast(error instanceof Error ? error.message : '文件发送失败');
  } finally {
    attachSending.value = false;
  }
}
async function openAttachment(file: ImMessageAttachment, message: MessageView) {
  try {
    const ticket = await imApi.createMessageAttachmentDownloadTicket(message.conversationId, message.id, file.attachmentRefId, 'INLINE');
    window.open(ticket.downloadUrl || ticket.url || fileApi.downloadUrl(ticket.ticketNo), '_blank', 'noopener');
  } catch (error) {
    showToast(error instanceof Error ? error.message : '附件打开失败');
  }
}

/* ---------- 消息操作菜单 ---------- */
const menuTarget = ref<MessageView | null>(null);
const menuPos = ref<{ x: number; y: number } | null>(null);
const menuCanRecall = computed(() => {
  const m = menuTarget.value;
  if (!m || m.side !== 'right' || m.recalled || !m.sentAt) return false;
  const sentAt = new Date(m.sentAt).getTime();
  return Number.isFinite(sentAt) && Date.now() - sentAt <= 2 * 60 * 1000;
});
function openMessageMenu(message: MessageView, event: MouseEvent) {
  menuTarget.value = message;
  menuPos.value = {
    x: Math.max(8, Math.min(event.clientX, window.innerWidth - 140)),
    y: Math.max(8, Math.min(event.clientY, window.innerHeight - 170)),
  };
}
function closeMessageMenu() {
  menuTarget.value = null;
  menuPos.value = null;
  mentionPanelOpen.value = false;
  attachMenuOpen.value = false;
}
async function runMenuAction(action: 'copy' | 'quote' | 'forward' | 'delete-or-recall') {
  const m = menuTarget.value;
  if (!m) return;
  const canRecall = menuCanRecall.value;
  closeMessageMenu();
  if (action === 'copy') {
    await navigator.clipboard.writeText(m.body || '').then(
      () => showToast('已复制'),
      () => showToast('复制失败'),
    );
    return;
  }
  if (action === 'quote') {
    quotedMessage.value = m;
    return;
  }
  if (action === 'forward') {
    openForward(m);
    return;
  }
  try {
    if (canRecall) {
      await im.recall(activeId.value, m.id);
      showToast('已撤回');
    } else {
      await im.remove(activeId.value, m.id);
      showToast('已删除');
    }
  } catch (error) {
    showToast(error instanceof Error ? error.message : '操作失败');
  }
}

/* ---------- 卡片动作 ---------- */
function handleCardAction(label?: string) {
  showToast(`「${label || '操作'}」即将上线`);
}

/* ---------- 新建会话 ---------- */
const createOpen = ref(false);
const createMode = ref<'private' | 'group' | 'agent'>('private');
const createTargetUserId = ref('');
const createGroupTitle = ref('');
const createMemberIds = ref<Set<string>>(new Set());
const createAgentId = ref('');
const agentKeyword = ref('');
const agentResults = ref<AgentResponse[]>([]);
const agentSearching = ref(false);
const createSubmitting = ref(false);

const selectableContacts = computed(() =>
  session.contacts.filter((c) => String(c.userId) !== String(session.user?.userId ?? '')),
);
function contactSubtitle(contact: { role?: string | null; department?: string | null; relation?: string | null }) {
  return [contact.department, contact.role, contact.relation].filter(Boolean).join(' · ');
}
function toggleId(set: Set<string>, id: string) {
  const next = new Set(set);
  if (next.has(id)) next.delete(id); else next.add(id);
  return next;
}
function openCreate(mode: 'private' | 'group' | 'agent') {
  if (route.fullPath === '/messages') suppressDefaultRestore = true;
  defaultRestorePending = false;
  createMode.value = mode;
  createOpen.value = true;
  if (mode === 'agent' && !agentResults.value.length) void searchAgents();
}
function closeCreate() {
  createOpen.value = false;
  createTargetUserId.value = '';
  createGroupTitle.value = '';
  createMemberIds.value = new Set();
  createAgentId.value = '';
  agentKeyword.value = '';
}
async function searchAgents() {
  agentSearching.value = true;
  try {
    agentResults.value = await agentApi.list(agentKeyword.value.trim() || undefined);
  } catch {
    agentResults.value = [];
  } finally {
    agentSearching.value = false;
  }
}
async function submitCreate() {
  if (createSubmitting.value) return;
  createSubmitting.value = true;
  try {
    let conversation: ImConversationSummaryResponse | undefined;
    if (createMode.value === 'private') {
      if (!createTargetUserId.value) { showToast('请选择成员'); return; }
      conversation = await imApi.startPrivateConversation(createTargetUserId.value);
    } else if (createMode.value === 'group') {
      if (!createGroupTitle.value.trim()) { showToast('请输入群名称'); return; }
      if (!createMemberIds.value.size) { showToast('请选择成员'); return; }
      conversation = await imApi.createGroupConversation(createGroupTitle.value.trim(), [...createMemberIds.value]);
    } else {
      if (!createAgentId.value) { showToast('请选择 AI 助手'); return; }
      conversation = await imApi.startAgentConversation(createAgentId.value);
    }
    await im.loadConversations().catch(() => undefined);
    closeCreate();
    if (conversation?.conversationId) selectConversation(String(conversation.conversationId));
    showToast('会话已创建');
  } catch (error) {
    showToast(error instanceof Error ? error.message : '创建失败');
  } finally {
    createSubmitting.value = false;
  }
}

/* ---------- 群管理（完整版） ---------- */
const groupPanelOpen = ref(false);
const groupTab = ref<'profile' | 'members' | 'notice'>('profile');
const groupTitle = ref('');
const groupNotice = ref('');
const groupSubmitting = ref(false);

async function openGroupPanel() {
  if (!activeId.value || !isGroupOwner.value) return;
  try {
    const detail = await im.loadDetail(activeId.value);
    groupTitle.value = detail.groupProfile?.title ?? activeConversation.value?.title ?? '';
    groupNotice.value = detail.groupProfile?.noticeText ?? '';
    groupTab.value = 'profile';
    groupPanelOpen.value = true;
  } catch (error) {
    showToast(error instanceof Error ? error.message : '群资料加载失败');
  }
}
async function saveGroupPanel() {
  if (groupSubmitting.value || !activeId.value) return;
  groupSubmitting.value = true;
  try {
    const profile = activeDetail.value?.groupProfile;
    if (
      groupTitle.value.trim() !== (profile?.title ?? '') ||
      groupNotice.value.trim() !== (profile?.noticeText ?? '')
    ) {
      await imApi.updateGroupProfile(activeId.value, {
        title: groupTitle.value.trim() || undefined,
        noticeText: groupNotice.value.trim() || undefined,
      });
    }
    await Promise.all([
      im.loadDetail(activeId.value),
      im.loadConversations(),
    ]);
    groupPanelOpen.value = false;
    showToast('已保存');
  } catch (error) {
    showToast(error instanceof Error ? error.message : '保存失败');
  } finally {
    groupSubmitting.value = false;
  }
}
async function leaveActiveGroup() {
  if (!activeId.value || leaveConfirming.value) return;
  leaveConfirming.value = true;
  try {
    await imApi.leaveGroup(activeId.value);
    await im.loadConversations();
    leaveConfirmOpen.value = false;
    showToast('已退出群聊');
    const first = im.conversations[0];
    if (first) selectConversation(String(first.conversationId));
    else void router.push({ name: 'messages' });
  } catch (error) {
    showToast(error instanceof Error ? error.message : '退出失败');
  } finally {
    leaveConfirming.value = false;
  }
}

/* ---------- 退群确认（画布 8:5409） ---------- */
const leaveConfirmOpen = ref(false);
const leaveConfirming = ref(false);
const isGroupOwner = computed(() => activeDetail.value?.groupProfile?.currentMemberRole === 'OWNER');
const dismissConfirmOpen = ref(false);
const dismissing = ref(false);
async function dismissActiveGroup() {
  if (!activeId.value || dismissing.value) return;
  dismissing.value = true;
  try {
    await imApi.dismissGroup(activeId.value);
    dismissConfirmOpen.value = false;
    showToast('群聊已解散');
    await im.loadConversations();
    const first = im.conversations[0];
    if (first) selectConversation(String(first.conversationId));
    else void router.push({ name: 'messages' });
  } catch (error) {
    showToast(error instanceof Error ? error.message : '解散失败');
  } finally {
    dismissing.value = false;
  }
}

/* ---------- 添加群成员弹窗（画布 8:4881） ---------- */
const addMembersOpen = ref(false);
const addKeyword = ref('');
const addDept = ref('全部');
const addSelected = ref<Set<string>>(new Set());
const addSubmitting = ref(false);

const deptOptions = computed(() => {
  const depts = selectableContacts.value.map((c) => c.department).filter(Boolean) as string[];
  return ['全部', ...Array.from(new Set(depts))];
});
const addCandidates = computed(() => {
  const memberIds = new Set(groupMembers.value.map((m) => String(m.memberId)));
  const kw = addKeyword.value.trim();
  return selectableContacts.value.filter((c) => {
    if (memberIds.has(String(c.userId))) return false;
    if (addDept.value !== '全部' && c.department !== addDept.value) return false;
    if (kw && !(`${c.name}${c.remarkName ?? ''}`.includes(kw))) return false;
    return true;
  });
});

function openAddMembers() {
  addKeyword.value = '';
  addDept.value = '全部';
  addSelected.value = new Set();
  addMembersOpen.value = true;
}
async function submitAddMembers() {
  if (addSubmitting.value || !activeId.value) return;
  if (!addSelected.value.size) { showToast('请选择成员'); return; }
  addSubmitting.value = true;
  try {
    await imApi.addGroupMembers(activeId.value, [...addSelected.value]);
    await Promise.all([im.loadDetail(activeId.value), im.loadConversations()]);
    addMembersOpen.value = false;
    showToast(`已添加 ${addSelected.value.size} 名成员`);
  } catch (error) {
    showToast(error instanceof Error ? error.message : '添加失败');
  } finally {
    addSubmitting.value = false;
  }
}

/* ---------- 移除群成员弹窗（画布 8:6233） ---------- */
const removeMembersOpen = ref(false);
const removeKeyword = ref('');
const removeDept = ref('全部');
const removingId = ref('');

const removeDeptOptions = computed(() => {
  const depts = groupMembers.value
    .map((m) => session.contacts.find((c) => String(c.userId) === String(m.memberId))?.department)
    .filter(Boolean) as string[];
  return ['全部', ...Array.from(new Set(depts))];
});
const removeCandidates = computed(() => {
  const kw = removeKeyword.value.trim();
  return groupMembers.value.filter((m) => {
    const contact = session.contacts.find((c) => String(c.userId) === String(m.memberId));
    if (removeDept.value !== '全部' && contact?.department !== removeDept.value) return false;
    if (kw && !(`${m.displayName}${contact?.remarkName ?? ''}`.includes(kw))) return false;
    return true;
  });
});

function openRemoveMembers() {
  removeKeyword.value = '';
  removeDept.value = '全部';
  removeMembersOpen.value = true;
}
async function removeOneMember(member: { memberId: EntityId; displayName: string }) {
  if (removingId.value || !activeId.value) return;
  removingId.value = String(member.memberId);
  try {
    await imApi.removeGroupMembers(activeId.value, [member.memberId]);
    await Promise.all([im.loadDetail(activeId.value), im.loadConversations()]);
    showToast(`已移除 ${member.displayName}`);
  } catch (error) {
    showToast(error instanceof Error ? error.message : '移除失败');
  } finally {
    removingId.value = '';
  }
}

/* ---------- 批次③+⑫：偏好开关（四枚全通） ---------- */
const prefUpdating = ref(false);
type PrefKey = 'pin' | 'mute' | 'saveToContacts' | 'showMemberNickname';
const PREF_TOAST: Record<PrefKey, [string, string]> = {
  pin: ['已置顶', '已取消置顶'],
  mute: ['已开启免打扰', '已关闭免打扰'],
  saveToContacts: ['已保存到通讯录', '已从通讯录移除'],
  showMemberNickname: ['显示成员昵称', '显示真实姓名'],
};
async function togglePreference(key: PrefKey) {
  const c = activeConversation.value;
  if (!c || prefUpdating.value) return;
  prefUpdating.value = true;
  try {
    const updated = await imApi.updatePreference(c.conversationId, { [key]: !c[key] });
    im.upsertConversation(updated);
    const [onText, offText] = PREF_TOAST[key];
    showToast(updated[key] ? onText : offText);
  } catch (error) {
    showToast(error instanceof Error ? error.message : '设置失败');
  } finally {
    prefUpdating.value = false;
  }
}

/* 群文件（仅群聊）：进入群会话时加载 */
const groupFiles = ref<ImGroupFileResponse[]>([]);
const groupFilesLoading = ref(false);
const groupFilesError = ref('');
const groupFilesLoaded = ref(false);
const groupFilesDialogOpen = ref(false);
const groupFilesDialogTrigger = ref<HTMLElement | null>(null);
const groupFilesKeyword = ref('');
const groupFilesType = ref<GroupFileTypeFilter>('all');
const groupFilesLimit = ref(GROUP_FILE_PAGE_SIZE);
const groupFilesListRef = ref<HTMLElement | null>(null);
type GroupFileDownloadPhase = 'pending' | 'started' | 'done' | 'failed';
interface GroupFileDownloadState { phase: GroupFileDownloadPhase; error?: string; downloadId?: string; }
const groupFileDownloads = ref<Record<string, GroupFileDownloadState>>({});
interface GroupFileDownloadTarget {
  context: string;
  contextKey: string;
  conversationId: string;
  user: typeof session.user;
  key: string;
  knownIds: Set<string>;
  startedAt: number;
  errorCount: number;
  downloadId?: string;
}
interface GroupFilePreviewState {
  key: string;
  file: ImGroupFileResponse;
  url: string;
  loading: boolean;
  failed: boolean;
  message: string;
}
const groupFilePreview = ref<GroupFilePreviewState | null>(null);
let groupFilePreviewSeq = 0;
let groupFilePreviewController: AbortController | null = null;
let reopenGroupFilesListAfterPreview = false;
interface GroupFileDownloadQuery {
  target: GroupFileDownloadTarget;
  lifecycleId: number;
  contextKey: string;
  conversationId: string;
  user: typeof session.user;
  cancelled: Promise<{ kind: 'cancelled' }>;
  cancel: () => void;
  timeoutTimer?: ReturnType<typeof setTimeout>;
}
interface GroupFileSnapshotWaiter {
  timer?: ReturnType<typeof setTimeout>;
  cancel: () => void;
}
const pendingGroupFileSync = new Map<string, GroupFileDownloadTarget>();
const activeGroupFileDownloadQueries = new Map<string, GroupFileDownloadQuery>();
const activeGroupFileSnapshotWaiters = new Map<string, GroupFileSnapshotWaiter>();
const GROUP_FILE_DOWNLOAD_POLL_MS = 800;
const GROUP_FILE_DOWNLOAD_RECORD_WAIT_MS = 15_000;
const GROUP_FILE_DOWNLOAD_QUERY_TIMEOUT_MS = 15_000;
const GROUP_FILE_DOWNLOAD_QUERY_MAX_ERRORS = 3;
let groupFileDownloadTimer: ReturnType<typeof setTimeout> | undefined;
let groupFilesContextKey = '';
let groupFilesRequestSeq = 0;
let groupFileLifecycleId = 0;
let groupFileDownloadOperationSeq = 0;
const activeGroupFileDownloadOps = new Map<string, number>();

function resetGroupFileScroll() {
  if (groupFilesListRef.value) groupFilesListRef.value.scrollTop = 0;
}

function resetGroupFileFilters() {
  groupFilesKeyword.value = '';
  groupFilesType.value = 'all';
  groupFilesLimit.value = GROUP_FILE_PAGE_SIZE;
  resetGroupFileScroll();
}

function stopGroupFileDownloadTimer() {
  if (groupFileDownloadTimer !== undefined) {
    clearTimeout(groupFileDownloadTimer);
    groupFileDownloadTimer = undefined;
  }
}

function stopGroupFileDownloadSync() {
  stopGroupFileDownloadTimer();
  pendingGroupFileSync.clear();
  for (const query of activeGroupFileDownloadQueries.values()) {
    if (query.timeoutTimer !== undefined) {
      clearTimeout(query.timeoutTimer);
      query.timeoutTimer = undefined;
    }
    query.cancel();
  }
  activeGroupFileDownloadQueries.clear();
  for (const waiter of activeGroupFileSnapshotWaiters.values()) {
    if (waiter.timer !== undefined) {
      clearTimeout(waiter.timer);
      waiter.timer = undefined;
    }
    waiter.cancel();
  }
  activeGroupFileSnapshotWaiters.clear();
}

function invalidateGroupFileOperations() {
  groupFileLifecycleId += 1;
  activeGroupFileDownloadOps.clear();
}

function resetGroupFilesState() {
  invalidateGroupFileOperations();
  groupFiles.value = [];
  groupFilesLoading.value = false;
  groupFilesError.value = '';
  groupFilesLoaded.value = false;
  groupFilesDialogOpen.value = false;
  reopenGroupFilesListAfterPreview = false;
  releaseGroupFilePreview();
  stopGroupFileDownloadSync();
  groupFileDownloads.value = {};
  resetGroupFileFilters();
}

function groupFileContext() {
  const id = activeId.value;
  const user = session.user;
  if (!id || activeKind.value !== 'team' || !user) return { key: '', id: '', user: null };
  return { key: `${String(user.userId)}:${id}`, id, user };
}

function syncGroupFilesContext() {
  const context = groupFileContext();
  if (context.key === groupFilesContextKey) return { ...context, changed: false };
  groupFilesRequestSeq += 1;
  groupFilesContextKey = context.key;
  resetGroupFilesState();
  return { ...context, changed: true };
}

function isGroupFilesAccessDenied(error: unknown) {
  return error instanceof ApiError && (error.status === 403 || error.code === 100403);
}

async function loadGroupFiles(force = false) {
  const context = syncGroupFilesContext();
  if (!context.key || !context.id || !context.user) return;
  if (!force && (groupFilesLoading.value || groupFilesLoaded.value)) return;
  const seq = ++groupFilesRequestSeq;
  const user = context.user;
  groupFilesLoading.value = true;
  groupFilesError.value = '';
  try {
    const files = await imApi.groupFiles(context.id);
    if (seq !== groupFilesRequestSeq || groupFilesContextKey !== context.key
      || session.user !== user || activeId.value !== context.id || activeKind.value !== 'team') return;
    groupFiles.value = Array.isArray(files) ? files : [];
    groupFilesLoaded.value = true;
    void syncCompletedGroupFileDownloads();
  } catch (error) {
    if (seq !== groupFilesRequestSeq || groupFilesContextKey !== context.key
      || session.user !== user || activeId.value !== context.id || activeKind.value !== 'team') return;
    const message = error instanceof Error && error.message ? error.message : '群文件加载失败';
    if (isGroupFilesAccessDenied(error)) {
      // 群级失权后移除旧列表与所有关联操作；仅保留明确提示供重试
      groupFilesRequestSeq += 1;
      resetGroupFilesState();
      groupFilesError.value = message;
      return;
    }
    groupFilesError.value = message;
  } finally {
    if (seq === groupFilesRequestSeq) groupFilesLoading.value = false;
  }
}

function retryGroupFiles() {
  return loadGroupFiles(true);
}

const groupFilesMatched = computed(() => filterGroupFiles(groupFiles.value, groupFilesKeyword.value, groupFilesType.value));
const groupFilesVisible = computed(() => groupFilesMatched.value.slice(0, groupFilesLimit.value));
const groupFilesHasMore = computed(() => groupFilesVisible.value.length < groupFilesMatched.value.length);

function openGroupFilesDialog() {
  if (!groupFiles.value.length) return;
  resetGroupFileFilters();
  groupFilesDialogOpen.value = true;
}

function loadMoreGroupFiles() {
  groupFilesLimit.value += GROUP_FILE_PAGE_SIZE;
}

function clearGroupFileFilters() {
  resetGroupFileFilters();
}

async function closeGroupFilesDialog() {
  if (!groupFilesDialogOpen.value) return;
  groupFilesDialogOpen.value = false;
  await nextTick();
  groupFilesDialogTrigger.value?.focus?.();
}

function refreshGroupFiles() {
  return loadGroupFiles(true);
}

function groupFileTime(value?: string | null) {
  return value ? value.slice(0, 16).replace('T', ' ') : '—';
}

watch([groupFilesKeyword, groupFilesType], () => {
  groupFilesLimit.value = GROUP_FILE_PAGE_SIZE;
  resetGroupFileScroll();
});

function revokeGroupFilePreviewUrl(url?: string) {
  if (!url || !url.startsWith('blob:')) return;
  try { URL.revokeObjectURL(url); } catch { /* 资源已释放 */ }
}

function releaseGroupFilePreview() {
  groupFilePreviewSeq += 1;
  groupFilePreviewController?.abort();
  groupFilePreviewController = null;
  if (groupFilePreview.value?.url) revokeGroupFilePreviewUrl(groupFilePreview.value.url);
  groupFilePreview.value = null;
}

function closeGroupFilePreview() {
  const reopen = reopenGroupFilesListAfterPreview;
  reopenGroupFilesListAfterPreview = false;
  releaseGroupFilePreview();
  if (reopen) groupFilesDialogOpen.value = true;
}

function handleGroupFilePreviewImageError(event?: Event) {
  const current = groupFilePreview.value;
  if (!current || current.loading || current.failed) return;
  const target = event?.target as (EventTarget & { getAttribute?: (name: string) => string | null }) | null;
  const targetSrc = target?.getAttribute?.('src');
  if (targetSrc && targetSrc !== current.url) return;
  revokeGroupFilePreviewUrl(current.url);
  groupFilePreview.value = { ...current, url: '', loading: false, failed: true, message: '图片无法显示，请重试' };
}

async function openGroupFilePreview(file: ImGroupFileResponse) {
  const conversationId = activeId.value;
  const user = session.user;
  const contextKey = groupFilesContextKey;
  if (!conversationId || activeKind.value !== 'team' || !user || !contextKey) return;
  if (!groupFiles.value.some((item) => String(item.attachmentRefId) === String(file.attachmentRefId))) return;
  if (!isPreviewableGroupFile(file)) {
    showToast('该文件暂不支持预览，请下载查看');
    return;
  }
  if (groupFilesDialogOpen.value) {
    reopenGroupFilesListAfterPreview = true;
    groupFilesDialogOpen.value = false;
  }
  releaseGroupFilePreview();
  const seq = groupFilePreviewSeq;
  const controller = new AbortController();
  groupFilePreviewController = controller;
  const sameContext = () => groupFilePreviewSeq === seq && groupFilesContextKey === contextKey
    && activeId.value === conversationId && activeKind.value === 'team' && session.user === user;
  groupFilePreview.value = { key: String(file.attachmentRefId), file, url: '', loading: true, failed: false, message: '' };
  try {
    const ticket = await imApi.createGroupFileDownloadTicket(conversationId, file.attachmentRefId, 'INLINE');
    if (!sameContext()) return;
    const url = ticket.downloadUrl || ticket.url || imApi.attachmentDownloadUrl(ticket.ticketNo);
    const response = await fetch(url, { credentials: 'include', signal: controller.signal });
    if (!sameContext()) return;
    if (!response.ok) {
      if (response.status === 404) throw new Error('群文件不存在或已失效');
      if (response.status === 403) throw new Error('无权预览该文件');
      if (response.status === 410) throw new Error('预览链接已失效，请重试');
      throw new Error('预览加载失败，请重试');
    }
    if (!isAllowedGroupFilePreviewMime(response.headers.get('content-type'))) {
      throw new Error('该文件暂不支持预览，请下载查看');
    }
    const blob = await response.blob();
    if (!sameContext()) return;
    if (blob.type && !isAllowedGroupFilePreviewMime(blob.type)) {
      throw new Error('该文件暂不支持预览，请下载查看');
    }
    const objectUrl = URL.createObjectURL(blob);
    if (!sameContext()) {
      revokeGroupFilePreviewUrl(objectUrl);
      return;
    }
    groupFilePreview.value = { key: String(file.attachmentRefId), file, url: objectUrl, loading: false, failed: false, message: '' };
  } catch (error) {
    if (!sameContext()) return;
    if (error instanceof DOMException && error.name === 'AbortError') return;
    const message = error instanceof Error && error.message ? error.message : '预览加载失败，请重试';
    groupFilePreview.value = { key: String(file.attachmentRefId), file, url: '', loading: false, failed: true, message };
  } finally {
    if (groupFilePreviewController === controller) groupFilePreviewController = null;
  }
}

async function retryGroupFilePreview() {
  const current = groupFilePreview.value;
  if (current) await openGroupFilePreview(current.file);
}

watch([activeId, activeKind, () => session.user], () => {
  const context = syncGroupFilesContext();
  if (!context.key) return;
  void loadGroupFiles();
}, { immediate: true });

function groupFileDownloadKey(file: ImGroupFileResponse) {
  return String(file.attachmentRefId);
}

function groupFileDownloadState(file: ImGroupFileResponse) {
  return groupFileDownloads.value[groupFileDownloadKey(file)];
}

function groupFileDownloadBusy(file: ImGroupFileResponse) {
  const state = groupFileDownloadState(file);
  if (!state) return false;
  if (state.phase === 'pending') return true;
  return state.phase === 'started' && Boolean(window.workforceDesktop);
}

function groupFileDownloadLabel(file: ImGroupFileResponse) {
  const phase = groupFileDownloadState(file)?.phase;
  if (phase === 'pending') return '准备下载…';
  if (phase === 'started') return '已发起下载';
  if (phase === 'done') return '已下载';
  if (phase === 'failed') return '下载失败';
  return '';
}

function canOpenGroupFileLocation(file: ImGroupFileResponse) {
  const state = groupFileDownloadState(file);
  return Boolean(window.workforceDesktop) && state?.phase === 'done' && Boolean(state.downloadId);
}

async function openGroupFileFolder(file: ImGroupFileResponse) {
  const desktop = window.workforceDesktop;
  const state = groupFileDownloadState(file);
  if (!desktop || !state || state.phase !== 'done' || !state.downloadId) return;
  const downloadId = state.downloadId;
  const contextKey = groupFilesContextKey;
  const lifecycleId = groupFileLifecycleId;
  const context = await currentContext();
  if (!context) {
    showToast('下载记录不可用');
    return;
  }
  if (groupFilesContextKey !== contextKey || groupFileLifecycleId !== lifecycleId
    || groupFileDownloadState(file)?.downloadId !== downloadId) return;
  try {
    await desktop.openDownload(context, downloadId, true);
  } catch (error) {
    showToast(error instanceof Error && error.message ? error.message : '打开文件位置失败');
  }
}

function scheduleGroupFileDownloadSync() {
  if (groupFileDownloadTimer !== undefined || pendingGroupFileSync.size === 0) return;
  groupFileDownloadTimer = setTimeout(() => {
    groupFileDownloadTimer = undefined;
    syncGroupFileDownloads();
  }, GROUP_FILE_DOWNLOAD_POLL_MS);
}

function failGroupFileDownloadTarget(target: GroupFileDownloadTarget, message: string) {
  if (pendingGroupFileSync.get(target.key) !== target) return;
  groupFileDownloads.value = { ...groupFileDownloads.value, [target.key]: { phase: 'failed', error: message } };
  pendingGroupFileSync.delete(target.key);
  showToast(message);
}

async function runGroupFileDownloadQuery(query: GroupFileDownloadQuery, desktop: NonNullable<typeof window.workforceDesktop>) {
  const { target } = query;
  const sameQuery = () => activeGroupFileDownloadQueries.get(target.key) === query
    && pendingGroupFileSync.get(target.key) === target
    && groupFileLifecycleId === query.lifecycleId
    && groupFilesContextKey === query.contextKey
    && activeId.value === query.conversationId
    && session.user === query.user;
  let resolveTimeout!: (value: { kind: 'timeout' }) => void;
  const timeout = new Promise<{ kind: 'timeout' }>((resolve) => { resolveTimeout = resolve; });
  query.timeoutTimer = setTimeout(() => resolveTimeout({ kind: 'timeout' }), GROUP_FILE_DOWNLOAD_QUERY_TIMEOUT_MS);
  try {
    const result = await Promise.race([
      desktop.downloads(target.context).then(
        (rows) => ({ kind: 'rows' as const, rows }),
        () => ({ kind: 'error' as const }),
      ),
      timeout,
      query.cancelled,
    ]);
    if (query.timeoutTimer !== undefined) {
      clearTimeout(query.timeoutTimer);
      query.timeoutTimer = undefined;
    }
    if (!sameQuery() || result.kind === 'cancelled') return;
    if (result.kind === 'timeout') {
      if (target.downloadId) return;
      if (Date.now() - target.startedAt >= GROUP_FILE_DOWNLOAD_RECORD_WAIT_MS) {
        failGroupFileDownloadTarget(target, '下载状态查询超时，请重试');
      }
      return;
    }
    if (result.kind === 'error' || !Array.isArray(result.rows)) {
      target.errorCount += 1;
      if (target.errorCount >= GROUP_FILE_DOWNLOAD_QUERY_MAX_ERRORS) {
        failGroupFileDownloadTarget(target, '下载状态查询失败，请重试');
      }
      return;
    }
    const rows = result.rows;
    target.errorCount = 0;
    const current = target.downloadId
      ? rows.find((row: any) => row && String(row.id) === target.downloadId)
      : rows
        .filter((row: any) => row && row.direction === 'download'
          && String(row.attachmentRefId ?? '') === target.key
          && !target.knownIds.has(String(row.id)))
        .sort((a: any, b: any) => Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0))[0];
    if (!current) {
      if (target.downloadId) {
        failGroupFileDownloadTarget(target, '下载任务不存在，请重试');
      } else if (Date.now() - target.startedAt >= GROUP_FILE_DOWNLOAD_RECORD_WAIT_MS) {
        failGroupFileDownloadTarget(target, '下载任务未创建，请重试');
      }
      return;
    }
    const status = String(current.status ?? '');
    const downloadId = String(current.id);
    target.downloadId = downloadId;
    if (status === 'done') {
      groupFileDownloads.value = { ...groupFileDownloads.value, [target.key]: { phase: 'done', downloadId } };
      pendingGroupFileSync.delete(target.key);
    } else if (status === 'failed' || status === 'cancelled') {
      failGroupFileDownloadTarget(target, '下载失败，请重试');
    } else {
      groupFileDownloads.value = { ...groupFileDownloads.value, [target.key]: { phase: 'started', downloadId } };
    }
  } finally {
    if (query.timeoutTimer !== undefined) {
      clearTimeout(query.timeoutTimer);
      query.timeoutTimer = undefined;
    }
    if (activeGroupFileDownloadQueries.get(target.key) === query) activeGroupFileDownloadQueries.delete(target.key);
    if (pendingGroupFileSync.size === 0) stopGroupFileDownloadTimer();
    else if (groupFileDownloadTimer === undefined) scheduleGroupFileDownloadSync();
  }
}

function syncGroupFileDownloads() {
  const desktop = window.workforceDesktop;
  if (!desktop) {
    stopGroupFileDownloadSync();
    return;
  }
  for (const target of [...pendingGroupFileSync.values()]) {
    if (pendingGroupFileSync.get(target.key) !== target) continue;
    if (activeGroupFileDownloadQueries.has(target.key)) continue;
    if (groupFilesContextKey !== target.contextKey || activeId.value !== target.conversationId || session.user !== target.user) {
      pendingGroupFileSync.delete(target.key);
      continue;
    }
    let cancel!: () => void;
    const cancelled = new Promise<{ kind: 'cancelled' }>((resolve) => { cancel = () => resolve({ kind: 'cancelled' }); });
    const query: GroupFileDownloadQuery = {
      target,
      lifecycleId: groupFileLifecycleId,
      contextKey: groupFilesContextKey,
      conversationId: activeId.value,
      user: session.user,
      cancelled,
      cancel,
    };
    activeGroupFileDownloadQueries.set(target.key, query);
    void runGroupFileDownloadQuery(query, desktop);
  }
  if (pendingGroupFileSync.size > 0) scheduleGroupFileDownloadSync();
  else stopGroupFileDownloadTimer();
}

async function syncCompletedGroupFileDownloads() {
  const desktop = window.workforceDesktop;
  if (!desktop) return;
  const lifecycleId = groupFileLifecycleId;
  const context = await currentContext();
  if (!context) return;
  const contextKey = groupFilesContextKey;
  const user = session.user;
  const rows = await desktop.downloads(context).catch(() => null);
  if (!rows || groupFileLifecycleId !== lifecycleId || groupFilesContextKey !== contextKey || session.user !== user) return;
  if (await currentContext() !== context) return;
  const next = { ...groupFileDownloads.value };
  let changed = false;
  for (const file of groupFiles.value) {
    const key = groupFileDownloadKey(file);
    if (next[key] && next[key].phase !== 'done') continue;
    const done = rows
      .filter((row: any) => row && row.direction === 'download'
        && String(row.attachmentRefId ?? '') === key && String(row.status) === 'done')
      .sort((a: any, b: any) => Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0))[0];
    if (done && next[key]?.downloadId !== String(done.id)) {
      next[key] = { phase: 'done', downloadId: String(done.id) };
      changed = true;
    }
  }
  if (changed) groupFileDownloads.value = next;
}

type GroupFileSnapshotResult =
  | { kind: 'rows'; rows: any[] }
  | { kind: 'error' }
  | { kind: 'timeout' }
  | { kind: 'cancelled' };

async function queryGroupFileDownloadSnapshot(
  key: string,
  desktop: NonNullable<typeof window.workforceDesktop>,
  context: any,
): Promise<GroupFileSnapshotResult> {
  let cancel!: () => void;
  const cancelled = new Promise<GroupFileSnapshotResult>((resolve) => {
    cancel = () => resolve({ kind: 'cancelled' });
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<GroupFileSnapshotResult>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'timeout' }), GROUP_FILE_DOWNLOAD_QUERY_TIMEOUT_MS);
  });
  const waiter: GroupFileSnapshotWaiter = { timer, cancel };
  activeGroupFileSnapshotWaiters.set(key, waiter);
  try {
    return await Promise.race([
      desktop.downloads(context).then(
        (rows) => ({ kind: 'rows' as const, rows }),
        () => ({ kind: 'error' as const }),
      ),
      timeout,
      cancelled,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (activeGroupFileSnapshotWaiters.get(key) === waiter) activeGroupFileSnapshotWaiters.delete(key);
  }
}

async function downloadGroupFile(file: ImGroupFileResponse) {
  const key = groupFileDownloadKey(file);
  if (groupFileDownloadBusy(file)) return;
  const conversationId = activeId.value;
  const user = session.user;
  const contextKey = groupFilesContextKey;
  const lifecycleId = groupFileLifecycleId;
  if (!conversationId || activeKind.value !== 'team' || !user || !contextKey) return;
  const operationId = ++groupFileDownloadOperationSeq;
  activeGroupFileDownloadOps.set(key, operationId);
  const sameContext = () => groupFileLifecycleId === lifecycleId
    && activeGroupFileDownloadOps.get(key) === operationId
    && groupFilesContextKey === contextKey && activeId.value === conversationId
    && activeKind.value === 'team' && session.user === user;
  groupFileDownloads.value = { ...groupFileDownloads.value, [key]: { phase: 'pending' } };
  try {
    const ticket = await imApi.createGroupFileDownloadTicket(conversationId, file.attachmentRefId, 'ATTACHMENT');
    if (!sameContext()) return;
    const url = ticket.downloadUrl || ticket.url || imApi.attachmentDownloadUrl(ticket.ticketNo);
    const desktop = window.workforceDesktop;
    if (desktop) {
      const context = await currentContext();
      if (!sameContext()) return;
      if (!context) throw new Error('下载记录不可用，请重新登录');
      const snapshot = await queryGroupFileDownloadSnapshot(key, desktop, context);
      if (!sameContext() || snapshot.kind === 'cancelled') return;
      if (snapshot.kind === 'timeout') throw new Error('下载记录查询超时，请重试');
      if (snapshot.kind !== 'rows' || !Array.isArray(snapshot.rows)) throw new Error('下载记录不可用，请重试');
      const knownIds = new Set(snapshot.rows.map((row) => String(row.id)));
      await downloadFile(url, { attachmentRefId: key });
      if (!sameContext()) return;
      groupFileDownloads.value = { ...groupFileDownloads.value, [key]: { phase: 'started' } };
      pendingGroupFileSync.set(key, {
        context, contextKey, conversationId, user, key, knownIds,
        startedAt: Date.now(), errorCount: 0,
      });
      showToast('下载已发起');
      void syncGroupFileDownloads();
    } else {
      await downloadFile(url);
      if (!sameContext()) return;
      groupFileDownloads.value = { ...groupFileDownloads.value, [key]: { phase: 'started' } };
      showToast('下载已发起，请在浏览器下载中查看');
    }
  } catch (error) {
    if (!sameContext()) return;
    const message = error instanceof Error && error.message ? error.message : '下载失败';
    groupFileDownloads.value = { ...groupFileDownloads.value, [key]: { phase: 'failed', error: message } };
    showToast(message);
  }
}

/* ---------- 批次④：查看全部成员 ---------- */
const allMembersOpen = ref(false);

/* ---------- 批次④：备注编辑弹窗（私聊） ---------- */
const remarkOpen = ref(false);
const remarkName = ref('');
const remarkSaving = ref(false);
const peerMember = computed(() => {
  if (activeKind.value !== 'private') return null;
  const myId = String(session.user?.userId ?? '');
  return groupMembers.value.find((m) => String(m.memberId) !== myId) ?? null;
});
function openRemark() {
  remarkName.value = String(peerMember.value?.displayName ?? activeConversation.value?.title ?? '');
  remarkOpen.value = true;
}
async function saveRemark() {
  if (remarkSaving.value || !peerMember.value) return;
  remarkSaving.value = true;
  try {
    await contactsApi.updateFriendRemark(peerMember.value.memberId, remarkName.value.trim());
    await Promise.all([im.loadConversations(), activeId.value ? im.loadDetail(activeId.value) : Promise.resolve()]);
    remarkOpen.value = false;
    showToast('备注已保存');
  } catch (error) {
    showToast(error instanceof Error ? error.message : '保存失败（需先互为联系人）');
  } finally {
    remarkSaving.value = false;
  }
}

/* ---------- 批次④：群公告详情弹窗 ---------- */
const noticeDetailOpen = ref(false);

/* ---------- 批次④：转发弹窗 ---------- */
const forwardOpen = ref(false);
const forwardTarget = ref<MessageView | null>(null);
const forwardKeyword = ref('');
const forwardConversationId = ref('');
const forwardSending = ref(false);
const forwardCandidates = computed(() => {
  const kw = forwardKeyword.value.trim().toLowerCase();
  return im.conversations
    .filter((c) => String(c.conversationId) !== activeId.value)
    .filter((c) => !kw || c.title.toLowerCase().includes(kw))
    .slice(0, 20);
});
function openForward(message: MessageView) {
  forwardTarget.value = message;
  forwardKeyword.value = '';
  forwardConversationId.value = '';
  forwardOpen.value = true;
}
async function submitForward() {
  const target = forwardTarget.value;
  if (!target || !forwardConversationId.value || forwardSending.value) return;
  forwardSending.value = true;
  try {
    if (target.attachments.length) {
      for (const file of target.attachments) {
        await im.sendFile(forwardConversationId.value, file.attachmentRefId);
      }
    }
    if (target.body.trim()) {
      await im.sendText(forwardConversationId.value, target.body);
    }
    forwardOpen.value = false;
    showToast('已转发');
  } catch (error) {
    showToast(error instanceof Error ? error.message : '转发失败');
  } finally {
    forwardSending.value = false;
  }
}

/* ---------- 批次④：云空间文件选择面板 ---------- */
const cloudOpen = ref(false);
const cloudFiles = ref<EmployeeFileResponse[]>([]);
const cloudLoading = ref(false);
const cloudKeyword = ref('');
const cloudSending = ref(false);
const filteredCloudFiles = computed(() => {
  const kw = cloudKeyword.value.trim().toLowerCase();
  if (!kw) return cloudFiles.value;
  return cloudFiles.value.filter((f) => f.displayName.toLowerCase().includes(kw));
});
async function openCloudPicker() {
  attachMenuOpen.value = false;
  cloudOpen.value = true;
  cloudKeyword.value = '';
  cloudLoading.value = true;
  try {
    const page = await fileApi.list({ pageNo: 1, pageSize: 50 });
    cloudFiles.value = page.list ?? [];
  } catch {
    cloudFiles.value = [];
  } finally {
    cloudLoading.value = false;
  }
}
async function sendCloudFile(file: EmployeeFileResponse) {
  if (cloudSending.value || !activeId.value) return;
  cloudSending.value = true;
  try {
    await im.sendFile(activeId.value, file.attachmentRefId);
    cloudOpen.value = false;
    scrollToBottom();
    showToast('已发送');
  } catch (error) {
    showToast(error instanceof Error ? error.message : '发送失败');
  } finally {
    cloudSending.value = false;
  }
}

/* ---------- 批次⑫：本群昵称 / 清空记录 / 多公告 ---------- */
const myGroupNickname = computed(() => {
  const myId = String(session.user?.userId ?? '');
  const me = groupMembers.value.find((m) => String(m.memberId) === myId);
  return (me as { groupNickname?: string } | undefined)?.groupNickname ?? '';
});
const nicknameOpen = ref(false);
const nicknameDraft = ref('');
const nicknameSaving = ref(false);
function openNickname() {
  nicknameDraft.value = myGroupNickname.value;
  nicknameOpen.value = true;
}
async function saveNickname() {
  if (nicknameSaving.value || !activeId.value) return;
  nicknameSaving.value = true;
  try {
    await imApi.setMyNickname(activeId.value, nicknameDraft.value.trim());
    await im.loadDetail(activeId.value);
    nicknameOpen.value = false;
    showToast(nicknameDraft.value.trim() ? '群昵称已设置' : '群昵称已清除');
  } catch (error) {
    showToast(error instanceof Error ? error.message : '设置失败');
  } finally {
    nicknameSaving.value = false;
  }
}

const clearConfirmOpen = ref(false);
const clearing = ref(false);
async function confirmClearMessages() {
  if (clearing.value || !activeId.value) return;
  const id = activeId.value;
  clearing.value = true;
  try {
    await imApi.clearMessages(id);
    await im.resetMessageHistory(id);
    clearConfirmOpen.value = false;
    showToast('聊天记录已清空');
  } catch (error) {
    showToast(error instanceof Error ? error.message : '清空失败');
  } finally {
    clearing.value = false;
  }
}

/* 多公告（#5） */
const notices = ref<ImGroupNoticeResponse[]>([]);
const noticesLoading = ref(false);
const noticePublishOpen = ref(false);
const noticeTitle = ref('');
const noticeContent = ref('');
const noticePublishing = ref(false);
const canPublishNotice = computed(() => {
  const role = activeDetail.value?.groupProfile?.currentMemberRole ?? '';
  return role === 'OWNER' || role === 'ADMIN';
});
async function openNoticeDetail() {
  noticeDetailOpen.value = true;
  if (!activeId.value) return;
  noticesLoading.value = true;
  try {
    notices.value = await imApi.groupNotices(activeId.value);
  } catch {
    notices.value = [];
  } finally {
    noticesLoading.value = false;
  }
}
async function publishNotice() {
  if (noticePublishing.value || !activeId.value || !noticeContent.value.trim()) return;
  noticePublishing.value = true;
  try {
    const created = await imApi.publishGroupNotice(activeId.value, {
      title: noticeTitle.value.trim() || undefined,
      content: noticeContent.value.trim(),
    });
    notices.value = [created, ...notices.value];
    noticePublishOpen.value = false;
    noticeTitle.value = '';
    noticeContent.value = '';
    await Promise.all([
      im.loadDetail(activeId.value),
      im.loadMessages(activeId.value),
      im.loadConversations(),
    ]);
    showToast('公告已发布');
  } catch (error) {
    showToast(error instanceof Error ? error.message : '发布失败');
  } finally {
    noticePublishing.value = false;
  }
}
function noticeTime(isoText: string) {
  return (isoText || '').slice(0, 16).replace('T', ' ');
}

/* ---------- 生命周期 ---------- */
onBeforeRouteLeave(saveScrollPosition);

onMounted(() => {
  const savedWidth = Number(readListPreference('hw-conversation-width'));
  if (savedWidth >= 240 && savedWidth <= 360) listWidth.value = savedWidth;
});

watch(() => session.initialized, async (ready, _, onCleanup) => {
  // 父应用壳可能在恢复会话；等待本次初始化收敛，不重复发起请求。
  if (!ready) return;
  if (!session.isAuthenticated) {
    listLoading.value = false;
    void router.replace({ name: 'login' });
    return;
  }
  const openingId = activeId.value;
  const openingTarget = targetUserId.value;
  const activeBeforeLoad = im.activeConversationId;
  let cancelled = false;
  onCleanup(() => { cancelled = true; });
  void session.ensureOrgProfile().catch(() => undefined);
  if (openingTarget) {
    listLoading.value = false;
    await openPrivateConversation(openingTarget);
    return;
  }
  const refresh = im.ensureConversationsLoaded().then(() => false, () => true);
  const failed = im.conversations.length ? false : await refresh;
  listLoading.value = false;
  if (cancelled || openingId !== activeId.value) return;
  const activeTarget = targetUserId.value;
  if (activeTarget || suppressDefaultRestore) {
    if (im.activeConversationId !== activeBeforeLoad) im.activeConversationId = activeBeforeLoad;
    if (activeTarget) await openPrivateConversation(activeTarget);
    return;
  }
  const restoredId = resolveConversationId(
    activeId.value,
    im.activeConversationId,
    im.conversations.map((item) => String(item.conversationId)),
  );
  if (restoredId) {
    im.selectConversation(restoredId);
    // 无参 /messages 先恢复原路由，已有消息立即可见，再静默刷新。
    if (!route.params.conversationId) {
      await router.replace({ name: 'messages-detail', params: { conversationId: restoredId } });
    } else {
      await restoreDraft(restoredId);
      if (cancelled || restoredId !== activeId.value) return;
      captureUnreadMark(restoredId);
      await syncConversation(restoredId);
    }
  } else if (failed && route.fullPath === '/messages') {
    defaultRestorePending = true;
  }
}, { immediate: true });

watch(() => route.fullPath, (path) => {
  // 离开无参 /messages（全局搜索、通知跳转等）即视为用户接管，不再补做默认恢复。
  if (path !== '/messages') defaultRestorePending = false;
});
watch(() => im.conversations, async (_list, _previous, onCleanup) => {
  if (!defaultRestorePending) return;
  let cancelled = false;
  onCleanup(() => { cancelled = true; });
  // 列表先写入、上次会话随后才从草稿恢复：等这次写入收敛，再决定恢复到哪个会话。
  await im.conversationListApplyQueue;
  if (cancelled || !defaultRestorePending || suppressDefaultRestore || route.fullPath !== '/messages') return;
  const restoredId = resolveConversationId('', im.activeConversationId, im.conversations.map((item) => String(item.conversationId)));
  if (!restoredId) return;
  defaultRestorePending = false;
  im.selectConversation(restoredId);
  await router.replace({ name: 'messages-detail', params: { conversationId: restoredId } });
});

watch(targetUserId, (value) => {
  if (!value) { cancelPrivateLaunch(); return; }
  if (session.initialized) void openPrivateConversation(value);
});

watch(activeId, async (id) => {
  saveScrollPosition();
  if (id) im.selectConversation(id);
  await restoreDraft(id);
  if (id !== activeId.value) return;
  quotedMessage.value = null;
  mentionPanelUserIds.value = new Set();
  mentionPanelOpen.value = false;
  attachMenuOpen.value = false;
  recordKeyword.value = '';
  recordSearchOpen.value = false;
  detailOpen.value = false;
  if (id) {
    captureUnreadMark(id);
    await syncConversation(id);
  }
});

onBeforeUnmount(() => {
  cancelPrivateLaunch();
  saveScrollPosition();
  releaseGroupFilePreview();
  stopGroupFileDownloadSync();
  invalidateGroupFileOperations();
  resizeCleanup?.();
});
</script>

<template>
  <div
    ref="pageEl" class="im-page" :class="{ resizing }"
    :style="{ '--im-list-width': `${listWidth}px` }"
    @click="closeMessageMenu"
  >
    <!-- 会话列表：240–360px 拖拽调宽 -->
    <aside class="im-list">
      <header class="im-list-head">
        <h2>消息</h2>
        <button type="button" class="im-icon-btn" aria-label="从通讯录发起会话" title="从通讯录发起会话" @click="openCreate('private')"><BookUser :size="18" /></button>
      </header>
      <div class="im-filters" role="tablist" aria-label="会话筛选">
        <button v-for="f in LIST_FILTERS" :key="f" type="button" role="tab" class="im-filter-chip" :class="{ active: activeFilter === f }" :aria-selected="activeFilter === f" @click="activeFilter = f">{{ f }}</button>
      </div>
      <label class="im-search"><Search :size="16" /><input v-model="keyword" type="search" aria-label="搜索会话" placeholder="搜索会话" /></label>
      <div class="im-conversations">
        <template v-if="listLoading && !im.conversations.length">
          <div v-for="n in 6" :key="`conv-skeleton-${n}`" class="im-conv" aria-hidden="true">
            <span class="im-skeleton im-skeleton-avatar" />
            <span class="im-conv-copy">
              <span class="im-skeleton im-skeleton-line" style="width: 52%" />
              <span class="im-skeleton im-skeleton-line" style="width: 78%" />
            </span>
          </div>
        </template>
        <template v-else>
          <button v-for="c in filteredConversations" :key="String(c.conversationId)" type="button" class="im-conv" :class="{ active: String(c.conversationId) === activeId, pinned: c.pin }" @click="selectConversation(String(c.conversationId))">
            <HubAvatar :label="c.title" :attachment-id="c.avatarFileId" size="md" :agent="kindOf(c) === 'agent'" />
            <span class="im-conv-copy">
              <span class="im-conv-top"><strong>{{ c.title }}</strong><time>{{ conversationTime(c.lastMessageAt) }}</time></span>
              <span class="im-conv-bottom"><small>{{ lastMessageText(c) }}<em v-if="c.memberCount" class="im-conv-count"> · {{ c.memberCount }}人</em></small><BellOff v-if="c.mute" :size="12" class="im-mute-icon" /><i v-if="c.unreadCount > 0" class="im-unread" :class="{ muted: c.mute }">{{ c.unreadCount > 99 ? '99+' : c.unreadCount }}</i></span>
            </span>
          </button>
          <HubEmpty v-if="!filteredConversations.length" title="没有匹配的会话" :icon="MessageSquare" />
        </template>
      </div>
    </aside>
    <div
      class="im-list-resizer" role="separator" aria-label="调整会话列表宽度"
      aria-orientation="vertical" :aria-valuenow="listWidth" aria-valuemin="240" aria-valuemax="360"
      tabindex="0" @pointerdown="startListResize"
      @keydown.left.prevent="listWidth = Math.max(240, listWidth - 4); saveListPreference()"
      @keydown.right.prevent="listWidth = Math.min(360, listWidth + 4); saveListPreference()"
    />

    <!-- 聊天窗口 弹性 -->
    <section v-if="activeConversation" class="im-chat">
      <header class="im-chat-head">
        <div class="im-chat-title">
          <HubAvatar :label="activeConversation.title" :attachment-id="activeConversation.avatarFileId" size="md" :agent="activeKind === 'agent'" />
          <span><span class="im-chat-name"><h2>{{ activeTitle }}</h2><em v-if="activeKind === 'agent'">AI</em></span><small v-if="activeSubtitle">{{ activeSubtitle }}</small></span>
        </div>
        <div class="im-chat-actions">
          <button
            type="button" class="im-icon-btn im-head-icon"
            :class="{ active: recordSearchOpen }" aria-label="记录搜索"
            @click="recordSearchOpen = !recordSearchOpen"
          >
            <Search :size="16" :stroke-width="2" />
          </button>
          <button
            type="button" class="im-icon-btn im-head-icon"
            :class="{ active: detailOpen }" aria-label="面板切换"
            @click="detailOpen = !detailOpen"
          >
            <PanelRightClose v-if="detailOpen" :size="16" :stroke-width="2" />
            <PanelRightOpen v-else :size="16" :stroke-width="2" />
          </button>
        </div>
      </header>

      <div v-if="recordSearchOpen" class="im-record-search">
        <Search :size="14" :stroke-width="2" />
        <input
          v-model="recordKeyword" type="text"
          placeholder="搜索当前会话的消息记录"
          @keydown.esc="recordSearchOpen = false; recordKeyword = ''"
        />
        <button
          type="button" class="im-icon-btn" aria-label="关闭搜索"
          @click="recordSearchOpen = false; recordKeyword = ''"
        >
          <X :size="14" />
        </button>
      </div>

      <div class="im-stream-wrap">
      <div :key="activeId" ref="messageStream" :data-conversation-id="activeId" class="im-stream" @scroll.passive="updateLatestVisibility">
        <div ref="messageContent" style="display: flow-root">
        <div v-if="im.messageErrors[activeId]" class="im-history-control" role="status">
          <span>{{ im.messageErrors[activeId]?.history ? '历史消息加载失败' : '消息同步失败' }}</span>
          <button type="button" :disabled="im.loadingConversations[activeId] || im.loadingHistory[activeId]" @click="retryMessageLoad">重试</button>
        </div>
        <div v-if="activeMessages.length && im.hasMoreMessages[activeId] !== false" class="im-history-control">
          <button type="button" :disabled="im.loadingConversations[activeId] || im.loadingHistory[activeId]" @click="loadOlderMessages">{{ im.loadingHistory[activeId] ? '正在加载…' : '加载更早消息' }}</button>
        </div>
        <TransitionGroup name="im-message">
        <template v-if="streamItems.length">
          <template v-for="item in streamItems" :key="item.key">
            <!-- 微信式时间分隔条：间隔 >5 分钟的第一条消息前插入 -->
            <div v-if="item.type === 'time'" class="im-time-divider">{{ item.label }}</div>
            <div v-else-if="item.type === 'unread'" class="im-unread-divider"><span>以下为新消息</span></div>
            <article
              v-else
              class="im-row" :class="[item.message.side, { 'group-start': item.head }]"
              :data-message-id="item.message.id"
            >
              <div v-if="item.message.side === 'system'" class="im-system-line">
                <strong>{{ item.message.author }}</strong>
                <span>{{ item.message.body }}</span>
              </div>
              <ImKnowledgeCard
                v-else-if="item.message.knowledgeCard"
                :card="item.message.knowledgeCard"
                :avatar-id="senderAvatar(item.message)"
                :avatar-label="item.message.author"
                @action="(a) => handleCardAction(a.label)"
              />
              <ImProcessCard
                v-else-if="item.message.processCard"
                :card="item.message.processCard"
                :avatar-id="senderAvatar(item.message)"
                :avatar-label="item.message.author"
                @action="handleCardAction(item.message.processCard.actionLabel)"
              />
              <ImBubble
                v-else
                :message="item.message"
                :avatar-id="senderAvatar(item.message)"
                :show-avatar="item.head"
                :quote="resolveQuote(item.message.quotedMessageId)"
                :mention-names="allMentionNames"
                :image-gallery="imageGallery"
                @action="openMessageMenu"
                @attachment="(file) => openAttachment(file, item.message)"
                @quote="jumpToQuoted"
              />
            </article>
          </template>
        </template>
        <div v-else-if="im.loadingConversations[activeId]" key="stream-skeleton" class="im-stream-skeleton" aria-hidden="true">
          <div v-for="n in 3" :key="`stream-skeleton-${n}`" class="im-row group-start">
            <span class="im-skeleton im-skeleton-avatar" />
            <span class="im-skeleton im-skeleton-bubble" :style="{ width: `${36 + n * 14}%` }" />
          </div>
        </div>
        <HubEmpty v-else key="empty-stream" :title="recordKeyword ? `没有包含「${recordKeyword}」的消息` : '暂无消息，说点什么吧'" :icon="MessageSquare" />
        </TransitionGroup>
        <!-- 同步状态放在消息窗口内：加载中用骨架屏占位，离线/异常用一行轻提示 -->
        <div v-if="syncVisible && (!syncLoading || !activeMessages.length)" class="im-stream-tail">
          <div v-if="syncLoading" class="im-row group-start" aria-hidden="true">
            <span class="im-skeleton im-skeleton-avatar" />
            <span class="im-skeleton im-skeleton-bubble" style="width: 40%" />
          </div>
          <div v-else class="im-stream-note" role="status">
            <i class="im-sync-dot" :class="syncTone" />
            <span>{{ syncText }}</span>
            <time v-if="localStatus.offline && syncCachedAt">{{ syncCachedAt }}</time>
            <button v-if="localStatus.pending" type="button" class="im-sync-action" @click="router.push('/settings')">
              待同步 {{ localStatus.pending }}<template v-if="localStatus.conflicts"> · 需处理 {{ localStatus.conflicts }}</template>
            </button>
          </div>
        </div>
        </div>
      </div>
      <Transition name="im-latest">
        <button v-if="awayFromLatest" type="button" class="im-latest-btn" aria-label="回到最新消息" @click="scrollToLatest">
          <ChevronDown :size="15" :stroke-width="2" />回到最新
        </button>
      </Transition>
      </div>

      <footer class="im-composer">
        <div v-if="quotedMessage" class="im-quote-bar">
          <button class="im-quote-card" type="button" @click="jumpToQuoted(quotedMessage.id)">
            <strong>{{ quotedMessage.author }}</strong>
            <em>{{ quotedMessage.body || '[附件]' }}</em>
          </button>
          <button class="im-icon-btn" type="button" aria-label="取消引用" @click="quotedMessage = null">
            <X :size="15" :stroke-width="1.6" />
          </button>
        </div>

        <div class="im-composer-row">
          <div class="im-input-wrap">
            <textarea ref="composerInput" v-model="draft" placeholder="输入消息，@ 可提及成员或 Agent…" :disabled="sending" @input="onDraftInput" @keydown.enter.exact.prevent="sendMessage" />
          </div>
          <div class="im-composer-tools">
          <div class="im-tool-group">
          <div class="im-attach-wrap">
            <button
              type="button" class="im-icon-btn" aria-label="附件"
              :disabled="attachSending" @click.stop="openAttachMenu"
            >
              <Paperclip :size="18" :stroke-width="2" />
            </button>
            <div v-if="attachMenuOpen" class="im-attach-menu" @click.stop>
              <button type="button" @click="pickAttachFile">
                <Image :size="16" :stroke-width="2" />图片
              </button>
              <button type="button" @click="pickAttachFile">
                <FileText :size="16" :stroke-width="2" />文件
              </button>
              <button type="button" @click="openCloudPicker">
                <Cloud :size="16" :stroke-width="2" />云空间
              </button>
              <button type="button" @click="attachMenuOpen = false; showToast('快捷审批即将上线')">
                <Zap :size="16" :stroke-width="2" />快捷审批
              </button>
            </div>
          </div>
          <input ref="attachInput" type="file" hidden @change="handleAttachSelected" />

          <button type="button" class="im-icon-btn im-tool-btn" aria-label="上传图片" title="上传图片" @click="pickAttachFile"><Image :size="18" :stroke-width="1.6" /></button>
          <button type="button" class="im-icon-btn im-tool-btn" aria-label="@提及" title="@提及" @click.stop="insertAtSymbol"><AtSign :size="18" :stroke-width="1.6" /></button>
          <div class="im-input-wrap im-mention-wrap">
            <div v-if="mentionPanelOpen" class="im-mention-panel" @click.stop>
              <button
                v-for="m in mentionCandidates" :key="String(m.memberId)" type="button"
                @click="insertMention(m)"
              >
                <HubAvatar :label="m.displayName" :attachment-id="memberAvatar(m.memberId, m.memberType)" size="xs" />
                {{ m.displayName }}
              </button>
              <p v-if="!mentionCandidates.length" class="im-mention-empty">没有可提及的成员</p>
            </div>
          </div>
          </div>
          <button type="button" class="im-send-btn" :disabled="sending || !draft.trim()" @click="sendMessage"><Send :size="16" />发送</button>
          </div>
        </div>
      </footer>
    </section>

    <section v-else class="im-chat im-chat-empty">
      <HubEmpty title="选择一个会话开始聊天" :icon="MessageSquare">
        <HubButton variant="primary" size="sm" @click="openCreate('private')">新建会话</HubButton>
      </HubEmpty>
    </section>

    <!-- 会话详情：默认收起，避免挤压标准三栏 -->
    <Transition name="im-detail">
    <aside v-if="activeConversation && detailOpen" class="im-detail">
      <div class="im-profile">
        <HubAvatar :label="activeConversation.title" :attachment-id="activeConversation.avatarFileId" size="xl" :agent="activeKind === 'agent'" />
        <strong>{{ activeConversation.title }}</strong>
        <small v-if="activeSubtitle">{{ activeSubtitle }}</small>
      </div>

      <!-- 快捷操作：单色线性图标 + 两字标签，激活态用主色 -->
      <div class="im-quick-actions">
        <button type="button" class="im-quick" @click="recordSearchOpen = true">
          <Search :size="18" :stroke-width="1.6" />
          <span>查找</span>
        </button>
        <button type="button" class="im-quick" :class="{ on: activeConversation.pin }" :disabled="prefUpdating" @click="togglePreference('pin')">
          <Pin :size="18" :stroke-width="1.6" />
          <span>置顶</span>
        </button>
        <button type="button" class="im-quick" :class="{ on: activeConversation.mute }" :disabled="prefUpdating" @click="togglePreference('mute')">
          <BellOff :size="18" :stroke-width="1.6" />
          <span>免打扰</span>
        </button>
        <button v-if="activeKind === 'team' && isGroupOwner" type="button" class="im-quick" @click="openAddMembers">
          <Plus :size="18" :stroke-width="1.6" />
          <span>添加</span>
        </button>
      </div>

      <!-- 群聊：成员 -->
      <section v-if="activeKind === 'team'" class="im-group">
        <h4 class="im-group-title">成员</h4>
        <div class="im-members">
          <span v-for="m in groupMembers.slice(0, 9)" :key="String(m.memberId)" class="im-member" :title="m.displayName">
            <HubAvatar :label="m.displayName" :attachment-id="memberAvatar(m.memberId, m.memberType)" size="sm" :agent="m.memberType === 'AGENT'" />
          </span>
          <button v-if="groupMembers.length > 9" type="button" class="im-member-add" aria-label="查看全部成员" @click="allMembersOpen = true">
            <MoreHorizontal :size="14" :stroke-width="2" />
          </button>
        </div>
      </section>

      <!-- 群聊：公告 -->
      <section v-if="activeKind === 'team'" class="im-group">
        <h4 class="im-group-title">公告</h4>
        <button type="button" class="im-announce" :class="{ empty: !activeDetail?.groupProfile?.noticeText }" @click="openNoticeDetail">
          <span v-if="activeDetail?.groupProfile?.noticeText" class="im-announce-text">{{ activeDetail.groupProfile.noticeText }}</span>
          <span v-else class="im-announce-empty"><FileText :size="16" :stroke-width="2" /></span>
        </button>
      </section>

      <!-- 设置：分组行，单色线性图标 + 值/开关 -->
      <section class="im-group">
        <button v-if="activeKind === 'team' && isGroupOwner" type="button" class="im-row-item" @click="openGroupPanel">
          <UsersRound :size="16" :stroke-width="1.6" class="im-row-icon" />
          <span class="im-row-label">群管理</span>
          <ChevronRight :size="14" :stroke-width="1.6" class="im-row-arrow" />
        </button>
        <button v-if="activeKind === 'team'" type="button" class="im-row-item" @click="openNickname">
          <AtSign :size="16" :stroke-width="1.6" class="im-row-icon" />
          <span class="im-row-label">我的昵称</span>
          <em class="im-row-value">{{ myGroupNickname || '—' }}</em>
          <ChevronRight :size="14" :stroke-width="1.6" class="im-row-arrow" />
        </button>
        <button v-if="activeKind === 'private'" type="button" class="im-row-item" @click="openRemark">
          <FileText :size="16" :stroke-width="1.6" class="im-row-icon" />
          <span class="im-row-label">备注</span>
          <em class="im-row-value">{{ peerMember?.displayName || '—' }}</em>
          <ChevronRight :size="14" :stroke-width="1.6" class="im-row-arrow" />
        </button>
        <div v-if="activeKind === 'team'" class="im-row-item static">
          <UsersRound :size="16" :stroke-width="1.6" class="im-row-icon" />
          <span class="im-row-label">显示成员昵称</span>
          <button
            type="button" class="im-switch" :class="{ on: activeConversation.showMemberNickname !== false }"
            role="switch" :aria-checked="activeConversation.showMemberNickname !== false"
            :disabled="prefUpdating" @click="togglePreference('showMemberNickname')"
          ><i /></button>
        </div>
        <div v-if="activeKind === 'team'" class="im-row-item static">
          <BookUser :size="16" :stroke-width="1.6" class="im-row-icon" />
          <span class="im-row-label">保存到通讯录</span>
          <button
            type="button" class="im-switch" :class="{ on: activeConversation.saveToContacts }"
            role="switch" :aria-checked="Boolean(activeConversation.saveToContacts)"
            :disabled="prefUpdating" @click="togglePreference('saveToContacts')"
          ><i /></button>
        </div>
      </section>

      <!-- AI：快捷提问 -->
      <section v-if="activeKind === 'agent'" class="im-group">
        <h4 class="im-group-title">提问</h4>
        <div class="im-quick-qs">
          <button
            v-for="q in ['我的年假还剩几天？', '差旅报销制度怎么查？', '帮我发起请假申请']" :key="q"
            type="button" class="im-quick-q" @click="draft = q"
          >{{ q }}</button>
        </div>
      </section>

      <!-- 群文件：成功为空时不占位；加载中/失败/有数据时展示 -->
      <section v-if="activeKind === 'team' && (groupFilesLoading || groupFilesError || groupFiles.length)" class="im-group">
        <div class="im-group-head">
          <h4 class="im-group-title">文件<em v-if="groupFiles.length">{{ groupFiles.length }}</em></h4>
          <button v-if="groupFiles.length" ref="groupFilesDialogTrigger" type="button" class="im-group-link" @click="openGroupFilesDialog">查看全部</button>
        </div>
        <div v-if="groupFilesError" class="im-files-error" role="alert">
          <span>{{ groupFilesError }}</span>
          <button type="button" :disabled="groupFilesLoading" @click="retryGroupFiles">{{ groupFilesLoading ? '重试中…' : '重试' }}</button>
        </div>
        <div v-if="groupFilesLoading && !groupFiles.length" class="im-files" :aria-busy="true">
          <span v-for="n in 3" :key="`file-skeleton-${n}`" class="im-skeleton im-skeleton-line" style="height: 40px" />
        </div>
        <div v-else-if="groupFiles.length" class="im-files">
          <button
            v-for="f in groupFiles.slice(0, 4)" :key="String(f.attachmentRefId)" type="button"
            class="im-file-item" @click="downloadGroupFile(f)"
          >
            <span class="im-file-icon"><FileText :size="15" :stroke-width="2" /></span>
            <span class="im-file-copy">
              <strong>{{ f.displayName }}</strong>
              <small>{{ formatSize(f.fileSize) }}</small>
            </span>
          </button>
        </div>
      </section>

      <!-- 危险操作：独立分组 -->
      <section class="im-group">
        <button type="button" class="im-row-item danger" @click="clearConfirmOpen = true">
          <Trash2 :size="16" :stroke-width="1.6" class="im-row-icon" />
          <span class="im-row-label">清空聊天记录</span>
        </button>
        <button
          v-if="activeKind === 'team'" type="button" class="im-row-item danger"
          @click="isGroupOwner ? (dismissConfirmOpen = true) : (leaveConfirmOpen = true)"
        >
          <LogOut :size="16" :stroke-width="1.6" class="im-row-icon" />
          <span class="im-row-label">{{ isGroupOwner ? '解散群聊' : '退出群聊' }}</span>
        </button>
      </section>

      <HubDialog v-if="dismissConfirmOpen" @close="dismissConfirmOpen = false">
        <div class="im-dialog"><h2>解散群聊</h2><p class="im-confirm-text">解散后所有成员都无法继续发送消息，此操作不可撤销。</p><footer class="im-dialog-foot"><HubButton :disabled="dismissing" @click="dismissConfirmOpen = false">取消</HubButton><HubButton variant="danger" :disabled="dismissing" @click="dismissActiveGroup">{{ dismissing ? '解散中…' : '确认解散' }}</HubButton></footer></div>
      </HubDialog>
    </aside>
    </Transition>

    <!-- 新建会话弹窗 -->
    <HubDialog v-if="createOpen" @close="closeCreate">
      <form class="im-dialog" @submit.prevent="submitCreate">
        <header class="im-dialog-head">
          <h2>{{ createMode === 'private' ? '新建私聊' : createMode === 'group' ? '新建群聊' : 'AI 会话' }}</h2>
          <button class="im-icon-btn" type="button" aria-label="关闭" @click="closeCreate">
            <X :size="15" />
          </button>
        </header>
        <div class="im-mode-row">
          <button type="button" :class="{ active: createMode === 'private' }" @click="createMode = 'private'">私聊</button>
          <button type="button" :class="{ active: createMode === 'group' }" @click="createMode = 'group'">群聊</button>
          <button type="button" :class="{ active: createMode === 'agent' }" @click="openCreate('agent')">AI</button>
        </div>

        <section v-if="createMode === 'private'" class="im-dialog-body">
          <span class="im-field-label">选择成员</span>
          <div class="im-member-picker">
            <button
              v-for="contact in selectableContacts" :key="`private-${contact.id}`" type="button"
              class="im-member-row" :class="{ active: createTargetUserId === String(contact.userId) }"
              @click="createTargetUserId = String(contact.userId)"
            >
              <HubAvatar :label="contact.name" :attachment-id="contact.avatarAttachmentRefId" size="sm" />
              <span><strong>{{ contact.remarkName || contact.name }}</strong><small>{{ contactSubtitle(contact) }}</small></span>
            </button>
          </div>
        </section>

        <section v-else-if="createMode === 'group'" class="im-dialog-body">
          <label class="im-field-label">群名称
            <input v-model="createGroupTitle" type="text" placeholder="输入群名称" />
          </label>
          <span class="im-field-label">选择成员（{{ createMemberIds.size }}）</span>
          <div class="im-member-picker">
            <button
              v-for="contact in selectableContacts" :key="`group-${contact.id}`" type="button"
              class="im-member-row" :class="{ active: createMemberIds.has(String(contact.userId)) }"
              @click="createMemberIds = toggleId(createMemberIds, String(contact.userId))"
            >
              <HubAvatar :label="contact.name" :attachment-id="contact.avatarAttachmentRefId" size="sm" />
              <span><strong>{{ contact.remarkName || contact.name }}</strong><small>{{ contactSubtitle(contact) }}</small></span>
            </button>
          </div>
        </section>

        <section v-else class="im-dialog-body">
          <label class="im-field-label">搜索 AI 助手
            <input v-model="agentKeyword" type="text" placeholder="输入关键词" @keydown.enter.prevent="searchAgents" />
          </label>
          <div class="im-member-picker">
            <p v-if="agentSearching" class="im-dialog-note">搜索中…</p>
            <button
              v-for="agent in agentResults" :key="String(agent.agentId)" type="button"
              class="im-member-row" :class="{ active: createAgentId === String(agent.agentId) }"
              @click="createAgentId = String(agent.agentId)"
            >
              <HubAvatar :label="agent.agentName" :attachment-id="agent.avatarAttachmentRefId" size="sm" agent />
              <span><strong>{{ agent.agentName }}</strong><small>{{ agent.agentTypeName || agent.agentType }}</small></span>
            </button>
            <p v-if="!agentSearching && !agentResults.length" class="im-dialog-note">暂无可用 AI 助手</p>
          </div>
        </section>

        <footer class="im-dialog-foot">
          <HubButton variant="secondary" :disabled="createSubmitting" @click="closeCreate">取消</HubButton>
          <HubButton variant="primary" :disabled="createSubmitting" @click="submitCreate">
            {{ createSubmitting ? '创建中…' : '创建' }}
          </HubButton>
        </footer>
      </form>
    </HubDialog>

    <!-- 群管理弹窗（完整版） -->
    <HubDialog v-if="groupPanelOpen" @close="groupPanelOpen = false">
      <form class="im-dialog im-group-dialog" @submit.prevent="saveGroupPanel">
        <header class="im-dialog-head">
          <h2>群管理</h2>
          <button class="im-icon-btn" type="button" aria-label="关闭" @click="groupPanelOpen = false">
            <X :size="15" />
          </button>
        </header>
        <div class="im-mode-row">
          <button type="button" :class="{ active: groupTab === 'profile' }" @click="groupTab = 'profile'">群资料</button>
          <button type="button" :class="{ active: groupTab === 'members' }" @click="groupTab = 'members'">成员（{{ groupMembers.length }}）</button>
          <button type="button" :class="{ active: groupTab === 'notice' }" @click="groupTab = 'notice'">群公告</button>
        </div>

        <section v-if="groupTab === 'profile'" class="im-dialog-body">
          <label class="im-field-label">群名称
            <input v-model="groupTitle" type="text" placeholder="输入群名称" />
          </label>
          <p class="im-dialog-note">群头像与更多设置即将上线</p>
        </section>

        <section v-else-if="groupTab === 'members'" class="im-dialog-body">
          <span class="im-field-label">当前成员（{{ groupMembers.length }}）</span>
          <div class="im-member-picker">
            <div v-for="m in groupMembers" :key="`member-${m.memberId}`" class="im-member-row static">
              <HubAvatar :label="m.displayName" :attachment-id="memberAvatar(m.memberId, m.memberType)" size="sm" :agent="m.memberType === 'AGENT'" />
              <span><strong>{{ m.displayName }}</strong><small>{{ m.memberTypeName || m.memberType }}</small></span>
            </div>
          </div>
          <div class="im-member-actions">
            <template v-if="isGroupOwner"><HubButton variant="secondary" @click="openAddMembers">添加成员</HubButton>
            <HubButton variant="secondary" @click="openRemoveMembers">移除成员</HubButton></template>
          </div>
        </section>

        <section v-else class="im-dialog-body">
          <label class="im-field-label">群公告
            <textarea v-model="groupNotice" rows="4" placeholder="输入群公告，成员进入群聊时可见" />
          </label>
        </section>

        <footer class="im-dialog-foot">
          <HubButton variant="secondary" :disabled="groupSubmitting" @click="groupPanelOpen = false">取消</HubButton>
          <HubButton variant="primary" :disabled="groupSubmitting" @click="saveGroupPanel">
            {{ groupSubmitting ? '保存中…' : '保存' }}
          </HubButton>
        </footer>
      </form>
    </HubDialog>

    <!-- 添加群成员弹窗（画布 8:4881） -->
    <HubDialog v-if="addMembersOpen" @close="addMembersOpen = false">
      <div class="im-dialog im-group-dialog">
        <header class="im-dialog-head">
          <h2>添加群成员</h2>
          <button class="im-icon-btn" type="button" aria-label="关闭" @click="addMembersOpen = false">
            <X :size="15" />
          </button>
        </header>
        <label class="im-search im-dialog-search">
          <Search :size="16" :stroke-width="2" />
          <input v-model="addKeyword" type="text" placeholder="搜索成员" />
        </label>
        <div class="im-dept-row">
          <small class="im-dept-label">部门</small>
          <div class="im-dept-chips">
            <button
              v-for="d in deptOptions" :key="d" type="button"
              class="im-filter-chip" :class="{ active: addDept === d }"
              @click="addDept = d"
            >{{ d }}</button>
          </div>
        </div>
        <div class="im-member-picker im-member-picker-tall">
          <button
            v-for="contact in addCandidates" :key="`add-${contact.id}`" type="button"
            class="im-member-row" :class="{ active: addSelected.has(String(contact.userId)) }"
            @click="addSelected = toggleId(addSelected, String(contact.userId))"
          >
            <HubAvatar :label="contact.name" :attachment-id="contact.avatarAttachmentRefId" size="sm" />
            <span><strong>{{ contact.remarkName || contact.name }}</strong><small>{{ contactSubtitle(contact) }}</small></span>
            <i class="im-check-circle" :class="{ on: addSelected.has(String(contact.userId)) }">
              <Check v-if="addSelected.has(String(contact.userId))" :size="12" :stroke-width="3" />
            </i>
          </button>
          <p v-if="!addCandidates.length" class="im-dialog-note">没有匹配的成员</p>
        </div>
        <footer class="im-dialog-foot im-selected-foot">
          <small class="im-selected-count">已选 {{ addSelected.size }} 人</small>
          <span class="im-dialog-foot-btns">
            <HubButton variant="secondary" :disabled="addSubmitting" @click="addMembersOpen = false">取消</HubButton>
            <HubButton variant="primary" :disabled="addSubmitting || !addSelected.size" @click="submitAddMembers">
              {{ addSubmitting ? '添加中…' : '确定' }}
            </HubButton>
          </span>
        </footer>
      </div>
    </HubDialog>

    <!-- 移除群成员弹窗（画布 8:6233） -->
    <HubDialog v-if="removeMembersOpen" @close="removeMembersOpen = false">
      <div class="im-dialog im-group-dialog">
        <header class="im-dialog-head">
          <h2>移除群成员</h2>
          <button class="im-icon-btn" type="button" aria-label="关闭" @click="removeMembersOpen = false">
            <X :size="15" />
          </button>
        </header>
        <p class="im-confirm-text">移除后，该成员将不再接收本群消息。</p>
        <label class="im-search im-dialog-search">
          <Search :size="16" :stroke-width="2" />
          <input v-model="removeKeyword" type="text" placeholder="搜索成员" />
        </label>
        <div class="im-dept-row">
          <small class="im-dept-label">部门</small>
          <div class="im-dept-chips">
            <button
              v-for="d in removeDeptOptions" :key="d" type="button"
              class="im-filter-chip" :class="{ active: removeDept === d }"
              @click="removeDept = d"
            >{{ d }}</button>
          </div>
        </div>
        <div class="im-member-picker im-member-picker-tall">
          <div v-for="m in removeCandidates" :key="`rm-${m.memberId}`" class="im-member-row static">
            <HubAvatar :label="m.displayName" :attachment-id="memberAvatar(m.memberId, m.memberType)" size="sm" :agent="m.memberType === 'AGENT'" />
            <span><strong>{{ m.displayName }}</strong><small>{{ m.memberTypeName || m.memberType }}</small></span>
            <button
              type="button" class="im-remove-mini"
              :disabled="removingId === String(m.memberId)"
              @click="removeOneMember(m)"
            >{{ removingId === String(m.memberId) ? '移除中…' : '移除' }}</button>
          </div>
          <p v-if="!removeCandidates.length" class="im-dialog-note">没有匹配的成员</p>
        </div>
        <footer class="im-dialog-foot">
          <HubButton variant="secondary" @click="removeMembersOpen = false">关闭</HubButton>
        </footer>
      </div>
    </HubDialog>

    <!-- 退群确认弹窗（画布 8:5409） -->
    <HubDialog v-if="leaveConfirmOpen" @close="leaveConfirmOpen = false">
      <div class="im-dialog">
        <header class="im-dialog-head">
          <h2>退出群聊</h2>
          <button class="im-icon-btn" type="button" aria-label="关闭" @click="leaveConfirmOpen = false">
            <X :size="15" />
          </button>
        </header>
        <p class="im-confirm-text">
          退出「{{ activeConversation?.title }}」后，你将不再接收该群的消息。确定退出吗？
        </p>
        <footer class="im-dialog-foot">
          <HubButton variant="secondary" :disabled="leaveConfirming" @click="leaveConfirmOpen = false">取消</HubButton>
          <HubButton variant="danger" :disabled="leaveConfirming" @click="leaveActiveGroup">
            {{ leaveConfirming ? '退出中…' : '确认退出' }}
          </HubButton>
        </footer>
      </div>
    </HubDialog>

    <!-- 群文件完整列表 -->
    <HubDialog v-if="groupFilesDialogOpen" title-id="im-group-files-title" @close="closeGroupFilesDialog">
      <div class="im-dialog im-group-files-dialog">
        <header class="im-dialog-head">
          <h2 id="im-group-files-title">群文件<em v-if="groupFiles.length" class="im-group-files-total">{{ groupFiles.length }}</em></h2>
          <div class="im-dialog-head-actions">
            <button type="button" class="im-icon-btn" aria-label="刷新群文件" title="刷新群文件" :disabled="groupFilesLoading" @click="refreshGroupFiles">
              <RefreshCw :size="15" :stroke-width="2" :class="{ 'im-group-files-spinning': groupFilesLoading }" />
            </button>
            <button type="button" class="im-icon-btn" aria-label="关闭群文件列表" title="关闭群文件列表" @click="closeGroupFilesDialog">
              <X :size="15" />
            </button>
          </div>
        </header>
        <div v-if="groupFilesError" class="im-files-error" role="alert">
          <span>{{ groupFilesError }}</span>
          <button type="button" :disabled="groupFilesLoading" @click="retryGroupFiles">{{ groupFilesLoading ? '重试中…' : '重试' }}</button>
        </div>
        <div class="im-group-files-body">
          <p v-if="groupFilesLoading && !groupFiles.length" class="im-group-files-state" role="status">正在加载群文件…</p>
          <p v-else-if="!groupFilesLoading && !groupFiles.length && !groupFilesError" class="im-group-files-state">暂无群文件</p>
          <template v-else-if="groupFiles.length">
            <div class="im-group-files-toolbar">
              <label class="im-search im-group-files-search">
                <Search :size="14" :stroke-width="2" />
                <input v-model="groupFilesKeyword" type="search" aria-label="搜索群文件" placeholder="搜索文件名" />
              </label>
              <div class="im-file-type-filters" role="tablist" aria-label="文件类型筛选">
                <button
                  v-for="option in GROUP_FILE_TYPE_OPTIONS" :key="option.value" type="button" role="tab"
                  class="im-filter-chip" :class="{ active: groupFilesType === option.value }"
                  :aria-selected="groupFilesType === option.value" :aria-pressed="groupFilesType === option.value"
                  @click="groupFilesType = option.value"
                >{{ option.label }}</button>
              </div>
            </div>
            <p class="im-group-files-summary" role="status">
              <span>匹配 {{ groupFilesMatched.length }} 个 · 已展示 {{ groupFilesVisible.length }} 个</span>
              <button v-if="groupFilesKeyword || groupFilesType !== 'all'" type="button" class="im-group-link" aria-label="清空文件筛选" @click="clearGroupFileFilters">清空筛选</button>
            </p>
            <div v-if="!groupFilesMatched.length" class="im-group-files-state" role="status">
              无匹配文件
              <button type="button" class="im-group-file-btn" @click="clearGroupFileFilters">清空筛选</button>
            </div>
            <div v-else ref="groupFilesListRef" class="im-group-files-list">
              <div
                v-for="f in groupFilesVisible" :key="String(f.attachmentRefId)" class="im-group-file-row"
                :data-attachment-ref-id="String(f.attachmentRefId)"
              >
                <span class="im-file-icon"><FileText :size="15" :stroke-width="2" /></span>
                <div class="im-group-file-main">
                  <strong :title="f.displayName">{{ f.displayName || '未命名文件' }}</strong>
                  <small>{{ formatSize(f.fileSize) }} · {{ f.uploaderName || '—' }} · {{ groupFileTime(f.createdAt) }}</small>
                </div>
                <div class="im-group-file-actions">
                  <span
                    v-if="groupFileDownloadState(f)" class="im-group-file-status"
                    :class="`is-${groupFileDownloadState(f)!.phase}`"
                    :title="groupFileDownloadState(f)?.error || undefined"
                  >{{ groupFileDownloadLabel(f) }}</span>
                  <button
                    v-if="isPreviewableGroupFile(f)" type="button" class="im-group-file-btn"
                    :aria-label="`预览 ${f.displayName || ''}`" @click="openGroupFilePreview(f)"
                  >预览</button>
                  <button
                    type="button" class="im-group-file-btn" :disabled="groupFileDownloadBusy(f)"
                    @click="downloadGroupFile(f)"
                  >{{ groupFileDownloadState(f)?.phase === 'failed' ? '重试' : '下载' }}</button>
                  <button
                    v-if="canOpenGroupFileLocation(f)" type="button" class="im-group-file-btn"
                    @click="openGroupFileFolder(f)"
                  >打开所在文件夹</button>
                </div>
              </div>
            </div>
            <div v-if="groupFilesHasMore" class="im-group-files-more">
              <button type="button" class="im-group-file-btn" @click="loadMoreGroupFiles">加载更多（剩余 {{ groupFilesMatched.length - groupFilesVisible.length }} 个）</button>
            </div>
          </template>
        </div>
        <footer class="im-dialog-foot">
          <HubButton size="sm" @click="closeGroupFilesDialog">关闭</HubButton>
        </footer>
      </div>
    </HubDialog>

    <!-- 群文件图片预览 -->
    <HubDialog v-if="groupFilePreview" title-id="im-group-file-preview-title" @close="closeGroupFilePreview">
      <div class="im-dialog im-group-file-preview-dialog">
        <header class="im-dialog-head">
          <h2 id="im-group-file-preview-title" :title="groupFilePreview.file.displayName">{{ groupFilePreview.file.displayName || '图片预览' }}</h2>
          <button type="button" class="im-icon-btn" aria-label="关闭图片预览" title="关闭图片预览" @click="closeGroupFilePreview">
            <X :size="15" />
          </button>
        </header>
        <div class="im-group-file-preview-body">
          <p v-if="groupFilePreview.loading" class="im-group-files-state" role="status">正在加载预览…</p>
          <div v-else-if="groupFilePreview.failed" class="im-group-file-preview-error" role="alert">
            <span>{{ groupFilePreview.message || '预览加载失败，请重试' }}</span>
            <button type="button" class="im-group-file-btn" @click="retryGroupFilePreview">重试预览</button>
          </div>
          <img
            v-else-if="groupFilePreview.url" :src="groupFilePreview.url"
            :alt="groupFilePreview.file.displayName || '图片预览'"
            @error="handleGroupFilePreviewImageError"
          />
        </div>
        <footer class="im-dialog-foot">
          <HubButton size="sm" :disabled="groupFileDownloadBusy(groupFilePreview.file)" @click="downloadGroupFile(groupFilePreview.file)">下载文件</HubButton>
          <HubButton size="sm" variant="primary" @click="closeGroupFilePreview">关闭</HubButton>
        </footer>
      </div>
    </HubDialog>

    <!-- 查看全部成员弹窗 -->
    <HubDialog v-if="allMembersOpen" @close="allMembersOpen = false">
      <div class="im-dialog">
        <header class="im-dialog-head">
          <h2>群成员（{{ groupMembers.length }}）</h2>
          <button class="im-icon-btn" type="button" aria-label="关闭" @click="allMembersOpen = false">
            <X :size="15" />
          </button>
        </header>
        <div class="im-member-picker">
          <div v-for="m in groupMembers" :key="`all-${m.memberId}`" class="im-member-row static">
            <HubAvatar :label="m.displayName" :attachment-id="memberAvatar(m.memberId, m.memberType)" size="sm" :agent="m.memberType === 'AGENT'" />
            <span>
              <strong>{{ m.displayName }}</strong>
              <small>{{ m.memberTypeName || (m.memberType === 'AGENT' ? 'AI 助手' : '成员') }}</small>
            </span>
          </div>
        </div>
      </div>
    </HubDialog>

    <!-- 备注编辑弹窗（画布 8:5172） -->
    <HubDialog v-if="remarkOpen" @close="remarkOpen = false">
      <form class="im-dialog" @submit.prevent="saveRemark">
        <header class="im-dialog-head">
          <h2>编辑备注</h2>
          <button class="im-icon-btn" type="button" aria-label="关闭" @click="remarkOpen = false">
            <X :size="15" />
          </button>
        </header>
        <section class="im-dialog-body">
          <label class="im-field-label">备注名
            <input v-model="remarkName" type="text" placeholder="给对方设置备注名" maxlength="20" />
          </label>
          <p class="im-dialog-note">备注仅自己可见，保存后会话列表同步显示</p>
        </section>
        <footer class="im-dialog-foot">
          <div class="im-dialog-foot-btns">
            <HubButton variant="secondary" type="button" :disabled="remarkSaving" @click="remarkOpen = false">取消</HubButton>
            <HubButton variant="primary" type="submit" :disabled="remarkSaving">保存</HubButton>
          </div>
        </footer>
      </form>
    </HubDialog>

    <!-- 群公告详情弹窗（#5 联调：多公告列表 + 群主/管理员可发布） -->
    <HubDialog v-if="noticeDetailOpen" @close="noticeDetailOpen = false">
      <div class="im-dialog">
        <header class="im-dialog-head">
          <h2>群公告</h2>
          <div class="im-dialog-head-actions">
            <button
              v-if="canPublishNotice" type="button" class="im-publish-btn"
              @click="noticePublishOpen = true"
            >发布公告</button>
            <button class="im-icon-btn" type="button" aria-label="关闭" @click="noticeDetailOpen = false">
              <X :size="15" />
            </button>
          </div>
        </header>
        <section class="im-dialog-body">
          <p v-if="noticesLoading" class="im-dialog-note">加载中…</p>
          <template v-else-if="notices.length">
            <div v-for="n in notices" :key="String(n.noticeId)" class="im-notice-card">
              <strong v-if="n.title">{{ n.title }}</strong>
              <p>{{ n.content }}</p>
              <small>{{ n.publisherName }} · {{ noticeTime(n.publishedAt) }}</small>
            </div>
          </template>
          <p v-else class="im-dialog-note">暂无公告</p>
        </section>
      </div>
    </HubDialog>

    <!-- 发布公告弹窗 -->
    <HubDialog v-if="noticePublishOpen" @close="noticePublishOpen = false">
      <form class="im-dialog" @submit.prevent="publishNotice">
        <header class="im-dialog-head">
          <h2>发布公告</h2>
          <button class="im-icon-btn" type="button" aria-label="关闭" @click="noticePublishOpen = false">
            <X :size="15" />
          </button>
        </header>
        <section class="im-dialog-body">
          <label class="im-field-label">标题（可选）
            <input v-model="noticeTitle" type="text" placeholder="公告标题" maxlength="50" />
          </label>
          <label class="im-field-label">内容
            <textarea v-model="noticeContent" rows="4" placeholder="输入公告内容" />
          </label>
        </section>
        <footer class="im-dialog-foot">
          <div class="im-dialog-foot-btns">
            <HubButton variant="secondary" type="button" :disabled="noticePublishing" @click="noticePublishOpen = false">取消</HubButton>
            <HubButton variant="primary" type="submit" :disabled="!noticeContent.trim() || noticePublishing">发布</HubButton>
          </div>
        </footer>
      </form>
    </HubDialog>

    <!-- 本群昵称设置弹窗（#3 联调） -->
    <HubDialog v-if="nicknameOpen" @close="nicknameOpen = false">
      <form class="im-dialog" @submit.prevent="saveNickname">
        <header class="im-dialog-head">
          <h2>本群昵称</h2>
          <button class="im-icon-btn" type="button" aria-label="关闭" @click="nicknameOpen = false">
            <X :size="15" />
          </button>
        </header>
        <section class="im-dialog-body">
          <label class="im-field-label">我在本群的昵称
            <input v-model="nicknameDraft" type="text" placeholder="留空则显示真实姓名" maxlength="20" />
          </label>
          <p class="im-dialog-note">昵称仅在本群对内显示，清空后恢复真实姓名</p>
        </section>
        <footer class="im-dialog-foot">
          <div class="im-dialog-foot-btns">
            <HubButton variant="secondary" type="button" :disabled="nicknameSaving" @click="nicknameOpen = false">取消</HubButton>
            <HubButton variant="primary" type="submit" :disabled="nicknameSaving">保存</HubButton>
          </div>
        </footer>
      </form>
    </HubDialog>

    <!-- 清空聊天记录确认弹窗（#4 联调） -->
    <HubDialog v-if="clearConfirmOpen" @close="clearConfirmOpen = false">
      <div class="im-dialog">
        <header class="im-dialog-head">
          <h2>清空聊天记录</h2>
          <button class="im-icon-btn" type="button" aria-label="关闭" @click="clearConfirmOpen = false">
            <X :size="15" />
          </button>
        </header>
        <section class="im-dialog-body">
          <p class="im-confirm-text">清空后仅删除你视角下的消息记录，不影响其他群成员，且不可恢复。确定清空吗？</p>
        </section>
        <footer class="im-dialog-foot">
          <div class="im-dialog-foot-btns">
            <HubButton variant="secondary" type="button" :disabled="clearing" @click="clearConfirmOpen = false">取消</HubButton>
            <HubButton variant="primary" :disabled="clearing" @click="confirmClearMessages">确认清空</HubButton>
          </div>
        </footer>
      </div>
    </HubDialog>

    <!-- 转发弹窗 -->
    <HubDialog v-if="forwardOpen" @close="forwardOpen = false">
      <div class="im-dialog">
        <header class="im-dialog-head">
          <h2>转发消息</h2>
          <button class="im-icon-btn" type="button" aria-label="关闭" @click="forwardOpen = false">
            <X :size="15" />
          </button>
        </header>
        <section class="im-dialog-body">
          <div v-if="forwardTarget" class="im-forward-preview">
            <strong>{{ forwardTarget.author }}</strong>
            <em>{{ forwardTarget.body || `[文件] ${forwardTarget.attachments[0]?.displayName ?? ''}` }}</em>
          </div>
          <label class="im-dialog-search">
            <Search :size="14" :stroke-width="2" />
            <input v-model="forwardKeyword" type="text" placeholder="搜索会话" />
          </label>
          <div class="im-member-picker">
            <button
              v-for="c in forwardCandidates" :key="`fw-${c.conversationId}`" type="button"
              class="im-member-row" :class="{ active: forwardConversationId === String(c.conversationId) }"
              @click="forwardConversationId = String(c.conversationId)"
            >
              <HubAvatar :label="c.title" :attachment-id="c.avatarFileId" size="sm" :agent="kindOf(c) === 'agent'" />
              <span><strong>{{ c.title }}</strong><small>{{ lastMessageText(c) }}</small></span>
              <Check v-if="forwardConversationId === String(c.conversationId)" :size="15" :stroke-width="2.5" class="im-check" />
            </button>
            <p v-if="!forwardCandidates.length" class="im-dialog-note">没有可转发的会话</p>
          </div>
        </section>
        <footer class="im-dialog-foot">
          <div class="im-dialog-foot-btns">
            <HubButton variant="secondary" type="button" :disabled="forwardSending" @click="forwardOpen = false">取消</HubButton>
            <HubButton variant="primary" :disabled="!forwardConversationId || forwardSending" @click="submitForward">发送</HubButton>
          </div>
        </footer>
      </div>
    </HubDialog>

    <!-- 云空间文件选择面板 -->
    <HubDialog v-if="cloudOpen" @close="cloudOpen = false">
      <div class="im-dialog">
        <header class="im-dialog-head">
          <h2>从云空间发送</h2>
          <button class="im-icon-btn" type="button" aria-label="关闭" @click="cloudOpen = false">
            <X :size="15" />
          </button>
        </header>
        <section class="im-dialog-body">
          <label class="im-dialog-search">
            <Search :size="14" :stroke-width="2" />
            <input v-model="cloudKeyword" type="text" placeholder="搜索文件" />
          </label>
          <div class="im-member-picker">
            <p v-if="cloudLoading" class="im-dialog-note">加载中…</p>
            <button
              v-for="f in filteredCloudFiles" :key="`cloud-${f.attachmentRefId}`" type="button"
              class="im-file-item" :disabled="cloudSending" @click="sendCloudFile(f)"
            >
              <span class="im-file-icon"><FileText :size="15" :stroke-width="2" /></span>
              <span class="im-file-copy">
                <strong>{{ f.displayName }}</strong>
                <small>{{ formatSize(f.fileSize) }}</small>
              </span>
              <Send :size="14" :stroke-width="2" class="im-file-dl" />
            </button>
            <p v-if="!cloudLoading && !filteredCloudFiles.length" class="im-dialog-note">云空间暂无文件</p>
          </div>
        </section>
      </div>
    </HubDialog>

    <!-- 消息操作菜单 -->
    <div
      v-if="menuPos && menuTarget" class="im-msg-menu"
      :style="{ left: `${menuPos.x}px`, top: `${menuPos.y}px` }"
      @click.stop
    >
      <button type="button" @click="runMenuAction('copy')">复制</button>
      <button type="button" @click="runMenuAction('quote')">引用</button>
      <button type="button" @click="runMenuAction('forward')">转发</button>
      <button type="button" class="danger" @click="runMenuAction('delete-or-recall')">
        {{ menuCanRecall ? '撤回' : '删除' }}
      </button>
    </div>

    <HubToast :message="toastMessage" />
  </div>
</template>

<style>
@import '@/styles/messages.css';
</style>
