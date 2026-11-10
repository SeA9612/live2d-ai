# 09b. Kei 샘플 음성으로 한국어 TTS 목소리 복제 — 허용 여부 검토

- 작성일: 2026-11-11
- 대상 음성: Live2D 공식 샘플 "Kei" (`kei_basic_free/runtime/sounds/01_kei_ko.wav`, 한국어, 17.75초, "Voiced by CoeFont.CLOUD")
- 용도 가정: 개인용·비배포 Windows 데스크톱 컴패니언 앱
- 조사 방식: 공개 약관 원문 열람만 (설치·다운로드·문의 없음). **법률 자문이 아니다.**

---

## 결론: **금지 (사실상 명확)** — Kei 음성으로 목소리 복제/클로닝은 하지 않는다

두 권리자 문서 **모두**가 이 사용을 막고 있다.

1. **Live2D 무상 제공 소재 이용 허락 계약서**: 소재에 포함된 음성 데이터는 "명시적으로 허락된 경우를 제외하고" 사용 자체가 제한된다. 목소리 복제용으로 허락한 문구는 어디에도 없다.
2. **CoeFont 이용약관**: 합성 음성 데이터를 **머신러닝 모델 학습에 쓰는 것**과, **다른 사용자의 AI 보이스 모델로 생성한 합성 음성으로 AI 보이스 모델을 만드는 것**을 명시적으로 금지한다. 또한 생성 음성을 제3자에게 쓰게 할 경우 그 제3자도 같은 금지 조항을 지키도록 의무화하고 있다(Live2D → 최종 사용자에게 전달되는 구조).

"개인용·비배포"라는 사정은 두 약관 어디에서도 예외 사유가 아니다(Live2D 계약은 상업/비상업과 무관하게 음성 데이터를 따로 제한하고, CoeFont 금지 조항도 사용 목적을 구분하지 않는다).

---

## 1. Live2D 무상 제공 소재 이용 허락 계약서

- 원문(영문): https://www.live2d.com/eula/live2d-free-material-license-agreement_en.html
- 원문(일문, 우선 적용 언어): https://www.live2d.com/eula/live2d-free-material-license-agreement_jp.html
- 버전 1.6, 개정일 2025-02-03
- 샘플 데이터 이용 조건: https://www.live2d.com/en/learn/sample/model-terms/ (Kei는 "Live2D 오리지널 캐릭터"로 분류, 개별 추가 조건 없음)
- 샘플 데이터 페이지: https://www.live2d.com/en/download/sample-data/

### 음성 파일이 포함되는가? → 포함된다
- 1.7조 "Material(본 마테리얼)" 정의는 Live2D Original Character와 Model Data 등을 포함하며, 2.1.3조(오리지널 캐릭터 라이선스)가 직접 "the sound data included in the Material"(본 마테리얼에 포함된 음성 데이터)를 언급한다. 즉 sounds 폴더의 wav도 계약 대상이다.

### 음성 데이터 조항 (2.1.3조 내)
- 일문: 「明示的に許可された場合を除き、本マテリアルに含まれる音声データについては、これを使用、改変して配布したり、再配布することはできません。」
- 영문: "Unless expressly permitted, the Customer may not use, or Distribute or Redistribute alternation of, the sound data included in the Material."
- 해석: 영문은 "사용(use)" 자체를 금지 대상에 넣고 있다. 일문은 "사용, 개변하여 배포, 재배포"로 읽혀 "사용" 단독 금지인지 다소 모호하지만, 어느 쪽이든 **음성 데이터는 캐릭터 일러스트/모델과 달리 '명시적 허락이 있을 때만' 쓸 수 있는 별도 취급 대상**이다. 샘플 페이지가 Kei를 "모션싱크(립싱크) 학습용" 모델로 소개하므로, 허용 범위는 그 맥락(모델과 함께 재생해 립싱크 확인 등)으로 보는 것이 합리적이다.

### 개변/2차 저작물
- 2.1.3조: 일반 사용자·소규모 사업자는 오리지널 캐릭터를 상업/비상업 무관하게 "use, alter and Distribute" 가능 — **단 위 음성 데이터 단서가 붙어 있음**.
- 4.1.2조: 명시적 허락이 없는 한 "本マテリアルに対する修正、移植、翻案、翻訳等の改変" 금지.
- 1.17조: 2차 저작물 = "any work developed through using all or any part of the Material".

