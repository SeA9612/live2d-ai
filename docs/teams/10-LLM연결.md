# 카테고리 10 — LLM 연결 + 어려운 요청 넘기기(10b)

- 작성: 2026-11-11 · 담당: Category 10 팀
- 선행 조사: [`docs/research/10-LLM-연결-검증.md`](../research/10-LLM-연결-검증.md), 참조 구현 [`llm-bridge-reference.js`](../research/llm-bridge-reference.js)
- 대원칙(최우선): **구독에 포함된 사용량만** 쓴다. API 키·크레딧·추가 사용량(Extra usage)·Fast/priority 등급·한도 리셋 크레딧·요금제 변경 등 돈이 들 수 있는 경로는 쓰지 않으며, 신호가 보이면 즉시 멈춘다(`billing_risk`). 한도 오류는 재시도하지 않는다.

## 1. 파일

| 파일 | 내용 |
|---|---|
| `app/main/llm/index.js` | 모듈 진입점 `init(ctx)` → `ctx.modules.llm`. `createLlm()`(테스트용 조립), 로그인 안내, rpc 등록 |
| `app/main/llm/router.js` | 용도별 서비스 선택, 사용량 판정, 대체(폴백) 규칙, `llm.status` 발행 |
| `app/main/llm/claude.js` | Claude Code CLI(stream-json) 연결 |
| `app/main/llm/codex.js` | Codex CLI(`app-server` JSON-RPC) 연결 |
| `app/main/llm/usage.js` | 사용량 정규화·판정, 처음 보는 한도 오류 개발 로그 |
| `app/main/llm/prompt.js` | 요청 글 구성(시스템 지시·이전 대화·이번 메시지), 이미지 검사 |
| `app/main/llm/discover.js` | 실행 파일 찾기(버전 폴더 변경을 실행 중에 반영) |
| `app/main/llm/common.js` | 오류 종류, 환경변수 정리, JSON 줄 프로세스, 신호 결합 |
| `app/main/handoff/index.js` | 10b: 앱 열기·질문 정리·클립보드 복사 (`ctx.modules.llm.handoff`) |
| `app/renderer/settings/llm.html/js` | 설정 > AI 연결 화면 |
| `tests/llm/*.test.js` | 단위 테스트 47개(가짜 자식 프로세스, 모델 호출 없음) |

## 2. 다른 팀이 쓰는 API

```js
const llm = ctx.modules.llm;
await llm.chat({ system, messages: [{ role: 'user'|'assistant', content }], images?: [{ mime, base64 }], signal?, purpose });
// → { text, provider: 'claude'|'codex', model, usage?: { inputTokens, outputTokens, latencyMs, firstTokenMs, limits }, fallbackFrom? }
// purpose: 'chat'|'summary'|'proactive'|'screen'|'followup'|'handoff' (없으면 chat)
// 실패: Error.kind ∈ logged_out | rate_limited | network | timeout | billing_risk | unavailable | cancelled | unknown
//       rate_limited 중 자발 발화 거부는 err.soft === true
await llm.status({ refresh? });          // 설치 경로·로그인·사용량·선택 상태
llm.loginGuide('claude'|'codex');        // { command, steps } — 사용자가 직접 실행할 명령만
await llm.handoff.open(target?);         // { ok, via:'app'|'web', message, ... }
await llm.handoff.prepare({ request, recentTurns });  // { text, copied, composedBy:'llm'|'fallback' }
await llm.handoff.run({ target?, request, recentTurns }); // open+prepare 동시, { ok, message, text, copied }
```
- `run().message` 예: "클로드를 열었어. 질문은 클립보드에 복사해 뒀으니 붙여넣고 보내 줘. 여기서 같이 해결해보자!" / 앱이 없으면 "GPT 앱이 없어서 웹페이지를 열었어. …"
- rpc: `llm.status`, `llm.recheck`(모델 호출 없는 재조회), `llm.loginGuide {provider}`, `llm.handoffOpen {target}`
- 이벤트: `llm.status { provider, state: 'ok'|'limited'|'logged_out'|'error', usage: { windowPct, weeklyPct, windowResetsAt, weeklyResetsAt, hardLimited, billingRisk, reason } }` — 바뀔 때만.

