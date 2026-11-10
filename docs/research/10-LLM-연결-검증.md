# 10. LLM 연결 검증 (Codex / Claude Code, 구독 포함 사용량 전용)

- 작성일: 2026-11-11 · 담당: Category 10 (LLM 연결)
- 전제: 사용자의 **ChatGPT Plus**, **Claude Max(5x)** 구독에 포함된 사용량만, **공식 실행 파일**(Codex CLI, Claude Code CLI)로만 사용한다. API 키·크레딧 구매·초과 사용량(overage)·인증 토큰 추출/복사·비공식 인증은 금지.
- 참조 구현: [`llm-bridge-reference.js`](./llm-bridge-reference.js) (Node CommonJS, 의존성 없음, 아래 수치는 이 구현으로 다시 확인함)

---

## 1. 결론 요약

| 항목 | 결론 |
|---|---|
| Codex 최적 연결 방식 | **`codex app-server` (stdio JSON-RPC) 상주 프로세스**. `codex exec`를 매번 띄우는 것보다 빠르고, 스레드 유지(멀티턴)·`baseInstructions`(시스템 프롬프트 교체)·이미지(`localImage`)·스트리밍·중단(`turn/interrupt`)·**모델 호출 없는 한도 조회**(`account/rateLimits/read`)를 모두 지원 |
| Claude 최적 연결 방식 | **`claude -p --input-format stream-json --output-format stream-json` 상주 프로세스** (stdin을 열어 둔 채 턴마다 user 메시지 1줄씩 전송). `--tools ""`, `--system-prompt`로 오버헤드 최소화. 이미지 base64 입력 가능 |
| 오버헤드 감소 | Codex: 기본 설정 호출당 입력 17~18k 토큰 → 기능/MCP 끄고 `baseInstructions` 교체 시 **~5.2k** (−70%). Claude: 기본 에이전트 프롬프트 대신 `--system-prompt`+도구 없음 → **~1.1k** |
| 응답 속도(텍스트) | Codex `gpt-6-luna`/low: **2.0~3.0초**(첫 토큰 1.5~2.6초). Claude Haiku: **2.2초**(이후 턴 첫 토큰 0.65초). Sonnet: 3.7~4.2초 |
| 화면 이미지 | 둘 다 1280×720 JPG 화면을 정확히 묘사. Codex luna 2.0초(+~1.2k 토큰), Claude Haiku 4.3초(첫 토큰 0.76초, +~1.3k 토큰) |
| 역할 분담 권장 | **대화(페르소나·감정)=Claude Haiku**(빠른 후속 턴, 한국어 자연스러움, 한도 여유), **화면 관찰=Codex gpt-6-luna**(Plus에서 5시간당 허용량이 가장 큰 모델) — 단, **Codex 주간 사용량이 이미 93%** 이므로 당분간 화면 관찰도 Claude Haiku로 시작하고 Codex는 보조로 둔다 |
| 과금 방지 | 두 CLI 모두 현재 "추가 과금 경로 없음" 확인: Codex `credits.balance="0", hasCredits=false`; Claude `overageStatus:"rejected", overageDisabledReason:"org_level_disabled", isUsingOverage:false`, `apiKeySource:"none"`. 브리지는 이 상태가 바뀌면 **즉시 정지**하도록 설계 |
| 약관 | **회색지대 있음** (§6). 개인 PC에서 본인 계정으로 공식 CLI를 구동하는 개인용 앱은 문서상 명시적으로 금지되진 않지만, "일반적인 개인 사용" 전제를 넘는 상시 화면 감시는 보수적으로 운영해야 한다. **배포(타인에게 제공)는 불가**로 판단 |

---

## 2. 측정 결과

측정 환경: Windows 11, 1280×720 JPG(188KB) 화면 캡처, 한국어 페르소나 프롬프트. "총"은 요청 전송→완료, "첫 토큰"은 첫 텍스트 델타까지.

### 2.1 Codex (ChatGPT Plus)

