# morse-bridge

trymorse.ai 챗 화면(`trymorse.ai/chat`)이 보내는 요청을 Bun에서 그대로 보내는 클라이언트입니다.
브라우저와 같은 봉인(sealed) 경로, 같은 요청 본문(시스템 프롬프트, 도구 19개, 옵션), 같은 클라이언트 측 도구 실행 순서를 씁니다.
봉인·전송·도구 코드는 새로 짜지 않고 Morse 웹앱 번들을 Bun에서 그대로 불러 씁니다.

## 파일

| 파일 | 내용 |
|---|---|
| `morse-chat.mjs` | 번들과 세션을 준비하고, 프롬프트 하나를 보내 최종 답을 출력합니다 |
| `chat-loop.mjs` | 요청을 보내고 모델이 부른 도구를 실행해 결과를 되돌려 주는 반복, 요청 덤프 |
| `sse.mjs` | 응답 스트림(SSE)에서 본문과 도구 호출을 조립합니다 |
| `assets.mjs` | 번들 파일의 sha256 검증과 다운로드(`.part`로 받아 해시가 맞을 때만 이름을 바꿈) |
| `globs.mjs` | 번들이 기대하는 브라우저 전역(document, localStorage 등)의 최소 대체물 |
| `browser-system.txt`, `browser-tools.json` | 브라우저가 보낸 평문 본문에서 잡은 시스템 프롬프트와 도구 정의 (날짜 줄만 `{{TODAY}}`) |
| `assets.json` | 필요한 번들 파일 415개의 이름과 sha256 |
| `fetch-assets.mjs` | `assets.json`의 파일을 trymorse.ai에서 받아 해시를 확인하고 `tm/assets/`에 둡니다 |
| `get-jwt.aside.js` | trymorse.ai에 로그인된 Aside 브라우저 프로필에서 15분짜리 JWT를 꺼냅니다 |
| `refresh-jwt.aside.sh` | get-jwt.aside.js를 Aside REPL에 넘겨 JWT를 받아 출력합니다(자동 갱신용) |
| `token.mjs` | JWT를 들고 있으면서 만료 전에 갱신하고, 401이 오면 한 번 다시 보냅니다 |
| `serve.mjs` | 같은 경로를 OpenAI 규격(`POST /v1/chat/completions`, `GET /v1/models`)으로 열어 주는 서버입니다 |
| `context-probe.mjs` | 크기별 입력을 보내 모델이 받는 최대 입력(prompt_tokens)과 거절 사유를 한 줄씩 출력합니다 |

번들(`tm/`)과 토큰은 저장소에 넣지 않습니다(`.gitignore`).

## 실행

1. 번들 받기 (처음 한 번). 파일은 `.part`로 받아 해시가 맞을 때만 제자리로 옮기고, 이미 맞는 파일은 건너뜁니다.
   `morse-chat.mjs`도 시작할 때 모든 파일의 해시를 다시 확인하고, 다르면 실행하지 않습니다.

   ```bash
   bun fetch-assets.mjs
   ```

