'use client';

/**
 * Error boundary for every /live page. Without it, an uncaught exception or a failed JavaScript chunk load
 * falls through to Next.js's built-in "This page couldn't load" screen, which looks like a stream failure
 * but has nothing to do with LiveKit. Here it is named for what it is, and a sanitised note goes to the
 * diagnostics log (error name/digest only; never a token).
 */
import { useEffect } from 'react';
import { buildClientReport, liveDiagnostics, sendClientReport } from '@/components/live/live-diagnostics-store';

const CHUNK = /ChunkLoadError|Loading chunk|Loading CSS chunk|dynamically imported module|Importing a module script failed/i;

export default function LiveError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const chunk = CHUNK.test(`${error.name} ${error.message}`);
  useEffect(() => {
    liveDiagnostics.add({ type: 'page-error', detail: { name: error.name, chunk, digest: error.digest ?? null, message: error.message.slice(0, 160) } });
    void buildClientReport(window.location.pathname.startsWith('/live/studio') ? 'host' : 'student', null).then(sendClientReport);
  }, [error, chunk]);
  return (
    <main dir="rtl" style={{ minHeight: '100dvh', display: 'grid', placeItems: 'center', padding: 20, background: '#1c1e21', color: '#f5efe3', fontFamily: 'Cairo, sans-serif' }}>
      <section role="alert" style={{ maxWidth: 520, display: 'grid', gap: 12, textAlign: 'center' }}>
        <h1 style={{ margin: 0, fontSize: '1.3rem' }}>تعذّر تحميل صفحة البث</h1>
        <p style={{ margin: 0, lineHeight: 1.9, color: '#bdb5a6' }}>
          {chunk
            ? 'لم تكتمل ملفات الصفحة: غالباً نُشر إصدار أحدث من المنصة أثناء فتحها، أو انقطع تحميلها. هذه مشكلة في تحميل الموقع وليست في اتصال البث.'
            : 'حدث خطأ في الصفحة نفسها أثناء عرضها. هذه ليست مشكلة اتصال بخادم البث.'}
        </p>
        {error.digest && <p style={{ margin: 0, fontSize: 12, color: '#bdb5a6' }} dir="ltr">ref: {error.digest}</p>}
        <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-solid" onClick={() => window.location.reload()}>إعادة تحميل الصفحة</button>
          {!chunk && <button type="button" className="btn" onClick={reset}>المحاولة دون إعادة التحميل</button>}
        </div>
      </section>
    </main>
  );
}
