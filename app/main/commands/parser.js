'use strict';
// 카테고리 11 규칙 기반 한국어 명령 해석기.
// 원칙: 문장 "전체"가 명령 형태일 때만 명령으로 본다(앞뒤에 다른 내용이 붙으면 일반 대화 → LLM).
//   - 띄어쓰기·문장부호를 없애고, 앞의 부름말(히요리야, 저기)과 정도 부사(좀, 조금, 잠깐, 다시)를 뺀 뒤 비교한다.
//   - 끝맺음(줘/주세요/줄래/줄 수 있어/해/요)은 AUX로 허용한다.
//   - 남의 말 전하기("~달래", "~라고 했어"), 방법 질문("~하는 법"), 부정("~지 마" 단, 명령 자체가 금지형인 경우 제외)은 걸리지 않는다.
// 반환: { intent, args, confidence, needConfirm? } | null
const { DURATION_SRC, durationToMs } = require('./duration');

let memoryIntent = null;
try { memoryIntent = require('../memory/intent'); } catch { memoryIntent = null; }

// 요청 끝맺음
const AUX = '(?:줘|줘요|줘라|주라|주세요|주실래요?|주시겠어요|주시겠어|줄래요?|줄수있(?:어|어요|니|나|나요|을까|을까요|지)|주겠(?:니|어)|주면좋겠어|줘봐|줘볼래|봐|봐줘|봐요|봐라|라|요)?';
const HAE = '(?:해|해줘|해줘요|해주세요|해줄래|해줄래요|해줄수있어|해봐|해요|해라|하자|할래|해볼래)';

// 앞쪽 부름말·군말(맨 앞 토큰들만 제거)
const LEAD_FILLERS = new Set(['야', '저기', '저기요', '음', '음음', '어', '아', '자', '그럼', '그러면', '근데', '혹시', '우리', '너', '너는', '얘', '얘야', '있잖아', '이봐', '여보세요', '헤이', 'hey', '오케이', 'ok']);
// 어디에 있어도 빼는 정도 부사(토큰 단위)
const SOFT_TOKENS = new Set(['좀', '조금', '조금만', '살짝', '잠깐', '잠시', '잠시만', '한번', '빨리', '얼른', '그냥', '제발', '다시', '지금', '이제', '바로', '당장', '한번만', '좀만']);

const STOP_RE = /^(?:그만말해(?:줘|요)?|말그만해(?:줘|요)?|잠깐만(?:요)?)$/;

// 남의 말 전하기·간접 인용·방법 질문 → 명령 아님(안전장치. 정규식이 이미 전체 일치를 요구하지만 기억 해석기는 부분 일치이므로 필요)
const REPORTED_RE = /(달래|달라고|달라더라|하래|하라고|하라더라|라고\s*(?:했|하더|말했|그러|하네|하던)|(?<!줄|실|볼|할|갈|올|있을|앉을|숨을)래요?\s*[.?!]*$|냐고|자고\s*(?:했|하더))/;
const HOWTO_RE = /(하는|보는|맞추는|여는|쓰는|잠그는|끄는|켜는|만드는|설정하는)\s*(?:법|방법)|어떻게|방법\s*(?:알려|좀|이)|기능\s*(?:있|이\s*있|돼)/;

const N_SINO = { 일: 1, 이: 2, 삼: 3, 사: 4, 오: 5, 육: 6, 칠: 7, 팔: 8, 구: 9 };
const N_NATIVE = { 첫: 1, 한: 1, 하나: 1, 두: 2, 둘: 2, 세: 3, 셋: 3, 네: 4, 넷: 4, 다섯: 5 };
const DISPLAY_NUM = '(\\d|[일이삼사오육칠팔구]|첫|한|하나|두|둘|세|셋|네|넷|다섯)';
function displayNumber(s) {
  if (!s) return null;
  if (/^\d$/.test(s)) return Number(s);
  return N_SINO[s] || N_NATIVE[s] || null;
}

const SCREEN_WORD = '(?:모니터|화면|디스플레이)';
const H = { 오른쪽: 'right', 우측: 'right', 오른편: 'right', 왼쪽: 'left', 좌측: 'left', 왼편: 'left' };
const V = { 아래: 'bottom', 아래쪽: 'bottom', 밑: 'bottom', 하단: 'bottom', 위: 'top', 위쪽: 'top', 상단: 'top' };
const H_ALT = '(오른쪽|우측|오른편|왼쪽|좌측|왼편)';
const V_ALT = '(아래쪽|아래|밑|하단|위쪽|위|상단)';
const MOVE_VERB = `(?:가|가봐|가볼래|가있어|가서있어|와|와봐|와볼래|이동${HAE}|이동|옮겨가|옮겨|움직여|비켜|붙어)${AUX}`;

const LLM_TARGETS = [
  { re: /^(?:클로드코드|클로드|claude|claudecode)/, target: 'claude', name: '클로드' },
  { re: /^(?:챗지피티|챗gpt|chatgpt|지피티|gpt|쳇지피티|씨지피티)/, target: 'chatgpt', name: 'GPT' },
];
const LLM_ALT = '(클로드코드|클로드|claudecode|claude|챗지피티|챗gpt|chatgpt|지피티|gpt|쳇지피티|씨지피티)';
function llmTarget(word) {
  for (const t of LLM_TARGETS) if (t.re.test(word)) return { target: t.target, name: t.name };
  return null;
}

