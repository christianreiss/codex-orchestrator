// The microphone for Iris Chat: brings whatever rate the browser records at down to 16 kHz behind a low-pass
// and hands on 512 samples at a time, 16-bit little-endian (docs/chat.md, "Speaking"). Nothing is kept.
const OUT_RATE = 16000;
const CHUNK = 512;
const CUTOFF = 7400; // Just under half of 16 kHz: what lies above would fold back into the speech.

class Downsampler extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / OUT_RATE;
    this.half = Math.ceil(8 * Math.max(this.step, 1));
    this.cut = Math.min(CUTOFF / sampleRate, 0.5);
    this.held = new Float32Array(this.half);
    this.at = this.half; // Where the next output sample lies in `held`.
    this.chunk = new DataView(new ArrayBuffer(CHUNK * 2));
    this.filled = 0;
  }

  /** A windowed sinc around the wanted point. */
  sample(data, at) {
    let sum = 0;
    let weight = 0;
    for (let i = Math.ceil(at - this.half); i <= at + this.half; i++) {
      const d = i - at;
      const x = 2 * Math.PI * this.cut * d;
      const h = (x === 0 ? 1 : Math.sin(x) / x) * (0.5 + 0.5 * Math.cos((Math.PI * d) / (this.half + 1)));
      sum += data[i] * h;
      weight += h;
    }
    return sum / weight;
  }

  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input?.length) return true;
    const data = new Float32Array(this.held.length + input.length);
    data.set(this.held);
    data.set(input, this.held.length);
    while (this.at + this.half < data.length) {
      const value = Math.max(-1, Math.min(1, this.sample(data, this.at)));
      this.chunk.setInt16(this.filled * 2, Math.round(value * 32767), true);
      this.at += this.step;
      if (++this.filled === CHUNK) {
        const full = this.chunk.buffer;
        this.port.postMessage(full, [full]);
        this.chunk = new DataView(new ArrayBuffer(CHUNK * 2));
        this.filled = 0;
      }
    }
    const drop = Math.max(0, Math.floor(this.at) - this.half);
    this.held = data.slice(drop);
    this.at -= drop;
    return true;
  }
}

registerProcessor("chat-downsampler", Downsampler);
