# morse-bridge

trymorse.ai 챗 화면(`trymorse.ai/chat`)이 보내는 요청을 Bun에서 그대로 보내는 클라이언트입니다.
브라우저와 같은 봉인(sealed) 경로, 같은 요청 본문(시스템 프롬프트, 도구 19개, 옵션), 같은 클라이언트 측 도구 실행 순서를 씁니다.
봉인·전송·도구 코드는 새로 짜지 않고 Morse 웹앱 번들을 Bun에서 그대로 불러 씁니다.

## 파일

| 파일 | 내용 |
|---|---|
| `morse-chat.mjs` | 프롬프트 하나를 보내고, 모델이 부른 도구를 실행해 최종 답을 출력합니다 |
| `globs.mjs` | 번들이 기대하는 브라우저 전역(document, localStorage 등)의 최소 대체물 |
| `browser-system.txt`, `browser-tools.json` | 브라우저가 보낸 평문 본문에서 잡은 시스템 프롬프트와 도구 정의 (날짜 줄만 `{{TODAY}}`) |
| `assets.json` | 필요한 번들 파일 415개의 이름과 sha256 |
| `fetch-assets.mjs` | `assets.json`의 파일을 trymorse.ai에서 받아 해시를 확인하고 `tm/assets/`에 둡니다 |
| `get-jwt.aside.js` | trymorse.ai에 로그인된 Aside 브라우저 프로필에서 15분짜리 JWT를 꺼냅니다 |

번들(`tm/`)과 토큰은 저장소에 넣지 않습니다.

## 실행

1. 번들 받기 (처음 한 번, 이미 있는 파일은 건너뜀)

   ```bash
   bun fetch-assets.mjs
   ```

2. JWT 받기: trymorse.ai에 로그인된 Aside 프로필에 스크립트를 stdin으로 넘깁니다. 토큰은 15분 뒤 만료됩니다.
   Aside가 다른 장비에 있으면 ssh로 넘깁니다.

   ```bash
   ssh <Aside 장비> "aside repl --account u0 --profile <프로필ID>" < get-jwt.aside.js | grep -a -o 'JWT:eyJ[A-Za-z0-9._-]*' | cut -c5- > /tmp/tm-jwt.txt
   ```

3. 보내기 (모델 기본값 `deepseek-v4.1-flash-1017`)

   ```bash
   TM_TOKEN=$(cat /tmp/tm-jwt.txt) bun morse-chat.mjs "지금 서울 마포구 상암동의 현재 날씨와 기온을 알려줘."
   ```

   진행 상황(요청 번호, `x-funding`, 도구 호출)은 stderr로, 최종 답은 stdout으로 나옵니다.
   `DUMP_DIR=<디렉터리>`를 주면 요청마다 평문 본문을 `req-<n>.json`으로 저장합니다.

## 브라우저와 같은지 확인한 방법

브라우저 새 채팅에서 같은 질문을 보낼 때 봉인 직전의 평문 본문을 잡아, `DUMP_DIR`로 저장한 첫 요청과 비교했습니다.
두 본문은 바이트 단위로 같았습니다. 도구 결과를 붙인 두 번째 요청은 구조와 옵션이 같고,
모델이 매번 다르게 고르는 도구 인자와 호출 ID만 다릅니다.

## 알아 둘 점

- Morse가 웹앱을 다시 배포하면 번들 파일 이름이 바뀝니다. 이 클라이언트는 `assets.json`의 옛 파일과 그 안의 내부 export 이름(`client`의 `Xl`·`Ql`, `tools`의 `f`·`r`)에 묶여 있습니다. 서버가 옛 번들의 요청을 거절하거나 CDN에서 옛 파일이 사라지면 번들을 새로 잡아 이 이름들을 다시 찾아야 합니다.
- Free 계정은 하루 15건까지이고 00:00 UTC에 초기화됩니다. 넘으면 `daily_limit_reached (HTTP 429)`로 멈춥니다. 브라우저 채팅과 같은 계정 한도를 씁니다.
- Free 플랜에 포함된 모델은 크레딧 없이 응답합니다(`x-funding: included`). `-tee` 모델처럼 크레딧이 필요한 모델은 잔액이 없으면 `insufficient_balance`로 거절됩니다.
- 챗 화면을 프로그램으로 쓰는 것은 Morse 약관상 계정 제재 사유가 될 수 있습니다.
