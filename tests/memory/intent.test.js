'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseMemoryIntent: p } = require('../../app/main/memory/intent');

test('기억 요청', () => {
  assert.deepEqual(p('내 생일은 3월 5일이야 기억해줘'), { type: 'remember', content: '내 생일은 3월 5일이야' });
  assert.deepEqual(p('내 생일은 3월 5일이라고 기억해 줘'), { type: 'remember', content: '내 생일은 3월 5일' });
  assert.deepEqual(p('이건 꼭 기억해줘'), { type: 'remember', content: '' });
  assert.deepEqual(p('커피 싫어한다고 기억해 둬'), { type: 'remember', content: '커피 싫어한다' });
  assert.deepEqual(p('기억해줘: 고양이 이름은 나비'), { type: 'remember', content: '고양이 이름은 나비' });
  assert.equal(p('내일 회의 있는 거 잊지 마').type, 'remember');
  assert.equal(p('이거 기억해!').type, 'remember');
  assert.equal(p('이거 기억해줄래?').type, 'remember');
});

test('잊어 요청', () => {
  assert.deepEqual(p('내 생일 잊어줘'), { type: 'forget', content: '내 생일' });
  assert.deepEqual(p('전 여친 얘기는 잊어버려'), { type: 'forget', content: '전 여친 얘기' });
  assert.deepEqual(p('잊어줘'), { type: 'forget', content: '' });
  assert.equal(p('주소를 기억에서 지워줘').type, 'forget');
  assert.equal(p('주소를 기억에서 지워줘').content, '주소');
});

test('목록 요청', () => {
  assert.equal(p('기억 목록 보여줘').type, 'list');
  assert.equal(p('너 나에 대해 뭘 기억하고 있어?').type, 'list');
  assert.equal(p('기억하고 있는 거 보여줘').type, 'list');
});

test('질문·일반 문장은 요청이 아님', () => {
  for (const s of ['기억 안 나?', '기억나?', '내 생일 기억해?', '어제 일 기억 안 나', '아 깜빡 잊어버렸어', '그거 잊었어', '기억력이 좋네', '추억이 기억난다', '', '그때 기억하니?']) {
    assert.equal(p(s).type, null, s);
  }
});