| 방식 | 모델/effort | 입력 | 총 시간 | 첫 토큰 | 입력 토큰(캐시) | 출력 |
|---|---|---|---|---|---|---|
| `codex exec` 기본 설정 (조정 전, 선행 측정) | gpt-6.1-sol / medium | 텍스트 | 6.5 s | – | ~17–18k (13.7k) | – |
| `codex exec -i` 기본 설정 (선행 측정) | gpt-6.1-sol / low | 이미지 | 7.5 s | – | ~18k | – |
| **app-server + 기능 비활성 + baseInstructions** | gpt-6-luna / low | 텍스트 1턴 | **3.0 s** | 2.6 s | 5,251 (3,456) | 33 |
| 〃 (같은 스레드 후속 턴) | 〃 | 텍스트 2턴 | **2.5 s** | 1.9 s | 5,310 (0) | 31 |
| 〃 (같은 스레드) | 〃 | 텍스트+이미지 | **2.0 s** | 1.6 s | 6,540 (5,120) | 29 |
| 참조 구현 `CodexProvider` 재확인 | 〃 | 텍스트 | 2.5 s | 2.0 s | 5,130 (3,456) | 29 |

- app-server 기동+`initialize` 0.24 s, `thread/start` 0.1 s → 상주시키면 호출당 기동 비용이 사실상 없다.
- 멀티턴 기억 확인: 2턴에서 1턴 질문을 정확히 재진술.
- 남는 ~5k 고정 토큰은 Codex 내장 기본 도구 정의 등으로 추정(완전 제거 방법은 미확인).
- "code-mode host missing" 경고는 `features.code_mode_host`를 끄면 `warning` 알림으로만 나오고 무해.

### 2.2 Claude Code (Claude Max 5x)

| 방식 | 모델 | 입력 | 총 시간 | 첫 토큰 | 입력 토큰 | 출력 |
|---|---|---|---|---|---|---|
| `claude -p ... --output-format json` 단발 (선행 측정) | haiku | 텍스트 | 5.0 s | 2.5 s | ~4k (3.3k cache 생성) | – |
| **stream-json 상주, `--system-prompt`, `--tools ""`** | haiku (claude-haiku-5-5) | 텍스트 1턴 | **2.2 s** | 1.9 s | 1,129 (cache 생성 1,127) | 192 (thinking 131) |
| 〃 후속 턴 | 〃 | 텍스트 2턴 | 4.0 s* | **0.65 s** | 1,383 (cache 읽기 1,127) | 42 |
| 〃 | 〃 | 텍스트+이미지 | 4.3 s* | **0.76 s** | 2,674 (읽기 1,381) | 93 |
| 〃 | sonnet (claude-sonnet-5-5) | 텍스트 1턴 | 4.2 s | 2.0 s | 1,109 | 72 |
| 〃 | 〃 | 텍스트+이미지 | 3.7 s | 1.6 s | 2,406 | 96 |
| 참조 구현 `ClaudeCodeProvider` (콜드 기동 포함) | haiku | 텍스트+이미지 | 6.2 s | 1.5 s | 2,159 | 125 |

\* 총 시간에는 `result` 이벤트 직전 CLI가 내보내는 `post_turn_summary` 처리 시간이 포함된 것으로 보임(API 시간은 2.4 s / 3.6 s). 체감 지연은 첫 토큰 기준이 맞다.

- 프로세스 기동→`system/init` 0.6~1.0 s. 상주시키면 2턴부터 첫 토큰 0.6~0.8 s.
- `system/init`의 `apiKeySource:"none"` = 구독 OAuth 사용 확인. `result.total_cost_usd`는 정가 환산 **클라이언트 추정치**(문서: "client-side estimates")이며 구독 사용 시 청구액이 아니다. UI에 표시하지 않는다.
- 측정 중 `rate_limit_event`: five_hour utilization 0.22→0.23, seven_day 0.06 (Haiku 3턴+Sonnet 2턴 ≈ 5시간 창의 ≤1%).

### 2.3 측정에 사용한 실제 호출 수
- Codex 모델 호출: 4회(app-server 3턴 + 참조 구현 1회). 그 외 `account/read`, `account/rateLimits/read`, `model/list`는 모델 호출 아님.
- Claude 모델 호출: 6회(Haiku 3턴, Sonnet 2턴, 참조 구현 1회).
- 한도/레이트리밋/크레딧/추가 사용량 메시지: **관찰되지 않음**.

---

## 3. Codex 상세

