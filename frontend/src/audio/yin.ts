// On-device YIN pitch detector, used as a fallback when the analysis server
// (WebSocket) is unreachable. Mirrors backend/app/analysis.py.

export interface PitchEstimate {
  hz: number | null;
  confidence: number;
}

const FMIN = 65;
const FMAX = 1100;

export function yinPitch(frame: Float32Array, sampleRate: number): PitchEstimate {
  const n = frame.length;
  if (n < 64) return { hz: null, confidence: 0 };

  let mean = 0;
  for (let i = 0; i < n; i++) mean += frame[i];
  mean /= n;
  let energy = 0;
  for (let i = 0; i < n; i++) {
    const v = frame[i] - mean;
    energy += v * v;
  }
  if (Math.sqrt(energy / n) < 1e-6) return { hz: null, confidence: 0 };

  const maxLag = Math.min(Math.floor(sampleRate / FMIN), Math.floor(n / 2));
  const minLag = Math.max(2, Math.floor(sampleRate / FMAX));
  if (maxLag <= minLag + 2) return { hz: null, confidence: 0 };

  const x = new Float64Array(n);
  for (let i = 0; i < n; i++) x[i] = frame[i] - mean;

  // Difference function d(tau) = sum_{j<n-tau} (x[j] - x[j+tau])^2
  const d = new Float64Array(maxLag + 1);
  for (let tau = minLag; tau <= maxLag; tau++) {
    let sum = 0;
    const limit = n - tau;
    for (let j = 0; j < limit; j++) {
      const diff = x[j] - x[j + tau];
      sum += diff * diff;
    }
    d[tau] = sum;
  }
  // Cumulative mean normalised difference
  const cmnd = new Float64Array(maxLag + 1);
  let running = 0;
  for (let tau = 1; tau <= maxLag; tau++) {
    running += d[tau];
    cmnd[tau] = running > 1e-12 ? (d[tau] * tau) / running : 1;
  }

  const threshold = 0.15;
  let tau = -1;
  for (let t = minLag; t <= maxLag; t++) {
    if (cmnd[t] < threshold) {
      tau = t;
      while (tau + 1 <= maxLag && cmnd[tau + 1] < cmnd[tau]) tau++;
      break;
    }
  }
  if (tau === -1) {
    let best = Infinity;
    for (let t = minLag; t <= maxLag; t++) {
      if (cmnd[t] < best) {
        best = cmnd[t];
        tau = t;
      }
    }
  }
  const confidence = Math.min(1, Math.max(0, 1 - cmnd[tau]));

  let tauF = tau;
  if (tau > 1 && tau < maxLag) {
    const a = cmnd[tau - 1];
    const b = cmnd[tau];
    const c = cmnd[tau + 1];
    const den = a - 2 * b + c;
    if (Math.abs(den) > 1e-12) {
      const shift = (0.5 * (a - c)) / den;
      if (Math.abs(shift) < 1) tauF = tau + shift;
    }
  }
  const hz = sampleRate / tauF;
  if (hz < FMIN || hz > FMAX) return { hz: null, confidence: 0 };
  return { hz, confidence };
}
