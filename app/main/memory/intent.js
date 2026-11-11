'use strict';
// 사용자 문장에서 명시적 기억 요청을 찾는다. 실제 실행 결정은 명령 팀(카테고리 11)이 한다.
// 반환: { type: 'remember'|'forget'|'list'|null, content }
// 질문("기억 안 나?", "내 생일 기억해?")은 요청이 아니다.

const LIST_RE = [
  /기억\s*(목록|리스트)/,
  /(뭘|뭐|무엇을|무얼)\s*기억하고\s*있/,
  /기억(하고\s*있는|한|해\s*둔|해둔)\s*(거|것|내용|것들|거)\s*(다\s*)?(보여|알려|말해|읽어)/,
  /장기\s*기억\s*(보여|알려|목록)/,
];

// "~해 줄 수 있어?", "~해 줄래?", "~해 주죠/해죠"(말끝 '죠' — 음성 인식에 흔함)도 요청이다.
const CAN_YOU = '줄\\s*수\\s*(있어|있을까|있나|있니|있어요|있나요|있겠어|있겠니|있을까요)';
const REMEMBER_RE = new RegExp(`(기억\\s*해\\s*(${CAN_YOU}|줘|주세요|줄래|줄래요|둬|두세요|둘래|놔|놓아|줘요|주죠|죠|둘\\s*수\\s*있어)|기억해\\s*[.!~]*$|외워\\s*(줘|둬|주세요|줄래|주죠)|잊지\\s*(마|말아|말아\\s*줘|말아요|마세요)|메모해\\s*(줘|둬|주세요|줄래))`);
const FORGET_RE = new RegExp(`(잊어\\s*(${CAN_YOU}|줘|주세요|줄래|줄래요|주죠|죠|버려|버려줘|라)|잊어버려\\s*(줘)?|기억\\s*에서\\s*(지워|빼)\\s*(줘|주세요|줄래)?|기억\\s*(지워|삭제해)\\s*(줘|주세요)?)`);

// 질문·부정 표현: 요청이 아님
const QUESTION_RE = /(기억\s*(안\s*)?(나|날까|나니|나요|났어|났니)|기억\s*해\s*\??\s*$|기억하(니|냐|나요|세요\s*\?)|기억\s*(못|안)\s*해|기억\s*하고\s*있어\s*\?|잊어\s*버렸|잊었|잊을\s*뻔|잊으면\s*안)/;

function cleanContent(s) {
  let t = String(s || '').trim();
  t = t.replace(/^[\s,.:;!~\-]+|[\s,.:;!~\-]+$/g, '');
  // 앞쪽 지시어·강조어
  t = t.replace(/^((이건|이거|이것은|이것도|이거는|그건|그거|그것은|저건|저거)\s*)/, '');
  t = t.replace(/^((꼭|반드시|제발|정말|진짜|앞으로)\s*)+/, '');
  // 뒤쪽 인용·조사
  t = t.replace(/\s*(이)?라는\s*(거|것|걸|사실)\s*(을|를)?$/, '');
  t = t.replace(/\s*(이)?란\s*(거|것|걸)\s*(을|를)?$/, '');
  t = t.replace(/(이)?라고$/, '');
  t = t.replace(/다고$/, '다');
  t = t.replace(/\s*(꼭|반드시|제발)$/, '');
  t = t.replace(/\s*(을|를)$/, '');
  t = t.replace(/^[\s,.:;!~\-]+|[\s,.:;!~\-]+$/g, '');
  // 지시어만 남으면 내용 없음(직전 대화를 가리킴)
  if (/^(이건|이거|이것|그건|그거|그것|저건|저거|이|그|저)$/.test(t)) return '';
  return t;
}

function parseMemoryIntent(text) {
  const raw = String(text || '').trim();
  if (!raw) return { type: null, content: '' };

  if (LIST_RE.some((re) => re.test(raw))) return { type: 'list', content: '' };

  const fm = raw.match(FORGET_RE);
  if (fm && !/잊어\s*버렸|잊었/.test(raw.slice(fm.index))) {
    const before = raw.slice(0, fm.index);
    return { type: 'forget', content: cleanContent(before.replace(/\s*(은|는|을|를|좀)\s*$/, '')) };
  }

  if (QUESTION_RE.test(raw) && !REMEMBER_RE.test(raw)) {
    return { type: null, content: '' };
  }
  const rm = raw.match(REMEMBER_RE);
  if (rm) {
    // 물음표로 끝나면 질문(예: "기억해줄래?"는 요청, "기억해?"는 질문)
    const tail = raw.slice(rm.index + rm[0].length).trim();
    if (/^기억해\s*$/.test(rm[0]) && /\?/.test(tail)) return { type: null, content: '' };
    let content = cleanContent(raw.slice(0, rm.index));
    if (!content && tail) content = cleanContent(tail.replace(/^[:：]/, ''));
    return { type: 'remember', content };
  }
  return { type: null, content: '' };
}

module.exports = { parseMemoryIntent };
