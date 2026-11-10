'use strict';
// 음성 인식 결과 처리 규칙(순수 로직, Electron 없이 테스트 가능).
//
// 규칙
// 1. 마이크 꺼짐 또는 결과 epoch ≠ 현재 epoch → 버림
// 2. 걸러진 결과(무음·환청·빈 글자) → 버림
// 3. TTS 재생 중 정지 키워드(에코 의심 아님) → stopKeyword (재생 중지)
// 4. 에코 의심 → 버림
// 5. TTS 재생 중 그 밖의 말 → 끊지 않고 보관했다가 재생이 끝나면 voice.final(duringTts: true)
// 6. 그 밖 → 바로 voice.final
// 같은 발화(seg_id)에 대해 정지는 한 번만 낸다(빠른 판정 + 최종 판정 중복 방지).

const FOLLOWUP_MS = 8000;       // 캐릭터가 말을 마친 뒤 이 시간 안의 발화는 이름이 없어도 대화로 본다
const HOLD_MAX_MS = 60000;      // 재생 종료 신호가 오지 않을 때 보관 발화를 내보내는 한도

class TranscriptGate {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.epoch = 1;
    this.micOn = false;
    this.playing = false;      // 메인이 아는 재생 상태(tts.playing ~ tts.stopped)
    this.lastSpeechEnd = 0;
    this.held = [];
    this.stoppedSegs = new Set();
  }

  setMic(on) {
    this.micOn = !!on;
    this.epoch += 1;
    this.held = [];
    this.stoppedSegs.clear();
    return this.epoch;
  }

  setPlaying(playing) {
    this.playing = !!playing;
    if (!playing) this.lastSpeechEnd = this.now();
  }

  // 결과 하나를 판정해 할 일 목록을 돌려준다: [{ action: 'final'|'stop'|'partial'|'drop'|'hold', ... }]
  onTranscript(m) {
    if (!this.micOn) return [{ action: 'drop', reason: 'mic-off' }];
    if (m.epoch !== this.epoch) return [{ action: 'drop', reason: 'stale-epoch' }];
    const f = m.flags || {};
    const duringTts = !!f.during_tts || this.playing;

    if (m.kind === 'partial') {
      if (m.filtered || duringTts) return [{ action: 'drop', reason: 'partial' }];
      return [{ action: 'partial', event: { text: m.text } }];
    }
    if (f.is_stop_keyword && duringTts && !f.echo_suspected) {
      if (this.stoppedSegs.has(m.seg_id)) return [{ action: 'drop', reason: 'stop-dup' }];
      this.stoppedSegs.add(m.seg_id);
      if (this.stoppedSegs.size > 50) this.stoppedSegs.delete(this.stoppedSegs.values().next().value);
      return [{ action: 'stop', event: { keyword: f.stop_keyword, text: m.text, segId: m.seg_id, early: m.kind === 'keyword' } }];
    }
    if (m.kind === 'keyword') return [{ action: 'drop', reason: 'keyword-not-applicable' }];
    if (this.stoppedSegs.has(m.seg_id)) return [{ action: 'drop', reason: 'stop-dup' }];
    if (m.filtered) return [{ action: 'drop', reason: `filtered:${m.filtered}` }];
    if (f.echo_suspected) return [{ action: 'drop', reason: 'echo' }];

    const ev = this.finalEvent(m, duringTts);
    if (duringTts) {
      this.held.push({ ev, at: this.now() });
      return [{ action: 'hold', event: ev }];
    }
    return [{ action: 'final', event: ev }];
  }

  finalEvent(m, duringTts) {
    const f = m.flags || {};
    const followUp = !this.playing && this.lastSpeechEnd > 0 && this.now() - this.lastSpeechEnd < FOLLOWUP_MS;
    return {
      text: m.text,
      source: 'voice',
      addressed: !!f.addressed || followUp || duringTts,
      addressedBy: f.addressed ? 'name' : (followUp ? 'followup' : (duringTts ? 'during-tts' : 'none')),
      duringTts: !!duringTts,
      echoSuspected: !!f.echo_suspected,
      stopKeyword: !!f.is_stop_keyword,
      epoch: m.epoch,
      segId: m.seg_id,
      latencyMs: m.latency_ms,
    };
  }

  // 재생이 끝났거나 오래 기다렸으면 보관한 발화를 내보낸다.
  flushHeld({ force = false } = {}) {
    if (!this.micOn) { this.held = []; return []; }
    const out = [];
    const keep = [];
    for (const h of this.held) {
      if (h.ev.epoch !== this.epoch) continue;
      if (!this.playing || force || this.now() - h.at > HOLD_MAX_MS) {
        out.push({ ...h.ev, heldMs: this.now() - h.at });
      } else keep.push(h);
    }
    this.held = keep;
    return out;
  }
}

module.exports = { TranscriptGate, FOLLOWUP_MS, HOLD_MAX_MS };