## 3. 필요한 설정 키 (core/settings.js DEFAULTS — 통합 팀이 추가)

| 키 | 기본값 | 비고 |
|---|---|---|
| `llm.chatProvider` | `'claude'` | 기존 `'codex'` → **`'claude'`로 변경 요청**(Codex 주간 93%, 조사 결론) |
| `llm.screenProvider` | `'claude'` | 신규. 화면 관찰용. Codex 주간 리셋 후 `'codex'` 고려 |
| `llm.allowedProviders` | `['claude','codex']` | 기존 |
| `llm.handoffTarget` | `'chatgpt'` | 기존 (`'chatgpt'|'claude'`) |
| `llm.claudeModel` | `'haiku'` | 신규 |
| `llm.codexModel` | `'gpt-6-luna'` | 신규 |
| `llm.codexEffort` | `'low'` | 신규 |
| `llm.handoffApps` | `null` | 신규(선택). 대상 표 덮어쓰기 `{ claude: { appIds:[...], url } }` |

검증기 제안: provider 키는 `['claude','codex'].includes(v)`, allowedProviders는 그 부분집합 배열(비어 있지 않게), handoffTarget은 `['chatgpt','claude']`.
코드는 키가 없거나 `undefined`여도 위 기본값으로 동작한다(설정 화면의 저장만 실패).

## 4. 설계 결정

### 4.1 요청마다 독립(상태 없음)
conversation 팀은 매 호출에 `system`(현재 시각·기억·화면이 들어 있어 **매번 바뀜**)과 최근 대화 `messages`를 넘긴다. 따라서 LLM 쪽 세션에 대화를 쌓지 않고 **요청 1건을 독립 처리**한다.
- 장점: 취소된 턴의 늦은 출력이 다음 요청에 섞이는 일이 구조적으로 불가능, 세션 컨텍스트 누적(토큰 증가) 없음, 같은 대화가 두 번 들어가는 중복 없음.
- **Claude**: "요청 1건 = 프로세스 1개" + **예비 프로세스 1개를 미리 띄움**(실행 파일 기동 시간 제거, 10분 쓰지 않으면 정리). 취소 = 그 프로세스 종료(Windows에서 SIGINT 불안정). 시스템 프롬프트는 고정 안내문(`CLAUDE_WRAPPER_SYSTEM`)이고, 요청별 지시는 메시지의 `<system_instructions>` 블록으로 보낸다(명령줄 길이 제한·기동 시 고정 문제 회피). 실측에서 페르소나·감정 태그·기억이 그대로 지켜짐(§6).
- **Codex**: app-server는 상주, 요청마다 **새 ephemeral 스레드**(`thread/start` ~0.1초, `baseInstructions`=system). 취소 = `turn/interrupt` + 그 스레드 출력 무시(스레드 재사용 안 함).
- 사용자 글이 블록 경계를 흉내 내지 못하게 태그 문자열을 무력화한다.

### 4.2 라우팅·대체
- chat/summary/proactive/followup/handoff → `llm.chatProvider`, screen → `llm.screenProvider`. 선택 서비스가 허용 목록에 없으면 첫 허용 서비스.
- **대체는 `network`/`unavailable`일 때만**, 허용 목록의 다른 서비스로. `rate_limited`/`logged_out`/`billing_risk`/`timeout`/`cancelled`는 대체·재시도 없이 그대로 던진다.

### 4.3 사용량 감시
| 상황 | 동작 |
|---|---|
| 주간 ≥ 80% 또는 5시간 ≥ 95% | proactive/screen/followup 거부(`rate_limited`, `soft:true`). chat/summary/handoff는 계속 |
| 한도 도달(Codex `ordinaryUsageAllowed=false`·`rateLimitReachedType`·100%, Claude `status≠allowed`) | 모든 용도 거부(`rate_limited`). 리셋 시각이 지나면 다시 시도 허용 |
| Codex 크레딧 보유 + 어느 창이든 ≥ 90% | `billing_risk`(한도 초과분이 크레딧에서 빠질 수 있음) |
| Claude 추가 사용량 사용 중(`isUsingOverage`) / 추가 사용량 켜짐 + ≥ 90% | `billing_risk`, 진행 중 턴 즉시 종료. 앱 재시작 전까지 유지 |
| Claude `init.apiKeySource≠none`, `fast_mode_state=on` | 프로세스 종료 + `billing_risk` |
| Claude `auth status`의 authMethod≠claude.ai / 구독 아님 | `billing_risk`(API 과금 경로) |
| Codex `account.type≠chatgpt` | `billing_risk` |
| Codex `thread/start` 응답 serviceTier가 priority/fast | `billing_risk`. 턴마다 `serviceTierForTurn:"default"` 지정 |
| Claude `api_retry` error=rate_limit/billing_error | CLI 자체 재시도를 끊음 |

