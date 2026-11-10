// 마이크 AudioWorklet: 입력을 16kHz mono Int16 20ms(320샘플) 프레임으로 바꿔 메인 스레드로 보낸다.
// 다운샘플은 구간 평균(간단한 저역 통과 겸용). 저장하지 않는다.
class MicCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.pos = 0;
    this.acc = 0;
    this.cnt = 0;
    this.frame = new Int16Array(320);
    this.n = 0;
    this.sq = 0;
    this.running = true;
    this.port.onmessage = (e) => { if (e.data === 'stop') this.running = false; };
  }

  process(inputs) {
    if (!this.running) return false;
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.acc += ch[i];
      this.cnt++;
      this.pos += 1;
      if (this.pos >= this.ratio) {
        this.pos -= this.ratio;
        let v = this.acc / this.cnt;
        this.acc = 0; this.cnt = 0;
        if (v > 1) v = 1; else if (v < -1) v = -1;
        this.sq += v * v;
        this.frame[this.n++] = v < 0 ? v * 32768 : v * 32767;
        if (this.n === 320) {
          const rms = Math.sqrt(this.sq / 320);
          this.port.postMessage({ pcm: this.frame.buffer, rms }, [this.frame.buffer]);
          this.frame = new Int16Array(320);
          this.n = 0;
          this.sq = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('mic-capture', MicCapture);
