'use client';

import { useParams } from 'next/navigation';
import { LearningCenter } from '@/components/ai/LearningCenter';

/** «المساعد الذكي» of a course. Enrollment is checked by the API on every request. */
export default function CourseAIPage() {
  const { courseId } = useParams<{ courseId: string }>();
  return <LearningCenter courseId={courseId} />;
}