- Codex 사용량: `account/rateLimits/read`(모델 호출 아님)로 5분마다 갱신(앱서버가 켜져 있는 동안만), `account/rateLimits/updated` 알림도 반영.
- Claude 사용량: 응답 중 `rate_limit_event`로만 갱신(호출 없이 조회하는 공식 방법 없음).
- 처음 보는 한도/과금 오류 원문은 `<실행 폴더>/logs/llm-limits.log`(JSON 줄, `*.log`는 git 제외)에 한 번만 기록. 대화 내용은 쓰지 않는다. 기억 폴더에는 쓰지 않는다.
- Codex 금지 호출(코드에서 차단): `account/rateLimitResetCredit/consume`, 크레딧 관련, `account/login/start`, `chatgptAuthTokens`. 서버→클라이언트 요청(승인·토큰 갱신)은 모두 거절.

### 4.4 안전장치(공통)
- 자식 프로세스 환경에서 `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`, `CODEX_API_KEY`, `*_BASE_URL`, `CLAUDE_CODE_USE_*`, `(ANTHROPIC|OPENAI|CODEX|AZURE_OPENAI)_*(KEY|TOKEN|SECRET)` 등 제거.
- Claude: `--bare` 금지(구독 로그인을 안 읽고 API 키만 씀), `--tools ""`, `--strict-mcp-config`, `--setting-sources ""`(apiKeyHelper 유입 차단), `--no-session-persistence`, 빈 임시 cwd.
- Codex: 기능 21개·플러그인·`node_repl` MCP·알림·웹검색 끔. 사용자 `config.toml`은 수정하지 않음.
- 인증 파일(`~/.codex/auth.json`, `~/.claude/.credentials.json`)을 읽지 않는다. 이메일 등 계정 정보는 보관·표시하지 않는다(플랜 이름만).
- 로그인은 대신하지 않는다. "로그인 안내"는 사용자가 직접 실행할 명령(`<claude.exe> auth login`, `<codex.exe> login`)과 주의사항만 보여 준다.

### 4.5 이미지
- Claude: base64 그대로(`image` 블록). 형식 png/jpeg/webp/gif, 5MB 이하만.
- Codex: `localImage`가 파일 경로를 요구 → `os.tmpdir()`에 임의 이름(`l2d-img-<24hex>.png`, 배타 생성)으로 쓰고 **호출이 끝나면 finally에서 즉시 삭제**. 전달용 임시물이며 기록이 아니다. 프로젝트·기억 폴더에는 쓰지 않는다(테스트로 확인).

### 4.6 실행 파일 찾기
- Claude: `%LOCALAPPDATA%\Claude-Data\*\claude-code\<semver>\*\claude.exe` 최고 버전 → `~/.local/bin/claude.exe` → PATH의 `claude.exe`.
- Codex: `%USERPROFILE%\.codex\.sandbox-bin\codex.exe` → PATH의 `codex.exe` → (보조) `%LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe` 최신.
- 60초 캐시, 캐시된 경로가 사라지면(앱 업데이트) 즉시 다시 찾음. `L2D_CLAUDE_EXE`/`L2D_CODEX_EXE`로 직접 지정 가능. `.cmd` 셸 스크립트는 쓰지 않음(셸 없이 실행 불가).
- 지연 시작: 첫 `chat`(또는 설정 화면 "다시 확인") 때 띄우고, `app.quitting`에서 모두 종료.