const POLITE_ASK_RE = /(?:있을래|볼래|줄래|줄래요|주실래|주실래요|줄수있어|줄수있어요|줄수있니|줄수있나요|주겠어|주겠니|주시겠어요|주시겠어|해줄래|해줄래요|해줄수있어)$/;

// 이름 음성 인식 변형(재검증 02 §4): 첫 음절 ㅣ↔ㅢ, 첫 자음 ㅎ 탈락, 둘째 음절 ㅛ→ㅗ/ㅠ ("히요리" → 희요리·이요리·히오리·희유리…)
function nameVariants(name) {
  const ch = [...String(name || '')];
  const dec = (c) => { const k = c ? c.charCodeAt(0) - 0xAC00 : -1; return k >= 0 && k <= 11171 ? [Math.floor(k / 588), Math.floor((k % 588) / 28), k % 28] : null; };
  const enc = (i, v, f) => String.fromCharCode(0xAC00 + i * 588 + v * 28 + f);
  const firsts = [ch[0]];
  const d0 = dec(ch[0]);
  if (d0) {
    if (d0[1] === 20) firsts.push(enc(d0[0], 19, d0[2]));
    if (d0[1] === 19) firsts.push(enc(d0[0], 20, d0[2]));
    if (d0[0] === 18) for (const f of [...firsts]) { const d = dec(f); firsts.push(enc(11, d[1], d[2])); }
  }
  const seconds = [ch[1]];
  const d1 = dec(ch[1]);
  if (d1 && d1[1] === 12) seconds.push(enc(d1[0], 8, d1[2]), enc(d1[0], 17, d1[2]));
  const out = new Set();
  for (const a of firsts) for (const b of seconds) out.add(`${a || ''}${b || ''}${ch.slice(2).join('')}`);
  return [...out].filter(Boolean);
}

