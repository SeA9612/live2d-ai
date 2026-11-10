'use strict';
// 카테고리 11 명령 해석기 표 기반 검사 (LLM 호출 없음)
const test = require('node:test');
const assert = require('node:assert/strict');
const { parse } = require('../../app/main/commands/parser');
const { durationToMs, formatDuration } = require('../../app/main/commands/duration');

const P = (t) => parse(t, { names: ['히요리'] });

// [문장, 의도, 기대 인자 일부]
const POSITIVE = [
  // 1. 비켜봐, 옆으로 가줘
  ['비켜봐', 'window.stepAside'],
  ['비켜줘', 'window.stepAside'],
  ['좀 비켜 줄래?', 'window.stepAside'],
  ['옆으로 가줘', 'window.stepAside'],
  ['옆으로 좀 가 줘', 'window.stepAside'],
  ['히요리야 옆으로 가', 'window.stepAside'],
  ['저리 가', 'window.stepAside'],
  ['화면 가리지 마', 'window.stepAside'],
  // 2. 오른쪽 아래로 가줘
  ['오른쪽 아래로 가줘', 'window.moveTo', { corner: 'bottom-right' }],
  ['왼쪽 위로 가줘', 'window.moveTo', { corner: 'top-left' }],
  ['아래 왼쪽으로 가', 'window.moveTo', { corner: 'bottom-left' }],
  ['오른쪽 하단으로 이동해줘', 'window.moveTo', { corner: 'bottom-right' }],
  ['오른쪽으로 가줘', 'window.moveTo', { corner: 'bottom-right' }],
  ['가운데로 가줘', 'window.moveTo', { corner: 'center' }],
  ['2번 모니터 오른쪽 위로 가줘', 'window.moveTo', { corner: 'top-right', display: 2 }],
  ['위로 가줘', 'window.moveTo', { corner: null, vertical: 'top' }],
  // 3. 2번 모니터로 가줘
  ['2번 모니터로 가줘', 'window.goToDisplay', { display: 2 }],
  ['이 번 모니터로 가 줘', 'window.goToDisplay', { display: 2 }],
  ['두 번째 모니터로 가', 'window.goToDisplay', { display: 2 }],
  ['1번 화면으로 이동해줘', 'window.goToDisplay', { display: 1 }],
  ['모니터 3번으로 가줘', 'window.goToDisplay', { display: 3 }],
  ['다른 모니터로 가줘', 'window.goToDisplay', { display: 'other' }],
  ['메인 모니터로 가', 'window.goToDisplay', { display: 'primary' }],
  // 4. 거기 있어, 돌아다니지 마
  ['거기 있어', 'window.stopRoam'],
  ['돌아다니지 마', 'window.stopRoam'],
  ['가만히 있어', 'window.stopRoam'],
  ['그 자리에 있어 줘', 'window.stopRoam'],
  ['움직이지 마', 'window.stopRoam'],
  // 5. 돌아다녀도 돼
  ['돌아다녀도 돼', 'window.startRoam'],
  ['이제 돌아다녀도 괜찮아', 'window.startRoam'],
  ['자유롭게 돌아다녀', 'window.startRoam'],
  // 6. 조금 작아져, 크게 해줘
  ['조금 작아져', 'window.scale', { dir: 'down' }],
  ['작게 해줘', 'window.scale', { dir: 'down' }],
  ['크기 줄여줘', 'window.scale', { dir: 'down' }],
  ['크게 해줘', 'window.scale', { dir: 'up' }],
  ['좀 더 커져', 'window.scale', { dir: 'up' }],
  ['더 크게', 'window.scale', { dir: 'up' }],
  // 7. 잠깐 숨어줘, 다시 나와
  ['잠깐 숨어줘', 'window.hide'],
  ['숨어', 'window.hide'],
  ['잠시 사라져 줄래', 'window.hide'],
  ['다시 나와', 'window.show'],
  ['나와줘', 'window.show'],
  ['다시 보여줘', 'window.show'],
  ['히요리야 다시 나와', 'window.show'],
  // 8. 앉아 있어
  ['앉아 있어', 'window.sit'],
  ['여기 앉아', 'window.sit'],
  ['창 위에 앉아줘', 'window.sit'],
  // 9. 이 창에 기대줘
  ['이 창에 기대줘', 'window.lean', { title: null }],
  ['여기 기대', 'window.lean', { title: null }],
  ['기대 있어', 'window.lean', { title: null }],
  ['크롬 창에 기대줘', 'window.lean', { title: '크롬' }],
  ['메모장에 기대줘', 'window.lean', { title: '메모장' }],
  // 10. 집중 모드
  ['집중 모드 켜줘', 'settings.focus', { on: true }],
  ['집중모드 시작해', 'settings.focus', { on: true }],
  ['나 집중할게', 'settings.focus', { on: true }],
  ['집중 끝났어', 'settings.focus', { on: false }],
  ['집중 모드 꺼줘', 'settings.focus', { on: false }],
  ['집중 모드 해제해 줘', 'settings.focus', { on: false }],
  // 11. 목소리
  ['목소리 꺼줘', 'voice.output', { on: false }],
  ['음성 꺼', 'voice.output', { on: false }],
  ['음소거 해줘', 'voice.output', { on: false }],
  ['목소리 켜줘', 'voice.output', { on: true }],
  ['소리 다시 켜 줘', 'voice.output', { on: true }],
  // 12. 조용히
  ['조금 조용히 말해줘', 'voice.volumeDown'],
  ['작게 말해 줘', 'voice.volumeDown'],
  ['소리 좀 줄여줘', 'voice.volumeDown'],
  ['볼륨 낮춰', 'voice.volumeDown'],
  ['크게 말해줘', 'voice.volumeUp'],
  ['소리 키워 줘', 'voice.volumeUp'],
  ['목소리 크게 해줘', 'voice.volumeUp'],
  // 13. 화면
  ['화면 같이 보자', 'screen.start', { display: null }],
  ['내 화면 봐줘', 'screen.start', { display: null }],
  ['2번 모니터 같이 보자', 'screen.start', { display: 2 }],
  ['화면 공유 시작해줘', 'screen.start'],
  ['화면 그만 봐', 'screen.stop'],
  ['화면 보지 마', 'screen.stop'],
  ['화면 공유 꺼줘', 'screen.stop'],
  ['이제 그만 봐', 'screen.stop'],
  // 14. 기억
  ['이건 기억해줘', 'memory.remember', { content: '' }],
  ['내 생일은 3월 2일이야 기억해줘', 'memory.remember'],
  ['이건 잊어줘', 'memory.forget', { content: '' }],
  ['내 전화번호는 잊어줘', 'memory.forget'],
  // 15. 시간
  ['지금 몇 시야', 'time.now'],
  ['지금 몇 시야?', 'time.now'],
  ['몇시예요', 'time.now'],
  ['시간 좀 알려줘', 'time.now'],
  ['오늘 며칠이야', 'time.date'],
  ['오늘 무슨 요일이야?', 'time.date'],
  // 16. 타이머
  ['10분 타이머 맞춰줘', 'timer.set', { ms: 600000, label: null }],
  ['10분 타이머', 'timer.set', { ms: 600000 }],
  ['30초 타이머', 'timer.set', { ms: 30000 }],
  ['1시간 반 타이머', 'timer.set', { ms: 5400000 }],
  ['한 시간 반 타이머 맞춰 줘', 'timer.set', { ms: 5400000 }],
  ['십분 타이머 맞춰줘', 'timer.set', { ms: 600000 }],
  ['오 분 타이머', 'timer.set', { ms: 300000 }],
  ['이십오분 타이머 설정해줘', 'timer.set', { ms: 1500000 }],
  ['1분 30초 타이머', 'timer.set', { ms: 90000 }],
  ['타이머 10분 맞춰줘', 'timer.set', { ms: 600000 }],
  ['라면 3분 타이머', 'timer.set', { ms: 180000, label: '라면' }],
  ['3분 라면 타이머 맞춰줘', 'timer.set', { ms: 180000, label: '라면' }],
  ['10분 뒤에 알려줘', 'timer.set', { ms: 600000 }],
  ['타이머 취소', 'timer.cancel', { all: false }],
  ['타이머 취소해줘', 'timer.cancel'],
  ['10분 타이머 취소해 줘', 'timer.cancel', { ms: 600000 }],
  ['타이머 다 꺼줘', 'timer.cancel', { all: true }],
  ['라면 타이머 꺼', 'timer.cancel', { label: '라면' }],
  ['타이머 얼마나 남았어', 'timer.list'],
  ['타이머 목록 보여줘', 'timer.list'],
  // 17. 잠금
  ['컴퓨터 잠가줘', 'system.lock', { object: '컴퓨터' }],
  ['컴퓨터 좀 잠가 줄래?', 'system.lock', { object: '컴퓨터' }],
  ['화면 잠가줘', 'system.lock', { object: '화면' }],
  ['PC 잠궈줘', 'system.lock', { object: 'pc' }],
  ['화면 잠금 해줘', 'system.lock'],
  // 18. LLM
  ['클로드 열어줘', 'llm.open', { target: 'claude' }],
  ['GPT 열어줘', 'llm.open', { target: 'chatgpt' }],
  ['챗GPT 켜줘', 'llm.open', { target: 'chatgpt' }],
  ['GPT에서 해결하자', 'llm.solve', { target: 'chatgpt' }],
  ['클로드에서 해결하자', 'llm.solve', { target: 'claude' }],
  ['클로드한테 물어보자', 'llm.solve', { target: 'claude' }],
  // 19. 질문 정리
  ['질문 정리해서 복사해줘', 'llm.prepare'],
  ['질문 복사해줘', 'llm.prepare'],
  // 20. 설정
  ['설정 열어줘', 'ui.settings', { page: 'general' }],
  ['설정창 좀 띄워줘', 'ui.settings'],
  // 21. 기억 목록
  ['기억 목록 보여줘', 'memory.list'],
  ['기억 목록 열어줘', 'memory.list'],
  ['뭘 기억하고 있어?', 'memory.list'],
  // 말 멈추기·마이크
  ['그만 말해', 'tts.stop'],
  ['잠깐만', 'tts.stop'],
  ['잠깐만요', 'tts.stop'],
  ['마이크 꺼줘', 'mic.set', { on: false }],
  // 문장부호·존댓말·부름말 변형
  ['히요리야, 설정 열어 주세요!', 'ui.settings'],
  ['저기 컴퓨터 잠가 주세요', 'system.lock', { object: '컴퓨터' }],
  ['목소리 꺼 줄 수 있어?', 'voice.output', { on: false }],
];

