import { useEffect, useRef } from 'react';

export function Mark({ size = 30 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 36 36" fill="none" aria-hidden>
      <path fill="#b69afe" d="M18 1 35 10 18 19 1 10Z" />
      <path fill="#9465f4" d="m1 15 17 9 17-9v6l-17 9-17-9Z" />
      <path fill="#d3bcff" d="m1 24 17 9 17-9v3l-17 9-17-9Z" />
      <path fill="#ede5ff" d="m18 1 17 9-6 3-17-9Z" />
    </svg>
  );
}

export function Star({ size = 24 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" fill="currentColor" aria-hidden>
      <path d="M21 3C24 21 26 23 43 26C26 29 24 31 21 48C18 31 16 29 0 26C16 23 18 21 21 3" />
      <path d="M39 0Q40 8 48 9Q40 10 39 18Q38 10 30 9Q38 8 39 0" />
    </svg>
  );
}

// Draw at device resolution only when the workspace changes size.
export function Fabric() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current!;
    function draw() {
      const w = canvas.offsetWidth,
        h = canvas.offsetHeight,
        dpr = Math.min(2, devicePixelRatio);
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      const c = canvas.getContext('2d')!;
      c.scale(dpr, dpr);
      let seed = 65;
      const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
      for (let i = 0; i < 350; i++) {
        const x = random() * w,
          y = random() * h;
        c.fillStyle = 'rgba(191,167,255,' + random() * 0.65 + ')';
        c.beginPath();
        c.arc(x, y, random() ** 4 * 1.25 + 0.28, 0, Math.PI * 2);
        c.fill();
      }
      for (let j = 0; j < 3; j++) {
        const gradient = c.createLinearGradient(0, 0, w, 0);
        const colors = [
          ['#8274ff', '#caaaff', '#9160ff'],
          ['#6c77fc', '#9271ff', '#eaa4ff'],
          ['#a697ff', '#e3c6ff', '#9b82ff'],
        ][j];
        colors.forEach((color, i) => gradient.addColorStop(i / 2, color));
        c.strokeStyle = gradient;
        c.fillStyle = gradient;
        for (let line = 0; line < 52; line++) {
          const t = line / 51;
          c.lineWidth = 0.64;
          c.globalAlpha = (0.1 + 0.28 * Math.pow(1 - t, 4)) * (j === 2 ? 0.62 : 1);
          c.beginPath();
          for (let x = 0; x <= w + 1; x += 2) {
            const u = x / w;
            const y =
              h *
              (0.54 +
                0.13 * Math.sin(u * 9.5 - 2 + j * 0.8 + t * 2.5) +
                0.115 * Math.cos(u * 6.7 + 1 + t * 2 + j * 1.2) +
                0.065 * Math.sin(u * 14 + j * 3 - t * 3) +
                (t - 0.5) * 0.23);
            c.lineTo(x, y);
            if (line % 3 === 0 && random() > 0.895) c.fillRect(x, y, 1.3, 1.3);
          }
          c.stroke();
        }
      }
    }
    const obs = new ResizeObserver(draw);
    obs.observe(canvas);
    return () => obs.disconnect();
  }, []);
  return (
    <div className="fabric">
      <canvas ref={ref} />
      <span>
        <Star size={55} />
      </span>
    </div>
  );
}

export function Scope({ count, working }: { count: number; working: boolean }) {
  return (
    <div className={'scope ' + (working ? 'busy' : '')}>
      <svg viewBox="0 0 244 180" aria-hidden>
        <defs>
          <pattern id="dots" width="10" height="10" patternUnits="userSpaceOnUse">
            <circle cx="2" cy="2" r=".8" fill="currentColor" opacity=".25" />
          </pattern>
          <linearGradient id="beam">
            <stop stopColor="#9770fa" stopOpacity=".02" />
            <stop offset="1" stopColor="#a582ff" stopOpacity=".38" />
          </linearGradient>
        </defs>
        <rect width="244" height="180" fill="url(#dots)" />
        <g stroke="currentColor" fill="none" opacity=".48">
          {[25, 44, 63, 82].map((r) => (
            <circle key={r} cx="122" cy="90" r={r} />
          ))}
          <path strokeDasharray="3 4" d="M122 4V176 M36 90H208 M61 29L183 151 M61 151L183 29" />
        </g>
        <g className="beam">
          <path d="M122 90V8A82 82 0 0 1 195 53Z" fill="url(#beam)" />
          <path d="M122 90 195 53" stroke="#ac8cff" />
        </g>
        {[
          [80, 66],
          [163, 128],
          [131, 26],
          [59, 130],
        ]
          .slice(0, count)
          .map(([x, y]) => (
            <g key={x} fill="#61dbac">
              <circle cx={x} cy={y} r="8" opacity=".17" />
              <circle cx={x} cy={y} r="3.5" />
            </g>
          ))}
      </svg>
      <span>
        <Star size={17} />
      </span>
    </div>
  );
}
