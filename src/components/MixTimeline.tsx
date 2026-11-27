import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';
import { colorForIndex } from '../lib/types';
import { trackAtTime, type MixPlan } from '../mix/plan';

const HEIGHT = 158;

function roundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
) {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

interface MixTimelineProps {
  plan: MixPlan;
  peaks: number[];
  duration: number;
  position: number;
  names: Map<string, string>;
  colorMap: Map<string, string>;
  onSeek: (seconds: number) => void;
}

export function MixTimeline({
  plan,
  peaks,
  duration,
  position,
  names,
  colorMap,
  onSeek,
}: MixTimelineProps) {
  const colorOf = (trackId: string, index: number) =>
    colorMap.get(trackId) ?? colorForIndex(index);
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;

    const draw = () => {
      const width = wrap.clientWidth || 800;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(HEIGHT * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${HEIGHT}px`;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, HEIGHT);

      const total = duration || plan.duration || 1;
      const waveTop = 14;
      const waveHeight = HEIGHT - 60;
      const mid = waveTop + waveHeight / 2;

      // Background and phrase grid (every 8 bars).
      ctx.fillStyle = '#0b0c0f';
      ctx.fillRect(0, 0, width, HEIGHT);
      if (plan.tempo > 0) {
        const phraseSeconds = (60 / plan.tempo) * 4 * 8;
        for (let t = 0; t <= total + 0.001; t += phraseSeconds) {
          const x = Math.round((t / total) * width) + 0.5;
          ctx.strokeStyle = t === 0 ? 'rgba(255,255,255,0.16)' : 'rgba(255,255,255,0.05)';
          ctx.beginPath();
          ctx.moveTo(x, waveTop - 4);
          ctx.lineTo(x, waveTop + waveHeight + 4);
          ctx.stroke();
        }
      }

      // Transition regions.
      plan.items.forEach((item) => {
        if (item.index === 0 || item.fadeIn <= 0) return;
        const x = (item.mixStart / total) * width;
        const w = (item.fadeIn / total) * width;
        const gradient = ctx.createLinearGradient(x, 0, x + w, 0);
        gradient.addColorStop(0, 'rgba(255,255,255,0.02)');
        gradient.addColorStop(0.5, 'rgba(255,255,255,0.09)');
        gradient.addColorStop(1, 'rgba(255,255,255,0.02)');
        ctx.fillStyle = gradient;
        ctx.fillRect(x, waveTop, Math.max(1, w), waveHeight);
      });

      if (peaks.length) {
        let previousColor = '';
        for (let x = 0; x < width; x++) {
          const time = (x / width) * total;
          const item = trackAtTime(plan, time);
          const color = item ? colorOf(item.trackId, item.index) : '#3a3d46';
          if (color !== previousColor) {
            ctx.fillStyle = color;
            previousColor = color;
          }
          const value = peaks[Math.min(peaks.length - 1, Math.floor((x / width) * peaks.length))] ?? 0;
          const amp = Math.max(0.8, value * (waveHeight / 2 - 2));
          ctx.fillRect(x, mid - amp, 1, amp * 2);
        }
        ctx.fillStyle = 'rgba(255,255,255,0.14)';
        ctx.fillRect(0, Math.round(mid), width, 1);
      } else {
        ctx.strokeStyle = 'rgba(255,255,255,0.08)';
        ctx.beginPath();
        ctx.moveTo(0, mid);
        ctx.lineTo(width, mid);
        ctx.stroke();
        ctx.fillStyle = 'rgba(255,255,255,0.34)';
        ctx.font = '500 12px ui-sans-serif, system-ui, sans-serif';
        ctx.fillText(plan.items.length ? 'Waiting for audio to render the waveform…' : 'Your mix will appear here', 18, mid - 14);
      }

      // Track blocks.
      const blockY = HEIGHT - 36;
      const blockHeight = 26;
      plan.items.forEach((item) => {
        const x0 = (item.mixStart / total) * width;
        const x1 = (item.mixEnd / total) * width;
        const blockWidth = Math.max(2, x1 - x0 - 2);
        const color = colorOf(item.trackId, item.index);
        ctx.globalAlpha = 0.18;
        ctx.fillStyle = color;
        roundedRect(ctx, x0 + 1, blockY, blockWidth, blockHeight, 6);
        ctx.fill();
        ctx.globalAlpha = 0.55;
        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        roundedRect(ctx, x0 + 1.5, blockY + 0.5, blockWidth - 1, blockHeight - 1, 6);
        ctx.stroke();
        ctx.globalAlpha = 1;

        const label = `${String(item.index + 1).padStart(2, '0')}  ${
          (names.get(item.trackId) ?? 'Track').replace(/\.[^.]+$/, '')
        }`;
        ctx.save();
        ctx.beginPath();
        ctx.rect(x0 + 5, blockY, Math.max(0, blockWidth - 10), blockHeight);
        ctx.clip();
        ctx.fillStyle = 'rgba(245,247,250,0.9)';
        ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.fillText(label, x0 + 9, blockY + 17);
        ctx.restore();
      });
    };

    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(wrap);
    return () => observer.disconnect();
  }, [plan, peaks, duration, names, colorMap]);

  const seekFromPointer = (event: ReactPointerEvent<HTMLDivElement>) => {
    const total = duration || plan.duration;
    if (!total) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    onSeek(ratio * total);
  };

  const ratio = duration > 0 ? Math.min(1, Math.max(0, position / duration)) : 0;

  return (
    <div
      className="timeline"
      ref={wrapRef}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        seekFromPointer(event);
      }}
      onPointerMove={(event) => {
        if (event.buttons === 1) seekFromPointer(event);
      }}
      role="slider"
      aria-label="Mix position"
      aria-valuemin={0}
      aria-valuemax={Math.round(duration)}
      aria-valuenow={Math.round(position)}
      tabIndex={0}
      onKeyDown={(event) => {
        if (event.key === 'ArrowRight') onSeek(position + 5);
        if (event.key === 'ArrowLeft') onSeek(position - 5);
        if (event.key === ' ') {
          event.preventDefault();
        }
      }}
    >
      <canvas ref={canvasRef} />
      {duration > 0 && (
        <div className="playhead" style={{ left: `${ratio * 100}%` }}>
          <span className="playhead-cap" />
        </div>
      )}
    </div>
  );
}