2. JWT를 받아 파일에 쓰지 않고 바로 환경 변수로 넘겨 보냅니다. JWT는 15분 뒤 만료됩니다.
   trymorse.ai에 로그인된 Aside 프로필에 `get-jwt.aside.js`를 stdin으로 넘기고, Aside가 다른 장비에 있으면 ssh로 넘깁니다.

   ```bash
   TM_TOKEN=$(ssh <Aside 장비> "aside repl --account u0 --profile <프로필ID>" < get-jwt.aside.js \
     | grep -a -o 'JWT:eyJ[A-Za-z0-9._-]*' | cut -c5-) \
     bun morse-chat.mjs "지금 서울 마포구 상암동의 현재 날씨와 기온을 알려줘."
   ```

   JWT는 15분이면 끝나므로, 길게 돌릴 때는 갱신 명령을 붙입니다. 이럴 때는 `TM_TOKEN`을 주지 않고 `TM_REFRESH_CMD`만 주면 되고,
   서버가 401을 돌려줄 때도 스스로 갱신해 한 번 다시 보냅니다.

   ```bash
   ASIDE_HOST=<Aside 장비> ASIDE_REPL='aside repl --profile <프로필ID>' \
     TM_REFRESH_CMD=./refresh-jwt.aside.sh \
     bun morse-chat.mjs "지금 서울 마포구 상암동의 현재 날씨와 기온을 알려줘."
   ```

   `refresh-jwt.aside.sh`는 `get-jwt.aside.js`를 Aside REPL에 넘겨 JWT를 받아 출력합니다.
   프로필에 챗 탭이 없으면 스스로 열고, 로그인되지 않았으면 실패합니다.
   윈도우처럼 Aside가 `aside` 명령으로 안 잡히면 `ASIDE_REPL`에 aside.exe 전체 명령을 쓰고,
   같은 이유로 `ASIDE_HOST`를 쓰지 않고 그 장비에서 직접 돌리거나 ssh 래퍼로 감쌉니다(예는 `refresh-jwt.aside.sh` 안에 있습니다).

   갱신 매니저 설정: `TM_REFRESH_SKEW_MS`(만료로 볼 여유, 기본 60초),
   `TM_REFRESH_TIMEOUT_MS`(갱신 한 번 기간, 기본 60초), `TM_REFRESH_COOLDOWN_MS`(갱신 직후 401 연쇄 막기, 기본 5초)이다.
   갱신이 기간을 넘기면 그 요청을 멈추고 실패로 드러냅니다(끝나지 않는 대기로 머무르지 않게).

   모델 기본값은 `deepseek-v4.1-flash-1017`이고, 두 번째 인자로 바꿉니다.
   쓸 수 있는 ID는 `/v1/models`가 돌려주는 값 그대로입니다. 비검열 계열은 이름에 `abliterated`·`uncensored`가 붙는데,
   목록의 ID와 표기가 다르므로 목록에서 고릅니다(예: `abliterated-model-large-flash`). 없는 ID를 주면 `model_not_found (HTTP 404)`입니다.
   진행 상황(요청 번호, `x-funding`, 도구 호출)은 stderr로, 최종 답은 stdout으로 나옵니다.
   `DUMP_DIR=<디렉터리>`를 주면 요청마다 평문 본문을 `req-<n>.json`으로 저장합니다(파일 권한 0600).
   `MORSE_TIMEOUT_MS`로 요청 한 건의 제한 시간을 바꿉니다(기본 5분).

## 서버로 쓰기

Morse를 OpenAI 규격으로 열어 다른 도구(CPA 등)에 붙입니다. 요청은 브라우저와 같은 봉인 경로로 나가고,
모델이 부른 도구는 서버가 대신 실행합니다. 호출자에게는 답변 텍스트만 보입니다.

```bash
PORT=8787 HOST=0.0.0.0 MORSE_BRIDGE_KEY=<키> TM_REFRESH_CMD=./refresh-jwt.aside.sh bun serve.mjs
```

- `HOST` 기본값은 `127.0.0.1`입니다. 루프백이 아닌 주소에 바인드하면서 `MORSE_BRIDGE_KEY`가 없으면 기동을 거부합니다(키가 없으면 인증도 없음).
- `MORSE_BRIDGE_KEY`를 두면 `Authorization: Bearer <키>`가 맞아야 합니다.
- `GET /v1/models`는 Morse 목록을 그대로 넘깁니다. 모델 ID는 목록 값을 씁니다.
- `GET /healthz`는 인증 없이 200입니다.
- `MORSE_DEFAULT_MODEL`은 모델 인자가 없을 때 쓸 모델, `MORSE_TIMEOUT_MS`는 요청 하나의 전체 제한(기본 600초)입니다.
- 스트림은 기다리는 동안 5초마다 `: keepalive` 주석을 보내고, 연결이 유휴로 끊기지 않게 합니다.
- `tools`를 보내면 그 정의를 씁니다. 이 서버가 아는 Morse 도구는 서버가 실행하고, 모르는 이름이 나오면 그 라운드를 `tool_calls`와 `finish_reason: tool_calls`로 호출자에게 넘깁니다.
- 스트리밍과 비스트리밍 모두 모든 라운드의 텍스트를 이어 붙여 같은 결과를 냅니다.

