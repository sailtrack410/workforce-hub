const { randomUUID } = require('node:crypto');

class Downloads {
  constructor(store) { this.store = store; this.active = new Map(); }
  attach(scope, item, metadata = {}) {
    const id = randomUUID();
    const record = { id, direction: 'download', fileName: item.getFilename(), fileSize: item.getTotalBytes(), received: 0, status: 'pending', createdAt: Date.now(), attachmentRefId: metadata.attachmentRefId, savePath: item.getSavePath() };
    const entry = { scope, item, record, savedAt: 0 };
    this.active.set(id, entry);
    const save = () => { this.store.save(scope, id, record); entry.savedAt = Date.now(); };
    save();
    item.on('updated', (_event, state) => {
      record.received = item.getReceivedBytes(); record.fileSize = item.getTotalBytes();
      record.status = state === 'interrupted' ? 'failed' : item.isPaused() ? 'paused' : 'pending';
      if (Date.now() - entry.savedAt > 1000) save();
    });
    item.once('done', (_event, state) => {
      record.received = item.getReceivedBytes();
      record.status = state === 'completed' ? 'done' : state === 'cancelled' ? 'cancelled' : 'failed';
      save(); this.active.delete(id);
      for (const old of this.store.list(scope).filter(row => row.direction === 'download' && row.status === 'done').slice(100)) this.store.discard(scope, old.id);
    });
    return id;
  }
  list(scope) {
    return this.store.list(scope).filter(row => row.direction === 'download').map(row => {
      const live = this.active.get(row.id);
      return live?.scope === scope ? { ...live.record } : { ...row, status: ['pending', 'paused'].includes(row.status) ? 'failed' : row.status };
    });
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
  cancelAll() { for (const { item } of this.active.values()) item.cancel(); }
}
module.exports = { Downloads };