### 4.7 어려운 요청 넘기기(10b)
- 대상 표(설정 `llm.handoffApps`로 덮어쓰기, AppID 형식·https 주소만 허용):
  - chatgpt: `OpenAI.Codex_2p2nqsd0c76g0!App`(시작 메뉴 "ChatGPT") → `OpenAI.ChatGPT-Desktop_2p2nqsd0c76g0!ChatGPT`("ChatGPT Classic") → https://chatgpt.com/
  - claude: `Claude_pzs8sxrjxfjjc!Claude` → https://claude.ai/new
- 설치 확인: `Get-StartApps`(10분 캐시). 실행: `explorer.exe shell:AppsFolder\<AppID>`(explorer는 성공해도 종료 코드 1이라 설치 확인으로 판단). 없으면 `shell.openExternal(url)`.
- `prepare`: purpose `handoff`로 "혼자 읽어도 이해되는" 한국어 질문을 만든다(배경·목표·조건·원하는 형식, 관련 대화만 요약, 개인정보·비밀 금지 지시). 결과에서 감정 태그·코드 블록 감싸기 제거, 키/토큰/주민번호/카드/전화/이메일/비밀번호 패턴 `[가림]`. LLM을 못 쓰면(한도 등) 요청 원문+최근 대화로 만든다. Electron `clipboard.writeText`로 복사.
- **자동 붙여넣기·자동 전송은 하지 않는다.**

### 4.8 재검증 수정 (docs/검수/재검증/04 F6·F7, 2026-11-11)
- **F7**: 요청 원문·최근 대화의 비밀·개인 식별 정보(API 키·토큰·`키:`/`token=` 형식·Bearer·긴 영숫자 토큰·비밀번호·이메일·휴대/유선 전화·주소·동/호수·주민번호·카드번호)를 **질문 정리 LLM에 보내기 전에** `[가림]` 처리, 결과에도 한 번 더. 최근 대화는 `memory.getContext()`(잊은 기억 걸러짐)에서 가져오고, 기억 모듈이 없을 때만 호출자가 준 `recentTurns`를 쓴다. 기억 원본 파일은 읽지 않는다.
- **F6**: `run({target, request, recentTurns, onOpened})`가 질문 정리를 시작하자마자 **앱을 먼저 열고** `onOpened({message:"클로드를 열었어. 질문 정리해서 복사할게, 잠깐만!"})`로 바로 알린 뒤, 준비되면 복사하고 최종 문구 "…질문 정리해서 복사했어, 붙여넣고 보내 줘. 여기서 같이 해결해보자!"를 돌려준다. 정리·복사 실패 시 "클로드는 열어 뒀어. 그런데 질문을 정리하지 못했어(구독 사용 한도에 닿았어). 물어볼 내용을 직접 적어 줘…". `prepare()`는 복사 실패 시 `ok:false`.
- **명령 팀 요청**: `commands/index.js`의 `llm.solve`가 지금은 `prepare`를 기다린 뒤 `open`을 한다(순차) → `handoff.run({ target, request, onOpened })`로 바꾸고 `onOpened` 문구를 중간 안내로 내보내면 된다. `recentTurns` 인자는 기억 모듈이 있으면 무시된다.
- R-04(가림 과다) 수정: 주제 단어("암호화폐", "비밀번호를 잊었어", "키: 180cm", "API 키 발급 방법")와 git 커밋 해시(소문자 16진수)는 그대로 둔다. 가리는 것은 값뿐 — `비밀번호: x`/`비밀번호는 x`/`password=x`, 키·토큰 값, 이메일, 전화, 카드번호, 번지 숫자가 있는 주소.
- 모델이 앞에 붙이는 설명 줄("…질문 본문만 출력한다.", "다음은 정리한 질문입니다:")은 떼어 낸다(실측에서 1회 관찰).
- 실측(Haiku 1회, 클립보드·앱 실행 없음): 가짜 키·이메일이 든 요청 → LLM에 간 글에 원문 없음(`[가림]`), 결과는 `<API 키>` 자리표시를 쓴 자체 완결 질문, 3.0초.