### 3.1 실행 파일 위치(자동 탐색 순서)
1. `%LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe` — 데스크톱 앱이 실제 사용하는 CLI (현재 **0.167.0-alpha.3.2**, `config.toml`의 `CODEX_CLI_PATH`와 동일). 해시 폴더는 업데이트마다 바뀜 → 최신 mtime 선택.
2. `%USERPROFILE%\.codex\.sandbox-bin\codex.exe` (0.164.0-alpha.11.1)
3. PATH의 `codex`

### 3.2 오버헤드를 줄이는 옵션 (호출 단위, 사용자 `config.toml`은 수정하지 않음)
- `--disable <feature>` (= `-c features.<name>=false`): `shell_tool unified_exec apps plugins remote_plugin multi_agent image_generation browser_use browser_use_external computer_use in_app_browser hooks tool_suggest skill_search goals sleep_tool code_mode_host workspace_dependencies view_image skill_mcp_dependency_install shell_snapshot`
- `-c mcp_servers.node_repl.enabled=false` — `config.toml`에 정의된 MCP 서버만 이 방식으로 끌 수 있다. (`cua_repl`, `codex_app`처럼 플러그인이 제공하는 서버에 `-c mcp_servers.X.enabled=false`를 주면 **"invalid transport" 오류로 기동 실패** → `features.plugins=false`로 함께 꺼짐)
- `-c notify=[]` (턴 종료 시 computer-use 알림 프로그램 실행 방지), `-c web_search="disabled"`
- `thread/start.baseInstructions` = 페르소나 프롬프트로 **에이전트 시스템 프롬프트 교체**, `ephemeral:true`, `sandbox:"read-only"`, `approvalPolicy:"never"`
- 모델: `model/list` 결과(모델 호출 아님) — `gpt-6.1-sol`(기본), `gpt-6-astra`, `gpt-6.1-terra`, `gpt-6-sol`, **`gpt-6-luna`(빠르고 저렴, 이미지 입력 지원)**, `gpt-5.6-*`. effort `low` 권장(luna는 low~max).
- **`serviceTier: "priority"`(Fast) 금지** — model/list 설명에 "2x speed, increased usage".
- `codex exec` 대안 옵션: `--ignore-user-config`(플러그인/MCP 전부 미로딩, 인증은 CODEX_HOME 그대로), `--ephemeral`, `--output-schema`, `-o/--output-last-message`, `codex exec resume <id>`(멀티턴). 프로세스 상주가 불가능할 때의 폴백으로만 사용.
- 참고: `codex mcp-server`는 이 버전 `--help`에 없음. `codex proto`도 없음. 상주형 공식 인터페이스는 `app-server`(문서: "Use it when you want a deep integration inside your own product.").

### 3.3 app-server 프로토콜 요점 (`codex app-server generate-json-schema`로 확인)
- 요청: `initialize` → `initialized` 알림 → `thread/start` → `turn/start {threadId, input:[{type:"text"},{type:"localImage",path}], model, effort}` → 알림 `item/agentMessage/delta`, `thread/tokenUsage/updated`, `turn/completed {turn:{status, error:{message, codexErrorInfo}}}`. 중단 `turn/interrupt {threadId, turnId}`.
- 상태(모델 호출 없음): `account/read` → `{account:{type:"chatgpt", planType:"plus"}}`; `account/rateLimits/read` → `primary`(300분 창), `secondary`(10080분=주간 창) `usedPercent/resetsAt`, `ordinaryUsageAllowed`, `credits{hasCredits, balance}`, `rateLimitReachedType`; 변경 시 `account/rateLimits/updated` 알림.
- 오류 분류: `codexErrorInfo` ∈ `usageLimitExceeded`, `rateLimitExceeded`, `sessionBudgetExceeded` → **rate_limited** / `unauthorized` → **logged_out** / `httpConnectionFailed`, `responseStream*`, `serverOverloaded`, `internalServerError` → **network**. 로그아웃 상태는 `account/read`의 `account:null`(+`requiresOpenaiAuth:true`)로 사전 감지.
- 서버→클라이언트 요청(`item/*/requestApproval`, `account/chatgptAuthTokens/refresh` 등)은 전부 거절 응답. **`account/rateLimitResetCredit/consume`, `account/sendAddCreditsNudgeEmail`, `account/login/start`(apiKey 모드)는 절대 호출하지 않음.**
- 실측 한도 상태(2026-11-11): 5시간 창 19%, **주간 창 93%** 사용, 크레딧 0, 무료 "한도 리셋 크레딧" 2개 보유(자동 사용 안 함 — 사용 여부는 사용자 판단).

