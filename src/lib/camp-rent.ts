// ============================================================================
// PULSE Workforce OS — camp rent due-date helpers
// ----------------------------------------------------------------------------
// Shared maths for the camp RENT feature (Camps page + hourly popup):
//   • campRentDaysLeft  — whole days from TODAY to a yyyy-mm-dd due date
//     (negative = overdue; null = no/invalid date);
//   • addOneMonthYMD    — "exactly one month later", month-end clamped
//     (2027-01-15 → 2027-02-15, 2027-01-31 → 2027-02-28) — the default next
//     due date when the rent is marked paid; matches Postgres
//     `date + interval '1 month'`;
//   • rentTier          — the colour tier the user asked for:
//       ≤ 3 days (incl. overdue / today)  → 'red'
//       4–7 days                          → 'orange'
//       > 7 days                          → 'green'
//     The hourly popup only lists camps inside the 7-day window (or overdue).
// ============================================================================

/** the popup starts this many days before the due date */
export const CAMP_RENT_ALERT_ADVANCE_DAYS = 7;

/** whole days from today to `ymd` (local time). Negative = overdue. */
export function campRentDaysLeft(ymd: string | null): number | null {
  if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return null;
  const [y, m, d] = ymd.split('-').map(Number);
  const today = new Date();
  const today0 = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  return Math.round((new Date(y, m - 1, d).getTime() - today0.getTime()) / 86400000);
}

/** is a yyyy-mm-dd string a REAL calendar date (2027-02-30 is not)? */
export function isValidYMD(ymd: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return false;
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

/** yyyy-mm-dd exactly one month later, month-end clamped (Jan 31 → Feb 28). */
export function addOneMonthYMD(ymd: string): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const nextMonth = m === 12 ? 1 : m + 1;
  const nextYear = m === 12 ? y + 1 : y;
  // day 0 of the FOLLOWING month = last day of nextMonth
  const lastDay = new Date(nextYear, nextMonth, 0).getDate();
  const day = Math.min(d, lastDay);
  return `${nextYear}-${String(nextMonth).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** colour tier for a camp's rent due date */
export type RentTier = 'red' | 'orange' | 'green' | 'none';

export function rentTier(daysLeft: number | null): RentTier {
  if (daysLeft === null) return 'none';
  if (daysLeft <= 3) return 'red';       // ≤ 3 days to due (or overdue)
  if (daysLeft <= 7) return 'orange';    // one week to due
  return 'green';                        // comfortable
}

/** does this camp belong in the hourly popup? (inside the window / overdue) */
export function rentAlertEligible(daysLeft: number | null): boolean {
  return daysLeft !== null && daysLeft <= CAMP_RENT_ALERT_ADVANCE_DAYS;
}
