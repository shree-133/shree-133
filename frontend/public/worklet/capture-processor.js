// SingSync AI capture worklet.
// Low-pass filters the microphone stream (windowed-sinc FIR) and resamples it to
// 16 kHz mono, then posts fixed-size blocks (default 1024 samples = 64 ms) to the
// main thread. Output is silent: the microphone is never routed to the speakers
// (avoids feedback).
//
// A plain box average was not enough at 44.1 kHz: the 2-or-3-sample averaging
// left an amplitude ripple that showed up as fake note onsets and biased the
// tempo estimate.

const RING = 128;

class CaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.targetRate = opts.targetRate || 16000;
    this.blockSize = opts.blockSize || 1024;
    this.ratio = sampleRate / this.targetRate;

    // windowed-sinc low-pass, cutoff ~0.45 * target rate
    this.taps = 31;
    this.half = (this.taps - 1) / 2;
    const kernel = new Float32Array(this.taps);
    const fc = 0.45 * this.targetRate / sampleRate; // cycles per input sample
    let sum = 0;
    for (let i = 0; i < this.taps; i++) {
      const n = i - this.half;
      const sinc = n === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * n) / (Math.PI * n);
      const w = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (this.taps - 1));
      kernel[i] = sinc * w;
      sum += kernel[i];
    }
    for (let i = 0; i < this.taps; i++) kernel[i] /= sum;
    this.kernel = kernel;

    this.raw = new Float32Array(RING);
    this.filt = new Float32Array(RING);
    this.total = 0;      // input samples seen
    this.outPos = 0;     // fractional input index of the next output sample

    this.out = new Float32Array(this.blockSize);
    this.outPosInBlock = 0;
    this.peak = 0;
    this.paused = false;
    this.port.onmessage = (ev) => {
      if (ev.data && ev.data.type === 'pause') this.paused = !!ev.data.value;
    };
  }

  emit(v) {
    this.out[this.outPosInBlock++] = v;
    const a = v < 0 ? -v : v;
    if (a > this.peak) this.peak = a;
    if (this.outPosInBlock >= this.blockSize) {
      this.port.postMessage({ samples: this.out.slice(0), peak: this.peak, time: currentTime * 1000 });
      this.outPosInBlock = 0;
      this.peak = 0;
    }
  }

  process(inputs) {
    const input = inputs[0];
    const ch = input && input[0];
    if (!ch || ch.length === 0) return true;
    if (this.paused) return true;

    const taps = this.taps;
    const kernel = this.kernel;
    const raw = this.raw;
    const filt = this.filt;

    for (let i = 0; i < ch.length; i++) {
      const n = this.total;
      raw[n % RING] = ch[i];
      let acc = 0;
      for (let k = 0; k < taps; k++) {
        acc += kernel[k] * raw[(n - k + RING) % RING];
      }
      filt[n % RING] = acc;
      this.total++;

      while (Math.round(this.outPos) <= n) {
        const idx = Math.round(this.outPos);
        this.emit(filt[idx % RING]);
        this.outPos += this.ratio;
      }
    }
    return true;
  }
}

registerProcessor('capture-processor', CaptureProcessor);
