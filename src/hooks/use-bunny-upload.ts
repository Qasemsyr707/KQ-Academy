'use client';

import { useEffect, useRef, useState } from 'react';
import { useSession } from 'next-auth/react';
import { BunnyUploadError, BunnyUploadPaused, createBunnyUpload, type BunnyUploadLink, type BunnyUploadProgress, type BunnyUploadState } from '@/lib/bunny-upload';

type UploadContext = {
  courseId?: string;
  purpose: 'lesson' | 'preview' | 'short';
  /**
   * What the video will be attached to (e.g. `lesson:<id>`, `preview:<courseId>`).
   * While one upload for a target runs, another window cannot start a second one
   * for the same target (Web Locks; browsers without them keep the server checks).
   */
  target?: string;
  /** Lesson uploads: where the server may attach the Ready video later, without this page. */
  link?: BunnyUploadLink;
};
type Controller = ReturnType<typeof createBunnyUpload>;

export { BunnyUploadPaused };

/** States in which the bytes still need this page (closing it pauses the transfer). */
const TRANSFERRING: BunnyUploadState[] = ['Uploading', 'Retrying', 'Offline'];

/** Keep the same upload operation until its ready video has been saved. */
export function useBunnyUpload(context: UploadContext) {
  const { data: session } = useSession();
  const userId = session?.user?.id;
  const [state, setState] = useState<BunnyUploadState | null>(null);
  const [progress, setProgress] = useState(0);
  const [detail, setDetail] = useState<BunnyUploadProgress | null>(null);
  const [error, setError] = useState<{ message: string; diagnostic: string } | null>(null);
  const [uploadUserId, setUploadUserId] = useState<string>();
  const current = useRef<{ file: File; userId: string; courseId?: string; purpose: string; controller: Controller } | null>(null);
  const mounted = useRef(true);
  const activeUserId = useRef(userId);

  useEffect(() => {
    mounted.current = true;
    activeUserId.current = userId;
    return () => {
      mounted.current = false;
      void current.current?.controller.pause().catch(() => {});
    };
  }, [userId]);

  // Leaving the page during the transfer pauses it: ask first. After "Uploaded" nothing is lost by leaving.
  useEffect(() => {
    if (!state || !TRANSFERRING.includes(state)) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [state]);

  const reset = () => {
    current.current = null;
    if (mounted.current) {
      setState(null);
      setProgress(0);
      setDetail(null);
      setError(null);
      setUploadUserId(undefined);
    }
  };

  const upload = async (file: File, title: string) => {
    if (!mounted.current) throw new BunnyUploadPaused();
    if (!userId) throw new BunnyUploadError('يرجى تسجيل الدخول قبل رفع الفيديو');
    const existing = current.current;
    if (!existing || existing.userId !== userId || existing.file !== file || existing.courseId !== context.courseId || existing.purpose !== context.purpose) {
      await existing?.controller.pause();
      if (!mounted.current || activeUserId.current !== userId) throw new BunnyUploadPaused();
      setState(null);
      setProgress(0);
      setDetail(null);
      setUploadUserId(userId);
      const controller = createBunnyUpload(file, title, {
        ...context,
        userId,
        onProgress: (value, info) => {
          if (mounted.current && current.current?.controller === controller) {
            setProgress(value);
            if (info) setDetail(info);
          }
        },
        onStateChange: (value: BunnyUploadState) => { if (mounted.current && current.current?.controller === controller) setState(value); },
      });
      current.current = { file, ...context, userId, controller };
    }
    const controller = current.current!.controller;
    setError(null);
    const run = () => controller.start().catch(cause => {
      if (cause instanceof BunnyUploadError && mounted.current) setError({ message: cause.message, diagnostic: cause.diagnostic });
      throw cause;
    });
    if (context.target && typeof navigator !== 'undefined' && navigator.locks) {
      return navigator.locks.request(`kq:bunny-target:${userId}:${context.target}`, { ifAvailable: true }, lock => {
        if (!lock) throw new BunnyUploadError('يوجد رفع آخر جارٍ لهذا الفيديو في نافذة أخرى؛ أكمله هناك أو انتظر انتهاءه');
        return run();
      });
    }
    return run();
  };

  const complete = () => {
    current.current?.controller.complete();
    reset();
  };

  /** Stop and forget this upload (nothing is deleted at Bunny). */
  const cancel = async () => {
    await current.current?.controller.cancel().catch(() => {});
    reset();
  };

  /**
   * After the transfer (Uploaded / Processing): let the server finish — it links the video to the lesson
   * as soon as Bunny reports it ready. Returns false if the server did not accept it (stay on the page).
   */
  const continueInBackground = async (): Promise<boolean> => {
    const controller = current.current?.controller;
    const operationId = controller?.operationId;
    if (!controller || !operationId || !state || TRANSFERRING.includes(state) || state === 'Paused') return false;
    try {
      const response = await fetch(`/api/bunny/operations/${operationId}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store', body: JSON.stringify({ action: 'auto-link' }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        if (mounted.current) setError({ message: typeof data?.error === 'string' ? data.error : 'تعذر تفعيل الربط التلقائي', diagnostic: `KQ-UP-${operationId.slice(0, 8)}-${typeof data?.code === 'string' ? data.code : response.status}` });
        return false;
      }
    } catch {
      if (mounted.current) setError({ message: 'تعذر الاتصال بالخادم لتفعيل الربط التلقائي', diagnostic: `KQ-UP-${operationId.slice(0, 8)}-network` });
      return false;
    }
    await controller.pause().catch(() => {});
    controller.complete(); // the server owns it now; the browser record is no longer needed
    reset();
    return true;
  };

  const visibleState = uploadUserId === userId ? state : null;
  return {
    upload,
    complete,
    cancel,
    continueInBackground,
    state: visibleState,
    progress: visibleState ? progress : 0,
    detail: visibleState ? detail : null,
    error: visibleState ? error : null,
    locked: visibleState !== null && visibleState !== 'Failed',
    pause: () => { void current.current?.controller.pause().catch(() => {}); },
  };
}