// ───── 정규화 ─────
function normalize(text, { names = [] } = {}) {
  const raw = String(text == null ? '' : text).trim();
  let s = raw.toLowerCase().replace(/[　\s]+/g, ' ');
  const question = /\?\s*[.!~]*$/.test(s) || /？$/.test(s);
  s = s.replace(/[.,!~…"'“”‘’()\[\]{}:;？?ㅎㅋ]+/g, ' ').trim();
  let tokens = s.split(' ').filter(Boolean);
  const nameForms = new Set();
  for (const n of names) {
    if (!n) continue;
    const b = String(n).toLowerCase();
    for (const v of nameVariants(b)) for (const suf of ['', '야', '아', '씨', '님', '쨩', '짱', '이', '의']) nameForms.add(v + suf);
  }
  // 맨 앞 부름말 제거(여러 개 가능)
  while (tokens.length > 1 && (LEAD_FILLERS.has(tokens[0]) || nameForms.has(tokens[0]))) {
    const wasName = nameForms.has(tokens[0]);
    tokens.shift();
    // "히요리 씨, …"처럼 띄어 쓴 높임말도 함께 뗀다
    if (wasName && tokens.length > 1 && /^(?:씨|님|양|야|아)$/.test(tokens[0])) tokens.shift();
  }
  // 마지막에 붙은 부름말("숨어줘 히요리야")
  while (tokens.length > 1 && nameForms.has(tokens[tokens.length - 1])) tokens.pop();
  // 흔한 오타·음성 인식 표기: '잇어'→'있어'("앉아잇어")
  tokens = tokens.map((t) => t.replace(/잇(어요|어|을래|을게|는)/g, '있$1'));
  const compactAll = tokens.join('');
  // "숨어 줄래?", "이 창에 기대 줄래?"처럼 요청 어미로 끝나는 물음은 질문이 아니라 부탁이다(재검증 02 §6)
  const politeAsk = question && POLITE_ASK_RE.test(compactAll);
  const softened = tokens.filter((t) => !SOFT_TOKENS.has(t));
  const core = (softened.length ? softened : tokens).join('').replace(/^좀(?=.)/, '');
  return { raw, question: question && !politeAsk, tokens, compactAll, core };
}

// ───── 규칙 표 ─────
// 각 규칙: { intent, re, args?(m, n) => object|null, confidence?, guard?(n) }
const RULES = [];
function rule(intent, re, args, extra = {}) { RULES.push({ intent, re, args, ...extra }); }

// 0) 말 멈추기(음성 팀이 키워드로 처리. 글로 오면 여기서 tts.stop)
//    → normalize 전에 별도 처리(잠깐만이 SOFT 토큰과 겹치지 않도록)

// 1) 비켜 서기
rule('window.stepAside', new RegExp(`^(?:옆으로|저쪽으로|저리로?|한쪽으로|구석으로|딴데로|다른데로)?(?:비켜|비켜서|비켜줄래|비켜있어|비켜서있어|비켜봐줄래|비켜바|비켜봐|비켜볼래)${AUX}$`));
rule('window.stepAside', new RegExp(`^(?:옆으로|저쪽으로|저리로?|한쪽으로|구석으로|딴데로|다른데로)(?:가|가봐|가있어|가서있어|좀가|이동${HAE}|붙어)${AUX}$`));
rule('window.stepAside', new RegExp(`^(?:화면|앞|이거|글씨|글자|내화면|창)?(?:을|를)?(?:가리지마|가리지말아|가리지말아줘|가리지마요|가리지말고비켜)${AUX}$`));

// 2) 지정 위치로(현재 모니터 또는 "2번 모니터 오른쪽 아래")
rule('window.moveTo', new RegExp(`^(?:${DISPLAY_NUM}(?:번|번째)?${SCREEN_WORD}(?:의|에서)?)?(?:${H_ALT}${V_ALT}?|${V_ALT}${H_ALT}?)(?:구석|모서리|끝|코너)?(?:으로|로|에)${MOVE_VERB}$`),
  (m) => {
    const h = m[2] ? H[m[2]] : (m[5] ? H[m[5]] : null);
    const v = m[3] ? V[m[3]] : (m[4] ? V[m[4]] : null);
    const display = displayNumber(m[1]);
    if (!h) return { corner: null, vertical: v, display }; // "위로 가줘": 좌우가 모호 → 확인
    return { corner: `${v || 'bottom'}-${h}`, display };
  });
rule('window.moveTo', new RegExp(`^(?:${DISPLAY_NUM}(?:번|번째)?${SCREEN_WORD}(?:의|에서)?)?(?:한가운데|가운데|중앙|정중앙)(?:으로|로|에)${MOVE_VERB}$`),
  (m) => ({ corner: 'center', display: displayNumber(m[1]) }));

// 3) 모니터 이동
rule('window.goToDisplay', new RegExp(`^(?:${DISPLAY_NUM}(?:번|번째)?${SCREEN_WORD}|${SCREEN_WORD}${DISPLAY_NUM}(?:번)?)(?:으로|로|에)?(?:다시)?(?:가|가봐|가볼래|가있어|이동${HAE}|이동|옮겨가|옮겨|넘어가|건너가|와|와봐|돌아와|돌아가|와볼래)${AUX}$`),
  (m) => ({ display: displayNumber(m[1] || m[2]) }));
rule('window.goToDisplay', new RegExp(`^(다른|옆|반대편|반대쪽|저쪽|저|다른쪽|메인|주|기본)${SCREEN_WORD}(?:으로|로|에)(?:다시)?(?:가|가봐|가볼래|가있어|이동${HAE}|이동|옮겨가|옮겨|넘어가|건너가|와|와봐|돌아와|돌아가|와볼래)${AUX}$`),
  (m) => ({ display: ['메인', '주', '기본'].includes(m[1]) ? 'primary' : 'other' }));

// 4) 자동 이동 중지/재개
rule('window.stopRoam', new RegExp(`^(?:(?:거기|여기|그자리|이자리)(?:에|서|에서)?(?:가만히|가만)?(?:있어|서있어|있어줘|있을래|있어요|머물러|기다려)|가만히있어|가만있어|그대로있어|돌아다니지마|돌아다니지말아|돌아다니지말고있어|움직이지마|움직이지말아|그만돌아다녀|돌아다니는거그만|산책그만|산책그만해|자동이동꺼|자동이동멈춰|자동이동중지)${AUX}$`),
  null, { guard: (n) => !n.question });
rule('window.startRoam', new RegExp(`^(?:맘대로|마음대로|자유롭게|편하게)?(?:돌아다녀도돼|돌아다녀도괜찮아|돌아다녀|돌아다녀도좋아|자유롭게돌아다녀|자유롭게다녀|마음대로돌아다녀|맘대로돌아다녀|산책해|산책해도돼|산책다녀|움직여도돼|자동이동켜|자동이동다시켜|자동이동시작)${AUX}$`));

// 5) 음량(크기보다 먼저: "소리 크게 해줘")
rule('voice.volumeDown', new RegExp(`^(?:(?:조용히|작게|살살|작은소리로|낮은소리로)(?:말해|얘기해|이야기해|말할래|말하자)|(?:소리|목소리|볼륨|음량|말소리)(?:를|좀)?(?:줄여|낮춰|작게${HAE}|작게|줄여줘|낮춰줘|조금만|더작게))${AUX}$`));
rule('voice.volumeUp', new RegExp(`^(?:(?:크게|또박또박크게|큰소리로)(?:말해|얘기해|이야기해|말할래|말하자)|(?:소리|목소리|볼륨|음량|말소리)(?:를|좀)?(?:키워|높여|올려|크게${HAE}|크게|더크게))${AUX}$`));

// 6) 크기
rule('window.scale', new RegExp(`^(?:너|크기|캐릭터|몸|사이즈)?(?:를|좀)?(?:더)?(?:작아져|작아져봐|작아질래|작게${HAE}|작게|줄어들어|줄여|줄어줘)${AUX}$`), () => ({ dir: 'down' }), { guard: (n) => !/소리|볼륨|음량/.test(n.core) });
rule('window.scale', new RegExp(`^(?:너|크기|캐릭터|몸|사이즈)?(?:를|좀)?(?:더)?(?:커져|커져봐|커질래|크게${HAE}|크게|키워|커줘)${AUX}$`), () => ({ dir: 'up' }), { guard: (n) => !/소리|볼륨|음량/.test(n.core) });
rule('window.scale', new RegExp(`^(?:크기|사이즈)(?:를)?(?:줄여|작게${HAE}|작게)${AUX}$`), () => ({ dir: 'down' }));

// 7) 숨기/나오기
rule('window.hide', new RegExp(`^(?:숨어|숨어있어|숨어줘|숨을래|숨어봐|사라져|사라져봐|안보이게${HAE}|들어가있어|숨어있을래)${AUX}$`), null, { guard: (n) => !n.question });
rule('window.show', new RegExp(`^(?:나와|나와봐|나와줘|나와도돼|나와도괜찮아|나타나|나타나봐|돌아와|보여|보여줘)${AUX}$`), null, {
  // "보여줘"만 단독일 때는 무엇을 보여달라는지 모호 → '다시'가 있을 때만
  guard: (n) => !/^(?:보여|보여줘)/.test(n.core) || n.tokens.includes('다시'),
});

// 8) 앉기
// 8-0) 일어서기("일어나", "일어나줘/죠", "일어서", "그만 앉아") — 재검증 F4
rule('window.standUp', new RegExp(`^(?:이제|그만)?(?:앉아있고|앉고|기대고|기대지말고|앉아있지말고)?(?:일어나|일어나봐|일어날래|일어서|일어서봐|일어서있어|일어나서있어|그만앉아|그만앉아있어|앉지마|앉아있지마|일어나야지)${AUX}$`), null, { guard: (n) => !n.question });

// 8-1) 바닥으로 내려오기·바닥에 앉기("바닥으로 내려와", "내려와", "거기 바닥에 앉아 있어") — 창 위 앉기보다 먼저
rule('window.sitFloor', new RegExp(`^(?:거기|여기|저기)?(?:바닥|땅|아래|밑)?(?:에|으로|로)?(?:내려와|내려와봐|내려올래|내려가|내려가있어|내려앉아|내려와서앉아|내려와서앉아있어|내려가서앉아|내려가서앉아있어)${AUX}$`), null, { guard: (n) => !n.question });
rule('window.sitFloor', new RegExp(`^(?:거기|여기|저기)?(?:바닥|땅바닥|땅)(?:에|에서|에다)?(?:앉아|앉아있어|앉아있을래|앉아줘|앉아봐|앉을래|앉아서있어|앉아서쉬어|앉아서기다려|내려앉아)${AUX}$`), null, { guard: (n) => !n.question });
// "저 창 위에 올라가서 앉아줘", "창 위에 앉아": 창 위를 분명히 말함 → 바닥에 앉아 있어도 창을 고른다(PM-A J1)
rule('window.sit', new RegExp(`^(?:이|저|그|여기|거기|저기|옆)?(?:창|창문)(?:위|위에|위로|꼭대기)(?:에|로|에다)?(?:올라가서|올라가|올라와서|올라)?(?:앉아|앉아줘|앉아있어|앉아봐|앉아볼래|앉을래|앉아있을래|앉아서있어|앉아서쉬어)${AUX}$`),
  () => ({ onWindow: true }), { guard: (n) => !n.question });
rule('window.sit', new RegExp(`^(?:여기|거기|저기|이창위|창위|이창|창)?(?:에|에서)?(?:앉아|앉아있어|앉아있을래|앉아줘|앉아봐|앉을래|앉아서있어|앉아서쉬어|앉아서기다려)${AUX}$`), null, { guard: (n) => !n.question });

// 9) 기대기 (창 제목 지정 가능: "크롬 창에 기대줘")
rule('window.lean', new RegExp(`^(?:(이|저|그|여기|거기)?(?:창|창문|윈도우)?(?:에|에다|쪽에)?|(.{1,30}?)(?:창|창문|윈도우)(?:에|에다|쪽에)|(.{1,30}?)(?:에|에다))(?:기대|기대줘|기대있어|기대서있어|기대어있어|기대봐|기대어|기대볼래|기대서쉬어)${AUX}$`),
  (m) => {
    const title = (m[2] || m[3] || '').replace(/(?:의|이라는|라는)$/, '');
    if (!title || /^(?:이|저|그|여기|거기|이거|저거|그거)$/.test(title)) return { title: null };
    // "옆 창", "바로 옆", "가까운 창"은 제목이 아니라 캐릭터 옆 가장 가까운 창(재검증 01 2회차 #1)
    if (/^(?:옆|옆에|옆에있는|옆의|그옆|바로옆|바로옆에|바로옆에있는|저기|저기있는|가까운|제일가까운|가장가까운|근처|근처에있는|옆쪽)$/.test(title)) return { title: null, nearest: true };
    // "의자에 기대 있어"처럼 창이라는 말 없이 "X에"만 있으면 요청 어미(줘/봐/줄래)가 있을 때만 명령
    if (m[3] && !/(?:줘|주세요|줄래|줄래요|봐|봐줘|주라)$/.test(m[0])) return null;
    return { title };
  }, { guard: (n) => !n.question && !/^기대(?:요)?$/.test(n.core) }); // "기대!"(기대된다)는 대화

// 10) 집중 모드
rule('settings.focus', new RegExp(`^(?:집중모드|집중)(?:를|좀)?(?:켜|켜줘|시작|시작${HAE}|on|로바꿔|로전환${HAE}|${HAE})${AUX}$`), () => ({ on: true }));
rule('settings.focus', /^(?:나|나지금)?집중(?:좀)?(?:할게|할게요|해야돼|해야해|해야겠어|할래)$/, () => ({ on: true }));
rule('settings.focus', new RegExp(`^(?:집중모드|집중)(?:를|좀)?(?:꺼|끄|끝|끝내|해제|해제${HAE}|off|풀어|그만)${AUX}$`), () => ({ on: false }));
rule('settings.focus', /^(?:집중|집중모드)(?:다)?(?:끝났어|끝났어요|끝났다|끝|다했어|다했다|끝났당|끝)$/, () => ({ on: false }));

// 11) 음성 출력
rule('voice.output', new RegExp(`^(?:목소리|음성|소리|말소리|음성출력|음성답변|tts)(?:를|는|좀)?(?:꺼|끄|꺼놔|꺼둬|끄기|off|없애|빼)${AUX}$`), () => ({ on: false }));
rule('voice.output', new RegExp(`^(?:음소거${HAE}|음소거|소리내지마|소리내지말아|말하지말고채팅으로${HAE}|채팅으로만말${HAE}|글로만대답${HAE}|글로만${HAE})${AUX}$`), () => ({ on: false }));
rule('voice.output', new RegExp(`^(?:목소리|음성|소리|말소리|음성출력|음성답변|tts)(?:를|좀)?(?:켜|켜놔|켜둬|켜기|on|살려)${AUX}$`), () => ({ on: true }));
rule('voice.output', new RegExp(`^(?:음소거(?:를)?(?:풀어|해제${HAE}|해제|꺼)|소리내서말${HAE}|목소리로말${HAE}|다시말로${HAE})${AUX}$`), () => ({ on: true }));

// 12) 마이크(표 밖이지만 자연스러운 변형). 켜기는 채팅으로만 도달 가능.
rule('mic.set', new RegExp(`^(?:마이크|마이크입력)(?:를|좀)?(?:꺼|끄|꺼놔|꺼둬|off)${AUX}$`), () => ({ on: false }));
rule('mic.set', new RegExp(`^(?:마이크|마이크입력)(?:를|좀)?(?:켜|켜놔|켜둬|on)${AUX}$`), () => ({ on: true }));

// 13) 화면 같이 보기
rule('screen.start', new RegExp(`^(?:${DISPLAY_NUM}(?:번|번째)?(?:모니터|화면|디스플레이)(?:을|를)?|(?:내|이|지금)?화면(?:을|를)?)(?:같이|함께|좀)?(?:보자|봐|봐줘|볼래|봐봐|봐줄래|보여줄게|공유할게|공유${HAE}|공유시작|공유시작${HAE}|공유)${AUX}$`),
  (m) => ({ display: displayNumber(m[1]) }));
// "화면 같이 보자 2번 모니터"처럼 번호가 뒤에 오는 말
rule('screen.start', new RegExp(`^(?:화면|모니터)(?:을|를)?(?:같이|함께|좀)?(?:보자|봐|봐줘|볼래|공유${HAE}|공유)${DISPLAY_NUM}(?:번|번째)(?:모니터|화면|디스플레이)?(?:으로|로|요)?$`),
  (m) => ({ display: displayNumber(m[1]) }));
rule('screen.start', new RegExp(`^(?:화면공유|화면보기)(?:를)?(?:켜|시작|시작${HAE}|${HAE})${AUX}$`), () => ({ display: null }));
rule('screen.stop', new RegExp(`^(?:(?:화면|화면공유|화면보기)(?:을|를|은|는)?(?:그만봐|그만|그만${HAE}|보지마|보지말아|안봐도돼|꺼|끄|중지|중지${HAE}|끝|끝내|멈춰)|그만봐)${AUX}$`));

// 14) 지금 몇 시
rule('time.now', /^(?:지금|현재)?(?:시간이?|시각이?)?몇시(?:야|예요|에요|지|죠|죠요|니|냐|인가|인가요|이야|이죠|쯤이야|쯤이죠|쯤됐어|됐어|됐지|됐죠|됐니|됐냐|됐어요)?$/);
rule('time.now', new RegExp(`^(?:지금|현재)?(?:시간|시각|몇시인지)(?:좀)?(?:알려|말해)${AUX}$`));
rule('time.date', /^(?:오늘|오늘이)?(?:몇월)?(?:며칠|몇일)(?:이야|이에요|이지|이죠|죠|이니|인가요|이냐|이었지|인지알려줘)?$/);
rule('time.date', new RegExp(`^(?:오늘)?(?:날짜|요일)(?:좀)?(?:알려|말해)${AUX}$`));
rule('time.date', /^(?:오늘|오늘이)?무슨요일(?:이야|이에요|이지|이죠|죠|이니|인가요|이냐|인지알려줘)?$/);
rule('time.date', new RegExp(`^오늘(?:날짜|요일)(?:알려|말해)?${AUX}$`));

// 15) 타이머
const LABEL = '([가-힣a-z]{1,12}?)'; // 숫자는 넣지 않는다("10분"의 "1"을 이름으로 먹지 않게)
rule('timer.set', new RegExp(`^${LABEL}??(${DURATION_SRC})(?:짜리)?${LABEL}??타이머(?:를|좀)?(?:맞춰|맞춰줘|설정|설정${HAE}|켜|켜줘|${HAE}|시작|시작${HAE}|걸어|돌려|부탁${HAE}|부탁|하나)?${AUX}$`),
  (m) => ({ ms: durationToMs(m[2]), label: cleanLabel(m[1] || m[3]) }));
rule('timer.set', new RegExp(`^${LABEL}??타이머(?:를|좀)?(${DURATION_SRC})(?:짜리|으로|로)?(?:맞춰|설정|설정${HAE}|켜|${HAE}|시작|시작${HAE}|걸어|돌려)?${AUX}$`),
  (m) => ({ ms: durationToMs(m[2]), label: cleanLabel(m[1]) }));
rule('timer.set', new RegExp(`^(${DURATION_SRC})(?:뒤|후|있다가|지나면|되면)에?(?:알려|깨워|불러|말해|알람${HAE}|알람울려)${AUX}$`),
  (m) => ({ ms: durationToMs(m[1]), label: null }));
rule('timer.cancel', new RegExp(`^(?:(${DURATION_SRC})(?:짜리)?|${LABEL})??타이머(?:를|는)?(다|전부|모두|모든)?(?:취소|취소${HAE}|꺼|끄|멈춰|중지|중지${HAE}|그만|그만${HAE}|삭제|삭제${HAE}|지워|없애|해제|해제${HAE}|끝내)${AUX}$`),
  (m) => ({ ms: m[1] ? durationToMs(m[1]) : null, label: cleanLabel(m[2]), all: Boolean(m[3]) }));
rule('timer.cancel', new RegExp(`^(?:모든|전체)타이머(?:취소|취소${HAE}|꺼|삭제|지워)${AUX}$`), () => ({ ms: null, label: null, all: true }));
rule('timer.list', new RegExp(`^타이머(?:는|가)?(?:목록|리스트|확인|확인${HAE}|상태|얼마나남았|몇분남았|몇초남았|남은시간|몇개|어떻게됐)(?:어|어요|야|지|니|냐|이야|은|는|좀)?(?:보여|알려|말해)?${AUX}$`));
rule('timer.list', /^(?:남은시간|타이머)(?:얼마야|얼마나남았어|얼마남았어|몇분남았어)$/);

// 16) 화면 잠금(위험 → 대상 없는 "잠가줘"는 확인)
rule('system.lock', new RegExp(`^(컴퓨터|피씨|pc|화면|윈도우|윈도우즈|노트북|데스크톱|데스크탑)?(?:을|를|좀)?(?:잠가|잠궈|잠가놔|잠궈놔|잠가둬|잠궈둬|잠금${HAE}|잠금걸어|잠그자|잠글래)${AUX}$`),
  (m) => ({ object: m[1] || null }));
rule('system.lock', new RegExp(`^(?:컴퓨터|피씨|pc|화면)?잠금(?:화면)?(?:으로)?(?:바꿔|전환${HAE}|걸어)?${AUX}$`), () => ({ object: 'screen' }), {
  guard: (n) => /잠금/.test(n.core) && n.core !== '잠금', // "잠금" 한 단어만은 모호
});

// 17) LLM 열기 / 같이 해결하기
rule('llm.open', new RegExp(`^${LLM_ALT}(?:를|을|좀|앱|창)?(?:열어|켜|실행${HAE}|실행|띄워|열기)${AUX}$`), (m) => llmTarget(m[1]));
rule('llm.solve', new RegExp(`^${LLM_ALT}(?:에서|으로|로|한테|에게|랑|이랑)(?:같이)?(?:해결하자|해결해보자|해결할래|해결${HAE}|물어보자|물어볼래|물어봐|해보자|하자|풀자|풀어보자|이어서하자)${AUX}$`), (m) => llmTarget(m[1]));
// "이거 클로드에서 해결하자", "GPT에 물어볼래", "클로드로 넘기자", "지피티한테 맡기자", "이 질문 클로드에 보내자"(재검증 04 F5).
// 넘기기는 질문 정리·복사와 앱 열기까지만 한다(붙여넣기·전송은 사용자).
rule('llm.solve', new RegExp(`^(?:이거|이건|이것|이것도|그거|그건|이질문|이문제|그질문|그문제|이부탁|질문|문제|이)?(?:은|는|을|를|도)?${LLM_ALT}(?:에서|으로|로|한테|에게|랑|이랑|에|에다)(?:같이|한번|다시)?(?:해결하자|해결해보자|해결할래|해결${HAE}|물어보자|물어볼래|물어봐|물어봐줘|여쭤보자|해보자|풀자|풀어보자|넘기자|넘길래|넘겨|넘겨줘|넘겨보자|보내자|보낼래|보내|보내줘|맡기자|맡길래|맡겨|맡겨줘|맡겨보자|가져가자|부탁하자)${AUX}$`), (m) => llmTarget(m[1]));

// 18) 질문 정리해서 복사
rule('llm.prepare', new RegExp(`^(?:질문|이질문|방금질문|지금질문|이거|이내용|내용|부탁|요청)(?:을|를|좀)?(?:정리해서|정리하고|정리해|요약해서)(?:클립보드에)?(?:복사|복사${HAE}|넣어)?${AUX}$`));
rule('llm.prepare', new RegExp(`^(?:질문|이질문|방금질문|지금질문|이거|이내용)(?:을|를|좀)?(?:클립보드에)?(?:복사${HAE}|복사)${AUX}$`));

// 19) 설정 / 20) 기억 목록
rule('ui.settings', new RegExp(`^(?:설정|설정창|설정화면|환경설정|세팅|설정메뉴)(?:을|를|좀)?(?:열어|켜|보여|띄워|열기)${AUX}$`), () => ({ page: 'general' }));
rule('memory.list', new RegExp(`^(?:기억|장기기억|기억한거|기억한것|기억해둔거|기억해둔것)(?:목록|리스트)(?:을|를|좀)?(?:보여|열어|띄워|확인${HAE}|확인|알려)?${AUX}$`));
rule('memory.list', new RegExp(`^(?:기억관리|기억관리화면|기억관리창)(?:을|를|좀)?(?:열어|보여|띄워)${AUX}$`));

function cleanLabel(s) {
  if (!s) return null;
  const t = String(s).replace(/(?:짜리|용|의)$/, '');
  return t || null;
}

// 음성 인식(Whisper)이 명령 끝 '줘'를 '죠·조·져·쥬'로 적는 일이 많다("기대죠", "가죠").
// 원문으로 맞는 규칙이 없을 때만 끝 글자를 '줘'로 바꿔 한 번 더 본다. 바꾼 문장은 물음표가 있어도 요청으로 본다.
// ("앉아 있죠?"는 '앉아있줘'가 되어 어떤 규칙에도 맞지 않으므로 질문은 그대로 질문)
const JWO_RE = /(?:죠|조|져|쥬|저)(요)?$/;
function jwoVariant(n) {
  if (!JWO_RE.test(n.core)) return null;
  const fix = (s) => s.replace(/주(?:죠|조|져|쥬|저)(요)?$/, (_m, yo) => (yo ? '줘요' : '줘')).replace(JWO_RE, (_m, yo) => (yo ? '줘요' : '줘'));
  return { ...n, core: fix(n.core), compactAll: fix(n.compactAll), question: false, jwo: true };
}
// "클로드에서 해결하죠"(청유) → "해결하자"
function hajoVariant(n) {
  if (!/하(?:죠|조)$/.test(n.core)) return null;
  const fix = (s) => s.replace(/하(?:죠|조)$/, '하자');
  return { ...n, core: fix(n.core), compactAll: fix(n.compactAll), question: false };
}
// 기억 해석기(기억 팀)에 넘기기 전 요청형 끝맺음 정리: "기억해 줄래?"·"잊어 줄 수 있어?"·"기억해죠"·"잊어 주죠" → "…줘"
function politeToImperative(raw) {
  return String(raw || '').trim()
    .replace(/\s*(?:줄래요?|줄\s*수\s*있(?:어|어요|을까|을까요|니|나요|겠어|겠니)|주실래요|주시겠어요?|주겠니|주겠어)\s*[?？.!~]*$/, ' 줘')
    .replace(/(?:\s*주)?\s*(?:죠|조|쥬)(요)?\s*[?？.!~]*$/, ' 줘');
}

// 음성 인식 오인식 고치기(재검증 02 §3-B, 모의 결과 +83건·새 오탐 0). 원문으로 해석이 안 될 때만 쓴다.
const STT_FIXUPS = [
  [/^(?:희요리|히오리|이요리|히유리|희유리)/, '히요리'],
  [/^히요리의(?=\s)/, '히요리야'],
  [/음\s+소거/g, '음소거'],
  [/집중\s*모두/g, '집중 모드'],
  [/(목소리|음성|소리|마이크|모드|공유|타이머)\s*(?:거쳐|거져|거죠|거줘|거\s*줘|거주어|고쳐)(요)?\s*[.?!]*$/, '$1 꺼 줘$2'],
  [/가\s*져\s*(?:오|와)\s*[.?!]*$/, '가 줘'],
  [/(\S)\s*주어\s*[.?!]*$/, '$1 줘'],
  [/가\s*저요\s*[.?!]*$/, '가 줘요'],
  [/갖출래/, '가 줄래'],
  [/(가리|돌아다니|움직이|내|잊)지\s*나\s*[.?!]*$/, '$1지 마'],
  [/도\s*드\s*[.?!]*$/, '도 돼'],
  [/(?:이자|이저)\s*죠\s*[.?!]*$/, '잊어 줘'],
  [/타임업|타임은|타이마|타임머/g, '타이머'],
  [/체[스즈]\s*(?:gpt|GPT|지피티)/g, '챗GPT'],
  [/몇\s*이(야|예요|에요)/, '몇 시$1'],
  [/창(?:의|을)\s*기대/, '창에 기대'],
  [/모니카|모니타|모디터/g, '모니터'],
  [/(컴퓨터|피씨|화면)(\s*좀)?\s*장가/, '$1$2 잠가'],
  [/(소리|볼륨)\s*끼워/, '$1 키워'],
];
function sttFixup(text) {
  let t = String(text == null ? '' : text);
  for (const [re, rep] of STT_FIXUPS) t = t.replace(re, rep);
  return t;
}

// 텍스트 전체 해석. opts: { names, memoryParser }
// 순서: 원문 → 끝 '죠'류를 '줘'로 → 음성 인식 오인식 고친 문장(→ 다시 '죠'류)
// 기능이 무엇인지·어떻게 쓰는지 묻는 말은 명령이 아니다("기억 목록이 뭐야", "타이머가 뭐지", "…어떻게 해?", "…뭐하는 거야" — PM-B R-03)
const WHATIS_RE = /(?:뭐야|뭐지|뭐죠|뭐예요|뭐에요|뭐냐|뭐니|뭔데|뭘까|뭐임|뭐하는거(?:야|예요|에요|지|죠|냐|니)?|뭐하는건데|어떻게(?:해|하는거야|하는거지|하는데|써|쓰는거야|쓰는데|하면돼|하면되는데|해야돼|해야해|돼)(?:요)?)$/;
function isWhatIsQuestion(text) {
  const c = String(text || '').toLowerCase().replace(/[\s.,!?~…？]+/g, '');
  return WHATIS_RE.test(c);
}

function parse(text, opts = {}) {
  if (isWhatIsQuestion(text)) return null;
  const r = parseOnce(text, opts);
  if (r) return r;
  const fixed = sttFixup(text);
  if (fixed === String(text == null ? '' : text)) return null;
  const r2 = parseOnce(fixed, opts);
  if (r2) r2.fixed = fixed;
  return r2;
}

function parseOnce(text, opts) {
  const n0 = normalize(text, opts);
  if (!n0.core) return null;
  const first = parseNorm(n0, opts);
  if (first) return first;
  for (const v of [jwoVariant(n0), hajoVariant(n0)]) {
    if (!v) continue;
    const r = matchRules(v);
    if (r) return r;
  }
  // 기억 해석기에 요청형으로 고친 문장을 한 번 더(4·12번)
  const pol = politeToImperative(text);
  if (pol !== String(text || '').trim()) {
    const mr = memoryParse(normalize(pol, opts), opts, true);
    if (mr) return mr;
  }
  return null;
}

function matchRules(n) {
  for (const r of RULES) {
    const m = n.core.match(r.re) || (n.compactAll !== n.core ? n.compactAll.match(r.re) : null);
    if (!m) continue;
    if (r.guard && !r.guard(n)) continue;
    const args = r.args ? r.args(m, n) : {};
    if (args === null) continue;
    const res = { intent: r.intent, args: args || {}, confidence: 0.95, norm: n };
    if (r.intent === 'system.lock' && !args.object) { res.confidence = 0.6; res.needConfirm = true; }
    if (r.intent.startsWith('timer.') && 'ms' in res.args && res.args.ms !== null && !Number.isFinite(res.args.ms)) continue;
    return res;
  }
  return null;
}

function parseNorm(n, opts) {

  if (STOP_RE.test(n.compactAll)) return { intent: 'tts.stop', args: {}, confidence: 1, norm: n };

  const hit = matchRules(n);
  if (hit) return hit;

  return memoryParse(n, opts, false);
}

function memoryParse(n, opts, polite) {
  // 기억 요청: 기억 팀 해석기 사용(부분 일치이므로 전하기·방법 질문을 걸러낸다)
  const mp = opts.memoryParser || (memoryIntent && memoryIntent.parseMemoryIntent);
  if (polite) n = { ...n, question: false };
  if (mp && !REPORTED_RE.test(n.raw) && !HOWTO_RE.test(n.raw)) {
    let mi = null;
    try { mi = mp(n.raw); } catch { mi = null; }
    if (mi && mi.type === 'list') return { intent: 'memory.list', args: {}, confidence: 0.85, norm: n };
    if (mi && mi.type === 'remember') return { intent: 'memory.remember', args: { content: mi.content || '' }, confidence: 0.85, norm: n };
    if (mi && mi.type === 'forget') return { intent: 'memory.forget', args: { content: mi.content || '' }, confidence: 0.85, norm: n };
  }
  return null;
}

module.exports = { parse, normalize, displayNumber, llmTarget, RULES, REPORTED_RE, HOWTO_RE, sttFixup, nameVariants };