### 3.4 Plus 이상 과금 가능성
- 공식 가격 문서: Plus/Pro는 한도 도달 시 **크레딧을 구매해** 계속 쓸 수 있고 "After you reach your included limits, available credits let you continue working." → **크레딧 잔액이 있으면 한도 초과분이 크레딧에서 차감될 수 있음**. 현재 잔액 0이라 과금 경로 없음.
- 안전장치: (1) 크레딧을 구매하지 않는다, (2) 브리지가 `usedPercent ≥ 95`, `ordinaryUsageAllowed=false`, `rateLimitReachedType`, `spendControlReached` 중 하나라도 보면 호출 거부, (3) 프로세스 env에서 `OPENAI_API_KEY`/`CODEX_API_KEY` 제거, `account.type !== "chatgpt"`이면 거부, (4) priority 티어 미사용.
- 문서상 Plus 5시간 창 추정 허용량(로컬 메시지): GPT-6 Luna **350–3,000**, GPT-6.1 Sol 15–160, GPT-6 Astra 5–45 (+주간 한도 별도).

---

## 4. Claude Code 상세

### 4.1 실행 파일
- `%LOCALAPPDATA%\Claude-Data\<설치ID>\claude-code\<semver>\<hash>\claude.exe` (현재 2.1.321, 2.1.317도 공존) → **semver 최고 버전** 선택. 다음 후보 `~/.local/bin/claude.exe`, PATH.

### 4.2 헤드리스 사용법 (검증 완료)
```
claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages
       --model haiku --tools "" --strict-mcp-config --disable-slash-commands --no-session-persistence
       --setting-sources "" --permission-mode dontAsk --system-prompt "<페르소나>"
stdin  ← {"type":"user","message":{"role":"user","content":[{"type":"text","text":"..."},
          {"type":"image","source":{"type":"base64","media_type":"image/jpeg","data":"..."}}]}}
stdout → system/init(apiKeySource, model) · stream_event(text_delta) · rate_limit_event · result(턴마다 1개)
```
- 한 프로세스에 여러 턴을 순차 전송 가능(턴마다 `result`), stdin을 닫으면 종료.
- **`--bare` 금지**: 문서상 bare 모드는 "never reads OAuth credentials" → API 키만 사용 = 과금 경로.
- 재개: `--resume <session_id>` / `--continue` (단, `--no-session-persistence` 시 불가). 앱은 상주 프로세스+자체 기억 주입을 쓰므로 세션 저장 불필요.
- `--system-prompt`는 기본 스냅샷 모드(on)라 대화 중 바뀌지 않음 → 페르소나는 고정, 자주 바뀌는 기억/상태는 user 턴 앞 `<context>`로 주입(참조 구현 방식). 페르소나 변경 시 프로세스 재기동.
- 취소: 상주 프로세스 kill 후 다음 호출에 재기동(약 1초). Windows에서 SIGINT 전달이 불안정해 이 방식 채택.

### 4.3 로그인 / API 과금 회피
- 로그인: 사용자가 직접 `claude auth login`(또는 대화형 `/login`) — 브라우저에서 claude.ai 구독 계정으로 완료. 현재 상태: `authMethod:"claude.ai"`, `subscriptionType:"max"`, `planTier:"max_5x"`, 만료 2026-12-09 → 만료 전 사용자가 `/login` 갱신 필요(앱은 3일 전 알림 권장).
- 인증 우선순위(문서): ①Bedrock/Vertex/Foundry 변수 ②`ANTHROPIC_AUTH_TOKEN` ③`ANTHROPIC_API_KEY` — **"In non-interactive mode (-p), the key is always used when present."** ④`apiKeyHelper` ⑤`CLAUDE_CODE_OAUTH_TOKEN` ⑥프로필/페더레이션 ⑦`/login` 구독 OAuth.
- 따라서 브리지는 자식 env에서 ①~⑥ 관련 변수를 모두 제거하고, `--setting-sources ""`로 사용자/프로젝트 settings의 `apiKeyHelper` 유입을 막는다(관리형 설정은 여전히 적용되나 이 PC엔 없음). 추가로:
  - 호출 전 `claude auth status` → `authMethod==="claude.ai" && apiProvider==="firstParty" && subscriptionType∈{pro,max,ultra}` 아니면 **거부**
  - `system/init.apiKeySource !== "none"` 이면 즉시 프로세스 종료·거부
  - `rate_limit_event.isUsingOverage === true` 또는 `status !== "allowed"` 또는 utilization ≥ 0.95 → 정지
  - `system/api_retry` 이벤트의 `error` ∈ `rate_limit, billing_error` → 프로세스 종료(CLI 자동 재시도 차단), `authentication_failed, oauth_org_not_allowed, account_on_hold` → logged_out
  - `result.is_error` + `api_error_status` 401/403·"Not logged in · Please run /login"·"Login expired" → logged_out, 429·"usage limit"·"extra usage" → rate_limited