## 5. 테스트 (`node --test tests/llm/`) — 47개 통과, 전체 `tests/` 311개 통과
가짜 Claude(stream-json)·가짜 Codex(app-server) 자식 프로세스로 검증:
라우팅 / 폴백(network·미설치만, rate_limited·logged_out·billing_risk는 폴백·재시도 없음) / 오류 분류(Claude result, Codex codexErrorInfo) / 취소(Claude 프로세스 종료, Codex `turn/interrupt`, 이미 취소된 신호, timeout 구분) / **늦은 출력 격리**(죽은 프로세스·옛 스레드의 출력이 다음 요청에 안 섞임) / env 정리 / 실행 인자(--bare 없음, service_tier 없음) / 인증 거부(API 키 방식, 로그아웃, Codex apiKey 계정, fast mode, priority 등급) / 사용량 감시(93% 주간 → 자발 발화만 거부, 한도 도달 → 전부 거부·폴백 없음, 크레딧 보유 92% → billing_risk, 추가 사용량 신호 → 즉시 중단·이후 호출 차단) / `llm.status` 변경 시만 발행 / 이미지(Claude base64, Codex 임시 파일 tmpdir·호출 후 삭제) / 블록 태그 무력화 / 개발 로그 중복 방지 / 상태·로그인 안내·이메일 비노출 / 지연 시작 / 실행 파일 탐색(최고 버전, 업데이트 반영) / handoff(앱·웹 대체, 표 덮어쓰기 검증, 클립보드, 비밀 가림, LLM 실패 시 대체 문구, 안내 문구).

## 6. 실제 검증 (2026-11-11 00:24~00:40 KST)

### Claude Code 2.1.321 / Haiku(claude-haiku-5-5) — 실제 호출 7회(상한 10회)
| # | 내용 | 결과 | 총 시간 | 첫 토큰 |
|---|---|---|---|---|
| 0a,0b | 탐색(이벤트 구조 확인, 같은 프로세스 2턴) | init은 첫 메시지 후 나옴, `post_turn_summary` 없음, result 즉시 | 1.8 s / 1.7 s | 1.45 s / 1.27 s |
| 1 | 한국어 대화 + 페르소나("~냥", 감정 태그) + 기억, 콜드(로그인 확인·기동 포함) | `[감정:joy] 응, 기억나냥! 이름은 민수고, 고양이를 좋아하잖아냥~` — 시스템 지시 준수 | 2.05 s(API 1.76 s) | 1.51 s |
| 2 | 예비 프로세스 사용 | 페르소나 유지 | 2.58 s | 2.07 s |
| 3 | 이미지(코드로 만든 64×32 PNG, 왼쪽 빨강/오른쪽 파랑) | "왼쪽은 빨간색이고, 오른쪽은 파란색이냥!" 정확 | 1.72 s | 1.60 s |
| 4 | 긴 답 요청 후 1.2초에 취소 | `cancelled`, 사용 중 프로세스 0개 | 1.21 s | – |
| 5 | 취소 직후 `handoff.prepare` | 자기 답만 받음(섞임 없음), 자체 완결 질문 생성 | 4.23 s | – |
- 입력 토큰 ~1.2k/요청(고정 안내문+페르소나), 출력 44~178.
- `system/init`: `apiKeySource:"none"`, `fast_mode_state:"off"`. `rate_limit_event`: `overageStatus:"rejected"`, `overageDisabledReason:"org_level_disabled"`, `isUsingOverage:false`, 5시간 43%, 주간 9%(사용자 본인의 다른 사용 포함).
- 예비 프로세스의 효과는 측정 오차 안(API 첫 토큰이 1.3~2.1 s로 흔들림). 실행 파일 기동 시간이 응답에 더해지지 않는 것은 확인.

### Codex — 모델 호출 0회 (주간 93%, 리셋 2026-11-11 16:05 KST 전까지 금지)
- `codex.exe`(sandbox-bin, 0.164.0-alpha.11.1)로 `app-server` + 기능 21개 `--disable` + MCP/알림/웹검색 끔 → 기동·`initialize` 정상.
- `account/read` → chatgpt / plus. `account/rateLimits/read` → 5시간 19%, **주간 93%**, 크레딧 0(`hasCredits:false`) → 앱 상태 `limited`(자발 발화·화면 반응 거부, 대화는 허용), `billing_risk` 아님.
- 상태 조회 전체 1.8 s(Claude `auth status` 포함).
- app-server 스키마(`generate-json-schema`)로 `serviceTierForTurn:"default"`(표준 속도), `thread/start` 응답 `serviceTier` 확인 필드를 확인. 실제 턴은 리셋 후 확인 필요.

