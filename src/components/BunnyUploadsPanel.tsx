'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { formatBytes } from '@/components/BunnyUploadStatus';

/** One upload operation as the server lists it (no tokens, no TUS URLs). */
export interface UploadOperationView {
  operationId: string;
  title: string;
  purpose: 'lesson' | 'preview' | 'short';
  status: string;
  fileName: string | null;
  fileSize: number | null;
  uploadedBytes: number;
  link: { kind: 'lesson-update' | 'lesson-create'; lessonId?: string; chapterId?: string } | null;
  autoLink: boolean;
  linkedLessonId: string | null;
  error: { code: string; message: string | null } | null;
  diagnostic: string;
  createdAt: string;
}

const LABELS: Record<string, { text: string; tone: 'info' | 'ok' | 'warn' | 'bad' }> = {
  CREATING: { text: 'جاري إنشاء الفيديو', tone: 'info' },
  CREATED: { text: 'لم يبدأ النقل', tone: 'warn' },
  UPLOADING: { text: 'النقل متوقف أو جارٍ', tone: 'warn' },
  UPLOADED: { text: 'اكتمل النقل، بانتظار التجهيز', tone: 'info' },
  PROCESSING: { text: 'قيد التجهيز لدى Bunny', tone: 'info' },
  READY: { text: 'جاهز، لم يُربط بعد', tone: 'warn' },
  LINKED: { text: 'مرتبط بالدرس', tone: 'ok' },
  FAILED: { text: 'فشل', tone: 'bad' },
  NEEDS_ATTENTION: { text: 'يحتاج قراراً منك أو من الإدارة', tone: 'bad' },
  CANCELLED: { text: 'أُخفي', tone: 'info' },
};
const TONES = { info: 'var(--text-3)', ok: 'var(--success, #4caf50)', warn: 'var(--primary)', bad: 'var(--danger)' };
const PURPOSE = { lesson: 'درس', preview: 'مقدمة الكورس', short: 'فيديو قصير' };

/**
 * «عمليات رفع الفيديو»: the instructor's uploads for this course, kept by the server. Shows transfers
 * to resume (with the same file), videos still being prepared, Ready videos to link without
 * re-uploading, and failures with their diagnostic id. Hiding an entry never deletes the Bunny video.
 */