- 현재 Max 계정은 `overageStatus:"rejected"`, `overageDisabledReason:"org_level_disabled"` → **추가 사용량(Extra usage) 꺼져 있음**. 사용자가 claude.ai 설정에서 켜지 않는 한 한도 초과 시 과금 대신 차단된다. **Extra usage를 켜지 말 것**을 사용자 안내 문구에 포함.

---

## 5. 서비스별 기능 매트릭스

| 기능 | Codex (Plus, app-server, gpt-6-luna) | Claude Code (Max 5x, stream-json, Haiku) |
|---|---|---|
| 한국어 대화 | ✅ 자연스러움(짧은 답에 적합) | ✅ 자연스러움, 페르소나 말투 유지 우수 |
| 페르소나 주입 | ✅ `baseInstructions`(시스템 프롬프트 교체) | ✅ `--system-prompt` |
| 기억 주입 | ✅ 턴 앞 `<context>` / `developerInstructions` | ✅ 턴 앞 `<context>` (system은 스냅샷 고정) |
| 멀티턴 | ✅ 스레드 유지(ephemeral) | ✅ 상주 프로세스 |
| 이미지 입력 | ✅ `localImage` 경로 (+~1.2k 토큰) | ✅ base64 (+~1.3k 토큰) |
| 연속 화면 프레임 | △ 가능하나 주간 한도 소모가 큼, 스레드 누적 토큰 증가 → 주기적 새 스레드 | △ 가능, 이미지가 대화 컨텍스트에 누적 → 관찰 전용 프로세스 분리·주기적 재기동 |
| 지연(첫 토큰) | 1.5–2.6 s | 0.65–0.8 s(후속), 1.5–1.9 s(첫 턴) |
| 사용량 조회(무소모) | ✅ `account/rateLimits/read` (%, 리셋 시각, 크레딧) | △ 응답 중 `rate_limit_event`로만(호출 없이 조회하는 공식 방법 미확인) |
| 한도 도달 신호 | `codexErrorInfo: usageLimitExceeded` 등 | `rate_limit_event.status`, `api_retry.error`, `result.api_error_status` |
| 과금 경로 위험 | 크레딧 잔액(현재 0) | Extra usage(현재 꺼짐), API 키 env |

---

## 6. 이용 약관 검토 (솔직한 판단: 회색지대 포함)

**Anthropic (Claude Code 문서 "Legal and compliance")**
- "Advertised usage limits for Pro, Max, and Ultra plans assume ordinary, individual usage of Claude Code and the Agent SDK."
- "**OAuth authentication** is intended exclusively for purchasers of Claude Free, Pro, Max, Ultra, Team, and Enterprise subscription plans and is designed to support ordinary use of Claude Code and other native Anthropic applications."
- "Anthropic does not permit third-party developers to offer Claude.ai login into their own applications, or to route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users. Moreover, developers may not collect, store, or intermediate Claude.ai credentials or session tokens"
- 반면 "Nor does it prevent an end user from signing in to the unmodified Claude Code binary with their own Claude subscription".
- 판단: 본 앱은 (a) 수정하지 않은 Claude Code 바이너리를, (b) 사용자 본인이 본인 PC에서 로그인한 상태로, (c) 토큰을 읽거나 중개하지 않고 구동한다 → 금지 조항(타 사용자 대상 로그인 제공·토큰 중개)에는 해당하지 않는다. 그러나 "제품을 만드는 개발자는 API 키를 써야 한다"는 문장과 "ordinary use of Claude Code" 전제에 비춰 **코딩 도구가 아닌 상시 컴패니언 용도는 명시적으로 허용된 것도 아닌 회색지대**다. → 개인 사용 한정, 배포 금지, 호출량 보수적 운영, 문의 필요 시 Anthropic에 확인(문서가 "contact sales" 안내).

