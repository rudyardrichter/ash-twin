import { K, type Link, type Pt, type Thread } from './scene';

export const UNOWNED = '#5c6e55';

const LINE_WIDTH = 0.6;
const DOT = 0.16 * K;

function hue(hex: string): [h: number, s: number] {
	const n = parseInt(hex.slice(1), 16);
	const r = ((n >> 16) & 255) / 255;
	const g = ((n >> 8) & 255) / 255;
	const b = (n & 255) / 255;
	const max = Math.max(r, g, b);
	const d = max - Math.min(r, g, b);
	if (!d) return [0, 0];
	const l = (max + max - d) / 2;
	const s = d / (1 - Math.abs(2 * l - 1));
	const h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
	return [h * 60, s];
}

export interface Ink {
	line: string;
	fill: string;
}

/** An author's hue at the teg register's strength. */
export function inkOf(hex: string, dark: boolean): Ink {
	const [h, s0] = hue(hex);
	const s = Math.round(Math.min(0.6, Math.max(0.25, s0)) * 100);
	const hsl = `hsl(${h.toFixed(0)} ${s}% ${dark ? 66 : 42}%`;
	return { line: `${hsl} / ${dark ? 0.6 : 0.48})`, fill: `${hsl} / 0.07)` };
}

export interface Paths {
	fill: Path2D;
	stroke: Path2D;
	dots: Path2D;
}

export function pathsOf(threads: Thread[]): Paths {
	const fill = new Path2D();
	const stroke = new Path2D();
	const dots = new Path2D();
	const dot = (p: Pt) => {
		dots.moveTo(p[0] + DOT, p[1]);
		dots.arc(p[0], p[1], DOT, 0, Math.PI * 2);
	};
	const line = (l: Link) => {
		stroke.moveTo(l.pa[0], l.pa[1]);
		stroke.lineTo(l.pb[0], l.pb[1]);
		dot(l.pa);
		dot(l.pb);
	};
	for (const t of threads) {
		for (const g of t.glyphs)
			for (const q of g.polys) {
				q.pts.forEach((p, n) => (n ? stroke.lineTo(p[0], p[1]) : stroke.moveTo(p[0], p[1])));
				if (q.close) {
					stroke.closePath();
					q.pts.forEach((p, n) => (n ? fill.lineTo(p[0], p[1]) : fill.moveTo(p[0], p[1])));
					fill.closePath();
				}
				q.pts.forEach((p, n) => {
					if (q.close || (n > 0 && n < q.pts.length - 1)) dot(p);
				});
			}
		t.links.forEach(line);
		if (t.tie) line(t.tie);
	}
	return { fill, stroke, dots };
}

export function paint(
	canvas: HTMLCanvasElement,
	w: number,
	h: number,
	dx: number,
	paths: Paths,
	ink: Ink,
	intensity: number
) {
	const dpr = Math.min(2, window.devicePixelRatio || 1);
	const bw = Math.round(w * dpr);
	const bh = Math.round(h * dpr);
	if (canvas.width !== bw || canvas.height !== bh) {
		canvas.width = bw;
		canvas.height = bh;
	}
	const ctx = canvas.getContext('2d');
	if (!ctx) return;
	ctx.setTransform(dpr, 0, 0, dpr, dpr * dx, 0);
	ctx.clearRect(-dx, 0, w, h);
	ctx.lineJoin = 'round';
	ctx.lineCap = 'round';
	ctx.lineWidth = LINE_WIDTH;
	ctx.globalAlpha = intensity;
	ctx.fillStyle = ink.fill;
	ctx.fill(paths.fill);
	ctx.strokeStyle = ink.line;
	ctx.stroke(paths.stroke);
	ctx.fillStyle = ink.line;
	ctx.fill(paths.dots);
}
