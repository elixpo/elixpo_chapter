// Turns microphone sound into 24 kHz, 16-bit chunks of 40 ms for a voice call.
const RATE = 24000;
const CHUNK = 960;

class VoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / RATE;
    this.sum = 0;
    this.count = 0;
    this.next = this.step;
    this.seen = 0;
    this.out = new Int16Array(CHUNK);
    this.size = 0;
  }

  process([input]) {
    const samples = input[0];
    if (!samples) return true;
    for (const sample of samples) {
      this.sum += sample;
      this.count += 1;
      this.seen += 1;
      // Averages the samples between two outputs, which also softens aliasing.
      while (this.seen >= this.next) {
        const value = Math.max(-1, Math.min(1, this.count ? this.sum / this.count : sample));
        this.out[this.size++] = value * 32767;
        this.sum = 0;
        this.count = 0;
        this.next += this.step;
        if (this.size === CHUNK) {
          this.port.postMessage(this.out.buffer, [this.out.buffer]);
          this.out = new Int16Array(CHUNK);
          this.size = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor("voice-capture", VoiceCapture);