### AI/머신러닝 조항
- 계약서·샘플 이용 조건 어디에도 AI/머신러닝/학습에 대한 명시 조항은 **없다**. 즉 "AI 학습 허용"이라는 명시적 허락도 없다 → 음성 데이터 단서("명시적 허락 없으면 불가")에 걸린다.

---

## 2. CoeFont 이용약관

- 원문: https://coefont.notion.site/Terms-of-Service-2557427ab234802882c9f33b3dbcd619
- 영문판 last updated 2026/03/08, Region Global, version code 39 (일문판이 별도 존재할 수 있음)
- Kei 한국어 음성에 쓰인 구체적 CoeFont 보이스 이름은 ReadMe/공개 자료에서 확인하지 못함.

### 관련 조항 (짧은 인용)
- **2조 9호**: "Text-to-speech data — Audio content created using AI voice models" (Kei wav가 여기 해당).
- **15조 1항 l호 (금지)**: "...analyzing the Service's functions or speech data, including training machine learning models on it."
- **15조 1항 m호 (금지)**: "Creating AI voice models using speech synthesis data generated from other users' AI voice models."
- **15조 2항**: 사용자가 제3자에게 합성 음성 사용을 허락하면 그 제3자도 금지 조항을 준수하게 해야 하며, 제3자 위반은 원 사용자의 위반으로 본다. (조문 내 "Article 17.1" 참조는 15.1의 오기로 보임)
- **18조 2항**: 제3자가 15.1을 위반하면 사용자는 CoeFont 지시에 따라 이를 중지시켜야 함.
- **14조**: 무료 플랜 합성 음성의 지식재산권은 보이스 모델 제작자와 CoeFont 공유, 유료(Plus 이상) 플랜 생성분은 생성한 사용자(여기선 Live2D)에게 귀속. 어느 경우든 CoeFont/원 성우 측 권리가 남는다.
- 5조 2·3항: 무료 플랜 생성 음성은 "Voiced by https://CoeFont.cloud" 표기 필요 → Kei ReadMe의 표기와 일치.

### 제로샷(학습 없음) 복제라면 괜찮은가?
- 제로샷 TTS는 가중치 학습은 안 하지만, 레퍼런스 음성을 분석해 같은 목소리를 재현하는 "보이스 모델/화자 임베딩"을 만드는 것이다. l호의 "analyzing ... speech data"와 m호의 "creating AI voice models using speech synthesis data" 취지에 정면으로 해당한다고 보는 것이 안전하다. 또한 원 목소리 제공자(CoeFont 보이스 제작자)의 퍼블리시티/인격적 이익 문제도 있다.

---

## 3. 판정과 사용자가 할 수 있는 일

| 항목 | 판단 |
|---|---|
| Live2D 계약 | 음성 데이터는 명시 허락 없이는 사용 불가 → 복제용 허락 없음 → **불가** |
| CoeFont 약관 | 합성 음성의 ML 학습·보이스 모델 제작 명시 금지, 제3자에게도 구속 → **불가** |
| 개인·비배포 예외 | 두 문서 모두 예외 규정 없음 |
| **최종** | **금지** |

정말 Kei 목소리를 쓰고 싶다면 (직접 연락은 하지 않았음):
- Live2D 고객지원(샘플 이용 조건 페이지에 "조건에 맞지 않는 사용은 Live2D Support에 상담" 안내)과 CoeFont 문의(https://coefont.cloud/customerEnquiry)에 **서면 허락**을 요청하는 것이 유일한 경로. 허락 여부는 불확실하고, 비용 요구가 있을 수 있으므로 그 경우 즉시 중단.
- Kei wav는 원래 용도대로 **Kei 모델 립싱크/모션싱크 데모 재생**에만 쓰는 것은 문제없다.

대안(비용 0 원칙 유지):
- 이미 검토한 무료 한국어 TTS의 **기본 내장 화자**를 사용 (08-09-음성-조사.md 참고).
- 복제를 원하면 **본인 목소리**(또는 서면 동의를 받은 지인의 목소리)를 레퍼런스로 사용.
- 상업 이용 제한이 없는 공개 라이선스 한국어 음성 데이터셋의 화자를 쓰는 방법도 있으나, 데이터셋별 라이선스(특히 성우 동의·비상업 조건)를 별도로 확인해야 함.

## 4. 무료 로컬 한국어 제로샷 클로닝 도구 비교

과제 지시("명확히 금지가 아닐 때만 수행")에 따라 **이번 검토에서는 생략**했다. 본인 목소리 등 합법적 레퍼런스로 클로닝을 진행하기로 하면 별도 문서로 비교 조사할 것.
