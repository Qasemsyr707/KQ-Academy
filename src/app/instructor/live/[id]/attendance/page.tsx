'use client';

import { useParams } from 'next/navigation';
import { ClassAttendanceReport } from '@/components/live/attendance/Attendance';

/** Host report of one live class. Access is decided by the API on every request. */
export default function ClassAttendancePage() {
  const { id } = useParams<{ id: string }>();
  return <ClassAttendanceReport liveId={id} />;
}