- `GET /v1/models`는 Morse 목록을 그대로 넘깁니다. 모델 ID는 목록 값을 씁니다.
- `GET /healthz`는 인증 없이 200입니다.

## 테스트

```bash
bun test
```

서버나 자격 증명 없이 확인합니다.

- 응답 스트림 조립: 청크 경계, CRLF, 닫히지 않은 마지막 이벤트, 도구 호출 조각, 잘못된 이벤트, 오류 이벤트
- 도구 반복: 최종 답 반환, 도구 호출마다 도구 메시지, 마지막 요청에서 도구 미실행, 빈 답 실패, 비문자열 출력 변환, 덤프 권한(0700/0600)
- 서버: 인증, 모델 전달, 메시지 조립, 도구 호출 실행, 모르는 도구 되돌려주기, 빈 답·상한 초과·업스트림·스트림 오류 처리
- 토큰 갱신: JWT 만료 판정, 갱신 출력 파싱, 동시 요청 합치기, 실패 후 재시도
- 번들 다운로드: 로컬 서버로 누락 파일 받기, 이미 맞는 파일 건너뛰기, 손상 파일 교체, 해시 불일치·HTTP 오류 때 파일 미생성

## 브라우저와 같은지 확인한 범위

- 확인함: 브라우저 새 채팅에서 같은 질문을 보낼 때 봉인 직전의 평문 본문을 잡아, `DUMP_DIR`로 저장한 첫 요청과 비교했습니다.
  두 본문은 바이트 단위로 같았습니다. 도구 결과를 붙인 두 번째 요청은 구조와 옵션이 같고,
  모델이 매번 다르게 고르는 도구 인자와 호출 ID만 다릅니다.
- 도구 실행은 `get_weather`와 `get_time`만 실제로 돌려 확인했습니다. 나머지 17개 도구는 정의는 보내지만 실행은 확인하지 못했습니다.
  특히 이 클라이언트에는 브라우저의 기기 내 채팅 저장소, 첨부 파일, 화면 표시(아티팩트) 경로가 없어서
  `search_chats`, `run_python`이 만드는 파일·그림, `publish_page`, `show_widget` 같은 도구는 브라우저와 같게 동작한다고 볼 수 없습니다.
  모델이 이런 도구를 부르면 오류 문구가 도구 결과로 전달됩니다.
- 비검열 모델(`abliterated-model-large-flash`)로도 브라우저 없이 같은 질문을 끝까지 돌려 확인했습니다.
  봉인 요청, `get_weather` 도구 호출과 결과 반환, 최종 답까지 브라우저와 같은 경로로 지나갔습니다.

## 알아 둘 점

- Morse가 웹앱을 다시 배포하면 번들 파일 이름이 바뀝니다. 이 클라이언트는 `assets.json`의 옛 파일과 그 안의 내부 export 이름(`client`의 `Xl`·`Ql`, `tools`의 `f`·`r`)에 묶여 있습니다. 서버가 옛 번들의 요청을 거절하거나 CDN에서 옛 파일이 사라지면 번들을 새로 잡아 이 이름들을 다시 찾아야 합니다.
- Free 계정은 하루 15건까지이고 00:00 UTC에 초기화됩니다. 넘으면 `daily_limit_reached (HTTP 429)`로 멈춥니다. 브라우저 채팅과 같은 계정 한도를 씁니다.
- Free 플랜에 포함된 모델은 크레딧 없이 응답합니다(`x-funding: included`). `-tee` 모델처럼 크레딧이 필요한 모델은 잔액이 없으면 `insufficient_balance`로 거절됩니다.
- 상주 서버처럼 길게 돌릴 때는 `TM_REFRESH_CMD`로 갱신을 붙입니다. 갱신 실패는 그 요청의 실패로 드러나며, 조용히 샌 토큰은 다음 번에 다시 시도합니다.
- 챗 화면을 프로그램으로 쓰는 것은 Morse 약관상 계정 제재 사유가 될 수 있습니다.
