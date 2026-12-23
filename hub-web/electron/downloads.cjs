const { randomUUID } = require('node:crypto');
const RETRY_CANCEL_TIMEOUT_MS = 2000;

function waitForDone(entry, timeoutMs) {
  if (entry.ended) return Promise.resolve(true);
  return new Promise(resolve => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true; resolve(false);
    }, timeoutMs);
    entry.done.then(() => {
      if (settled) return;
      settled = true; clearTimeout(timer); resolve(true);
    });
  });
}

class Downloads {
  constructor(store) { this.store = store; this.active = new Map(); }
  attach(scope, item, metadata = {}) {
    let id = randomUUID();
    let record = { id, direction: 'download', fileName: item.getFilename(), fileSize: item.getTotalBytes(), received: 0, status: 'pending', createdAt: Date.now(), attachmentRefId: metadata.attachmentRefId, savePath: item.getSavePath(), retryCount: 0 };
    if (metadata.retryOf) {
      const existing = this.store.list(scope).find(row => row.id === metadata.retryOf && row.direction === 'download');
      if (!existing) throw new Error('下载任务不存在，请重新下载');
      if (this.active.has(existing.id)) throw new Error('旧下载任务仍在运行，请稍后重试');
      if (existing.status === 'done') throw new Error('该下载已完成');
      if (existing.status === 'cancelled') throw new Error('下载任务不可用，请重新下载');
      id = existing.id;
      record = {
        ...existing, id, direction: 'download', fileName: item.getFilename(), fileSize: item.getTotalBytes(), received: 0, status: 'pending',
        createdAt: existing.createdAt ?? Date.now(), attachmentRefId: metadata.attachmentRefId ?? existing.attachmentRefId, savePath: item.getSavePath(),
        retryCount: (Number.isInteger(existing.retryCount) ? existing.retryCount : 0) + 1,
      };
      delete record.error;
      delete record.completedAt;
    }
    const entry = { scope, item, record, savedAt: 0, ended: false, retired: false, lastError: null };
    entry.done = new Promise(resolve => { entry.resolveDone = resolve; });
    this.active.set(id, entry);
    // 读取时合并未落盘的写入，避免首存失败或结束回调写盘失败时显示与磁盘不一致。
    const save = () => {
      try {
        this.store.save(scope, id, record);
        entry.savedAt = Date.now();
        entry.lastError = null;
        return null;
      } catch (error) {
        entry.lastError = error;
        return error;
      }
    };
    const error = save();
    if (error) {
      this.active.delete(id);
      throw error;
    }
    item.on('updated', (_event, state) => {
      if (this.active.get(id) !== entry || entry.retired) return;
      record.received = item.getReceivedBytes(); record.fileSize = item.getTotalBytes();
      record.status = state === 'interrupted' ? 'failed' : item.isPaused() ? 'paused' : 'pending';
      if (Date.now() - entry.savedAt > 1000) save();
    });
    item.once('done', (_event, state) => {
      entry.ended = true; entry.resolveDone();
      if (this.active.get(id) !== entry) return;
      const finalStatus = state === 'completed' ? 'done' : state === 'cancelled' ? 'cancelled' : 'failed';
      if (!entry.retired || finalStatus === 'done') {
        record.received = item.getReceivedBytes();
        record.savePath = item.getSavePath?.() ?? record.savePath;
        record.status = finalStatus;
        if (finalStatus === 'done') record.completedAt = Date.now(); else delete record.completedAt;
        save();
      }
      this.active.delete(id);
      const doneTime = row => Number(row.completedAt ?? row.updatedAt ?? row.createdAt ?? 0) || 0;
      const completed = this.store.list(scope).filter(row => row.direction === 'download' && row.status === 'done')
        .sort((a, b) => (doneTime(b) - doneTime(a)) || String(b.id).localeCompare(String(a.id)));
      for (const old of completed.slice(100)) this.store.discard(scope, old.id);
    });
    return id;
  }
  async prepareRetry(scope, id, { timeoutMs = RETRY_CANCEL_TIMEOUT_MS } = {}) {
    const entry = this.active.get(id);
    if (entry) {
      if (entry.scope !== scope) throw new Error('下载任务不可用，请重新下载');
      if (entry.record.status !== 'failed') throw new Error('仅下载失败的传输可以重试');
      entry.retired = true;
      entry.record.status = 'failed';
      this.store.save(scope, id, entry.record);
      if (!entry.ended) {
        entry.item.cancel();
        if (!(await waitForDone(entry, timeoutMs))) throw new Error('旧下载任务未结束，请稍后重试');
      }
      if (this.active.get(id) === entry) this.active.delete(id);
      if (entry.record.status === 'done') throw new Error('该下载已完成');
      this.store.save(scope, id, { ...entry.record, status: 'failed' });
      return;
    }
    const row = this.list(scope).find(row => row.id === id && row.direction === 'download');
    if (!row) throw new Error('下载任务不存在，请重新下载');
    if (row.status === 'done') throw new Error('该下载已完成');
    if (row.status !== 'failed') throw new Error('下载任务不可用，请重新下载');
  }
  markRetryTimeout(scope, id) {
    const row = this.list(scope).find(row => row.id === id && row.direction === 'download');
    if (!row || row.status !== 'failed' || this.active.has(id)) return;
    this.store.save(scope, id, { ...row, status: 'failed', error: '下载启动超时，请重试' });
  }
  list(scope) {
    const stored = this.store.list(scope).filter(row => row.direction === 'download');
    const rows = stored.map(row => {
      const live = this.active.get(row.id);
      return live?.scope === scope ? { ...live.record } : { ...row, status: ['pending', 'paused'].includes(row.status) ? 'failed' : row.status };
    });
    // 未落盘的活跃记录优先显示，避免磁盘状态滞后于内存状态。
    for (const [id, live] of this.active) {
      if (live.scope !== scope) continue;
      const index = rows.findIndex(row => row.id === id);
      if (index >= 0) rows[index] = { ...live.record };
      else rows.push({ ...live.record });
    }
    return rows.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  }
  control(scope, id, action) {
    const entry = this.active.get(id);
    if (!entry || entry.scope !== scope) throw new Error('传输已结束，请重试');
    if (action === 'pause') { entry.item.pause(); entry.record.status = 'paused'; }
    else if (action === 'resume' && entry.item.canResume()) { entry.item.resume(); entry.record.status = 'pending'; }
    else if (action === 'cancel') entry.item.cancel();
    else throw new Error('传输无法继续，请重试');
    this.store.save(scope, id, entry.record);
  }
  completed(scope, id) {
    const row = this.list(scope).find(row => row.id === id && row.status === 'done');
    if (!row) throw new Error('下载文件不可用');
    return row.savePath;
  }
  discard(scope, id) {
    if (this.active.has(id)) throw new Error('请先取消传输');
    this.store.discard(scope, id);
  }
  cancelAll() {
    for (const entry of this.active.values()) {
      if (entry.record.status === 'failed') {
        entry.retired = true;
        entry.record.status = 'failed';
        this.store.save(entry.scope, entry.record.id, entry.record);
      }
      entry.item.cancel();
    }
  }
}
module.exports = { Downloads };
