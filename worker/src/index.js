const ALLOWED_HOSTS = ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be'];

function extractVideoId(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;

  const host = url.hostname.toLowerCase();
  if (!ALLOWED_HOSTS.includes(host)) return null;

  let id = null;
  if (host === 'youtu.be') {
    id = url.pathname.slice(1).split('/')[0];
  } else if (url.pathname === '/watch') {
    id = url.searchParams.get('v');
  } else {
    const shortsMatch = url.pathname.match(/^\/shorts\/([\w-]+)/);
    if (shortsMatch) id = shortsMatch[1];
  }

  return id && /^[\w-]{11}$/.test(id) ? id : null;
}

function getByPath(obj, path) {
  return path.split('.').reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);
}

function jsonResponse(body, status, corsHeaders) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

// 여러 RapidAPI 유튜브 변환 API가 공통적으로 쓰는 패턴(GET 요청 -> JSON 응답의
// 특정 필드에 다운로드 링크, 비동기 변환 시 status 필드로 진행 여부 표시)을
// 가정한 범용 어댑터. 실제로 구독한 API의 응답 구조가 다르면 wrangler.toml의
// RAPIDAPI_{MP3,MP4}_* 값만 바꿔주면 되고, 구조 자체가 다르면(예: POST로 잡을
// 생성해야 하는 API) 이 함수를 해당 API의 방식에 맞게 수정해야 한다.
async function resolveDownloadLink(videoId, format, env) {
  const prefix = format.toUpperCase();
  const host = env[`RAPIDAPI_${prefix}_HOST`];
  if (!host) {
    throw new Error(`${format.toUpperCase()} 변환용 RapidAPI가 아직 설정되지 않았습니다.`);
  }

  const path = env[`RAPIDAPI_${prefix}_PATH`] || '/dl';
  const idParam = env[`RAPIDAPI_${prefix}_ID_PARAM`] || 'id';
  const linkField = env[`RAPIDAPI_${prefix}_LINK_FIELD`] || 'link';
  const statusField = env[`RAPIDAPI_${prefix}_STATUS_FIELD`] || 'status';
  const okValue = env[`RAPIDAPI_${prefix}_STATUS_OK_VALUE`] || 'ok';

  const apiUrl = `https://${host}${path}?${encodeURIComponent(idParam)}=${encodeURIComponent(videoId)}`;
  const maxAttempts = 8;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const res = await fetch(apiUrl, {
      headers: {
        'X-RapidAPI-Key': env.RAPIDAPI_KEY,
        'X-RapidAPI-Host': host,
      },
    });

    if (!res.ok) {
      throw new Error(`변환 API 호출에 실패했습니다. (HTTP ${res.status})`);
    }

    const data = await res.json();
    const status = getByPath(data, statusField);
    const link = getByPath(data, linkField);

    if (link && (status === undefined || status === okValue)) {
      return link;
    }

    await new Promise((resolve) => setTimeout(resolve, 2000));
  }

  throw new Error('변환 시간이 초과되었습니다. 잠시 후 다시 시도해주세요.');
}

export default {
  async fetch(request, env) {
    const allowedOrigin = env.ALLOWED_ORIGIN || 'https://minth215.github.io';
    const corsHeaders = {
      'Access-Control-Allow-Origin': allowedOrigin,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    if (request.method !== 'POST') {
      return jsonResponse({ error: 'Method Not Allowed' }, 405, corsHeaders);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: '잘못된 요청입니다.' }, 400, corsHeaders);
    }

    const { url, format } = body || {};
    if (format !== 'mp3' && format !== 'mp4') {
      return jsonResponse({ error: 'mp3 또는 mp4 형식만 지원합니다.' }, 400, corsHeaders);
    }

    const videoId = typeof url === 'string' ? extractVideoId(url) : null;
    if (!videoId) {
      return jsonResponse({ error: '유효한 유튜브 링크를 입력해주세요.' }, 400, corsHeaders);
    }

    if (!env.RAPIDAPI_KEY) {
      return jsonResponse({ error: '서버에 RAPIDAPI_KEY가 설정되어 있지 않습니다.' }, 500, corsHeaders);
    }

    try {
      const downloadLink = await resolveDownloadLink(videoId, format, env);
      const mediaRes = await fetch(downloadLink);

      if (!mediaRes.ok || !mediaRes.body) {
        return jsonResponse({ error: '변환된 파일을 가져오지 못했습니다.' }, 502, corsHeaders);
      }

      const contentType = format === 'mp3' ? 'audio/mpeg' : 'video/mp4';
      return new Response(mediaRes.body, {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': contentType },
      });
    } catch (err) {
      return jsonResponse({ error: err.message || '다운로드 중 오류가 발생했습니다.' }, 502, corsHeaders);
    }
  },
};
