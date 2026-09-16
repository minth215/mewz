# YouTube 다운로더

유튜브 링크를 입력하면 MP3(음성) 또는 MP4(영상)로 변환해서 다운로드할 수 있는 웹 서비스입니다. 아이패드 등에서 PWA(홈 화면 추가)로 사용할 수 있습니다.

## 구조

개인 저용량 사용(하루 수 회)을 전제로, 직접 서버(VPS)를 띄우지 않고 **RapidAPI + Cloudflare Worker** 조합으로 동작합니다.

```
브라우저(아이패드 등)
   │  GitHub Pages에서 정적 파일 로드 (public/)
   ▼
public/script.js
   │  POST { url, format }
   ▼
Cloudflare Worker (worker/)   ← RapidAPI 키를 시크릿으로 보관, CORS 처리
   │  RapidAPI 호출 후 변환된 파일을 스트리밍으로 전달
   ▼
RapidAPI (유튜브 mp3/mp4 변환 API, 제3자 서비스)
```

- `public/` — GitHub Pages로 배포되는 정적 프론트엔드 (링크 입력, 형식 선택, 파일명 입력 폼)
- `worker/` — RapidAPI 키를 감추기 위한 Cloudflare Worker 프록시. 자세한 배포 방법은 [`worker/README.md`](worker/README.md) 참고

## 최초 설정 (한 번만)

1. **RapidAPI 구독**: RapidAPI에서 유튜브 mp3/mp4 변환 API를 구독하고 키를 발급받습니다.
2. **Worker 배포**: [`worker/README.md`](worker/README.md) 안내에 따라 Cloudflare Worker를 배포하고, RapidAPI 키를 시크릿으로 등록합니다.
3. **프론트엔드 연결**: `public/script.js`의 `WORKER_URL` 상수를 배포된 Worker 주소로 바꿉니다.
4. **GitHub Pages 활성화**: 저장소 Settings → Pages → Source를 **"GitHub Actions"**로 설정합니다. 이후 `main` 브랜치에 푸시하면 `.github/workflows/deploy-pages.yml`이 자동으로 `public/`을 배포합니다.

## 로컬에서 프론트엔드만 미리보기

```bash
npx serve public
```

(RapidAPI/Worker 연동 없이 화면 UI만 확인할 때 사용)

## 주의사항

- RapidAPI는 무료 요금제라도 초과 사용 시 자동 과금될 수 있으니, RapidAPI 대시보드에서 사용량 한도(하드 리밋)를 걸어두는 것을 권장합니다.
- 유튜브 정책 변경으로 RapidAPI 쪽 변환 API가 예고 없이 중단되거나 응답 형식이 바뀔 수 있습니다. `worker/wrangler.toml`의 `RAPIDAPI_*` 값으로 조정하거나 `worker/src/index.js`를 API 문서에 맞게 수정하세요.
- 저작권이 있는 콘텐츠를 다운로드할 경우 해당 콘텐츠의 이용 약관 및 저작권법을 준수해야 합니다. 개인적인 용도로만 사용하세요.
