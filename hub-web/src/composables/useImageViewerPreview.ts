import { ref } from 'vue';
import { fetchImImageUrl, requestImAttachmentUrl, type ImImageRef } from '@/services/imImage';

export function useImageViewerPreview() {
  const previewUrl = ref('');
  const previewFailed = ref(false);
  let generation = 0;
  function resetPreview() {
    generation++;
    previewUrl.value = '';
    previewFailed.value = false;
  }
  function rejectPreview() {
    resetPreview();
    previewFailed.value = true;
  }
  async function loadPreview(image: ImImageRef, retry = false) {
    const attempt = ++generation;
    previewFailed.value = false;
    try {
      const url = retry ? await requestImAttachmentUrl(image, 'PREVIEW') : await fetchImImageUrl(image, 'PREVIEW');
      if (attempt === generation) previewUrl.value = url;
    } catch {
      if (attempt === generation) rejectPreview();
    }
  }
  return { previewUrl, previewFailed, loadPreview, resetPreview, rejectPreview };
}