**OpenAI (Codex)**
- app-server 문서: "the interface Codex uses to power rich clients" / "Use it when you want a deep integration inside your own product." — ChatGPT 관리형 로그인(`chatgpt` 모드: "Codex owns the ChatGPT OAuth flow, persists tokens, and refreshes them automatically")을 공식 지원. 우리는 이 모드만 사용하고 `chatgptAuthTokens`(외부 토큰 주입)는 쓰지 않는다.
- 가격 문서: Plus는 "Codex SDK, `codex exec`, and scriptable workflows"가 기능표에 있으나 Plus 체크 여부를 텍스트로 확정하지 못함.
- ChatGPT 소비자 이용약관에는 "automatically or programmatically extract data or Output" 금지 조항이 있다(공식 페이지는 자동 조회 차단(403)으로 원문 직접 확인 실패, 2차 자료로만 확인). 공식 Codex 클라이언트를 통한 사용은 제품이 제공하는 경로지만, **비코딩 상시 사용은 역시 회색지대**.
- 판단: 개인용·저빈도로 운영, 대량/자동 반복 추출성 사용(예: 1초 간격 프레임 분석) 금지.

---

## 7. 역할 분담 권장

| 역할 | 1순위 | 2순위(network/unavailable일 때만) | 이유 |
|---|---|---|---|
| 일상 대화·감정 반응 | Claude Haiku | Codex luna | 후속 턴 첫 토큰 0.65 s, 페르소나 유지, Max 한도 여유(5h 22%, 7d 6%) |
| 화면 관찰(이미지) | Claude Haiku *(당분간)* → 주간 리셋 후 Codex luna | 다른 쪽 | Codex 주간 93% 사용 중. 리셋 후에는 luna(Plus 5h 350–3,000 메시지)로 이전해 Claude 한도를 대화에 남김 |
| 깊은 대화/기억 요약(드물게) | Claude Sonnet | – | 품질, 저빈도 |
- **rate_limited / logged_out / auth_mode_refused는 폴백하지 않는다**(조용한 한도 소모·과금 경로 차단, 사용자에게 상태 표시). 폴백은 network/unavailable일 때 *다른 구독 프로바이더*로만.
- 사용자가 직접 코딩용으로도 두 구독을 쓰고 있으므로(측정 중 Codex 주간 93%), 앱 예산은 전체 한도의 일부로 잡는다.

## 8. 화면 관찰 주기 (한도 기반 추정)

| 근거 | 수치 |
|---|---|
| Claude Max 5x | Haiku 3턴+Sonnet 2턴 ≈ 5시간 창 ≤1% → 소형 호출 약 **500회/5h 이상 여유** 추정(1% 단위라 오차 큼) |
| Codex Plus | 문서상 Luna **350–3,000회/5h**, 단 주간 한도가 별도이며 현재 93% |
| 이미지 1회 비용 | 입력 ~2.2–6.5k 토큰, 1.5–4 s |

권장 운영값(사용자 본인의 코딩 사용분을 남기기 위해 앱 몫을 각 창의 ~20–30%로 제한):
- **기본: 이벤트 기반 + 하한 2분** — 활성 창 전환/제목 변경/장시간 정지 감지 시에만 캡처, 그 외 2~5분에 1프레임 → **시간당 12~30회**.
- 대화 중이거나 사용자가 "봐줘" 요청 시만 일시적으로 30초 간격(최대 5분 지속).
- 하루 상한 ~200 이미지 호출. 축소 해상도(1280×720 이하 JPG, 품질 60~70)로 토큰 절약. 직전 프레임과 픽셀 차이가 작으면 전송 생략(로컬 판단).
- 적응형 감속: 5시간/주간 사용률 50%↑ → 간격 2배, 80%↑ → 화면 관찰 중지(대화만), 95%↑ → 전체 중지(브리지 자동).
- 연속 프레임은 대화 스레드와 **별도 세션**에서 처리하고 10~20프레임마다 세션 재시작(컨텍스트 누적 토큰 방지), 결과는 짧은 텍스트 요약만 대화 세션의 `<context>`로 전달.