## 7. 미해결 / 후속
1. **Codex 실제 턴 검증 미실시**(텍스트·이미지 임시 파일·`turn/interrupt`·`serviceTierForTurn`) — 주간 리셋(16:05 KST) 이후 사용자 확인 받고 1~2회.
2. Claude는 호출 없이 사용량을 조회할 방법이 없음 → 앱 시작 직후에는 Claude 사용량이 "알 수 없음"(첫 응답 후 표시).
3. 실제 한도 초과 오류 문구는 재현하지 않음(재현 = 한도 소진). 분류는 스키마·문서·키워드 기반 → `logs/llm-limits.log`에 처음 관찰된 원문으로 보정.
4. Claude `billing_risk`(추가 사용량)는 앱 재시작 전까지 유지(설정에서 끈 뒤 재시작) — 실수로 과금 요청이 나가는 것을 막기 위한 의도적 선택.
5. 예비 Claude 프로세스는 메모리를 조금 쓴다(10분 미사용 시 정리). 필요하면 끄는 옵션(`prewarm:false`) 설정화 가능.
6. conversation이 `system`에 기억·화면을 매번 넣으므로 요청당 입력이 1~3k 토큰. 대화가 잦으면 5시간 창 소모가 커질 수 있음 → proactive 팀의 빈도 상한과 함께 관찰 필요.
7. app-server는 `[experimental]` 인터페이스 → Codex 업데이트로 프로토콜이 바뀌면 `initialize` 실패(→ `unavailable`, Claude로 대체됨). `codex exec` 대체 경로는 미구현.
8. **handoff 실제 앱 실행·웹 열기·클립보드 복사: 미검증(사용자 확인 필요).** 사용자가 PC를 쓰는 중이라 테스트에서는 가짜 실행기·가짜 클립보드만 썼고, 실제 앱·브라우저를 띄우거나 클립보드를 덮어쓰지 않았다(실제 `prepare` 검증은 Electron 밖 node에서 실행 → 클립보드 미사용, `copied:false`). `Get-StartApps`(PowerShell, 첫 호출 ~1 s) 설치 확인도 실기 미검증.

## 8. 이용 약관 회색지대 (요약 — 자세한 근거는 조사 문서 §6)
- **Anthropic**: 구독 OAuth는 "Claude Code와 기타 Anthropic 네이티브 앱의 일반적인 사용"을 위한 것이며, 제3자 개발자가 자기 앱에서 Claude.ai 로그인을 제공하거나 사용자 대신 구독 자격 증명으로 요청을 중개하는 것은 금지. 반면 사용자가 **수정하지 않은 Claude Code 바이너리**에 본인 구독으로 로그인해 쓰는 것은 막지 않는다고 명시. 이 앱은 본인 PC에서 본인이 로그인한 공식 CLI를 실행할 뿐 토큰을 읽거나 중개하지 않으므로 금지 조항에는 해당하지 않는다고 보지만, **코딩이 아닌 상시 컴패니언 용도는 명시적으로 허용된 것도 아니다(회색지대)**.
- **OpenAI**: app-server는 "자기 제품 안의 깊은 통합"용 공식 인터페이스이고 ChatGPT 관리형 로그인을 지원한다. 다만 소비자 약관의 "자동·프로그램적 출력 추출" 금지 조항과의 관계가 불명확(**회색지대**).
- 운영 원칙: **개인 사용 한정, 배포(타인 제공) 금지**, 호출량 보수적(자발 발화·화면 반응은 한도 여유가 있을 때만), 1초 간격 같은 대량 반복 호출 금지. 배포 계획이 생기면 두 회사 정책을 다시 확인하고 API 키(유료) 방식으로 전환해야 함 — 그 경우 비용이 생기므로 반드시 사용자 확인.
