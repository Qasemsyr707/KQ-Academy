import { prisma } from '@/lib/db';
import { managesCourse, type CourseViewer } from '@/lib/course-access';

/**
 * Extra learning entries on a course page, shown only when the viewer may open them AND there is
 * something to open: enrolled students see class recordings that are visible to students; course
 * managers see them whenever a recording exists. The recordings page checks access again itself.
 */
export async function courseLearningLinks(course: { id: string; instructorId: string }, viewer: CourseViewer | null | undefined, isEnrolled: boolean) {
  const manager = !!viewer && await managesCourse(course, viewer);
  if (!manager && !isEnrolled) return { recordings: false };
  const recordings = await prisma.liveRecording.count({
    where: { courseId: course.id, ...(manager ? {} : { visibility: 'course', status: { in: ['PROCESSING', 'READY', 'FAILED'] } }) },
  });
  return { recordings: recordings > 0 };
}
