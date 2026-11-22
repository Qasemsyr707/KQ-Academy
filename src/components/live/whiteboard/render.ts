'use client';

import { pageElements, type BoardElement, type BoardState } from '@/lib/whiteboard-model';
import { pdfPageImage } from './pdf';
import type { BoardPage } from './useBoardSync';

export const THEMES = {
  light: { board: '#f5efe3', grid: 'rgba(28,30,33,.07)', ink: '#1c1e21' },
  dark: { board: '#1c1e21', grid: 'rgba(245,239,227,.07)', ink: '#f5efe3' },
} as const;
export type Theme = keyof typeof THEMES;

/** Default ink follows the theme, so a drawing made in charcoal stays visible on the dark board. */
export function inkFor(color: string, theme: Theme) {
  if (theme === 'dark' && color === THEMES.light.ink) return THEMES.dark.ink;
  if (theme === 'light' && color === THEMES.dark.ink) return THEMES.light.ink;
  return color;
}

/** Smooth path through the stroke points (quadratic curves between midpoints). */
export function penPath(points: number[]) {
  if (points.length < 4) return `M ${points[0]} ${points[1]} l 0.01 0`;
  let d = `M ${points[0]} ${points[1]}`;
  for (let i = 2; i < points.length - 2; i += 2) {
    const mx = (points[i] + points[i + 2]) / 2;
    const my = (points[i + 1] + points[i + 3]) / 2;
    d += ` Q ${points[i]} ${points[i + 1]} ${mx} ${my}`;
  }
  return `${d} L ${points[points.length - 2]} ${points[points.length - 1]}`;
}

export function arrowHead([x1, y1, x2, y2]: number[], width: number) {
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const size = Math.max(12, width * 4);
  const at = (o: number) => `${x2 - size * Math.cos(angle + o)} ${y2 - size * Math.sin(angle + o)}`;
  return `M ${at(0.45)} L ${x2} ${y2} L ${at(-0.45)}`;
}

function draw(ctx: CanvasRenderingContext2D, e: BoardElement, theme: Theme) {
  const color = inkFor(e.color, theme);
  ctx.strokeStyle = color; ctx.fillStyle = color; ctx.lineWidth = e.width; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  const p = e.points;
  if (e.kind === 'pen') { ctx.stroke(new Path2D(penPath(p))); return; }
  if (e.kind === 'line' || e.kind === 'arrow') {
    ctx.beginPath(); ctx.moveTo(p[0], p[1]); ctx.lineTo(p[2], p[3]); ctx.stroke();
    if (e.kind === 'arrow') ctx.stroke(new Path2D(arrowHead(p, e.width)));
    return;
  }
  if (e.kind === 'rect') { ctx.strokeRect(Math.min(p[0], p[2]), Math.min(p[1], p[3]), Math.abs(p[2] - p[0]), Math.abs(p[3] - p[1])); return; }
  if (e.kind === 'ellipse') {
    ctx.beginPath();
    ctx.ellipse((p[0] + p[2]) / 2, (p[1] + p[3]) / 2, Math.abs(p[2] - p[0]) / 2, Math.abs(p[3] - p[1]) / 2, 0, 0, Math.PI * 2);
    ctx.stroke();
    return;
  }
  if (e.kind === 'text') {
    const size = e.size ?? 32;
    ctx.font = `${size}px Cairo, sans-serif`;
    ctx.direction = 'rtl'; ctx.textAlign = 'right'; ctx.textBaseline = 'top';
    (e.text ?? '').split('\n').forEach((line, i) => ctx.fillText(line, p[0], p[1] + i * size * 1.45));
  }
}

const loadImage = (src: string) => new Promise<HTMLImageElement>((resolve, reject) => {
  const img = new Image();
  img.onload = () => resolve(img);
  img.onerror = reject;
  img.src = src;
});

/** Renders one board page (PDF background + drawings) to a canvas at page resolution. */
export async function renderPage(page: BoardPage, state: BoardState, theme: Theme, fileUrl: (id: string) => string) {
  const canvas = document.createElement('canvas');
  canvas.width = page.width;
  canvas.height = page.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas');
  if (page.kind === 'pdf' && page.fileId && page.pdfPage) {
    ctx.drawImage(await loadImage(await pdfPageImage(fileUrl(page.fileId), page.pdfPage, page.width)), 0, 0, page.width, page.height);
  } else {
    ctx.fillStyle = THEMES[theme].board;
    ctx.fillRect(0, 0, page.width, page.height);
  }
  await document.fonts?.ready;
  for (const e of pageElements(state, page.id)) draw(ctx, e, page.kind === 'pdf' ? 'light' : theme);
  return canvas;
}

function save(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** PNG of one page, or a PDF of every page. Data comes from /board/export, which checks the permission. */
export async function exportBoardFile(liveId: string, format: 'png' | 'pdf', pageId: string | null, fileUrl: (id: string) => string) {
  const r = await fetch(`/api/live/${encodeURIComponent(liveId)}/board/export`, { cache: 'no-store' });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || 'تعذّر تصدير السبورة');
  const pages = d.pages as BoardPage[];
  const state = d.state as BoardState;
  const theme = d.theme as Theme;
  if (format === 'png') {
    const page = pages.find(p => p.id === pageId) ?? pages[0];
    const canvas = await renderPage(page, state, theme, fileUrl);
    const blob = await new Promise<Blob | null>(res => canvas.toBlob(res, 'image/png'));
    if (!blob) throw new Error('تعذّر إنشاء الصورة');
    save(blob, `kq-board-page-${page.position + 1}.png`);
    return;
  }
  const { PDFDocument } = await import('pdf-lib');
  const pdf = await PDFDocument.create();
  for (const page of pages) {
    const canvas = await renderPage(page, state, theme, fileUrl);
    const png = await pdf.embedPng(canvas.toDataURL('image/png'));
    const width = 842;
    const height = width * (page.height / page.width);
    pdf.addPage([width, height]).drawImage(png, { x: 0, y: 0, width, height });
  }
  save(new Blob([new Uint8Array(await pdf.save())], { type: 'application/pdf' }), 'kq-board.pdf');
}
