const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const ffmpegPath = require('ffmpeg-static');

const app = express();
const PORT = process.env.PORT || 3000;
const TMP_DIR = path.join(__dirname, 'tmp');
const YT_DLP_BIN = process.env.YT_DLP_PATH || 'yt-dlp';

fs.mkdirSync(TMP_DIR, { recursive: true });

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// 서버 시작 시 yt-dlp 설치 여부 확인 (없으면 다운로드 기능이 동작하지 않으므로 경고)
execFile(YT_DLP_BIN, ['--version'], (err) => {
  if (err) {
    console.warn(
      `[경고] yt-dlp 실행 파일을 찾을 수 없습니다 ("${YT_DLP_BIN}"). ` +
        '다운로드 기능을 사용하려면 yt-dlp를 설치하고 PATH에 등록하세요. (예: pip install yt-dlp)'
    );
  }
});

function isValidYoutubeUrl(str) {
  let url;
  try {
    url = new URL(str);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  const allowedHosts = ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be'];
  return allowedHosts.includes(host);
}

function cleanupFiles(dir, id) {
  fs.readdir(dir, (err, files) => {
    if (err) return;
    for (const file of files) {
      if (file.startsWith(id + '.')) {
        fs.unlink(path.join(dir, file), () => {});
      }
    }
  });
}

app.post('/api/download', (req, res) => {
  const { url, format } = req.body || {};

  if (typeof url !== 'string' || !isValidYoutubeUrl(url)) {
    return res.status(400).json({ error: '유효한 유튜브 링크를 입력해주세요.' });
  }
  if (format !== 'mp3' && format !== 'mp4') {
    return res.status(400).json({ error: '지원하지 않는 형식입니다. mp3 또는 mp4만 가능합니다.' });
  }

  const id = crypto.randomUUID();
  const outputTemplate = path.join(TMP_DIR, `${id}.%(ext)s`);

  const args =
    format === 'mp3'
      ? [
          '--no-playlist',
          '-x',
          '--audio-format', 'mp3',
          '--audio-quality', '0',
          '--ffmpeg-location', ffmpegPath,
          '-o', outputTemplate,
          url,
        ]
      : [
          '--no-playlist',
          '-f', 'bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/best',
          '--merge-output-format', 'mp4',
          '--ffmpeg-location', ffmpegPath,
          '-o', outputTemplate,
          url,
        ];

  const child = spawn(YT_DLP_BIN, args);

  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  child.on('error', (err) => {
    console.error('yt-dlp 실행 오류:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: '서버에 yt-dlp가 설치되어 있지 않거나 실행할 수 없습니다.' });
    }
  });

  child.on('close', (code) => {
    if (code !== 0) {
      console.error(`yt-dlp 종료 코드 ${code}\n${stderr}`);
      if (!res.headersSent) {
        res.status(502).json({ error: '영상을 다운로드하지 못했습니다. 링크를 확인해주세요.' });
      }
      cleanupFiles(TMP_DIR, id);
      return;
    }

    fs.readdir(TMP_DIR, (err, files) => {
      if (err) {
        console.error(err);
        if (!res.headersSent) res.status(500).json({ error: '파일을 찾을 수 없습니다.' });
        return;
      }
      const resultFile = files.find((f) => f.startsWith(id + '.'));
      if (!resultFile) {
        if (!res.headersSent) res.status(500).json({ error: '변환된 파일을 찾을 수 없습니다.' });
        return;
      }

      const filePath = path.join(TMP_DIR, resultFile);
      const contentType = format === 'mp3' ? 'audio/mpeg' : 'video/mp4';
      res.setHeader('Content-Type', contentType);

      const stream = fs.createReadStream(filePath);
      stream.pipe(res);

      const cleanup = () => cleanupFiles(TMP_DIR, id);
      stream.on('close', cleanup);
      stream.on('error', cleanup);
      res.on('close', cleanup);
    });
  });
});

const server = app.listen(PORT, () => {
  console.log(`서버가 http://localhost:${PORT} 에서 실행 중입니다.`);
});

// 유튜브 다운로드는 시간이 걸릴 수 있으므로 넉넉한 타임아웃을 둔다.
server.timeout = 10 * 60 * 1000;
