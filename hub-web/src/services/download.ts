export async function downloadFile(url: string, metadata?: { attachmentRefId: string; retryOf?: string }) {
  if (window.workforceDesktop) await window.workforceDesktop.download(url, metadata);
  else window.open(url, '_blank', 'noopener');
}
