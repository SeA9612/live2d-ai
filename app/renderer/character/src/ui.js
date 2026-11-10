// 캐릭터 창 위 작은 UI: 말풍선, 생각 중 표시(…), 마이크 표시, 외형 없음 표시.
// 이 요소들은 hover 판정에서 불투명으로 친다(클릭 가능해야 하므로).
const api = window.live2dai;
const $ = (id) => document.getElementById(id);

export class UI {
  constructor() {
    this.bubble = $('bubble');
    this.bubbleText = $('bubble-text');
    this.think = $('think');
    this.mic = $('mic');
    this.status = $('status');
    this.turnId = null;
    this.hideTimer = null;
    this.speaking = false;
    this.voiceOut = true;
    this.micOn = true;
    this.anchor = { headX: 200, headY: 120, feetX: 200, feetY: 680, sideX: 280 };

    this.bubble.addEventListener('click', (e) => { e.stopPropagation(); api.emit('ui.command', { name: 'openChat' }); });
    this.mic.addEventListener('click', (e) => {
      e.stopPropagation();
      const v = !this.micOn;
      this.setMic(v);
      api.rpc('settings.set', { key: 'mic.enabled', value: v }).catch(() => this.setMic(!v));
    });
    this.status.addEventListener('click', (e) => { e.stopPropagation(); api.rpc('parts.openSettings').catch(() => {}); });
    api.rpc('settings.all').then((s) => {
      if (!s) return;
      this.setMic(s['mic.enabled'] !== false);
      this.voiceOut = s['voice.outputEnabled'] !== false;
    }).catch(() => {});
  }

  setMic(on) {
    this.micOn = !!on;
    this.mic.classList.toggle('off', !this.micOn);
    this.mic.title = this.micOn ? '마이크 켜짐 (눌러서 끄기)' : '마이크 꺼짐 (눌러서 켜기)';
  }

  onSetting(key, value) {
    if (key === 'mic.enabled') this.setMic(value !== false);
    if (key === 'voice.outputEnabled') this.voiceOut = value !== false;
  }

  // 말풍선. 같은 turnId면 이어 붙인다
  replyText(ev) {
    const text = String(ev.text || '').trim();
    if (!text) return;
    if (ev.turnId != null && ev.turnId === this.turnId && ev.kind !== 'final') {
      const cur = this.bubbleText.textContent;
      this.bubbleText.textContent = text.startsWith(cur) ? text : `${cur} ${text}`;
    } else {
      this.bubbleText.textContent = text;
    }
    this.turnId = ev.turnId;
    this.show(this.readMs(this.bubbleText.textContent));
  }

  replyEnd() { this.show(this.readMs(this.bubbleText.textContent)); }

  notice(message) {
    if (!message) return;
    if (this.bubble.classList.contains('show') && this.turnId != null && this.speaking) return; // 답변 중이면 끼어들지 않음
    this.turnId = null;
    this.bubbleText.textContent = String(message);
    this.show(3500);
  }

  readMs(text) {
    const n = (text || '').length;
    const base = this.voiceOut ? 4000 : 6000;
    return Math.min(30000, base + n * (this.voiceOut ? 60 : 110));
  }

  show(ms) {
    this.bubble.classList.add('show');
    clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => this.tryHide(), ms);
  }

  tryHide() {
    if (this.speaking) { this.hideTimer = setTimeout(() => this.tryHide(), 1000); return; }
    this.bubble.classList.remove('show');
  }

  setSpeaking(on) {
    const was = this.speaking;
    this.speaking = !!on;
    if (was && !on && this.bubble.classList.contains('show')) this.show(3500);
  }

  setThinking(on) { this.think.classList.toggle('show', !!on); }

  setNoAppearance(reason) {
    this.status.classList.toggle('show', !!reason);
    this.status.title = reason ? `외형이 없어요: ${reason}\n눌러서 외형 설정 열기` : '';
  }

  // 위치: 머리 위·발 옆 (창 DIP)
  place(a) {
    this.anchor = a;
    const W = window.innerWidth;
    const bw = Math.min(W - 16, 300);
    const left = Math.max(8, Math.min(W - bw - 8, a.headX - bw / 2));
    this.bubble.style.left = `${left}px`;
    this.bubble.style.width = `${bw}px`;
    this.bubble.style.bottom = `${Math.max(8, window.innerHeight - a.headY + 6)}px`;
    // 생각 중 표시는 머리 오른쪽 옆(말풍선 아래쪽이라 겹치지 않음)
    this.think.style.left = `${Math.min(W - 60, a.headX + 58)}px`;
    this.think.style.top = `${a.headY + 24}px`;
    this.mic.style.left = `${Math.min(W - 34, a.sideX)}px`;
    this.mic.style.top = `${a.feetY - 34}px`;
    this.status.style.left = `${a.feetX - 26}px`;
    this.status.style.top = `${a.feetY - 60}px`;
  }

  // (x,y) 창 DIP에 UI가 있으면 true
  isOver(x, y) {
    const el = document.elementFromPoint(x, y);
    return !!(el && el.closest && el.closest('.hit'));
  }
}
