// worker/ 를 배포한 뒤 출력되는 실제 workers.dev 주소로 바꿔주세요.
const WORKER_URL = 'https://youtube-downloader-proxy.YOUR-SUBDOMAIN.workers.dev';

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
}

const form = document.getElementById('download-form');
const submitBtn = document.getElementById('submit-btn');
const statusEl = document.getElementById('status');

function setStatus(message, type) {
  statusEl.textContent = message;
  statusEl.className = `status ${type || ''}`.trim();
}

function sanitizeFilename(name) {
  return name.replace(/[\\/:*?"<>|]/g, '_').trim();
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();

  const url = document.getElementById('url').value.trim();
  const format = document.getElementById('format').value;
  const rawFilename = document.getElementById('filename').value.trim();

  if (!url || !rawFilename) {
    setStatus('링크와 파일명을 모두 입력해주세요.', 'error');
    return;
  }

  if (WORKER_URL.includes('YOUR-SUBDOMAIN')) {
    setStatus('script.js의 WORKER_URL을 배포한 Cloudflare Worker 주소로 먼저 설정해주세요.', 'error');
    return;
  }

  const filename = sanitizeFilename(rawFilename) || 'download';

  submitBtn.disabled = true;
  setStatus('변환 중입니다. 파일 크기에 따라 시간이 걸릴 수 있어요...', 'loading');

  try {
    const response = await fetch(WORKER_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, format }),
    });

    if (!response.ok) {
      let message = '다운로드에 실패했습니다.';
      try {
        const data = await response.json();
        if (data && data.error) message = data.error;
      } catch {
        // ignore json parse error
      }
      throw new Error(message);
    }

    const blob = await response.blob();
    const objectUrl = URL.createObjectURL(blob);

    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = `${filename}.${format}`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(objectUrl);

    setStatus('다운로드가 완료되었습니다!', 'success');
  } catch (err) {
    setStatus(err.message || '오류가 발생했습니다.', 'error');
  } finally {
    submitBtn.disabled = false;
  }
});
