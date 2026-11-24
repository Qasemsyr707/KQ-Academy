'use client';

import { useParams } from 'next/navigation';
import { LectureAIStudio } from '@/components/ai/LectureAIStudio';

/** Instructor AI studio of one class. Access is decided by the API on every request. */
export default function LectureAIStudioPage() {
  const { id } = useParams<{ id: string }>();
  return <LectureAIStudio liveId={id} />;
}