for (const [text, intent, args] of POSITIVE) {
  test(`명령: "${text}" → ${intent}`, () => {
    const r = P(text);
    assert.ok(r, `해석 실패: ${text}`);
    assert.equal(r.intent, intent, `${text} → ${r.intent}`);
    if (args) for (const [k, v] of Object.entries(args)) assert.deepEqual(r.args[k], v, `${text}: ${k}`);
    assert.ok(r.confidence >= 0.6);
  });
}

test('대상 없는 "잠가줘"는 확인이 필요하다', () => {
  const r = P('잠가줘');
  assert.equal(r.intent, 'system.lock');
  assert.equal(r.needConfirm, true);
  assert.ok(!P('컴퓨터 잠가줘').needConfirm);
});

// 일반 대화(명령으로 가로채면 안 되는 문장) — LLM으로 가야 한다
const NEGATIVE = [
  '내 친구가 컴퓨터 잠가 달래',
  '타이머 맞추는 법 알려줘',
  '컴퓨터 잠그는 방법 알려줘',
  '어제 컴퓨터 잠갔어',
  '컴퓨터 잠그지 마',
  '컴퓨터가 자꾸 잠겨',
  '문 잠가줘',
  '클로드가 뭐야?',
  'GPT랑 클로드 중에 뭐가 나아?',
  '클로드 코드에서 에러가 났어',
  '설정 여는 기능 있어?',
  '화면 공유는 어떻게 해?',
  '몇 시에 만날까?',
  '내일 몇 시에 일어나야 하지',
  '그 영화 몇 시야?',
  '몇 시간이나 걸려?',
  '10분 동안 공부했어',
  '타이머가 고장났어',
  '타이머 기능 있어?',
  '돌아다니는 고양이를 봤어',
  '오른쪽 아래에 버튼이 있어',
  '2번 모니터가 안 켜져',
  '모니터 하나 더 살까?',
  '목소리가 예쁘다',
  '앉아서 공부하는 중이야',
  '의자에 앉아 있어',
  '의자에 기대 있어',
  '숨어 있는 버그를 찾았어',
  '집중이 안 돼',
  '기억 안 나?',
  '내 생일 기억해?',
  '잊어버렸어',
  '작아져서 안 보여',
  '크게 웃었어',
  '화면이 깨져 보여',
  '조용히 공부하고 있어',
  '잠깐만 기다려봐 이거 확인해볼게',
  '그만 말해야 하는데',
  '다시 나와야 할까?',
  '선생님이 화면 같이 보자고 했어',
  '시간 정말 빠르다',
  '질문이 있어',
  '복사 붙여넣기 단축키가 뭐야',
  '엄마가 이거 기억해 달래',
  '기억 목록 보는 법 알려줘',
  '거기 있어?',
  '비켜라고 했더니 화냈어',
  '설정이 이상해',
  '나와 같이 가자',
  '오늘 너무 피곤해',
  '기대!',
  '기대돼',
  '응',
  '보여줘',
  '',
  '   ',
];

for (const text of NEGATIVE) {
  test(`대화(명령 아님): "${text}"`, () => {
    const r = P(text);
    assert.equal(r, null, `잘못 가로챔: "${text}" → ${r && r.intent}`);
  });
}

test('시간 길이 해석', () => {
  const cases = [
    ['10분', 600000], ['십분', 600000], ['오분', 300000], ['30초', 30000], ['1시간반', 5400000],
    ['한시간반', 5400000], ['두시간', 7200000], ['1분30초', 90000], ['이십오분', 1500000],
    ['스물다섯분', 1500000], ['열두시간', 43200000], ['삼십초', 30000], ['1.5시간', 5400000], ['백이십분', 7200000],
  ];
  for (const [s, ms] of cases) assert.equal(durationToMs(s), ms, s);
  for (const s of ['10분1시간', '일이분', '분', '']) assert.ok(Number.isNaN(durationToMs(s)), s);
  assert.equal(formatDuration(5400000), '1시간 30분');
  assert.equal(formatDuration(90000), '1분 30초');
  assert.equal(formatDuration(600000), '10분');
});