## 9. 참조 구현 개요 (`llm-bridge-reference.js`)
- `discoverCodex()/discoverClaude()`: 버전 폴더 중 최신 자동 선택, `L2D_CODEX_EXE`/`L2D_CLAUDE_EXE`로 수동 지정 가능.
- `safeEnv()`: `OPENAI_API_KEY, CODEX_API_KEY, ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, CLAUDE_CODE_OAUTH_TOKEN, CLAUDE_CODE_USE_*, *_BASE_URL, ANTHROPIC_PROFILE …` 제거.
- `CodexProvider`: app-server 상주, 기능/MCP 비활성, `status()`=account/read+rateLimits/read(무소모), `chat()` 스트리밍(onDelta)·이미지·취소(turn/interrupt)·타임아웃, 한도 95%/크레딧 상태 감시.
- `ClaudeCodeProvider`: stream-json 상주, `status()`=`claude auth status`(claude.ai 구독만 허용), init의 apiKeySource·rate_limit_event·api_retry 감시, 취소=프로세스 종료.
- `BridgeError.kind`: `logged_out | rate_limited | network | timeout | cancelled | auth_mode_refused | unavailable | unknown`, 공통 서킷 브레이커(재시도 루프 없음, 리셋 시각 이후 `status()` 재확인).
- `createBridge({roles})`: 역할별 프로바이더 우선순위, network/unavailable에서만 폴백.
- 점검: `node llm-bridge-reference.js status`(무소모), `node llm-bridge-reference.js chat codex|claude [이미지]`(1회 소모). 둘 다 이 PC에서 정상 동작 확인.

## 10. 미해결 / 후속 확인
1. **Codex 주간 사용량 93%** — 사용자 확인 필요. 리셋(주간 창 resetsAt 1794380731 = 2026-11-11 16:05 KST) 전까지 Codex 호출 최소화. 무료 "리셋 크레딧" 2개는 앱이 자동 사용하지 않음(사용자 판단).
2. Codex 남은 ~5k 고정 입력 토큰의 정체(내장 도구 스키마 추정) 및 추가 절감 방법.
3. Claude `post_turn_summary` 이벤트가 **별도 모델 호출(구독 사용량 소모)** 인지, 끄는 옵션이 있는지 미확인.
4. Claude 한도를 모델 호출 없이 조회하는 공식 방법 미확인(현재는 응답 중 `rate_limit_event`로만 갱신).
5. 실제 한도 초과 시의 정확한 오류 문구는 재현하지 않음(재현=한도 소진). 분류 로직은 스키마/문서 기반 + 키워드 매칭이므로, 첫 발생 시 원문을 로그로 남겨 보정해야 함.
6. 약관 회색지대(§6) — 개인용 한정으로 진행하되, 배포 계획이 생기면 두 회사 정책을 다시 확인(Anthropic은 API 키 사용 요구).
7. 앱/CLI 업데이트로 실행 파일 경로·프로토콜(app-server는 `[experimental]`)이 바뀔 수 있음 → 시작 시 `--version` 기록, `initialize` 실패 시 `codex exec` 폴백 경로 고려.
8. `--effort low`가 Haiku의 thinking 토큰(1턴 131개)을 줄이는지 미측정.

## 출처
- Claude Code Legal and compliance: https://code.claude.com/docs/en/legal-and-compliance
- Claude Code Authentication: https://code.claude.com/docs/en/authentication
- Claude Code headless(-p): https://code.claude.com/docs/en/headless
- Codex pricing: https://learn.chatgpt.com/docs/pricing (developers.openai.com/codex/pricing 리다이렉트)
- Codex app-server: https://learn.chatgpt.com/docs/app-server
- OpenAI 소비자 약관 추출 금지 조항(2차 자료): https://conductatlas.com/platform/openai/openai-terms-of-use/provision/CA-P-078686/no-automated-extraction-of-data-or-output/ , 커뮤니티 논의: https://community.openai.com/t/building-a-browser-to-codex-bridge-via-codex-mcp-server-tou-clarification-needed/1375345
- 로컬 확인: `codex --help`, `codex exec --help`, `codex app-server generate-json-schema`, `codex features list`, `claude --help`, `claude auth status`
