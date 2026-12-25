import { useEffect, useRef } from 'react';

interface Props {
  analyser: AnalyserNode | null;
  active: boolean;
}

/** Live waveform drawn from the microphone AnalyserNode. */
export function Waveform({ analyser, active }: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(analyser);
  const activeRef = useRef(active);
  analyserRef.current = analyser;
  activeRef.current = active;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const g = canvas.getContext('2d');
    if (!g) return;
    const data = new Uint8Array(1024);
    let raf = 0;
    let phase = 0;

    const draw = () => {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const rect = canvas.getBoundingClientRect();
      const w = Math.max(1, rect.width);
      const h = Math.max(1, rect.height);
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, w, h);

      const bars = 56;
      const bw = w / bars;
      const an = analyserRef.current;
      if (an && activeRef.current) {
        if (data.length !== an.fftSize) data.fill(128);
        an.getByteTimeDomainData(data);
        for (let i = 0; i < bars; i++) {
          const s = Math.floor((i * data.length) / bars);
          const e = Math.max(s + 1, Math.floor(((i + 1) * data.length) / bars));
          let sum = 0;
          for (let j = s; j < e; j++) {
            const v = (data[j] - 128) / 128;
            sum += v * v;
          }
          const rms = Math.sqrt(sum / (e - s));
          const bh = Math.max(2, Math.min(h * 0.95, rms * h * 3.4));
          const x = i * bw + bw * 0.15;
          const grad = g.createLinearGradient(0, h / 2 - bh / 2, 0, h / 2 + bh / 2);
          grad.addColorStop(0, '#34e0c8');
          grad.addColorStop(1, '#8b7cff');
          g.fillStyle = grad;
          g.beginPath();
          g.roundRect(x, h / 2 - bh / 2, bw * 0.7, bh, Math.min(bw * 0.35, bh / 2));
          g.fill();
        }
      } else {
        g.fillStyle = 'rgba(255,255,255,0.12)';
        for (let i = 0; i < bars; i++) {
          const bh = 2 + 1.5 * Math.sin(i * 0.45 + phase);
          g.beginPath();
          g.roundRect(i * bw + bw * 0.15, h / 2 - bh / 2, bw * 0.7, bh, 2);
          g.fill();
        }
        phase += 0.05;
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);

  return <canvas ref={canvasRef} className="waveform" aria-label="Live microphone waveform" />;
}
