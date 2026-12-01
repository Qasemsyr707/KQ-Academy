'use client';

/**
 * Last-resort error screen for the whole site (replaces the root layout when it renders).
 * Without it Next.js shows its built-in "This page couldn't load" screen, which people read as a
 * live-stream failure. That screen means the PAGE failed (an uncaught exception, or JavaScript files
 * that could not be loaded — typically right after a new release was deployed while the page was open,
 * or a dropped download). It is unrelated to the LiveKit connection, so it is named for what it is.
 */
const CHUNK = /ChunkLoadError|Loading chunk|Loading CSS chunk|dynamically imported module|Importing a module script failed/i;

export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const chunk = CHUNK.test(`${error?.name} ${error?.message}`);
  return (
    <html lang="ar" dir="rtl">
      <body style={{ margin: 0, minHeight: '100dvh', display: 'grid', placeItems: 'center', padding: 20, background: '#1c1e21', color: '#f5efe3', fontFamily: 'Cairo, Tahoma, sans-serif' }}>
        <main role="alert" style={{ maxWidth: 520, display: 'grid', gap: 12, textAlign: 'center' }}>
          <h1 style={{ margin: 0, fontSize: '1.3rem' }}>تعذّر تحميل الصفحة</h1>
          <p style={{ margin: 0, lineHeight: 1.9, color: '#bdb5a6' }}>
            {chunk
              ? 'لم تكتمل ملفات الصفحة: غالباً نُشر إصدار أحدث من المنصة أثناء فتحها، أو انقطع تحميلها. أعد تحميل الصفحة.'
              : 'حدث خطأ في الصفحة نفسها أثناء عرضها. أعد تحميل الصفحة، وإذا تكرر الخطأ أبلغ الدعم بالرمز أدناه.'}
          </p>
          {error?.digest && <p style={{ margin: 0, fontSize: 12, color: '#bdb5a6' }} dir="ltr">ref: {error.digest}</p>}
          <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
            <button type="button" onClick={() => window.location.reload()}
              style={{ padding: '10px 18px', borderRadius: 10, border: 0, background: '#c9a45c', color: '#1c1e21', fontWeight: 700, cursor: 'pointer' }}>
              إعادة تحميل الصفحة
            </button>
            {!chunk && <button type="button" onClick={reset}
              style={{ padding: '10px 18px', borderRadius: 10, border: '1px solid #5b5650', background: 'transparent', color: '#f5efe3', cursor: 'pointer' }}>
              المحاولة دون إعادة التحميل
            </button>}
          </div>
        </main>
      </body>
    </html>
  );
}
