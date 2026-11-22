'use client';

/**
 * PDF pages for the board, rendered in the browser with pdf.js (pdf-lib can write PDFs but cannot draw
 * them). Loaded on demand so the classroom bundle does not grow for classes that never open a PDF.
 * The file comes from the authorised /board/files route; nothing is fetched from a public path.
 */
type PdfPage = {
  getViewport: (o: { scale: number }) => { width: number; height: number };
  render: (o: { canvasContext: CanvasRenderingContext2D; viewport: { width: number; height: number } }) => { promise: Promise<void> };
};
type PdfDoc = { numPages: number; getPage: (n: number) => Promise<PdfPage> };

const docs = new Map<string, Promise<PdfDoc>>();
const images = new Map<string, Promise<string>>();

async function pdfjs() {
  const lib = await import('pdfjs-dist');
  if (!lib.GlobalWorkerOptions.workerSrc) {
    lib.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).toString();
  }
  return lib;
}

function load(url: string) {
  let doc = docs.get(url);
  if (!doc) {
    doc = pdfjs().then(lib => lib.getDocument({ url, withCredentials: true, isEvalSupported: false, enableXfa: false }).promise as unknown as Promise<PdfDoc>);
    doc.catch(() => docs.delete(url));
    docs.set(url, doc);
  }
  return doc;
}

/** One PDF page as an image `width` pixels wide (cached per file, page and width). */
export function pdfPageImage(url: string, pageNumber: number, width = 1600): Promise<string> {
  const key = `${url}#${pageNumber}@${width}`;
  let image = images.get(key);
  if (!image) {
    image = (async () => {
      const page = await (await load(url)).getPage(pageNumber);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: width / base.width });
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('canvas');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport }).promise;
      return canvas.toDataURL('image/png');
    })();
    image.catch(() => images.delete(key));
    images.set(key, image);
    if (images.size > 60) images.delete(images.keys().next().value as string);
  }
  return image;
}
