// ============================================================================
// PULSE Workforce OS — Approved-leave engine (status + attendance effects)
// ----------------------------------------------------------------------------
// Pure helpers shared by the demo + prod data layers, the Notifications Hub
// and the Attendance sheet. ONE set of rules:
//
//   • leaveRef()/cancellationRef() — the document reference codes printed on
//     the leave application / cancellation request (LEAVE-XXXXXXXX /
//     CANC-XXXXXXXX), mirroring noticeRef() (WARN-/TERM-/FINE-…) on letters;
//
//   • an APPROVED leave application flips its employee's displayed status to
//     ON LEAVE — but only while the leave actually runs: from the start date
//     named in the application (not the approval moment) until the end date.
//     The status is COMPUTED (virtual) from the approved leaves on every
//     employee read, never stored: it appears exactly on the leave's first
//     day, reverts to Active the day after the leave ends, and can never get
//     stuck. Only genuinely ACTIVE employees flip — pending-deletion /
//     cancelled / archived staff keep their real status;
//
//   • the same approved ranges drive the ATTENDANCE sheet: every day covered
//     by an approved leave is rendered as ONE merged, non-editable
//     "ON LEAVE · LEAVE-XXXXXXXX" cell (per leave run) and is excluded from
//     the row totals — an employee on approved leave is never absent.
// ============================================================================

import type { EmployeeStatus, LeaveRequest } from '@/lib/types';

/** The subset of a leave request the engine needs (works with VMs + rows). */
export type LeaveLike = Pick<LeaveRequest, 'employee_id' | 'status' | 'start_date' | 'end_date'>;

/** Document reference of a leave application — same shape as the PDF. */
export function leaveRef(recordId: string): string {
  return `LEAVE-${(recordId || '').replace(/-/g, '').slice(0, 8).toUpperCase()}`;
}

/** Document reference of a cancellation request. */
export function cancellationRef(recordId: string): string {
  return `CANC-${(recordId || '').replace(/-/g, '').slice(0, 8).toUpperCase()}`;
}

const ymdOf = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Is the employee on an APPROVED leave that covers the given date? */
export function isOnApprovedLeave(
  leaves: LeaveLike[],
  employeeId: string,
  dateYMD: string,
): boolean {
  return leaves.some((l) =>
    l.employee_id === employeeId
    && l.status === 'approved'
    && l.start_date <= dateYMD
    && l.end_date >= dateYMD);
}

/** The status an employee should DISPLAY: an active employee inside an
 *  approved leave period shows ON LEAVE; every other stored status (and
 *  active employees outside any leave) is returned untouched. */
export function effectiveEmployeeStatus(
  stored: EmployeeStatus,
  leaves: LeaveLike[],
  employeeId: string,
  dateYMD: string = ymdOf(new Date()),
): EmployeeStatus {
  if (stored !== 'active') return stored;
  return isOnApprovedLeave(leaves, employeeId, dateYMD) ? 'on_leave' : stored;
}

/** One approved leave run clipped to the viewed month (day numbers). */
export interface MonthLeaveRun {
  fromDay: number;
  toDay: number;
  /** document reference printed on the merged cell (LEAVE-XXXXXXXX) */
  ref: string;
  leaveType: string;
  start_date: string;
  end_date: string;
}

/** Every approved-leave run of one employee that overlaps the given month,
 *  clipped to it and sorted chronologically — the attendance sheet renders
 *  each run as ONE merged "ON LEAVE" cell. */
export function approvedLeaveRunsInMonth(
  leaves: LeaveLike[],
  employeeId: string,
  year: number,
  month: number,
): MonthLeaveRun[] {
  const pad = (n: number): string => String(n).padStart(2, '0');
  const first = `${year}-${pad(month)}-01`;
  const lastDay = new Date(year, month, 0).getDate();
  const last = `${year}-${pad(month)}-${pad(lastDay)}`;
  const runs: MonthLeaveRun[] = [];
  for (const l of leaves) {
    if (l.employee_id !== employeeId || l.status !== 'approved') continue;
    if (l.end_date < first || l.start_date > last) continue;
    const from = l.start_date < first ? first : l.start_date;
    const to = l.end_date > last ? last : l.end_date;
    runs.push({
      fromDay: Number(from.slice(8, 10)),
      toDay: Number(to.slice(8, 10)),
      ref: leaveRef((l as LeaveRequest).id ?? ''),
      leaveType: (l as LeaveRequest).other_type_text || (l as LeaveRequest).leave_type,
      start_date: l.start_date,
      end_date: l.end_date,
    });
  }
  return runs.sort((a, b) => a.fromDay - b.fromDay);
}