export function BunnyUploadsPanel({ courseId, onLinked }: { courseId: string; onLinked?: () => void }) {
  const [items, setItems] = useState<UploadOperationView[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [confirmDismiss, setConfirmDismiss] = useState<string | null>(null);
  const inFlight = useRef(false);

  const load = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const response = await fetch(`/api/bunny/operations?courseId=${encodeURIComponent(courseId)}`, { cache: 'no-store' });
      const data = await response.json().catch(() => null);
      if (!response.ok || !Array.isArray(data?.operations)) { setLoadError(typeof data?.error === 'string' ? data.error : 'تعذر تحميل عمليات الرفع'); return; }
      setLoadError('');
      setItems(data.operations);
    } catch { setLoadError('تعذر الاتصال بالخادم لتحميل عمليات الرفع'); }
    finally { inFlight.current = false; }
  }, [courseId]);

  useEffect(() => {
    // First load right after mount, then a refresh while something is moving at Bunny (paused while hidden).
    const first = setTimeout(() => { void load(); }, 0);
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 20_000);
    return () => { clearTimeout(first); clearInterval(timer); };
  }, [load]);

  const act = async (operationId: string, action: 'check' | 'link' | 'auto-link' | 'dismiss') => {
    setBusy(operationId);
    setNotice('');
    try {
      const response = await fetch(`/api/bunny/operations/${operationId}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store', body: JSON.stringify({ action }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        setNotice(`${typeof data?.error === 'string' ? data.error : 'تعذر تنفيذ الإجراء'} (رمز التشخيص: KQ-UP-${operationId.slice(0, 8)}-${typeof data?.code === 'string' ? data.code : response.status})`);
      } else if (data?.operation?.status === 'LINKED') {
        setNotice('تم ربط الفيديو بالدرس بنجاح');
        onLinked?.();
      } else if (action === 'auto-link') setNotice('سيُربط الفيديو بالدرس تلقائياً فور جاهزيته');
    } catch { setNotice('تعذر الاتصال بالخادم؛ أعد المحاولة'); }
    finally {
      setBusy(null);
      await load();
    }
  };

  const visible = (items ?? []).filter(item => item.status !== 'CANCELLED');
  if (items !== null && visible.length === 0 && !loadError) return null;

  return (
    <section dir="rtl" aria-labelledby="bunny-uploads-heading" className="glass-card" style={{ padding: '1.25rem', marginBottom: '1.5rem' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '1rem', flexWrap: 'wrap' }}>
        <h2 id="bunny-uploads-heading" style={{ fontSize: '1.15rem', fontWeight: 'bold', margin: 0 }}>عمليات رفع الفيديو</h2>
        <button type="button" className="btn" onClick={() => void load()} disabled={busy !== null}>تحديث</button>
      </div>
      <p style={{ margin: '0.5rem 0 1rem', fontSize: '0.85rem', color: 'var(--text-3)' }}>
        تحفظ المنصة كل عملية رفع على الخادم: لا يُنشأ فيديو مكرر عند الإعادة، ويُتابَع تجهيز الفيديو حتى لو أغلقت الصفحة.
      </p>
      {loadError && <p role="alert" style={{ color: 'var(--danger)' }}>{loadError}</p>}
      {notice && <p role="status" aria-live="polite" style={{ color: 'var(--primary)' }}>{notice}</p>}
      {items === null && !loadError ? <p role="status">جاري التحميل...</p> : null}
      <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'grid', gap: '0.75rem' }}>
        {visible.map(item => {
          const label = LABELS[item.status] ?? { text: item.status, tone: 'info' as const };
          const canLink = item.status === 'READY' && item.link !== null && !item.linkedLessonId;
          const canAuto = ['UPLOADED', 'PROCESSING'].includes(item.status) && item.link !== null && !item.autoLink;
          const transferPending = ['CREATED', 'UPLOADING'].includes(item.status);
          const percent = item.fileSize ? Math.min(100, Math.round((item.uploadedBytes / item.fileSize) * 100)) : null;
          return (
            <li key={item.operationId} style={{ border: '1px solid var(--border, rgba(255,255,255,0.12))', borderRadius: 10, padding: '0.75rem 1rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.75rem', flexWrap: 'wrap' }}>
                <strong><bdi>{item.title || item.fileName || 'فيديو'}</bdi></strong>
                <span style={{ color: TONES[label.tone] }}>{label.text}</span>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.25rem 1rem', fontSize: '0.85rem', color: 'var(--text-3)', marginTop: '0.25rem' }}>
                <span>{PURPOSE[item.purpose] ?? item.purpose}</span>
                {item.fileName && <bdi dir="ltr">{item.fileName}</bdi>}
                {item.fileSize ? <span dir="ltr">{transferPending && percent !== null ? `${formatBytes(item.uploadedBytes)} / ` : ''}{formatBytes(item.fileSize)}</span> : null}
                {item.autoLink && !item.linkedLessonId ? <span>سيُربط تلقائياً عند الجاهزية</span> : null}
                <time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString('ar')}</time>
              </div>
              {transferPending && (
                <p style={{ margin: '0.5rem 0 0', fontSize: '0.85rem' }}>لاستكمال النقل من حيث توقف: افتح نافذة الدرس واختر <strong>نفس الملف</strong>؛ لن يُنشأ فيديو جديد.</p>
              )}
              {item.error && item.status !== 'LINKED' && (
                <p style={{ margin: '0.5rem 0 0', fontSize: '0.85rem', color: item.status === 'FAILED' || item.status === 'NEEDS_ATTENTION' ? 'var(--danger)' : 'var(--text-3)' }}>
                  {item.error.message ?? 'حدث خطأ'} — رمز التشخيص: <bdi dir="ltr">{item.diagnostic}</bdi>
                </p>
              )}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', marginTop: '0.6rem' }}>
                {canLink && <button type="button" className="btn btn-solid" disabled={busy !== null} onClick={() => void act(item.operationId, 'link')}>ربط بالدرس الآن</button>}
                {canAuto && <button type="button" className="btn" disabled={busy !== null} onClick={() => void act(item.operationId, 'auto-link')}>اربطه تلقائياً عند الجاهزية</button>}
                {['UPLOADED', 'PROCESSING', 'READY', 'FAILED'].includes(item.status) && (
                  <button type="button" className="btn" disabled={busy !== null} onClick={() => void act(item.operationId, 'check')}>تحقق الآن</button>
                )}
                {item.status !== 'LINKED' && confirmDismiss !== item.operationId && (
                  <button type="button" className="btn" disabled={busy !== null} onClick={() => setConfirmDismiss(item.operationId)}>إخفاء</button>
                )}
              </div>
              {confirmDismiss === item.operationId && (
                <div role="alertdialog" aria-label="تأكيد الإخفاء" style={{ marginTop: '0.6rem', fontSize: '0.85rem' }}>
                  <p style={{ margin: '0 0 0.4rem' }}>ستُخفى العملية من القائمة ولن تُستكمل. لن يُحذف أي فيديو من Bunny.</p>
                  <div style={{ display: 'flex', gap: '0.5rem' }}>
                    <button type="button" className="btn" style={{ background: 'var(--danger)', color: '#fff' }} onClick={() => { setConfirmDismiss(null); void act(item.operationId, 'dismiss'); }}>تأكيد الإخفاء</button>
                    <button type="button" className="btn" onClick={() => setConfirmDismiss(null)}>تراجع</button>
                  </div>
                </div>
              )}
              {busy === item.operationId && <p role="status" style={{ margin: '0.4rem 0 0', fontSize: '0.85rem' }}>جارٍ التنفيذ...</p>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
