/*!
 * Adapted from Better Activity’s particle stream.
 * MIT License
 *
 * Copyright (c) 2026 Dan Zabrotski
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { useInView } from "motion/react";
import { useEffect, useRef } from "react";

// A single clock drives the particles, the moving light, and the milestones.
export function TaskStream({ paused }: { paused: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const visible = useInView(ref);
  const time = useRef(0);

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    let frame = 0;
    let last = 0;
    let width = 0;
    let height = 0;
    let terminalY = 0;
    const resize = () => {
      const scale = Math.min(window.devicePixelRatio, 1.5);
      width = canvas.clientWidth;
      height = canvas.clientHeight;
      terminalY = height + parseFloat(getComputedStyle(canvas).bottom);
      canvas.width = width * scale;
      canvas.height = height * scale;
      ctx.scale(scale, scale);

      draw(ctx, width, height, terminalY, time.current);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    const tick = (now: number) => {
      if (now - last >= 1000 / 30) {
        time.current += Math.min(now - last, 60) / 1000;
        last = now;
        draw(ctx, width, height, terminalY, time.current);
      }
      frame = requestAnimationFrame(tick);
    };
    if (visible && !paused) frame = requestAnimationFrame(tick);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [visible, paused]);

  return <canvas className="task-stream" ref={ref} />;
}

function draw(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  terminalY: number,
  time: number,
) {
  ctx.clearRect(0, 0, width, height);
  const { sin, cos, PI } = Math;
  const mobile = width <= 700;
  const span = Math.min(width / 2, 930);
  const left = width / 2 - span;
  const floor = terminalY - (mobile ? 19 : 28);
  const drop = floor - height * 0.26;
  const bend = Math.max(span * 0.46, span - 160);
  const spacing = mobile ? 4 : 5;
  const interval = mobile ? 80 : 125;

  // Let the track settle into a straight line in the gap above the terminal.
  // Measure distance along the curve so ticks stay evenly spaced on slopes.
  function track(x: number) {
    const u = (x - left) / (2 * span);
    const t = Math.min(1, (Math.min(u, 1 - u) * 2 * span) / bend);
    const ease = (1 - cos(PI * t)) / 2;
    const ripple = 0.07 * sin(10 * u - time * 0.38) * (1 - ease);
    return floor - drop * (1 - ease + ripple);
  }

  const light = (distance: number) =>
    Math.pow(0.5 + 0.5 * cos(((distance - time * 62) * PI) / interval), 12);

  let distance = 0;
  let nextTick = 0;
  let previous = track(left);
  ctx.save();
  ctx.lineCap = "round";
  ctx.strokeStyle = "#ee921e";
  ctx.fillStyle = "#ed7915";
  for (let x = left; x < left + span * 2; x += 2) {
    const y = track(x + 2);
    const slope = y - previous;
    const length = Math.hypot(2, slope);
    const glow = light(distance);
    const edge = Math.abs(x - width / 2) / span;
    const fade =
      left === 0 ? 1 : Math.min(1, (x - left) / 90, (left + 2 * span - x) / 90);
    const opacity = fade * (0.69 + 0.31 * edge);

    ctx.globalAlpha = opacity * (0.65 + 0.35 * glow);
    ctx.lineWidth = 1.2 + glow;
    ctx.beginPath();
    ctx.moveTo(x, previous);
    ctx.lineTo(x + 2, y);
    ctx.stroke();

    while (distance + length >= nextTick) {
      const f = (nextTick - distance) / length;
      const tick = Math.round(nextTick / spacing);
      ctx.save();
      ctx.translate(x + 2 * f, previous + slope * f);
      ctx.rotate(Math.atan2(slope, 2));
      const major = tick % 5 === 0;
      const size = (major ? 7 : 3) * (mobile ? 0.65 : 1);
      ctx.globalAlpha = opacity * (major ? 0.68 : 0.4);
      ctx.fillRect(-0.5, -size, 1, size * 2);

      // The original particle ribbon opens up around the timeline.
      const spread = (mobile ? 32 : 86) * edge;
      const twist = ((x - left) / span) * 8 - time * 0.38;
      const rows = mobile ? 10 : 23;
      for (let j = 1; j <= rows; j++) {
        const v = j / rows;
        const wave = 0.9 + 0.2 * sin(twist + 3 * v);
        const radius = 8 + spread * v * wave;
        const intensity = 0.5 + 0.5 * cos(5 * v + twist * 2);
        ctx.globalAlpha =
          opacity * edge * (1 - v) * (0.25 + 0.45 * intensity + 0.24 * glow);
        const drift = sin(v * 4 + twist) * v * 6;
        ctx.fillRect(drift, radius, 1.5, 1.5);
        ctx.fillRect(-drift, -radius, 1.5, 1.5);
        if (j % 5 === 0) {
          const offset = sin(31 * tick + j * 79) * spread * 1.6;
          ctx.globalAlpha *= 0.7;
          ctx.fillRect(drift, offset + 6 * cos(twist + j), 1.3, 1.3);
        }
      }
      if (tick % (interval / spacing) === 10) {
        const r = mobile ? 2.5 : 3.5;
        const pulse = light(nextTick);
        ctx.globalAlpha = opacity;
        ctx.fillStyle = "#ff971c";
        ctx.shadowColor = "#ff8f12";
        ctx.shadowBlur = 6 + 12 * pulse;
        ctx.beginPath();
        ctx.arc(0, 0, r + pulse, 0, 2 * PI);
        ctx.fill();
        ctx.shadowBlur = 0;
        ctx.globalAlpha = opacity * (0.55 + 0.4 * pulse);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(0, 0, r + 4 + 2 * pulse, 0, 2 * PI);
        ctx.stroke();
      }
      ctx.restore();
      nextTick += spacing;
    }
    distance += length;
    previous = y;
  }
  ctx.restore();
}
