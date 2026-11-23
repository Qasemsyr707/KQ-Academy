'use client';

import { useParams } from 'next/navigation';
import { CourseAttendanceReport } from '@/components/live/attendance/Attendance';

/** Course-wide attendance for its instructor / admins. Access is decided by the API. */
export default function CourseAttendancePage() {
  const { courseId } = useParams<{ courseId: string }>();
  return <CourseAttendanceReport courseId={courseId} />;
}
