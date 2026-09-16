# YouTube 다운로더 프록시 (Cloudflare Worker)

GitHub Pages(정적 사이트)에서 RapidAPI 키를 노출하지 않기 위한 프록시입니다. 프론트엔드는 이 Worker에만 요청을 보내고, Worker가 RapidAPI를 호출해 변환된 파일을 대신 받아서 스트리밍으로 돌려줍니다.

## 1. RapidAPI 구독 및 키 발급

1. [RapidAPI](https://rapidapi.com)에서 유튜브 mp3/mp4 변환 API를 구독합니다.
2. 구독한 API 상세 페이지의 **"Code Snippets"** 탭에서 요청 방식(GET/POST 경로, 필요한 쿼리 파라미터)과 응답 JSON 구조를 확인하세요.
   - ⚠️ 이 프로젝트는 `wrangler.toml`에 **`youtube-mp36.p.rapidapi.com`** (자주 쓰이는 mp3 변환 API)의 응답 형태를 기본값으로 가정해 두었습니다. 실제 구독한 API의 요청/응답 구조가 다르면 반드시 `wrangler.toml`의 `RAPIDAPI_MP3_*` 값을 실제 문서에 맞게 수정해야 합니다.
   - mp4는 API마다 방식 차이가 커서 기본값을 채워두지 않았습니다. `wrangler.toml`의 `RAPIDAPI_MP4_*` 주석을 해제하고 값을 채워주세요.
   - 만약 API가 GET+단일 응답이 아니라 POST로 변환 작업을 생성하는 방식이라면, `src/index.js`의 `resolveDownloadLink` 함수를 해당 API 방식에 맞게 직접 수정해야 합니다.

## 2. Cloudflare 계정 준비

무료 Cloudflare 계정이면 충분합니다 (Workers 무료 티어: 1일 10만 요청).

## 3. 배포

```bash
cd worker
npm install
npx wrangler login          # 최초 1회, 브라우저에서 Cloudflare 로그인
npm run secret:rapidapi     # RapidAPI 키 입력 (RapidAPI 대시보드의 X-RapidAPI-Key 값)
npm run deploy
```

배포가 끝나면 `https://youtube-downloader-proxy.<your-subdomain>.workers.dev` 형태의 URL이 출력됩니다. 이 URL을 `public/script.js`의 `WORKER_URL` 상수에 넣어주세요.

## 4. 설정값 변경 시

`wrangler.toml`의 `[vars]` 값을 바꾼 뒤 `npm run deploy`로 다시 배포하면 됩니다. `RAPIDAPI_KEY`처럼 민감한 값은 `wrangler secret put`으로만 등록하고 `wrangler.toml`에는 절대 적지 마세요.

## 5. CORS

`ALLOWED_ORIGIN` 값(`wrangler.toml`)이 실제 GitHub Pages 주소(`https://minth215.github.io`)와 다르면 브라우저에서 CORS 에러가 납니다.
