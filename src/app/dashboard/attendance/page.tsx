import { redirect } from 'next/navigation';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { MyAttendance } from '@/components/live/attendance/Attendance';

export const dynamic = 'force-dynamic';

/** The signed-in student's own attendance and participation (the API checks again on every request). */
export default async function MyAttendancePage() {
  const session = await getServerSession(authOptions);
  if (!session?.user) redirect('/login?callbackUrl=/dashboard/attendance');
  return <MyAttendance />;
}
