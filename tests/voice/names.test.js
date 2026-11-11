'use strict';
// 이름 변형(JS)이 파이썬 text.name_forms와 같은지 확인. 명령 해석기 이름 떼기용.
const test = require('node:test');
const assert = require('node:assert');
const { nameForms, nameVariants } = require('../../app/main/voice/names');

test('히요리 변형: 파이썬 name_forms와 동일', () => {
  assert.deepStrictEqual(nameForms('히요리'),
    ['히요리', '의요리', '이오리', '이요릐', '이요리', '이유리', '희오리', '희요릐', '희요리', '희유리', '히오릐', '히오리', '히요릐', '히우리', '히유릐', '히유리']);
  assert.deepStrictEqual(nameForms('하루'), ['하루', '아루', '아류', '하료', '하류']);
});

test('부르는 말 포함 목록', () => {
  const v = nameVariants('히요리');
  for (const x of ['히요리', '히요리야', '히요리의', '희요리', '희요리야', '이요리', '히오리', '희유리']) assert.ok(v.includes(x), x);
  assert.ok(v.includes('이유리야'));             // 첫 ㅎ 탈락 + 모음 1개
  assert.ok(!v.includes('이효리'));
  assert.deepStrictEqual(nameVariants(''), []);
});
