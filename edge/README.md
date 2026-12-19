# SYU Taxi 프런트엔드 운영

`syu-taxi.singhic.xyz`의 요청만 Cloudflare Worker를 거쳐 서울 리전의 비공개 Cloud Run 서비스 `syu-taxi-fe`로 전달한다. 브라우저는 같은 도메인으로 API를 호출한다. Next.js는 빌드 시 지정한 기존 Spring 서버로 `/api/*`와 `/logout`을 전달한다.

## 애플리케이션 배포

- `main`의 CI에서 포맷, 린트, 타입, 테스트, 빌드가 통과하면 GitHub Actions가 소스 배포를 실행한다. 저장소 변수 `CLOUD_RUN_DEPLOY_ENABLED`를 `false`로 바꾸면 후속 배포가 멈춘다.
- 저장소 시크릿 `TAXI_BACKEND_ORIGIN`은 경로나 인증 정보가 없는 HTTPS 주소다. 값을 변경하면 다시 빌드해야 한다. `NEXT_PUBLIC_API_BASE_URL`은 비워 둔다.
- 배포 인증은 이 저장소의 `main` 브랜치와 CI 워크플로에 한정한 Workload Identity Federation을 사용한다. 빌드와 런타임 계정을 분리한다. Cloud Run의 인증 없는 호출은 허용하지 않는다.

## Worker 배포와 검증

Worker를 바꿀 때만 별도로 배포한다. `wrangler.jsonc.example`의 두 URL은 Cloud Run의 동일한 서비스 주소로 맞춘다. 인증은 배포한 Worker ID에 한정하고 호출 계정에는 해당 서비스의 호출 권한만 부여한다.

1. 최초 전환 전에는 `syu-taxi-check.singhic.xyz`를 임시 사용자 지정 도메인으로 사용한다. 스테이징은 GET과 HEAD만 허용한다. 운영 전환 후 스테이징을 다시 열려면 별도 Worker와 별도 호출 신원을 사용한다.
2. 첫 화면, 로그인, 모집 목록과 정적 파일의 응답을 확인한다. `GET /api/csrf`에서 토큰과 쿠키 발급, 세션 없는 `GET /api/posts`에서 401을 확인한다. `/api/__edge-check`는 API를 호출하지 않고 빈 404를 반환한다. API 응답은 캐시하지 않는다.
3. 운영 설정의 `PUBLIC_HOST`는 `syu-taxi.singhic.xyz`, 경로는 `syu-taxi.singhic.xyz/*`, 영역은 `singhic.xyz`로 지정한다. 기존 Taxi CNAME의 대상은 보존하고 프록시만 켠다. 임시 도메인은 검증 후 해제한다.

## 복구

새 버전에 문제가 있으면 자동 배포를 멈추고 Cloud Run에서 이전 정상 리비전으로 트래픽을 돌린다. Worker 또는 Cloud Run 경로 전체를 우회해야 하면 Vercel의 운영 도메인과 인증서를 확인한 뒤 Cloudflare DNS에서 기존 `syu-taxi` CNAME 하나만 DNS 전용으로 되돌린다. HTTPS와 위의 페이지 및 API를 다시 확인한다. 다른 레코드와 백엔드는 변경하지 않는다.
