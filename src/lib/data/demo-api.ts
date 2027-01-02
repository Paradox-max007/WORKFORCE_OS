// ============================================================================
// PULSE Workforce OS — Demo data API (business logic mirrors supabase/schema.sql)
// ============================================================================

import {
  type AdminSiteAssignment,
  type AdvanceBookReport,
  type AdvanceBookTotals,
  type AdvanceRecordInput,
  type Attendance,
  type AttendanceShareLink,
  type Branch,
  type BranchWithCount,
  type BulkAttendanceEntry,
  type Camp,
  type CampWithCount,
  type CardType,
  type Company,
  type CancellationRequestVM,
  type DeductionSettings,
  type DeductionSettingsInput,
  type Employee,
  type EmployeeInput,
  type EmployeeNote,
  type EmployeeSalaryAssignment,
  type EmployeeVM,
  type EmployeeWorkingHoursReport,
  type EmployeeTradeRate,
  type EmployeeTradeRateInput,
  type ExperienceTier,
  type Fine,
  type FineVM,
  type IcpAppointment,
  type IcpHistoryEntry,
  type IcpImportBatch,
  type IcpImportResult,
  type IcpParsedRow,
  type IcpRecordInput,
  type IcpTrackingRecord,
  type LeaveRequestInput,
  type LeaveRequestVM,
  type LegalDocumentInput,
  type LegalDocumentRecord,
  type Medicine,
  type MedicineDispenseInput,
  type MedicineInput,
  type MedicineRecordVM,
  type MonthlySummaryRow,
  type NocCompanyAsset,
  type NocDocumentMeta,
  type NocEmployeeSearchRow,
  type NocRecord,
  type NocRecordInput,
  type NocTemplate,
  type NocTemplateInput,
  type NocTemplateVersion,
  type Notification,
  type PayrollAdjustmentInput,
  type PaymentType,
  type Profile,
  type SalaryEligibility,
  type SalarySheetReport,
  type SalarySheetRowUpdate,
  type SalaryRole,
  type SharedSheetEmployee,
  type SiteSettings,
  type SiteSettingsInput,
  type SharedSheetExtra,
  type SharedSheetPayload,
  type SharedSheetSnapshot,
  type SharedSheetSubmitEntry,
  type SharedSheetSubmitMeta,
  type SharedSheetSubmitResult,
  type Site,
  type SiteTimeCardEntry,
  type SiteTransfer,
  type SiteWithCount,
  type Trade,
  type TradeInput,
  type TradeRate,
  type TradeRateInput,
  type TerminationLetter,
  type TerminationLetterVM,
  type TerminationNoticeBasis,
  type UniformEntry,
  type UniformEntryInput,
  type UniformEntryUpdate,
  type UniformLineItem,
  type UniformMaterial,
  type UniformMaterialInput,
  type Warning,
  type WarningVM,
  type MenuPermissionMap,
  type AdminAccess,
  type WorkingHoursMonth,
} from '@/lib/types';
import { DEFAULT_NOC_LAYOUT, SALARY_THRESHOLD_HOURS, SALARY_THRESHOLD_MONTHS } from '@/lib/types';
import {
  addDaysStr,
  db,
  getDemoSessionId,
  isFridayStr,
  nowISO,
  saveAndEmit,
  setDemoSessionId,
  subscribeDemo,
  toYMD,
  uid,
  daysInMonth,
  type DemoAttendanceShareLink,
  type DemoIcpAppointment,
  type DemoIcpHistoryEntry,
  type DemoIcpImportBatch,
  type DemoIcpRecord,
  type DemoLegalDocument,
  type DemoMedicine,
  type DemoMedicineRecord,
  type DemoUniformMaterial,
} from './demo-store';
import {
  calcIcpAlertDate,
  cleanIcpNationality,
  icpCycleKey,
  icpTotal,
  isIcpDuplicate,
  isIcpNotificationEligible,
  ICP_STATUS_LABEL,
  resolveIcpDuplicate,
} from '@/lib/icp';
import { effectiveEmployeeStatus, isOnApprovedLeave, leaveRef } from '@/lib/leave';
import {
  absentDeductionOf,
  applyAssignment,
  applySalarySheetRow,
  applyTradeRates,
  assignmentHistoryOf,
  buildAdvanceBook,
  buildSalarySheet,
  calcEligibility,
  currentRatesOf,
  localTodayYMD,
  rateHistoryOf,
  refreshPayrollPeriod,
  resetPayrollEmployeeAuto,
  round2,
  syncAdvanceBookPeriod,
  syncMedicinePeriod,
  tradesWithRates,
} from './demo-salary';
import { MENUS, defaultPermissionMap, legacyMenuGrants, permissionLabel, type PermissionKey } from '@/lib/menus';
import { maskApiKey } from '@/lib/types';
import { addOneMonthYMD } from '@/lib/camp-rent';
import { getEmployeeSiteForDate, indexRecords } from '@/lib/site-timeline';
import { nextNocReference, validateNoc } from '@/lib/noc';

type VM = Record<string, unknown>;

const clampRating = (v: number): number => Math.round(Math.max(0, Math.min(5, v)) * 10) / 10;

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

const stripPassword = (p: (typeof db.profiles)[number]): Profile => {
  const { password: _pw, ...rest } = p;
  return rest;
};

const currentProfile = (): Profile | null => {
  const id = getDemoSessionId();
  if (!id) return null;
  const p = db.profiles.find((x) => x.id === id);
  return p ? stripPassword(p) : null;
};

const notifySuperAdmins = (title: string, message: string, type: Notification['type']): void => {
  db.profiles
    .filter((p) => p.role === 'super_admin')
    .forEach((p) => {
      db.notifications.push({
        id: uid(), profile_id: p.id, title, message, type, read: false, is_hidden: false, created_at: nowISO(),
      });
    });
};

const attachEmployeeVM = (e: Employee): EmployeeVM => ({
  ...e,
  site_name: e.current_site_id ? db.sites.find((s) => s.id === e.current_site_id)?.name ?? null : null,
  // the employee's branch — the EXPLICIT branch (form pick) wins; otherwise
  // the owner branch of the current site (null = idle or site without a branch)
  branch_name: (() => {
    if (e.branch_id) return db.branches.find((b) => b.id === e.branch_id)?.name ?? null;
    const site = e.current_site_id ? db.sites.find((s) => s.id === e.current_site_id) : undefined;
    return site?.branch_id ? db.branches.find((b) => b.id === site.branch_id)?.name ?? null : null;
  })(),
  leader_site_name: e.team_leader_site_id ? db.sites.find((s) => s.id === e.team_leader_site_id)?.name ?? null : null,
  supervisor_site_name: e.supervisor_site_id ? db.sites.find((s) => s.id === e.supervisor_site_id)?.name ?? null : null,
  camp_name: e.camp_id ? db.camps.find((c) => c.id === e.camp_id)?.name ?? null : null,
  trade_name: e.trade_id ? db.trades.find((t) => t.id === e.trade_id)?.name ?? null : null,
  card_type_name: e.card_type_id ? db.cardTypes.find((c) => c.id === e.card_type_id)?.name ?? null : null,
});

const profileName = (id: string | null): string | null =>
  id ? db.profiles.find((p) => p.id === id)?.name ?? null : null;

/** record → sheet cell text ('' | hours | 'A' | free-text marker) */
const recordToCellText = (r: Attendance | undefined): string => {
  if (!r) return '';
  if (r.status === 'absent') return 'A';
  if (r.status === 'present' && r.hours != null) return String(r.hours);
  if (r.note) return r.note;
  return '';
};

/** Roster membership: 'cancelled' employees (approved Cancellation Requests)
 *  keep every record but leave ALL working lists — roster lists, site/camp/
 *  branch counts and pickers. They surface only in the Cancelled list
 *  (Employees page → status filter "Cancelled") and stay readable everywhere
 *  else (details, history, salary sheet, advance book…). */
const isRosterEmployee = (e: Employee): boolean =>
  e.status === 'active' || e.status === 'pending_deletion';

/** THE shared marking engine (mirrors the mark_attendance_core SQL
 *  function): parse → upsert → rating → 3-consecutive-absences warning.
 *  NO permission checks inside — permission-gated callers (markAttendance)
 *  and the token-gated shared-sheet submit both reuse the exact same rules. */
function markCore(employeeId: string, date: string, value: string | null, byProfileId: string | null): void {
  const e = db.employees.find((x) => x.id === employeeId);
  if (!e) throw new Error('Employee not found');

  // approved leave covers this day → the sheet shows a merged ON LEAVE cell
  // (with the leave reference); the day is not markable
  if (isOnApprovedLeave(db.leaveRequests, employeeId, date)) {
    throw new Error('This employee is on approved leave on this date — the day is marked ON LEAVE automatically and cannot be edited');
  }

  const trimmed = (value ?? '').trim();
  const prev = db.attendance.find((a) => a.employee_id === employeeId && a.date === date);

  // cleared cell → remove the record
  if (trimmed === '') {
    if (prev) {
      db.attendance = db.attendance.filter((a) => a.id !== prev.id);
    }
    return;
  }

  let status: Attendance['status'];
  let hours: number | null = null;
  let note: string | null = null;
  if (trimmed.toLowerCase() === 'a') {
    // ONLY "A" marks a day absent — any other free text never does
    status = 'absent';
  } else {
    const n = Number(trimmed);
    if (trimmed !== '' && !Number.isNaN(n) && Number.isFinite(n)) {
      if (n < 0 || n > 24) throw new Error('Hours must be between 0 and 24');
      status = 'present';
      hours = Math.round(n * 100) / 100;
    } else {
      // free-text marker ("OT", "H", "travel", …) — present, no hours,
      // text kept on the record and displayed in the cell
      if (trimmed.length > 40) throw new Error('Free-text markers are limited to 40 characters — only A counts as absent');
      status = 'present';
      note = trimmed;
    }
  }

  const otDelta = prev
    ? Math.max(0, (hours ?? 0) - 8) - Math.max(0, (prev.hours ?? 0) - 8)
    : Math.max(0, (hours ?? 0) - 8);

  if (prev) {
    prev.status = status;
    prev.hours = hours;
    prev.note = note;
  } else {
    db.attendance.push({
      id: uid(), employee_id: employeeId, date, status, hours, note,
      is_hidden: false, created_at: nowISO(),
    });
  }

  // rating: ±0.2 stars per overtime-hour delta (hours above 8/day)
  if (otDelta !== 0) {
    e.rating = clampRating(e.rating + 0.2 * otDelta);
  }

  // auto-warning on 3+ consecutive absences (skipping Fridays)
  if (status === 'absent') {
    const absentDates: string[] = [date];
    let walk = addDaysStr(date, -1);
    const floorDate = addDaysStr(date, -7);
    while (walk >= floorDate) {
      if (isFridayStr(walk)) { walk = addDaysStr(walk, -1); continue; }
      const rec = db.attendance.find((a) => a.employee_id === employeeId && a.date === walk && !a.is_hidden);
      if (rec && rec.status === 'absent') {
        absentDates.unshift(walk);
        walk = addDaysStr(walk, -1);
      } else break;
    }
    if (absentDates.length >= 3) {
      db.warnings.push({
        id: uid(), employee_id: employeeId,
        reason: `Auto-generated: ${absentDates.length} consecutive absences detected (${absentDates.join(', ')})`,
        is_auto_generated: true, absent_dates: absentDates,
        created_by: byProfileId, is_hidden: false, created_at: nowISO(),
      });
      e.rating = clampRating(e.rating - 0.5);
      notifySuperAdmins(
        'Auto-Generated Warning',
        `${e.full_name} (${e.employee_code}) was absent 3+ consecutive days`,
        'warning',
      );
    }
  }
}

const attachLeaveVM = (r: (typeof db.leaveRequests)[number]): LeaveRequestVM => {
  const e = db.employees.find((x) => x.id === r.employee_id);
  return {
    ...r,
    employee_name: e?.full_name ?? 'Unknown',
    employee_code: e?.employee_code ?? '—',
    employee_position: e?.position ?? null,
    employee_phone: e?.phone ?? null,
    employee_nationality: e?.nationality ?? null,
    employee_company: e?.company_name ?? null,
    created_by_name: profileName(r.created_by),
    reviewed_by_name: profileName(r.reviewed_by),
  };
};

/** demo share-link row → the shared AttendanceShareLink VM (name resolved) */
const toShareLinkVM = (l: DemoAttendanceShareLink): AttendanceShareLink => ({
  id: l.id,
  token: l.token,
  site_id: l.site_id,
  site_name: l.site_name,
  month_key: l.month_key,
  created_by: l.created_by,
  created_by_name: profileName(l.created_by),
  created_at: l.created_at,
  status: l.status,
  submitted_at: l.submitted_at,
  submitted_by: l.submitted_by,
  submit_count: l.submit_count,
  edit_granted_at: l.edit_granted_at,
  edit_granted_by: l.edit_granted_by,
});

/** Build the shared-sheet payload for a link (mirrors the
 *  build_shared_sheet_snapshot SQL function): one row per employee who spent
 *  at least one day of the month at the link's site — date-effective via the
 *  shared site-timeline engine — with cell texts + row totals + the paper's
 *  TL / SUPERVISOR flags and client / project header names. */
function buildSharedSnapshot(link: DemoAttendanceShareLink): SharedSheetSnapshot & {
  employees: SharedSheetEmployee[];
} {
  const [year, month] = link.month_key.split('-').map(Number);
  const days = daysInMonth(year, month);
  const site = db.sites.find((x) => x.id === link.site_id) ?? null;
  const employees: SharedSheetEmployee[] = [];
  let totalHours = 0;
  let totalAbsents = 0;

  const crew = db.employees
    .filter((e) => e.status !== 'deleted')
    .sort((a, b) => a.full_name.localeCompare(b.full_name));
  for (const emp of crew) {
    const markable: string[] = [];
    for (let d = 1; d <= days; d++) {
      const date = `${link.month_key}-${String(d).padStart(2, '0')}`;
      const siteOnDate = getEmployeeSiteForDate(emp.id, date, {
        transfers: db.siteTransfers,
        records: db.attendance,
        currentSiteId: emp.current_site_id,
      });
      if ((siteOnDate ?? null) === (link.site_id ?? null)) markable.push(date);
    }
    if (markable.length === 0) continue;

    const trade = emp.trade_id
      ? db.trades.find((t) => t.id === emp.trade_id)?.name ?? null
      : emp.position ?? null;
    const cells: Record<string, string> = {};
    let empHours = 0;
    let empAbsents = 0;
    for (const date of markable) {
      const rec = db.attendance.find((a) => a.employee_id === emp.id && a.date === date && !a.is_hidden);
      cells[date] = recordToCellText(rec);
      if (rec?.status === 'present' && rec.hours != null) empHours += rec.hours;
      if (rec?.status === 'absent') empAbsents += 1;
    }
    empHours = Math.round(empHours * 100) / 100;
    totalHours += empHours;
    totalAbsents += empAbsents;
    employees.push({
      id: emp.id,
      name: emp.full_name,
      code: emp.employee_code,
      trade,
      is_team_leader: !!emp.is_team_leader && emp.team_leader_site_id === link.site_id,
      is_supervisor: (!!emp.is_site_supervisor && emp.supervisor_site_id === link.site_id)
        || (trade ?? '').toLowerCase().includes('supervisor'),
      cells,
      markable,
      total_hours: empHours,
      absents: empAbsents,
    });
  }

  return {
    saved_at: nowISO(),
    site_name: link.site_name,
    client_name: site?.client_name ?? null,
    project_name: site?.project_name?.trim() || link.site_name,
    month_key: link.month_key,
    year,
    month,
    days,
    employees,
    totals: { hours: Math.round(totalHours * 100) / 100, absents: totalAbsents },
  };
}

const attachCancelVM = (r: (typeof db.cancellationRequests)[number]): CancellationRequestVM => {
  const e = db.employees.find((x) => x.id === r.employee_id);
  return {
    ...r,
    employee_name: e?.full_name ?? 'Unknown',
    employee_code: e?.employee_code ?? '—',
    employee_position: e?.position ?? null,
    employee_status: e?.status ?? 'deleted',
    requested_by_name: profileName(r.requested_by),
    reviewed_by_name: profileName(r.reviewed_by),
  };
};

const attachWarningVM = (w: (typeof db.warnings)[number]): WarningVM => {
  const e = db.employees.find((x) => x.id === w.employee_id);
  return {
    ...w,
    employee_name: e?.full_name ?? 'Unknown',
    employee_code: e?.employee_code ?? '—',
    issued_by_name: profileName(w.created_by) ?? 'System',
  };
};

const attachFineVM = (f: (typeof db.fines)[number]): FineVM => {
  const e = db.employees.find((x) => x.id === f.employee_id);
  return {
    ...f,
    employee_name: e?.full_name ?? 'Unknown',
    employee_code: e?.employee_code ?? '—',
    issued_by_name: profileName(f.created_by) ?? 'System',
  };
};

const attachTerminationVM = (t: (typeof db.terminationLetters)[number]): TerminationLetterVM => {
  const e = db.employees.find((x) => x.id === t.employee_id);
  return {
    ...t,
    employee_name: e?.full_name ?? 'Unknown',
    employee_code: e?.employee_code ?? '—',
    created_by_name: profileName(t.created_by) ?? 'System',
  };
};

/** CLEARED = the record was folded into the cut month's Deduction AND that
 *  salary was PAID (mirrors the SQL derived status — can never drift). */
const medicineRecordCleared = (r: (typeof db.medicineRecords)[number]): boolean => {
  if (r.paid || r.cut_year == null || r.cut_month == null || r.applied_amount <= 0) return false;
  const period = db.payrollPeriods.find(
    (p) => p.year === r.cut_year && p.month === r.cut_month);
  if (!period) return false;
  const pe = db.payrollEmployees.find(
    (x) => x.payroll_period_id === period.id && x.employee_id === r.employee_id);
  return pe?.payment_status === 'paid';
};

/** Raw medicine_record row → MedicineRecordVM (employee join + derived status). */
const attachMedicineVM = (r: (typeof db.medicineRecords)[number]): MedicineRecordVM => {
  const e = db.employees.find((x) => x.id === r.employee_id);
  const cleared = medicineRecordCleared(r);
  const period = r.cut_year != null && r.cut_month != null
    ? db.payrollPeriods.find((p) => p.year === r.cut_year && p.month === r.cut_month)
    : undefined;
  const pe = period
    ? db.payrollEmployees.find(
        (x) => x.payroll_period_id === period.id && x.employee_id === r.employee_id)
    : undefined;
  return {
    id: r.id,
    employee_id: r.employee_id,
    employee_name: e?.full_name ?? 'Unknown',
    employee_code: e?.employee_code ?? '—',
    photo: e?.photo ?? null,
    site_name: (e?.current_site_id ? db.sites.find((s) => s.id === e.current_site_id)?.name : null) ?? null,
    dispensed_at: r.dispensed_at,
    items: r.items,
    total_amount: r.total_amount,
    paid: r.paid,
    paid_at: r.paid_at,
    cut_year: r.cut_year,
    cut_month: r.cut_month,
    applied_amount: r.applied_amount,
    cleared,
    cleared_at: cleared ? pe?.paid_at ?? null : null,
    created_by_name: r.created_by ? profileName(r.created_by) : null,
    created_at: r.created_at,
  };
};

/** Raw legal_document row → LegalDocumentRecord (live company name with the
 *  stored sheet snapshot as fallback + author name). */
const attachLegalVM = (r: (typeof db.legalDocuments)[number]): LegalDocumentRecord => ({
  ...r,
  company_name: db.companies.find((c) => c.id === r.company_id)?.name ?? r.company_name,
  created_by_name: r.created_by ? profileName(r.created_by) : null,
});

const nextEmployeeCode = (): string => {
  const year = new Date().getFullYear();
  const prefix = `PUL-${year}-`;
  const max = db.employees.reduce((m, e) => {
    if (e.employee_code.startsWith(prefix)) {
      const n = parseInt(e.employee_code.slice(prefix.length), 10);
      return Number.isNaN(n) ? m : Math.max(m, n);
    }
    return m;
  }, 0);
  return `${prefix}${String(max + 1).padStart(3, '0')}`;
};

// ---------------------------------------------------------------------------
// API implementation
// ---------------------------------------------------------------------------

/** Sites the current profile is allowed to work with (super admins → null =
 *  every site). "Granted access" for a normal admin = the sites of the branches
 *  assigned to them (admin_branch) PLUS any directly assigned site (admin_site). */
const mySiteAllowance = (): Set<string> | null => {
  const me = currentProfile();
  if (!me) return new Set();
  if (me.role === 'super_admin') return null;
  const allowed = new Set(db.siteAssignments.filter((x) => x.profile_id === me.id).map((x) => x.site_id));
  const branchIds = new Set(db.branchAssignments.filter((x) => x.profile_id === me.id).map((x) => x.branch_id));
  if (branchIds.size > 0) {
    db.sites.forEach((s) => {
      if (s.branch_id && branchIds.has(s.branch_id)) allowed.add(s.id);
    });
  }
  return allowed;
};

/** Branches the current profile may access (super admins → null = every
 *  branch; normal admins → only their assigned branches). */
const myBranchAllowance = (): Set<string> | null => {
  const me = currentProfile();
  if (!me) return new Set();
  if (me.role === 'super_admin') return null;
  return new Set(db.branchAssignments.filter((x) => x.profile_id === me.id).map((x) => x.branch_id));
};

/** True when the current profile may manage this trade (rename / rates /
 *  active switch): super admins manage every trade; normal admins only the
 *  trades of their GRANTED branches — the org-wide shared book
 *  (branch_id = null) and other branches' books stay super-admin only. */
const canManageTrade = (trade: { branch_id: string | null }): boolean => {
  const me = currentProfile();
  if (me?.role === 'super_admin') return true;
  if (!me) return false;
  if (trade.branch_id === null) return false;
  return myBranchAllowance()?.has(trade.branch_id) ?? false;
};

/** Branch-owned trade guard: a BRANCH-SPECIFIC trade may only be assigned to
 *  employees working at a site of the SAME branch — the same trade name can
 *  carry different rates in different branches and must never mix. The
 *  org-wide shared book (branch_id = null) fits every employee. */
const assertTradeFitsEmployee = (
  tradeId: string | null, siteId: string | null,
): void => {
  if (!tradeId) return;
  const trade = db.trades.find((t) => t.id === tradeId);
  if (!trade || trade.branch_id === null) return;
  const siteBranch = siteId ? db.sites.find((s) => s.id === siteId)?.branch_id ?? null : null;
  if (siteBranch !== trade.branch_id) {
    const branchName = db.branches.find((b) => b.id === trade.branch_id)?.name ?? 'another branch';
    throw new Error(
      `The selected trade belongs to ${branchName} — pick a trade of this employee's branch (or the shared All-Branches book)`,
    );
  }
};

// ---- uniform registry helpers (module scope — used by the uniform RPC
//      mirrors below) ------------------------------------------------------------

/** configured uniform/material renewal duration (months) — heals to 6 */
const uniformRenewalMonths = (): number => {
  const m = db.siteSettings.uniform_renewal_months;
  return Number.isFinite(m) && m >= 1 && m <= 60 ? m : 6;
};

/** validate issued lines against the stock and return them with their
 *  material rows resolved (nothing is deducted when any line is invalid) */
const validateUniformLines = (lines: UniformLineItem[]): { mat: DemoUniformMaterial; qty: number }[] =>
  lines.map((l) => {
    const mat = db.uniformMaterials.find((m) => m.id === l.material_id);
    if (!mat || !mat.is_active) {
      throw new Error(`Material "${l.material_name || l.material_id}" not found or inactive`);
    }
    const qty = Math.floor(Number(l.qty));
    if (!Number.isFinite(qty) || qty < 1) {
      throw new Error(`Enter how many ${mat.name} are issued`);
    }
    if (qty > mat.quantity_available) {
      throw new Error(`Only ${mat.quantity_available} × ${mat.name} left in stock`);
    }
    return { mat, qty };
  });

/** restore issued lines back to the stock (entry deleted / re-edited) */
const restoreUniformLines = (lines: UniformLineItem[]): void => {
  lines.forEach((l) => {
    const mat = db.uniformMaterials.find((m) => m.id === l.material_id);
    if (mat) {
      mat.quantity_available += Math.max(0, Math.floor(Number(l.qty) || 0));
      mat.updated_at = nowISO();
    }
  });
};

export const demoApi = {
  mode: 'demo' as const,

  // ---- auth ---------------------------------------------------------------
  async hasProfiles(): Promise<boolean> {
    return db.profiles.some((p) => p.role === 'super_admin');
  },

  async signIn(email: string, password: string): Promise<Profile> {
    const p = db.profiles.find((x) => x.email.toLowerCase() === email.toLowerCase());
    if (!p || p.password !== password) throw new Error('Invalid email or password');
    setDemoSessionId(p.id);
    return stripPassword(p);
  },

  async signUpInitial(name: string, email: string, password: string): Promise<Profile> {
    if (db.profiles.some((p) => p.role === 'super_admin')) {
      throw new Error('A super admin account already exists');
    }
    const p = {
      id: uid(), email: email.toLowerCase(), name, password,
      role: 'super_admin' as const, theme: 'dark' as const, accent: 'violet' as const,
      created_at: nowISO(),
    };
    db.profiles.push(p);
    saveAndEmit(['profiles']);
    setDemoSessionId(p.id);
    return stripPassword(p);
  },

  async signOut(): Promise<void> {
    setDemoSessionId(null);
  },

  async getSessionProfile(): Promise<Profile | null> {
    return currentProfile();
  },

  // ---- profiles / admins ------------------------------------------------------
  async listProfiles(): Promise<Profile[]> {
    return db.profiles.map(stripPassword).sort((a, b) =>
      a.role === b.role ? a.name.localeCompare(b.name) : a.role === 'super_admin' ? -1 : 1,
    );
  },

  async createProfile(email: string, name: string, password: string, role: 'admin' | 'super_admin'): Promise<Profile> {
    if (db.profiles.some((p) => p.email.toLowerCase() === email.toLowerCase())) {
      throw new Error('An account with this email already exists');
    }
    const p = {
      id: uid(), email: email.toLowerCase(), name, password, role,
      theme: 'dark' as const, accent: 'violet' as const, created_at: nowISO(),
    };
    db.profiles.push(p);
    saveAndEmit(['profiles']);
    return stripPassword(p);
  },

  async updateProfile(id: string, input: { name?: string; email?: string; password?: string; role?: 'admin' | 'super_admin' }): Promise<Profile> {
    const p = db.profiles.find((x) => x.id === id);
    if (!p) throw new Error('Profile not found');
    if (input.name !== undefined) p.name = input.name;
    if (input.email !== undefined) p.email = input.email.toLowerCase();
    if (input.password) p.password = input.password;
    if (input.role !== undefined) {
      if (p.role === 'super_admin' && input.role !== 'super_admin') {
        const superCount = db.profiles.filter((x) => x.role === 'super_admin').length;
        if (superCount <= 1) throw new Error('Cannot demote the last super admin');
      }
      p.role = input.role;
    }
    saveAndEmit(['profiles']);
    return stripPassword(p);
  },

  async deleteProfile(id: string): Promise<void> {
    const p = db.profiles.find((x) => x.id === id);
    if (!p) return;
    if (p.role === 'super_admin') {
      const superCount = db.profiles.filter((x) => x.role === 'super_admin').length;
      if (superCount <= 1) throw new Error('Cannot delete the last super admin');
    }
    db.profiles = db.profiles.filter((x) => x.id !== id);
    db.menuPermissions = db.menuPermissions.filter((x) => x.profile_id !== id);
    db.branchAssignments = db.branchAssignments.filter((x) => x.profile_id !== id);
    saveAndEmit(['profiles', 'menu_permission', 'admin_branch']);
  },

  async setPreferences(theme: 'dark' | 'light', accent: 'violet' | 'emerald' | 'amber' | 'rose', name?: string): Promise<Profile> {
    const p = currentProfile();
    if (!p) throw new Error('Not signed in');
    const row = db.profiles.find((x) => x.id === p.id)!;
    row.theme = theme;
    row.accent = accent;
    if (name) row.name = name;
    saveAndEmit(['profiles']);
    return stripPassword(row);
  },

  /** Self-service password change (My Settings page). */
  async changeOwnPassword(currentPassword: string, newPassword: string): Promise<void> {
    const p = currentProfile();
    if (!p) throw new Error('Not signed in');
    const row = db.profiles.find((x) => x.id === p.id)!;
    if (row.password !== currentPassword) throw new Error('The current password is incorrect.');
    row.password = newPassword;
    saveAndEmit(['profiles']);
  },

  async getMenuPermissions(profileId: string): Promise<MenuPermissionMap> {
    // config defaults first (lib/menus.ts) — new sidebar menus automatically
    // visible per their defaultOn flag until a super admin toggles them
    const map = defaultPermissionMap();
    const rows = db.menuPermissions.filter((x) => x.profile_id === profileId);
    rows.forEach((x) => { if (x.menu_key in map) map[x.menu_key] = x.allowed; });
    // grandfather pre-split grants (the old single legal_docs menu became
    // the icp_expiry + noc pair) — an explicit row for a new key always wins
    Object.entries(legacyMenuGrants(rows)).forEach(([k, v]) => {
      if (k in map) (map as unknown as Record<string, boolean>)[k] = v;
    });
    return map;
  },

  async setMenuPermission(profileId: string, menuKey: keyof MenuPermissionMap, allowed: boolean): Promise<void> {
    const existing = db.menuPermissions.find((x) => x.profile_id === profileId && x.menu_key === menuKey);
    if (existing) existing.allowed = allowed;
    else db.menuPermissions.push({ profile_id: profileId, menu_key: menuKey, allowed });
    saveAndEmit(['menu_permission']);
  },

  // ---- admin site assignments (attendance scoping) ---------------------------
  async getSiteAssignments(profileId: string): Promise<string[]> {
    return db.siteAssignments.filter((x) => x.profile_id === profileId).map((x) => x.site_id);
  },

  async setSiteAssignment(profileId: string, siteId: string, allowed: boolean): Promise<void> {
    const me = currentProfile();
    if (!me || me.role !== 'super_admin') throw new Error('Only super admins can assign sites');
    const target = db.profiles.find((p) => p.id === profileId);
    if (!target) throw new Error('Profile not found');
    if (target.role === 'super_admin') throw new Error('Super admins can access every site already');
    if (allowed) {
      if (!db.sites.some((s) => s.id === siteId)) throw new Error('Site not found');
      if (!db.siteAssignments.some((x) => x.profile_id === profileId && x.site_id === siteId)) {
        db.siteAssignments.push({ profile_id: profileId, site_id: siteId });
      }
    } else {
      db.siteAssignments = db.siteAssignments.filter(
        (x) => !(x.profile_id === profileId && x.site_id === siteId),
      );
    }
    saveAndEmit(['admin_site']);
  },

  /** All admin→site assignments with the admin's display name — mirrors the
   *  prod API so "View by Supervisors" can group by assigned admin too. */
  async listAdminSiteAssignments(): Promise<AdminSiteAssignment[]> {
    return db.siteAssignments.map((x) => ({
      profileId: x.profile_id,
      profileName: db.profiles.find((p) => p.id === x.profile_id)?.name ?? 'Unknown admin',
      siteId: x.site_id,
    }));
  },

  /** Full admin-access snapshot for the Smart Assistant: role + EFFECTIVE
   *  menu permissions (defaults + explicit toggles) + granted branches +
   *  directly assigned sites. Super admins carry everything. */
  async listAdminAccess(): Promise<AdminAccess[]> {
    const branchName = new Map(db.branches.map((b) => [b.id, b.name]));
    const siteName = new Map(db.sites.map((s) => [s.id, s.name]));
    return db.profiles.map((p): AdminAccess => {
      if (p.role === 'super_admin') {
        return {
          profileId: p.id, name: p.name, email: p.email, role: p.role,
          created: p.created_at.slice(0, 10),
          menus: MENUS.map((m) => m.label),
          branches: db.branches.map((b) => b.name),
          sites: db.sites.map((s) => s.name),
        };
      }
      const map = defaultPermissionMap();
      db.menuPermissions
        .filter((x) => x.profile_id === p.id)
        .forEach((x) => { if (x.menu_key in map) map[x.menu_key as PermissionKey] = x.allowed; });
      return {
        profileId: p.id, name: p.name, email: p.email, role: p.role,
        created: p.created_at.slice(0, 10),
        menus: (Object.keys(map) as PermissionKey[]).filter((k) => map[k]).map(permissionLabel),
        branches: db.branchAssignments
          .filter((x) => x.profile_id === p.id)
          .map((x) => branchName.get(x.branch_id) ?? 'unknown branch'),
        sites: db.siteAssignments
          .filter((x) => x.profile_id === p.id)
          .map((x) => siteName.get(x.site_id) ?? 'unknown site'),
      };
    });
  },

  // ---- branches (regional site groups) ---------------------------------------
  /** Branches the signed-in admin may access, with site + employee counts.
   *  Super admins → every branch; normal admins → only assigned branches. */
  async listBranches(): Promise<BranchWithCount[]> {
    const allowed = myBranchAllowance();
    const branches = allowed === null
      ? db.branches
      : db.branches.filter((b) => allowed.has(b.id));
    return branches
      .map((b) => {
        const siteIds = new Set(db.sites.filter((s) => s.branch_id === b.id).map((s) => s.id));
        return {
          ...b,
          site_count: siteIds.size,
          employee_count: db.employees.filter(
            (e) => isRosterEmployee(e)
              && (e.branch_id === b.id
                || (e.current_site_id != null && siteIds.has(e.current_site_id))),
          ).length,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  },

  async createBranch(name: string, location: string | null, notes: string | null): Promise<Branch> {
    const me = currentProfile();
    if (!me || me.role !== 'super_admin') throw new Error('Only super admins can manage branches');
    if (db.branches.some((b) => b.name.toLowerCase() === name.toLowerCase())) {
      throw new Error('A branch with this name already exists');
    }
    const branch: Branch = {
      id: uid(), name, location: location?.trim() || null, notes: notes?.trim() || null,
      is_active: true, created_at: nowISO(),
    };
    db.branches.push(branch);
    saveAndEmit(['branch']);
    return branch;
  },

  async updateBranch(
    id: string,
    input: { name: string; location: string | null; notes: string | null; is_active: boolean },
  ): Promise<Branch> {
    const me = currentProfile();
    if (!me || me.role !== 'super_admin') throw new Error('Only super admins can manage branches');
    if (db.branches.some((b) => b.name.toLowerCase() === input.name.toLowerCase() && b.id !== id)) {
      throw new Error('A branch with this name already exists');
    }
    const branch = db.branches.find((b) => b.id === id);
    if (!branch) throw new Error('Branch not found');
    Object.assign(branch, {
      name: input.name,
      location: input.location?.trim() || null,
      notes: input.notes?.trim() || null,
      is_active: input.is_active,
    });
    saveAndEmit(['branch']);
    return branch;
  },

  async deleteBranch(id: string): Promise<void> {
    const me = currentProfile();
    if (!me || me.role !== 'super_admin') throw new Error('Only super admins can manage branches');
    // sites fall back to "no branch"; employees are untouched
    db.sites.filter((s) => s.branch_id === id).forEach((s) => { s.branch_id = null; });
    db.branches = db.branches.filter((b) => b.id !== id);
    db.branchAssignments = db.branchAssignments.filter((x) => x.branch_id !== id);
    saveAndEmit(['branch', 'site', 'admin_branch']);
  },

  /** Move a site to another branch (null = unassign). Super admin only. */
  async setSiteBranch(siteId: string, branchId: string | null): Promise<void> {
    const me = currentProfile();
    if (!me || me.role !== 'super_admin') throw new Error('Only super admins can assign sites to branches');
    const site = db.sites.find((s) => s.id === siteId);
    if (!site) throw new Error('Site not found');
    if (branchId && !db.branches.some((b) => b.id === branchId)) throw new Error('Branch not found');
    site.branch_id = branchId;
    saveAndEmit(['site', 'branch']);
  },

  /** Branch ids a normal admin may access (Admin Management dialog). */
  async getBranchAssignments(profileId: string): Promise<string[]> {
    return db.branchAssignments.filter((x) => x.profile_id === profileId).map((x) => x.branch_id);
  },

  async setBranchAssignment(profileId: string, branchId: string, allowed: boolean): Promise<void> {
    const me = currentProfile();
    if (!me || me.role !== 'super_admin') throw new Error('Only super admins can assign branches');
    const target = db.profiles.find((p) => p.id === profileId);
    if (!target) throw new Error('Profile not found');
    if (target.role === 'super_admin') throw new Error('Super admins can access every branch already');
    if (allowed) {
      if (!db.branches.some((b) => b.id === branchId)) throw new Error('Branch not found');
      if (!db.branchAssignments.some((x) => x.profile_id === profileId && x.branch_id === branchId)) {
        db.branchAssignments.push({ profile_id: profileId, branch_id: branchId });
      }
    } else {
      db.branchAssignments = db.branchAssignments.filter(
        (x) => !(x.profile_id === profileId && x.branch_id === branchId),
      );
    }
    saveAndEmit(['admin_branch']);
  },

  // ---- sites -----------------------------------------------------------------
  async listSites(): Promise<SiteWithCount[]> {
    return db.sites.map((s) => ({
      ...s,
      employee_count: db.employees.filter((e) => e.current_site_id === s.id && isRosterEmployee(e)).length,
    }));
  },

  async createSite(
    name: string, clientName: string | null, projectName: string | null, supervisor: string | null,
    branchId: string | null = null,
  ): Promise<Site> {
    if (db.sites.some((s) => s.name.toLowerCase() === name.toLowerCase())) {
      throw new Error('A site with this name already exists');
    }
    if (branchId && !db.branches.some((b) => b.id === branchId)) {
      throw new Error('Branch not found');
    }
    const site: Site = {
      id: uid(), name, client_name: clientName, project_name: projectName,
      supervisor: supervisor?.trim() || null, branch_id: branchId,
      is_active: true, created_at: nowISO(),
    };
    db.sites.push(site);
    saveAndEmit(['site', 'branch']);
    return site;
  },

  async updateSite(id: string, input: { name: string; client_name: string | null; project_name: string | null; supervisor: string | null; is_active: boolean; branch_id?: string | null }): Promise<{ unassignedCount: number }> {
    if (db.sites.some((s) => s.name.toLowerCase() === input.name.toLowerCase() && s.id !== id)) {
      throw new Error('A site with this name already exists');
    }
    const site = db.sites.find((s) => s.id === id);
    if (!site) throw new Error('Site not found');
    const wasActive = site.is_active;
    Object.assign(site, {
      name: input.name, client_name: input.client_name, project_name: input.project_name,
      supervisor: input.supervisor?.trim() || null, is_active: input.is_active,
    });
    if (input.branch_id !== undefined) {
      if (input.branch_id && !db.branches.some((b) => b.id === input.branch_id)) {
        throw new Error('Branch not found');
      }
      site.branch_id = input.branch_id;
    }

    let unassignedCount = 0;
    if (wasActive && !input.is_active) {
      db.employees
        .filter((e) => e.current_site_id === id && e.status !== 'deleted')
        .forEach((e) => { e.current_site_id = null; unassignedCount += 1; });
      db.employees
        .filter((e) => e.team_leader_site_id === id)
        .forEach((e) => { e.is_team_leader = false; e.team_leader_site_id = null; });
      db.employees
        .filter((e) => e.supervisor_site_id === id)
        .forEach((e) => { e.is_site_supervisor = false; e.supervisor_site_id = null; });
    }
    saveAndEmit(['site', 'employee']);
    return { unassignedCount };
  },

  async deleteSite(id: string): Promise<void> {
    db.employees.filter((e) => e.current_site_id === id).forEach((e) => { e.current_site_id = null; });
    db.employees.filter((e) => e.team_leader_site_id === id).forEach((e) => { e.is_team_leader = false; e.team_leader_site_id = null; });
    db.employees.filter((e) => e.supervisor_site_id === id).forEach((e) => { e.is_site_supervisor = false; e.supervisor_site_id = null; });
    db.sites = db.sites.filter((s) => s.id !== id);
    saveAndEmit(['site', 'employee']);
  },

  // ---- camps (accommodation) ------------------------------------------------
  async listCamps(): Promise<CampWithCount[]> {
    return db.camps.map((c) => {
      const residents = db.employees.filter((e) => e.camp_id === c.id && isRosterEmployee(e));
      // distinct non-blank room numbers (same roster filter as employee_count)
      const rooms = new Set(
        residents.map((e) => (e.camp_room ?? '').trim()).filter((r) => r !== ''),
      );
      return { ...c, employee_count: residents.length, room_count: rooms.size };
    });
  },

  async createCamp(
    name: string, location: string | null, capacity: number | null, notes: string | null,
    rentDueDate: string | null = null,
  ): Promise<Camp> {
    if (db.camps.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
      throw new Error('A camp with this name already exists');
    }
    if (capacity !== null && capacity < 0) throw new Error('Capacity cannot be negative');
    const camp: Camp = {
      id: uid(), name, location, capacity, notes,
      rent_due_date: rentDueDate, is_active: true, created_at: nowISO(),
    };
    db.camps.push(camp);
    saveAndEmit(['camp']);
    return camp;
  },

  async updateCamp(id: string, input: {
    name: string; location: string | null; capacity: number | null; notes: string | null;
    is_active: boolean; rent_due_date?: string | null;
  }): Promise<Camp> {
    if (db.camps.some((c) => c.name.toLowerCase() === input.name.toLowerCase() && c.id !== id)) {
      throw new Error('A camp with this name already exists');
    }
    if (input.capacity !== null && input.capacity < 0) throw new Error('Capacity cannot be negative');
    const camp = db.camps.find((c) => c.id === id);
    if (!camp) throw new Error('Camp not found');
    Object.assign(camp, {
      name: input.name, location: input.location, capacity: input.capacity,
      notes: input.notes, is_active: input.is_active,
      ...(input.rent_due_date !== undefined ? { rent_due_date: input.rent_due_date } : {}),
    });
    saveAndEmit(['camp']);
    return camp;
  },

  /** Mark the camp rent PAID — rolls the due date EXACTLY one month after the
   *  PREVIOUS due date (month-end clamped: Jan 31 → Feb 28) or takes the
   *  manually entered `nextDueDate`. The hourly rent popup stops the moment
   *  the new (future) due date leaves the 7-day window. */
  async markCampRentPaid(campId: string, nextDueDate: string | null): Promise<Camp> {
    const camp = db.camps.find((c) => c.id === campId);
    if (!camp) throw new Error('Camp not found');
    if (!camp.rent_due_date) {
      throw new Error('This camp has no rent due date set — add one from Edit camp');
    }
    camp.rent_due_date = nextDueDate ?? addOneMonthYMD(camp.rent_due_date);
    saveAndEmit(['camp']);
    return camp;
  },

  async deleteCamp(id: string): Promise<void> {
    db.employees.filter((e) => e.camp_id === id).forEach((e) => { e.camp_id = null; });
    db.camps = db.camps.filter((c) => c.id !== id);
    saveAndEmit(['camp', 'employee']);
  },

  async assignEmployeeCamp(
    employeeId: string, campId: string | null,
    block?: string | null, room?: string | null,
  ): Promise<EmployeeVM> {
    const e = db.employees.find((x) => x.id === employeeId);
    if (!e) throw new Error('Employee not found');
    if (campId) {
      const camp = db.camps.find((c) => c.id === campId);
      if (!camp || !camp.is_active) throw new Error('The selected camp does not exist or is inactive');
    }
    e.camp_id = campId;
    e.camp_block = campId ? (block ?? '').trim() || null : null;
    e.camp_room = campId ? (room ?? '').trim() || null : null;
    e.updated_at = nowISO();
    saveAndEmit(['employee', 'camp']);
    return attachEmployeeVM(e);
  },

  // ---- employees ---------------------------------------------------------------
  /** The WORKING roster — active + pending-deletion employees. Cancelled
   *  and soft-deleted employees are archived (listCancelledEmployees);
   *  deleted rows are only HIDDEN, never removed, so both stay available
   *  for future reference. */
  async listEmployees(): Promise<EmployeeVM[]> {
    // ON LEAVE is computed, never stored: an active employee inside an
    // approved leave period (start → end date) displays as on_leave — it
    // appears exactly on the leave's first day and reverts automatically
    // the day after the leave ends (lib/leave.ts).
    return db.employees.filter(isRosterEmployee).map((e) => ({
      ...attachEmployeeVM(e),
      status: effectiveEmployeeStatus(e.status, db.leaveRequests, e.id),
    }));
  },

  /** Archived employees — the Employees page "Cancelled / Deleted" status
   *  filter. CANCELLED ones arrive via approved Cancellation Requests;
   *  DELETED ones via the super-admin delete (a SOFT delete — every past
   *  record stays in the store, only hidden). A super admin can restore
   * either kind. */
  async listCancelledEmployees(): Promise<EmployeeVM[]> {
    return db.employees
      .filter((e) => e.status === 'cancelled' || e.status === 'deleted')
      .map(attachEmployeeVM)
      .sort((a, b) => (b.updated_at ?? b.created_at).localeCompare(a.updated_at ?? a.created_at));
  },

  /** Super admin brings an archived employee back to the active roster —
   *  works for CANCELLED and soft-DELETED employees alike. A soft delete
   *  only hid the employee's records, so restoring one unhides every
   *  record again (attendance, warnings, fines, leaves, uniforms…). */
  async restoreEmployee(id: string): Promise<void> {
    const me = currentProfile();
    if (me?.role !== 'super_admin') throw new Error('Only super admins can restore archived employees');
    const e = db.employees.find((x) => x.id === id);
    if (!e) throw new Error('Employee not found');
    if (e.status !== 'cancelled' && e.status !== 'deleted') {
      throw new Error('Only cancelled or deleted employees can be restored');
    }
    if (e.status === 'deleted') {
      // the soft delete only flagged rows hidden — bring every past record back
      db.attendance.filter((a) => a.employee_id === id).forEach((a) => { a.is_hidden = false; });
      db.warnings.filter((w) => w.employee_id === id).forEach((w) => { w.is_hidden = false; });
      db.fines.filter((f) => f.employee_id === id).forEach((f) => { f.is_hidden = false; });
      db.leaveRequests.filter((r) => r.employee_id === id).forEach((r) => { r.is_hidden = false; });
      db.cancellationRequests.filter((r) => r.employee_id === id).forEach((r) => { r.is_hidden = false; });
      db.uniforms.filter((u) => u.employee_id === id).forEach((u) => { u.is_deleted = false; u.is_hidden = false; });
    }
    e.status = 'active';
    e.updated_at = nowISO();
    saveAndEmit(['employee', 'attendance', 'warning', 'fine', 'leave_request', 'cancellation_request', 'uniform_registry']);
  },

  async listSiteTransfers(): Promise<SiteTransfer[]> {
    return [...db.siteTransfers];
  },

  /** Lifetime working-hours report — mirrors the get_employee_working_hours
   *  Postgres RPC: opening balance + Σ visible attendance hours, grouped by
   *  month and site. Every record's site is resolved through the SAME shared
   *  site-timeline engine (getEmployeeSiteForDate) the marking sheet uses, so
   *  mid-month transfers and the "marked before the move" rule attribute
   *  hours exactly like production. */
  async getEmployeeWorkingHours(employeeId: string): Promise<EmployeeWorkingHoursReport> {
    const e = db.employees.find((x) => x.id === employeeId && x.status !== 'deleted');
    if (!e) throw new Error('Employee not found');

    const opening = Math.round((e.opening_hours ?? 0) * 100) / 100;
    // ALL records (hidden included) drive the pre-marked-day transfer rule —
    // emp_site_on_date() in SQL looks at them the same way
    const records = indexRecords(db.attendance);
    const recs = db.attendance.filter(
      (a) => a.employee_id === employeeId && !a.is_hidden && a.hours != null && a.hours > 0,
    );

    // month key → { sites: siteKey → {siteId, siteName, hours, days} }
    const months = new Map<string, {
      year: number; month: number;
      sites: Map<string, { siteId: string | null; siteName: string; hours: number; days: number }>;
    }>();
    for (const a of recs) {
      const [y, m] = a.date.split('-').map(Number);
      const key = `${y}-${String(m).padStart(2, '0')}`;
      let month = months.get(key);
      if (!month) {
        month = { year: y, month: m, sites: new Map() };
        months.set(key, month);
      }
      const siteId = getEmployeeSiteForDate(employeeId, a.date, {
        transfers: db.siteTransfers,
        records,
        currentSiteId: e.current_site_id ?? null,
      });
      const siteKey = siteId ?? '__none__';
      let site = month.sites.get(siteKey);
      if (!site) {
        site = {
          siteId,
          siteName: siteId ? db.sites.find((s) => s.id === siteId)?.name ?? 'No site' : 'No site',
          hours: 0,
          days: 0,
        };
        month.sites.set(siteKey, site);
      }
      site.hours += a.hours as number;
      site.days += 1;
    }

    const round2 = (n: number): number => Math.round(n * 100) / 100;
    const monthly: WorkingHoursMonth[] = [...months.values()]
      .sort((a, b) => (a.year !== b.year ? b.year - a.year : b.month - a.month))
      .map((month) => ({
        year: month.year,
        month: month.month,
        totalHours: round2([...month.sites.values()].reduce((n, s) => n + s.hours, 0)),
        attendanceDays: [...month.sites.values()].reduce((n, s) => n + s.days, 0),
        sites: [...month.sites.values()]
          .sort((a, b) => b.hours - a.hours)
          .map((s) => ({ siteId: s.siteId, siteName: s.siteName, totalHours: round2(s.hours) })),
      }));
    const tracked = round2(monthly.reduce((n, m) => n + m.totalHours, 0));

    return {
      employeeId: e.id,
      fullName: e.full_name,
      employeeCode: e.employee_code,
      position: e.position,
      siteId: e.current_site_id ?? null,
      siteName: e.current_site_id ? db.sites.find((s) => s.id === e.current_site_id)?.name ?? null : null,
      joinDate: e.join_date,
      status: e.status,
      photo: e.photo,
      openingHours: opening,
      trackedHours: tracked,
      lifetimeHours: round2(opening + tracked),
      monthlyBreakdown: monthly,
    };
  },

  async createEmployee(input: EmployeeInput): Promise<EmployeeVM> {
    if (input.current_site_id) {
      const site = db.sites.find((s) => s.id === input.current_site_id);
      if (!site || !site.is_active) throw new Error('The selected site does not exist or is inactive');
    }
    if (input.camp_id) {
      const camp = db.camps.find((c) => c.id === input.camp_id);
      if (!camp || !camp.is_active) throw new Error('The selected camp does not exist or is inactive');
    }
    // MULTIPLE team leaders / supervisors per site are allowed (20270102c) —
    // no conflict check by design.
    // manual employee ID: use it as-is; blank → auto-generate. IDs are unique.
    const manualCode = (input.employee_code ?? '').trim();
    if (manualCode) {
      const dup = db.employees.find((e) => e.employee_code.toLowerCase() === manualCode.toLowerCase());
      if (dup) throw new Error(`Employee ID "${manualCode}" is already taken by ${dup.full_name} — use another ID or leave it blank to auto-generate.`);
    }
    // historical opening balance (blank → 0, negative rejected — mirrors the RPC)
    if (input.opening_hours != null && (!Number.isFinite(input.opening_hours) || input.opening_hours < 0)) {
      throw new Error('Previous working hours cannot be negative');
    }
    const opening = Math.round((input.opening_hours ?? 0) * 100) / 100;
    const e: Employee = {
      id: uid(),
      full_name: input.full_name,
      employee_code: manualCode || nextEmployeeCode(),
      nationality: input.nationality || null,
      date_of_birth: input.date_of_birth || null,
      phone: input.phone || null,
      email: input.email || null,
      address: input.address || null,
      emergency_contact: input.emergency_contact || null,
      position: input.position || null,
      join_date: input.join_date || null,
      company_name: input.company_name || null,
      passport_number: input.passport_number || null,
      passport_status: input.passport_status,
      id_number: input.id_number || null,
      id_status: input.id_status,
      current_site_id: input.current_site_id || null,
      branch_id: input.branch_id || null,
      camp_id: input.camp_id || null,
      camp_block: input.camp_id ? (input.camp_block ?? '').trim() || null : null,
      camp_room: input.camp_id ? (input.camp_room ?? '').trim() || null : null,
      rating: 5,
      status: 'active',
      photo: input.photo || null,
      is_team_leader: input.is_team_leader,
      team_leader_site_id: input.is_team_leader ? input.team_leader_site_id || null : null,
      is_site_supervisor: !!input.is_site_supervisor,
      supervisor_site_id: input.is_site_supervisor ? input.supervisor_site_id || null : null,
      opening_hours: opening,
      trade_id: input.trade_id || null,
      salary_role: input.salary_role ?? 'standard',
      // payment method is set later from the Employee Details page
      payment_type: null,
      card_type_id: null,
      created_at: nowISO(),
      updated_at: nowISO(),
    };
    if (e.trade_id && !db.trades.some((t) => t.id === e.trade_id && t.is_active)) {
      throw new Error('The selected trade does not exist or is inactive');
    }
    // branch-owned trades: a branch-specific trade may only sit on an
    // employee working in THAT branch (rates must never mix across branches)
    assertTradeFitsEmployee(e.trade_id, e.current_site_id);
    db.employees.push(e);
    // first salary assignment runs from the join date (mirrors create_employee RPC)
    if (e.trade_id) {
      db.salaryAssignments.push({
        id: uid(),
        employee_id: e.id,
        trade_id: e.trade_id,
        salary_role: e.salary_role,
        effective_from: e.join_date ?? toYMD(new Date()),
        effective_to: null,
        created_by: currentProfile()?.id ?? null,
        created_at: nowISO(),
      });
    }
    saveAndEmit(['employee', 'employee_salary_assignment']);
    return attachEmployeeVM(e);
  },

  async updateEmployee(id: string, input: EmployeeInput): Promise<EmployeeVM> {
    const e = db.employees.find((x) => x.id === id);
    if (!e) throw new Error('Employee not found');
    if (input.current_site_id) {
      const site = db.sites.find((s) => s.id === input.current_site_id);
      if (!site || !site.is_active) throw new Error('The selected site does not exist or is inactive');
    }
    if (input.camp_id) {
      const camp = db.camps.find((c) => c.id === input.camp_id);
      if (!camp || !camp.is_active) throw new Error('The selected camp does not exist or is inactive');
    }
    // MULTIPLE team leaders / supervisors per site are allowed (20270102c) —
    // no conflict check by design.
    // remember the previous site — a change is logged as a site transfer so the
    // attendance sheet can show the move (bottom of the old crew, faded, new
    // site across the merged moved-days cells)
    const prevSiteId = e.current_site_id ?? null;
    const nextSiteId = input.current_site_id || null;
    const prevTradeId = e.trade_id ?? null;
    const prevRole = e.salary_role ?? 'standard';
    // historical opening balance: blank → keep the stored value; an actual
    // CHANGE is a super-admin-only adjustment (mirrors update_employee RPC)
    if (input.opening_hours != null && (!Number.isFinite(input.opening_hours) || input.opening_hours < 0)) {
      throw new Error('Previous working hours cannot be negative');
    }
    const openingNext = typeof input.opening_hours === 'number'
      ? Math.round(input.opening_hours * 100) / 100
      : e.opening_hours;
    if (openingNext !== (e.opening_hours ?? 0)) {
      const me = currentProfile();
      if (me?.role !== 'super_admin') {
        throw new Error('Only super admins can adjust the historical opening balance');
      }
    }
    Object.assign(e, {
      full_name: input.full_name,
      nationality: input.nationality || null,
      date_of_birth: input.date_of_birth || null,
      phone: input.phone || null,
      email: input.email || null,
      address: input.address || null,
      emergency_contact: input.emergency_contact || null,
      position: input.position || null,
      join_date: input.join_date || null,
      company_name: input.company_name || null,
      passport_number: input.passport_number || null,
      passport_status: input.passport_status,
      id_number: input.id_number || null,
      id_status: input.id_status,
      current_site_id: input.current_site_id || null,
      // explicit branch: undefined keeps the stored pick (the site-move
      // helpers omit it), null clears it back to the site's branch
      branch_id: input.branch_id === undefined ? e.branch_id ?? null : input.branch_id || null,
      camp_id: input.camp_id || null,
      camp_block: input.camp_id ? (input.camp_block ?? '').trim() || null : null,
      camp_room: input.camp_id ? (input.camp_room ?? '').trim() || null : null,
      photo: input.photo || null,
      is_team_leader: input.is_team_leader,
      team_leader_site_id: input.is_team_leader ? input.team_leader_site_id || null : null,
      // site SUPERVISOR designation — undefined keeps the stored value (the
      // employee form / site-move helpers omit it); false clears it
      ...(input.is_site_supervisor === undefined
        ? {}
        : {
          is_site_supervisor: input.is_site_supervisor,
          supervisor_site_id: input.is_site_supervisor ? input.supervisor_site_id || null : null,
        }),
      opening_hours: openingNext,
      updated_at: nowISO(),
    });
    // trade / salary-role change → replace the assignment from today (old work
    // keeps the old classification — mirrors update_employee RPC)
    const nextTradeId = input.trade_id || null;
    const nextRole = input.salary_role ?? 'standard';
    if (prevTradeId !== nextTradeId || prevRole !== nextRole) {
      if (nextTradeId && !db.trades.some((t) => t.id === nextTradeId)) {
        throw new Error('The selected trade does not exist');
      }
      // branch-owned trades: a branch-specific trade may only sit on an
      // employee working in THAT branch (checked when the trade CHANGES —
      // a stored trade is never silently invalidated by a site move)
      if (prevTradeId !== nextTradeId) {
        assertTradeFitsEmployee(nextTradeId, nextSiteId);
      }
      applyAssignment(db, id, nextTradeId, nextRole, toYMD(new Date()), currentProfile()?.id ?? null);
      e.trade_id = nextTradeId;
      e.salary_role = nextRole;
    }
    if (prevSiteId !== nextSiteId) {
      db.siteTransfers.push({
        id: uid(),
        employee_id: id,
        from_site_id: prevSiteId,
        to_site_id: nextSiteId,
        effective_date: toYMD(new Date()),
        created_at: nowISO(),
      });
    }
    saveAndEmit(['employee', 'site_transfer', 'employee_salary_assignment']);
    return attachEmployeeVM(e);
  },

  async deleteEmployeeCascade(id: string): Promise<void> {
    // SOFT DELETE ONLY — no row is ever removed from the store: the employee
    // leaves the working roster (status 'deleted') and their related records
    // are merely HIDDEN. listCancelledEmployees surfaces them under the
    // "Cancelled / Deleted" filter and restoreEmployee brings everything
    // back (records included).
    const e = db.employees.find((x) => x.id === id);
    if (!e) throw new Error('Employee not found');
    if (e.status === 'pending_deletion') throw new Error('This employee already has a pending deletion request');

    db.attendance.filter((a) => a.employee_id === id).forEach((a) => { a.is_hidden = true; });
    db.warnings.filter((w) => w.employee_id === id).forEach((w) => { w.is_hidden = true; });
    db.fines.filter((f) => f.employee_id === id).forEach((f) => { f.is_hidden = true; });
    db.leaveRequests.filter((r) => r.employee_id === id).forEach((r) => { r.is_hidden = true; });
    db.cancellationRequests.filter((r) => r.employee_id === id).forEach((r) => { r.is_hidden = true; });
    db.uniforms.filter((u) => u.employee_id === id).forEach((u) => { u.is_deleted = true; u.is_hidden = true; });
    const nameLc = e.full_name.toLowerCase();
    const codeLc = e.employee_code.toLowerCase();
    db.notifications.filter((n) =>
      n.title.toLowerCase().includes(nameLc)
      || n.message.toLowerCase().includes(nameLc)
      || n.message.toLowerCase().includes(codeLc),
    ).forEach((n) => { n.is_hidden = true; });

    e.status = 'deleted';
    e.current_site_id = null;
    e.is_team_leader = false;
    e.team_leader_site_id = null;
    e.is_site_supervisor = false;
    e.supervisor_site_id = null;
    saveAndEmit(['employee', 'attendance', 'warning', 'fine', 'leave_request', 'cancellation_request', 'uniform_registry', 'notification']);
  },

  async requestEmployeeDeletion(id: string, reason: string | null): Promise<void> {
    const e = db.employees.find((x) => x.id === id);
    if (!e) throw new Error('Employee not found');
    if (e.status === 'deleted') throw new Error('This employee is already deleted');
    if (e.status === 'cancelled') throw new Error('This employee is already cancelled');
    if (e.status === 'pending_deletion') throw new Error('This employee already has a pending deletion request');

    db.cancellationRequests.push({
      id: uid(), employee_id: id, reason, status: 'pending',
      requested_by: currentProfile()?.id ?? null, reviewed_by: null, reviewed_at: null,
      is_hidden: false, created_at: nowISO(),
    });
    e.status = 'pending_deletion';
    notifySuperAdmins(
      'New Cancellation Request',
      `${e.full_name} (${e.employee_code}) is pending deletion approval${reason ? ' — ' + reason : ''}`,
      'request',
    );
    saveAndEmit(['cancellation_request', 'employee', 'notification']);
  },

  // ---- attendance --------------------------------------------------------------
  async getMonthAttendance(month: string): Promise<Attendance[]> {
    // Only REAL records are returned — days with no record simply stay blank
    // in the marking sheet (no more auto-created 8h defaults).

    // Normal admins only see a record when the employee belonged to one of
    // their GRANTED sites (branch sites + direct assignments) on that
    // record's date (date-effective — mirrors the get_month_attendance RPC;
    // moved employees keep old-site history).
    const allowedSites = mySiteAllowance();
    return db.attendance.filter((a) => {
      if (!a.date.startsWith(month) || a.is_hidden) return false;
      const e = db.employees.find((x) => x.id === a.employee_id);
      if (!e || e.status === 'deleted') return false;
      if (allowedSites === null) return true;
      const siteOnDate = getEmployeeSiteForDate(a.employee_id, a.date, {
        transfers: db.siteTransfers,
        records: db.attendance,
        currentSiteId: e.current_site_id,
      });
      return siteOnDate !== null && allowedSites.has(siteOnDate);
    });
  },

  /** Excel-style marking: value is 'A' (absent — the ONLY text that counts
   *  as absent), a numeric hours string ('8', '10.5'), ANY OTHER FREE TEXT
   *  (stored as a marker, shown in the cell, never absent — present day with
   *  no tracked hours) or '' / null to clear the cell. Mirrors the Postgres
   *  RPC exactly (permission checks here, shared engine in markCore). */
  async markAttendance(employeeId: string, date: string, value: string | null): Promise<void> {
    const e = db.employees.find((x) => x.id === employeeId);
    if (!e) throw new Error('Employee not found');
    if (e.status === 'cancelled') {
      throw new Error('This employee is cancelled — restore them before marking attendance');
    }

    // site-scoped marking is DATE-EFFECTIVE (mirrors the mark_attendance RPC):
    // normal admins only mark days the employee belonged to one of their
    // GRANTED sites (branch sites + direct assignments) on — an employee moved
    // mid-month stays markable at the old site for the days before the move
    // and at the new site afterwards.
    const me = currentProfile();
    if (me && me.role !== 'super_admin') {
      const siteOnDate = getEmployeeSiteForDate(employeeId, date, {
        transfers: db.siteTransfers,
        records: db.attendance,
        currentSiteId: e.current_site_id,
      });
      if (!siteOnDate) {
        throw new Error('This employee has no site on this date — only super admins can mark idle employees');
      }
      const allowedSites = mySiteAllowance();
      if (!allowedSites || !allowedSites.has(siteOnDate)) {
        throw new Error('Access denied — you can only mark attendance for your granted branches and assigned sites');
      }
    }

    markCore(employeeId, date, value, me?.id ?? null);
    saveAndEmit(['attendance', 'employee', 'warning', 'notification']);
  },

  /** Bulk day entry — reuses the single-cell engine (date-effective site
   *  permissions, rating, auto-warnings) so behaviour is identical to marking
   *  cells one by one. */
  async bulkMarkAttendance(entries: BulkAttendanceEntry[]): Promise<void> {
    for (const entry of entries) {
      // approved-leave days are never markable (merged ON LEAVE cell in the
      // sheet) — the bulk batch skips them instead of failing
      if (isOnApprovedLeave(db.leaveRequests, entry.employee_id, entry.date)) continue;
      await this.markAttendance(entry.employee_id, entry.date, entry.value);
    }
  },

  // ---- shareable digital attendance sheets (per-site WhatsApp links) ------
  // Mirrors the 20261108 RPCs: admins generate one-time links for their
  // sites, the site supervisor opens the digital sheet without a login,
  // submits it once, and any responsible admin can re-grant edit access.
  async listAttendanceShareLinks(): Promise<AttendanceShareLink[]> {
    const me = currentProfile();
    if (!me) throw new Error('Not signed in');
    if (me.role !== 'super_admin') {
      // branch sites + direct assignments — the same grant set as marking
      const mine = mySiteAllowance() ?? new Set<string>();
      return db.shareLinks
        .filter((l) => l.site_id !== null && mine.has(l.site_id))
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .map(toShareLinkVM);
    }
    return [...db.shareLinks]
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map(toShareLinkVM);
  },

  async createAttendanceShareLink(siteId: string, monthKey: string): Promise<AttendanceShareLink> {
    const me = currentProfile();
    if (!me) throw new Error('Not signed in');
    const site = db.sites.find((s) => s.id === siteId);
    if (!site || !site.is_active) throw new Error('Site not found');
    if (me.role !== 'super_admin') {
      const allowed = mySiteAllowance();
      if (!allowed || !allowed.has(siteId)) {
        throw new Error('Access denied — you can only share links for your granted branches and assigned sites');
      }
    }
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(monthKey)) {
      throw new Error('Invalid month — expected YYYY-MM');
    }
    // ONE LINK PER SITE + DAY: if a link for this site + month was already
    // generated TODAY, hand it back (reused) instead of creating another —
    // clicking Send Link again just opens the sidebar with today's link.
    // (Same calendar-day key the sidebar groups by: created_at's date part.)
    const todayPrefix = nowISO().slice(0, 10);
    const existing = [...db.shareLinks]
      .filter((l) => l.site_id === site.id && l.month_key === monthKey)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .find((l) => l.created_at.slice(0, 10) === todayPrefix);
    if (existing) {
      return { ...toShareLinkVM(existing), reused: true };
    }
    const link: DemoAttendanceShareLink = {
      id: uid(),
      token: (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`)
        .replace(/-/g, '').slice(0, 20),
      site_id: site.id,
      site_name: site.name,
      month_key: monthKey,
      created_by: me.id,
      created_at: nowISO(),
      status: 'active',
      submitted_at: null,
      submitted_by: null,
      submit_count: 0,
      edit_granted_at: null,
      edit_granted_by: null,
      sheet_data: null,
    };
    db.shareLinks.push(link);
    saveAndEmit(['attendance_share_link']);
    return { ...toShareLinkVM(link), reused: false };
  },

  async grantAttendanceShareEdit(token: string): Promise<void> {
    const me = currentProfile();
    if (!me) throw new Error('Not signed in');
    const link = db.shareLinks.find((l) => l.token === token);
    if (!link) throw new Error('Link not found');
    if (me.role !== 'super_admin') {
      const allowed = mySiteAllowance();
      if (!link.site_id || !allowed || !allowed.has(link.site_id)) {
        throw new Error('Access denied — you can only manage links for your granted branches and assigned sites');
      }
    }
    link.status = 'active';
    link.edit_granted_at = nowISO();
    link.edit_granted_by = me.id;
    saveAndEmit(['attendance_share_link']);
  },

  /** PUBLIC — the digital paper behind a link (no login: the token is the
   *  capability). Active link → live crew + current marks; submitted → the
   *  frozen snapshot with its save date/time (legacy snapshots get their
   *  paper_date back-filled with the save date). */
  async getSharedAttendanceSheet(token: string): Promise<SharedSheetPayload> {
    const link = db.shareLinks.find((l) => l.token === token);
    if (!link) return { exists: false, token, site_name: '', month_key: '', status: 'active', submitted_at: null, submitted_by: null, edit_granted_at: null, created_at: '', today: toYMD(new Date()), employees: [], snapshot: null };

    if (link.status === 'submitted' && link.sheet_data) {
      const snap: SharedSheetSnapshot = link.sheet_data.paper_date
        ? link.sheet_data
        : {
            ...link.sheet_data,
            // legacy month-grid snapshot → render the paper for the save date
            paper_date: (link.submitted_at ?? link.created_at).slice(0, 10),
          };
      return {
        exists: true,
        token: link.token,
        site_id: link.site_id,
        site_name: link.site_name,
        month_key: link.month_key,
        status: link.status,
        submitted_at: link.submitted_at,
        submitted_by: link.submitted_by,
        submit_count: link.submit_count,
        edit_granted_at: link.edit_granted_at,
        created_at: link.created_at,
        today: toYMD(new Date()),
        employees: [],
        snapshot: snap,
      };
    }

    const snap = buildSharedSnapshot(link);
    return {
      exists: true,
      token: link.token,
      site_id: link.site_id,
      site_name: link.site_name,
      month_key: link.month_key,
      year: snap.year,
      month: snap.month,
      days: snap.days,
      client_name: snap.client_name,
      project_name: snap.project_name,
      status: link.status,
      submitted_at: link.submitted_at,
      submitted_by: link.submitted_by,
      submit_count: link.submit_count,
      edit_granted_at: link.edit_granted_at,
      created_at: link.created_at,
      today: toYMD(new Date()),
      employees: snap.employees,
      snapshot: null,
    };
  },

  /** PUBLIC — one-time submit: applies every changed signature mark through
   *  the shared marking engine into the SAME attendance table the in-app Excel
   *  reads, then freezes the paper (date shown, extra rows, totals) + save
   *  timestamp and locks the link. */
  async submitSharedAttendanceSheet(
    token: string,
    entries: SharedSheetSubmitEntry[],
    submittedBy?: string | null,
    meta?: SharedSheetSubmitMeta,
  ): Promise<SharedSheetSubmitResult> {
    const link = db.shareLinks.find((l) => l.token === token);
    if (!link) throw new Error('Link not found');
    if (link.status !== 'active') {
      throw new Error('This sheet was already submitted and is locked — ask an admin to grant edit access to the link');
    }

    const [y, m] = link.month_key.split('-').map(Number);
    const first = `${link.month_key}-01`;
    const last = `${link.month_key}-${String(daysInMonth(y, m)).padStart(2, '0')}`;
    const today = toYMD(new Date());

    let applied = 0;
    let skipped = 0;
    for (const entry of entries) {
      const emp = db.employees.find((x) => x.id === entry.employee_id);
      if (!emp || emp.status === 'deleted') { skipped += 1; continue; }
      const date = entry.date;
      if (date < first || date > last || date > today) { skipped += 1; continue; }
      // date-effective: only days this employee belonged to the link's site
      const siteOnDate = getEmployeeSiteForDate(emp.id, date, {
        transfers: db.siteTransfers,
        records: db.attendance,
        currentSiteId: emp.current_site_id,
      });
      if ((siteOnDate ?? null) !== (link.site_id ?? null)) { skipped += 1; continue; }
      // approved-leave days are never markable — the sheet shows them as the
      // merged ON LEAVE cell, so the paper submit just skips them
      if (isOnApprovedLeave(db.leaveRequests, emp.id, date)) { skipped += 1; continue; }
      try {
        markCore(emp.id, date, entry.value ?? '', link.created_by);
        applied += 1;
      } catch (err) {
        throw new Error(`${emp.full_name} — ${err instanceof Error ? err.message : 'Invalid value'}`);
      }
    }

    // the date the paper was showing — clamped into the month, never future
    const paperDate = (() => {
      const d = meta?.paper_date ?? today;
      if (d < first) return first;
      if (d > last || d > today) return last < today ? last : today;
      return d;
    })();

    // sanitised EXTRA EMPLOYEES rows (max 10, trimmed, capped like the RPC)
    const extras: SharedSheetExtra[] = (meta?.extras ?? [])
      .slice(0, 10)
      .map((x) => ({
        name: (x.name ?? '').trim().slice(0, 80),
        code: (x.code ?? '').trim().slice(0, 40),
        trade: (x.trade ?? '').trim().slice(0, 60),
        mark: (x.mark ?? '').trim().slice(0, 40),
      }));

    // TOTAL PRESENT / TOTAL ABSENT — computed from the FINAL marks of the
    // paper's date (crew records + extra rows), exactly like the RPC
    const crewOnPaper = db.employees.filter((e) => {
      if (e.status === 'deleted') return false;
      const siteOnDate = getEmployeeSiteForDate(e.id, paperDate, {
        transfers: db.siteTransfers,
        records: db.attendance,
        currentSiteId: e.current_site_id,
      });
      return (siteOnDate ?? null) === (link.site_id ?? null);
    });
    let totalPresent = crewOnPaper.filter((e) => {
      const rec = db.attendance.find((a) => a.employee_id === e.id && a.date === paperDate && !a.is_hidden);
      return rec?.status === 'present';
    }).length;
    let totalAbsent = crewOnPaper.filter((e) => {
      const rec = db.attendance.find((a) => a.employee_id === e.id && a.date === paperDate && !a.is_hidden);
      return rec?.status === 'absent';
    }).length;
    for (const x of extras) {
      if (x.mark === '') continue;
      if (x.mark.toUpperCase() === 'A') totalAbsent += 1;
      else totalPresent += 1;
    }

    const snap = buildSharedSnapshot(link);
    const sheetData: SharedSheetSnapshot = {
      ...snap,
      paper_date: paperDate,
      extras,
      total_present: totalPresent,
      total_absent: totalAbsent,
    };
    link.status = 'submitted';
    link.submitted_at = nowISO();
    link.submitted_by = submittedBy?.trim() || null;
    link.submit_count += 1;
    link.sheet_data = sheetData;
    saveAndEmit(['attendance', 'attendance_share_link', 'employee', 'warning', 'notification']);

    return {
      ok: true, applied, skipped, saved_at: link.submitted_at,
      paper_date: paperDate, total_present: totalPresent, total_absent: totalAbsent,
    };
  },

  async getMonthlyAttendanceSummary(months = 6): Promise<MonthlySummaryRow[]> {
    const rows: MonthlySummaryRow[] = [];
    const now = new Date();
    for (let back = months - 1; back >= 0; back--) {
      const d = new Date(now.getFullYear(), now.getMonth() - back, 1);
      const m = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const counts: Record<string, number> = {};
      for (const a of db.attendance) {
        if (!a.date.startsWith(m) || a.is_hidden || a.status === 'not_marked') continue;
        const e = db.employees.find((x) => x.id === a.employee_id);
        if (!e || e.status === 'deleted') continue;
        counts[a.status] = (counts[a.status] ?? 0) + 1;
      }
      for (const [status, count] of Object.entries(counts)) {
        rows.push({ month: m, status: status as Attendance['status'], count });
      }
    }
    return rows;
  },

  // ---- leave requests --------------------------------------------------------------
  async listLeaveRequests(): Promise<LeaveRequestVM[]> {
    return db.leaveRequests
      .filter((r) => !r.is_hidden)
      .filter((r) => { const e = db.employees.find((x) => x.id === r.employee_id); return e ? e.status !== 'deleted' : false; })
      .map(attachLeaveVM)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  },

  async createLeaveRequest(input: LeaveRequestInput): Promise<void> {
    const e = db.employees.find((x) => x.id === input.employee_id);
    if (!e) throw new Error('Employee not found');
    db.leaveRequests.push({
      id: uid(), ...input, status: 'pending',
      created_by: currentProfile()?.id ?? null, reviewed_by: null, reviewed_at: null,
      is_hidden: false, created_at: nowISO(),
    });
    notifySuperAdmins(
      'New Leave Request',
      `${e.full_name} (${e.employee_code}) requested ${input.other_type_text || input.leave_type} leave for ${input.total_days} day(s)`,
      'request',
    );
    saveAndEmit(['leave_request', 'notification']);
  },

  async reviewLeaveRequest(id: string, approve: boolean): Promise<void> {
    const r = db.leaveRequests.find((x) => x.id === id);
    if (!r) throw new Error('Request not found');
    if (r.status !== 'pending') throw new Error('Only pending requests can be reviewed');
    r.status = approve ? 'approved' : 'rejected';
    r.reviewed_by = currentProfile()?.id ?? null;
    r.reviewed_at = nowISO();
    if (r.created_by) {
      const label = r.other_type_text || r.leave_type;
      db.notifications.push({
        id: uid(), profile_id: r.created_by,
        title: `Leave Request ${approve ? 'Approved' : 'Rejected'}`,
        message: approve
          ? `The leave request (${label}, ${r.total_days} day(s)) has been approved. The employee shows as ON LEAVE from ${r.start_date} and their attendance during the leave is marked automatically (${leaveRef(r.id)}).`
          : `The leave request (${label}, ${r.total_days} day(s)) has been rejected.`,
        type: 'request', read: false, is_hidden: false, created_at: nowISO(),
      });
    }
    // 'employee' is bumped too — the approval changes the employee's DISPLAYED
    // status (on leave, computed from approved leaves) and the attendance
    // sheet, so every page listing employees refetches
    saveAndEmit(['leave_request', 'notification', 'employee', 'attendance']);
  },

  // ---- cancellation requests ------------------------------------------------------------
  async listCancellationRequests(): Promise<CancellationRequestVM[]> {
    return db.cancellationRequests
      .filter((r) => !r.is_hidden)
      .filter((r) => { const e = db.employees.find((x) => x.id === r.employee_id); return e ? e.status !== 'deleted' : false; })
      .map(attachCancelVM)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  },

  async createCancellationRequest(employeeId: string, reason: string | null): Promise<void> {
    await demoApi.requestEmployeeDeletion(employeeId, reason);
  },

  async reviewCancellationRequest(id: string, approve: boolean): Promise<void> {
    const r = db.cancellationRequests.find((x) => x.id === id);
    if (!r) throw new Error('Request not found');
    if (r.status !== 'pending') throw new Error('Only pending requests can be reviewed');
    r.status = approve ? 'approved' : 'rejected';
    r.reviewed_by = currentProfile()?.id ?? null;
    r.reviewed_at = nowISO();

    const e = db.employees.find((x) => x.id === r.employee_id);
    if (approve && e) {
      // CANCEL, never delete — the employee leaves the working roster but
      // every past record (attendance, salary sheet, advances, uniforms,
      // warnings, fines, leaves) stays available for future reference.
      e.status = 'cancelled';
      e.current_site_id = null;
      e.is_team_leader = false;
      e.team_leader_site_id = null;
      e.is_site_supervisor = false;
      e.supervisor_site_id = null;
      e.updated_at = nowISO();
    } else if (!approve && e && e.status === 'pending_deletion') {
      e.status = 'active';
    }

    if (r.requested_by && e) {
      db.notifications.push({
        id: uid(), profile_id: r.requested_by,
        title: `Cancellation Request ${approve ? 'Approved' : 'Rejected'}`,
        message: `The cancellation request for ${e.full_name} has been ${
          approve
            ? 'approved — the employee was moved to the cancelled list (all past records kept).'
            : 'rejected and the employee was restored.'}`,
        type: 'request', read: false, is_hidden: false, created_at: nowISO(),
      });
    }
    saveAndEmit(['cancellation_request', 'employee', 'notification']);
  },

  // ---- companies (manpower companies — own table) ------------------------------
  async listCompanies(): Promise<Company[]> {
    return [...db.companies].sort((a, b) => a.name.localeCompare(b.name));
  },

  async createCompany(name: string): Promise<Company> {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('Company name is required');
    if (db.companies.some((c) => c.name.toLowerCase() === trimmed.toLowerCase())) {
      throw new Error('A company with this name already exists');
    }
    const company: Company = { id: uid(), name: trimmed, created_at: nowISO() };
    db.companies.push(company);
    saveAndEmit(['company']);
    return company;
  },

  // ---- payroll card types (Lulu Card, C3 Card, … — own table) ---------------
  async listCardTypes(): Promise<CardType[]> {
    return [...db.cardTypes].sort((a, b) => a.name.localeCompare(b.name));
  },

  async createCardType(name: string): Promise<CardType> {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('Card type name is required');
    if (db.cardTypes.some((c) => c.name.toLowerCase() === trimmed.toLowerCase())) {
      throw new Error('A card type with this name already exists');
    }
    const cardType: CardType = { id: uid(), name: trimmed, created_at: nowISO() };
    db.cardTypes.push(cardType);
    saveAndEmit(['card_type']);
    return cardType;
  },

  /** Set / clear how an employee is paid (Employee Details → Document
   *  Details). 'card' requires an existing card type; 'cash'/null clears it. */
  async setEmployeePaymentMethod(
    employeeId: string,
    paymentType: PaymentType | null,
    cardTypeId: string | null,
  ): Promise<EmployeeVM> {
    const e = db.employees.find((x) => x.id === employeeId);
    if (!e) throw new Error('Employee not found');
    if (paymentType === 'card') {
      if (!cardTypeId) throw new Error('Select the card type first');
      if (!db.cardTypes.some((c) => c.id === cardTypeId)) {
        throw new Error('The selected card type does not exist');
      }
    }
    e.payment_type = paymentType;
    e.card_type_id = paymentType === 'card' ? cardTypeId : null;
    e.updated_at = nowISO();
    saveAndEmit(['employee']);
    return attachEmployeeVM(e);
  },

  // ---- employee sticky notes (Payroll page quick-reference comments) --------
  async listEmployeeNotes(): Promise<EmployeeNote[]> {
    return db.employeeNotes
      .filter((n) => db.employees.some((e) => e.id === n.employee_id && e.status !== 'deleted'))
      .map((n) => ({
        id: n.id,
        employee_id: n.employee_id,
        note: n.note,
        author_name: profileName(n.created_by),
        created_at: n.created_at,
      }))
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  },

  async addEmployeeNote(employeeId: string, note: string): Promise<EmployeeNote> {
    const e = db.employees.find((x) => x.id === employeeId);
    if (!e) throw new Error('Employee not found');
    const trimmed = note.trim();
    if (!trimmed) throw new Error('Note text is required');
    const row = {
      id: uid(),
      employee_id: employeeId,
      note: trimmed,
      created_by: currentProfile()?.id ?? null,
      created_at: nowISO(),
    };
    db.employeeNotes.push(row);
    saveAndEmit(['employee_note']);
    return {
      id: row.id,
      employee_id: row.employee_id,
      note: row.note,
      author_name: profileName(row.created_by),
      created_at: row.created_at,
    };
  },

  async deleteEmployeeNote(id: string): Promise<void> {
    const before = db.employeeNotes.length;
    db.employeeNotes = db.employeeNotes.filter((n) => n.id !== id);
    if (db.employeeNotes.length === before) throw new Error('Note not found');
    saveAndEmit(['employee_note']);
  },

  // ---- warnings + fines ---------------------------------------------------------------
  async listWarnings(): Promise<WarningVM[]> {
    return db.warnings
      .filter((w) => !w.is_hidden)
      .filter((w) => { const e = db.employees.find((x) => x.id === w.employee_id); return e ? e.status !== 'deleted' : false; })
      .map(attachWarningVM)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  },

  async issueWarning(employeeId: string, reason: string): Promise<Warning | null> {
    const e = db.employees.find((x) => x.id === employeeId);
    if (!e) throw new Error('Employee not found');
    const record: Warning = {
      id: uid(), employee_id: employeeId, reason,
      is_auto_generated: false, absent_dates: null,
      created_by: currentProfile()?.id ?? null, is_hidden: false, created_at: nowISO(),
    };
    db.warnings.push(record);
    e.rating = clampRating(e.rating - 0.5);
    notifySuperAdmins('New Warning Issued', `${e.full_name} (${e.employee_code}) received a warning: ${reason}`, 'warning');
    saveAndEmit(['warning', 'notification', 'employee']);
    return record;
  },

  async listFines(): Promise<FineVM[]> {
    return db.fines
      .filter((f) => !f.is_hidden)
      .filter((f) => { const e = db.employees.find((x) => x.id === f.employee_id); return e ? e.status !== 'deleted' : false; })
      .map(attachFineVM)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  },

  async issueFine(employeeId: string, reason: string, amount: number): Promise<Fine | null> {
    const e = db.employees.find((x) => x.id === employeeId);
    if (!e) throw new Error('Employee not found');
    if (amount < 0) throw new Error('Fine amount cannot be negative');
    const record: Fine = {
      id: uid(), employee_id: employeeId, reason, amount,
      created_by: currentProfile()?.id ?? null, is_hidden: false, created_at: nowISO(),
    };
    db.fines.push(record);
    e.rating = clampRating(e.rating - 1.0);
    notifySuperAdmins('New Fine Issued', `${e.full_name} (${e.employee_code}) was fined SAR ${amount}: ${reason}`, 'fine');
    saveAndEmit(['fine', 'notification', 'employee']);
    return record;
  },

  // ---- termination letters ---------------------------------------------------------------
  async listTerminationLetters(): Promise<TerminationLetterVM[]> {
    return db.terminationLetters
      .filter((t) => !t.is_hidden)
      .filter((t) => { const e = db.employees.find((x) => x.id === t.employee_id); return e ? e.status !== 'deleted' : false; })
      .map(attachTerminationVM)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  },

  async createTerminationLetter(
    employeeId: string,
    reason: string,
    effectiveDate: string,
    noticeBasis: TerminationNoticeBasis,
    customBody: string | null,
  ): Promise<TerminationLetter | null> {
    const e = db.employees.find((x) => x.id === employeeId);
    if (!e) throw new Error('Employee not found');
    if (!effectiveDate) throw new Error('Effective date is required');
    const record: TerminationLetter = {
      id: uid(), employee_id: employeeId, reason,
      effective_date: effectiveDate, notice_basis: noticeBasis,
      custom_body: customBody?.trim() ? customBody.trim() : null,
      created_by: currentProfile()?.id ?? null, is_hidden: false, created_at: nowISO(),
    };
    db.terminationLetters.push(record);
    notifySuperAdmins(
      'New Termination Letter',
      `${e.full_name} (${e.employee_code}) — termination letter issued (effective ${effectiveDate}): ${reason}`,
      'termination',
    );
    saveAndEmit(['termination_letter', 'notification']);
    return record;
  },

  // ---- notifications ---------------------------------------------------------------------
  async listNotifications(profileId?: string): Promise<Notification[]> {
    const pid = profileId ?? getDemoSessionId() ?? '';
    return db.notifications
      .filter((n) => n.profile_id === pid && !n.is_hidden)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  },

  async getUnreadNotificationCount(): Promise<number> {
    const pid = getDemoSessionId() ?? '';
    return db.notifications.filter((n) => n.profile_id === pid && !n.read && !n.is_hidden).length;
  },

  async markNotificationRead(id: string): Promise<void> {
    const n = db.notifications.find((x) => x.id === id);
    if (n) n.read = true;
    saveAndEmit(['notification']);
  },

  async markAllNotificationsRead(): Promise<void> {
    const pid = getDemoSessionId() ?? '';
    db.notifications.filter((n) => n.profile_id === pid && !n.read).forEach((n) => { n.read = true; });
    saveAndEmit(['notification']);
  },

  // ---- uniform registry ---------------------------------------------------------------------

  async listUniformEntries(): Promise<UniformEntry[]> {
    return db.uniforms
      .filter((u) => !u.is_deleted && !u.is_hidden)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  },

  async listEmployeeUniforms(employeeId: string): Promise<UniformEntry[]> {
    return db.uniforms
      .filter((u) => u.employee_id === employeeId && !u.is_deleted && !u.is_hidden)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  },

  async createUniformEntry(input: UniformEntryInput): Promise<UniformEntry> {
    const e = db.employees.find((x) => x.id === input.employee_id);
    if (!e) throw new Error('Employee not found');

    // validate every issued line BEFORE touching the stock
    const lines = input.line_items ?? [];
    const resolved = validateUniformLines(lines);

    const uniformId = db.counters.uniform_id + 1;
    let token = db.counters.token_number + 1;
    if (input.token_number && input.token_number > 0) token = input.token_number;
    db.counters.uniform_id = uniformId;
    db.counters.token_number = token;

    const created = new Date(input.created_at);
    if (Number.isNaN(created.getTime())) throw new Error('Invalid created date');
    const entry: UniformEntry = {
      id: uid(), uniform_id: uniformId, token_number: token,
      employee_id: e.id, employee_name: e.full_name,
      document_type: input.document_type, document_number: input.document_number,
      items: lines.length > 0
        ? Object.fromEntries(lines.map((l) => [l.material_name, true]))
        : input.items,
      line_items: lines,
      site_name: input.site_name, team_leader_name: input.team_leader_name,
      is_renewal: input.is_renewal, previous_token_id: input.previous_token_id,
      is_deleted: false, is_hidden: false,
      created_at: created.toISOString(),
      renewal_date: new Date(
        created.getTime() + uniformRenewalMonths() * 30.4 * 86400000,
      ).toISOString(),
    };
    db.uniforms.push(entry);
    // decrement the stock per line
    resolved.forEach(({ mat, qty }) => {
      mat.quantity_available -= qty;
      mat.updated_at = nowISO();
    });
    saveAndEmit(['uniform_registry', 'uniform_material']);
    return entry;
  },

  async updateUniformEntry(id: string, input: UniformEntryUpdate): Promise<UniformEntry> {
    const u = db.uniforms.find((x) => x.id === id);
    if (!u || u.is_deleted || u.is_hidden) throw new Error('Entry not found');
    const created = new Date(input.created_at);
    if (Number.isNaN(created.getTime())) throw new Error('Invalid created date');

    const lines = input.line_items ?? [];
    // re-balance: give the old lines back, then validate + deduct the new ones
    restoreUniformLines(u.line_items ?? []);
    const resolved = validateUniformLines(lines);

    Object.assign(u, {
      token_number: input.token_number,
      document_type: input.document_type,
      document_number: input.document_number,
      items: lines.length > 0
        ? Object.fromEntries(lines.map((l) => [l.material_name, true]))
        : input.items,
      line_items: lines,
      site_name: input.site_name,
      team_leader_name: input.team_leader_name,
      created_at: created.toISOString(),
      renewal_date: new Date(
        created.getTime() + uniformRenewalMonths() * 30.4 * 86400000,
      ).toISOString(),
    });
    resolved.forEach(({ mat, qty }) => {
      mat.quantity_available -= qty;
      mat.updated_at = nowISO();
    });
    saveAndEmit(['uniform_registry', 'uniform_material']);
    return u;
  },

  async deleteUniformEntry(id: string): Promise<void> {
    const u = db.uniforms.find((x) => x.id === id);
    if (!u) return;
    // the issue is annulled → the units go back to the stock
    restoreUniformLines(u.line_items ?? []);
    u.is_deleted = true;
    saveAndEmit(['uniform_registry', 'uniform_material']);
  },

  // ---- uniform material catalog (mirrors the 20261127b RPCs) ------------------

  /** Materials list — every entry (active + deactivated), alphabetical. */
  async listUniformMaterials(): Promise<UniformMaterial[]> {
    return [...db.uniformMaterials].sort((a, b) => a.name.localeCompare(b.name));
  },

  /** Add / edit a material (name, size-required flag, quantity available). */
  async saveUniformMaterial(input: UniformMaterialInput): Promise<UniformMaterial> {
    const name = input.name.trim();
    if (!name) throw new Error('Material name is required');
    const qty = Math.round(input.quantity_available);
    if (!Number.isFinite(qty) || qty < 0) {
      throw new Error('Quantity available must be 0 or more');
    }
    const dup = db.uniformMaterials.find(
      (m) => m.id !== input.id && m.name.toLowerCase() === name.toLowerCase(),
    );
    if (dup) throw new Error(`"${dup.name}" already exists in the materials list`);

    if (input.id) {
      const mat = db.uniformMaterials.find((m) => m.id === input.id);
      if (!mat) throw new Error('Material not found');
      mat.name = name;
      mat.needs_size = input.needs_size ?? mat.needs_size;
      mat.quantity_available = qty;
      mat.is_active = input.is_active ?? mat.is_active;
      mat.updated_at = nowISO();
      saveAndEmit(['uniform_material']);
      return { ...mat };
    }
    const mat: DemoUniformMaterial = {
      id: uid(), name,
      needs_size: input.needs_size ?? false,
      quantity_available: qty,
      is_active: input.is_active ?? true,
      created_at: nowISO(), updated_at: nowISO(),
    };
    db.uniformMaterials.push(mat);
    saveAndEmit(['uniform_material']);
    return { ...mat };
  },

  async deleteUniformMaterial(id: string): Promise<void> {
    if (!db.uniformMaterials.some((m) => m.id === id)) throw new Error('Material not found');
    db.uniformMaterials = db.uniformMaterials.filter((m) => m.id !== id);
    saveAndEmit(['uniform_material']);
  },

  // ---- medicine registry (mirrors the 20261126 RPCs) -------------------------

  /** Stock list — every medicine (active + deactivated), alphabetical. */
  async listMedicines(): Promise<Medicine[]> {
    return [...db.medicines].sort((a, b) => a.name.localeCompare(b.name));
  },

  /** Add / edit a medicine (name, rate per tablet, quantity available). */
  async saveMedicine(input: MedicineInput): Promise<Medicine> {
    const name = input.name.trim();
    if (!name) throw new Error('Medicine name is required');
    if (!Number.isFinite(input.rate_per_tablet) || input.rate_per_tablet < 0) {
      throw new Error('Rate per tablet must be 0 or more');
    }
    const qty = Math.round(input.quantity_available);
    if (!Number.isFinite(qty) || qty < 0) {
      throw new Error('Quantity available must be 0 or more');
    }
    const dup = db.medicines.find(
      (m) => m.id !== input.id && m.name.toLowerCase() === name.toLowerCase(),
    );
    if (dup) throw new Error(`"${dup.name}" already exists in the stock list`);

    if (input.id) {
      const med = db.medicines.find((m) => m.id === input.id);
      if (!med) throw new Error('Medicine not found');
      med.name = name;
      med.rate_per_tablet = round2(input.rate_per_tablet);
      med.quantity_available = qty;
      med.is_active = input.is_active ?? med.is_active;
      med.updated_at = nowISO();
      saveAndEmit(['medicine']);
      return { ...med };
    }
    const med: DemoMedicine = {
      id: uid(), name,
      rate_per_tablet: round2(input.rate_per_tablet),
      quantity_available: qty,
      is_active: input.is_active ?? true,
      created_at: nowISO(), updated_at: nowISO(),
    };
    db.medicines.push(med);
    saveAndEmit(['medicine']);
    return { ...med };
  },

  async deleteMedicine(id: string): Promise<void> {
    if (!db.medicines.some((m) => m.id === id)) throw new Error('Medicine not found');
    db.medicines = db.medicines.filter((m) => m.id !== id);
    saveAndEmit(['medicine']);
  },

  /** Record medicines handed to an employee (multiple lines at once). PAID →
   *  nothing touches payroll. UNPAID → the total deducts from the employee's
   *  COMING salary: this month's settlement while it is still unpaid, else
   *  next month's (syncMedicinePeriod folds it into the Deduction column). */
  async dispenseMedicine(input: MedicineDispenseInput): Promise<MedicineRecordVM> {
    const me = currentProfile();
    const emp = db.employees.find((e) => e.id === input.employee_id && e.status !== 'deleted');
    if (!emp) throw new Error('Employee not found');
    if (emp.status === 'cancelled') {
      throw new Error('This employee is cancelled — restore them before dispensing medicines');
    }
    const picked = input.items.filter((it) => it.medicine_id);
    if (picked.length === 0) throw new Error('Select at least one medicine');

    // validate + snapshot every line BEFORE touching the stock (nothing is
    // deducted when any line is invalid)
    const lines = picked.map((it) => {
      const med = db.medicines.find((m) => m.id === it.medicine_id);
      if (!med || !med.is_active) throw new Error('Medicine not found or inactive');
      const qty = Math.floor(Number(it.quantity));
      if (!Number.isFinite(qty) || qty < 1) {
        throw new Error(`Enter how many ${med.name} the employee takes`);
      }
      if (qty > med.quantity_available) {
        throw new Error(`Only ${med.quantity_available} × ${med.name} left in stock`);
      }
      return { med, qty };
    });
    const items = lines.map(({ med, qty }) => ({
      medicine_id: med.id,
      medicine_name: med.name,
      rate_per_tablet: med.rate_per_tablet,
      quantity: qty,
      amount: round2(med.rate_per_tablet * qty),
    }));
    const total = round2(items.reduce((n, i) => n + i.amount, 0));
    const dispensedAt = input.dispensed_at || nowISO();

    // COMING SALARY: the dispense month's settlement while it is still
    // unpaid — a paid settlement can never absorb it, so roll to next month
    let cutYear: number | null = null;
    let cutMonth: number | null = null;
    if (!input.paid) {
      const d = new Date(dispensedAt);
      let y = d.getFullYear();
      let m = d.getMonth() + 1;
      const monthRowPaid = db.payrollEmployees.some((pe) => {
        const p = db.payrollPeriods.find((pp) => pp.id === pe.payroll_period_id);
        return p?.year === y && p?.month === m
          && pe.employee_id === emp.id && pe.payment_status === 'paid';
      });
      if (monthRowPaid) {
        const nm = new Date(y, m, 1);
        y = nm.getFullYear();
        m = nm.getMonth() + 1;
      }
      cutYear = y;
      cutMonth = m;
    }

    lines.forEach(({ med, qty }) => {
      med.quantity_available -= qty;
      med.updated_at = nowISO();
    });
    const rec: DemoMedicineRecord = {
      id: uid(),
      employee_id: emp.id,
      dispensed_at: dispensedAt,
      items,
      total_amount: total,
      paid: !!input.paid,
      paid_at: input.paid ? nowISO() : null,
      cut_year: cutYear,
      cut_month: cutMonth,
      applied_amount: 0,
      created_by: me?.id ?? null,
      created_at: nowISO(),
    };
    db.medicineRecords.push(rec);
    if (!rec.paid) syncMedicinePeriod(db, rec.cut_year!, rec.cut_month!);
    saveAndEmit(['medicine', 'medicine_record', 'payroll_period', 'payroll_employee']);
    return attachMedicineVM(rec);
  },

  /** The employee paid later — removes the pending salary deduction (the
   *  sync re-folds the cut month without this record). Cleared records
   *  (already recovered by a PAID salary) cannot be marked paid afterwards. */
  async markMedicineRecordPaid(id: string): Promise<void> {
    const rec = db.medicineRecords.find((r) => r.id === id);
    if (!rec) throw new Error('Medicine record not found');
    if (rec.paid) return;
    if (medicineRecordCleared(rec)) {
      throw new Error(`This amount was already deducted from the paid ${MONTH_NAMES[rec.cut_month! - 1]} ${rec.cut_year} salary — it cannot be marked paid afterwards`);
    }
    const oldY = rec.cut_year;
    const oldM = rec.cut_month;
    rec.paid = true;
    rec.paid_at = nowISO();
    rec.cut_year = null;
    rec.cut_month = null;
    rec.applied_amount = 0;
    if (oldY != null && oldM != null) syncMedicinePeriod(db, oldY, oldM);
    saveAndEmit(['medicine_record', 'payroll_period', 'payroll_employee']);
  },

  /** Delete a dispense record that was never recovered by a paid salary —
   *  the stock is restored (the dispense is annulled) and the pending
   *  deduction is removed. Cleared records are kept as history. */
  async deleteMedicineRecord(id: string): Promise<void> {
    const rec = db.medicineRecords.find((r) => r.id === id);
    if (!rec) throw new Error('Medicine record not found');
    if (medicineRecordCleared(rec)) {
      throw new Error(`This amount was already deducted from the paid ${MONTH_NAMES[rec.cut_month! - 1]} ${rec.cut_year} salary — cleared records are kept as history`);
    }
    const oldY = rec.cut_year;
    const oldM = rec.cut_month;
    rec.items.forEach((it) => {
      const med = db.medicines.find((m) => m.id === it.medicine_id);
      if (med) {
        med.quantity_available += it.quantity;
        med.updated_at = nowISO();
      }
    });
    db.medicineRecords = db.medicineRecords.filter((r) => r.id !== id);
    if (oldY != null && oldM != null) syncMedicinePeriod(db, oldY, oldM);
    saveAndEmit(['medicine', 'medicine_record', 'payroll_period', 'payroll_employee']);
  },

  /** Every dispense record, newest first — normal admins only see the records
   *  of employees working at one of their GRANTED sites (branch sites +
   *  direct assignments), mirroring getAdvanceBook's scoping. */
  async listMedicineRecords(): Promise<MedicineRecordVM[]> {
    const records = db.medicineRecords
      .map(attachMedicineVM)
      .sort((a, b) => (a.dispensed_at < b.dispensed_at ? 1 : -1));
    const allowedSites = mySiteAllowance();
    if (allowedSites === null) return records;
    const scopeEmpIds = new Set(
      db.employees
        .filter((e) => e.current_site_id !== null && allowedSites.has(e.current_site_id))
        .map((e) => e.id),
    );
    return records.filter((r) => scopeEmpIds.has(r.employee_id));
  },

  // ---- legal / documentation (mirrors the 20261212 RPCs) ----------------------

  /** Every visa file of every company sheet — the page slices per company. */
  async listLegalDocuments(): Promise<LegalDocumentRecord[]> {
    return db.legalDocuments
      .map(attachLegalVM)
      .sort((a, b) =>
        a.company_name.localeCompare(b.company_name)
        || a.employee_name.localeCompare(b.employee_name));
  },

  /** Add / edit a row of one company's legal sheet. */
  async saveLegalDocument(input: LegalDocumentInput): Promise<LegalDocumentRecord> {
    const me = currentProfile();
    const company = db.companies.find((c) => c.id === input.company_id);
    if (!company) throw new Error('Company not found');
    const name = input.employee_name.trim();
    if (!name) throw new Error('Employee name is required');
    const STATUSES = ['in_process', 'approved', 'rejected', 'completed'];
    if (!STATUSES.includes(input.status)) throw new Error('Invalid status');
    if (input.employee_id && !db.employees.some((e) => e.id === input.employee_id)) {
      throw new Error('Linked employee not found');
    }
    const dup = db.legalDocuments.find(
      (r) => r.company_id === input.company_id
        && r.id !== input.id
        && r.employee_name.toLowerCase() === name.toLowerCase(),
    );
    if (dup) {
      throw new Error(`${name} already has a file on the ${company.name} sheet`);
    }

    const text = (val: string | null | undefined): string | null => {
      const t = (val ?? '').trim();
      return t ? t : null;
    };
    const date = (val: string | null | undefined): string | null => {
      const t = text(val);
      return t && /^\d{4}-\d{2}-\d{2}$/.test(t) ? t : null;
    };

    if (input.id) {
      const rec = db.legalDocuments.find((r) => r.id === input.id);
      if (!rec) throw new Error('Record not found');
      rec.company_id = input.company_id;
      rec.company_name = company.name;
      rec.employee_id = input.employee_id ?? null;
      rec.employee_name = name;
      rec.employee_code = text(input.employee_code);
      rec.nationality = text(input.nationality);
      rec.passport_number = text(input.passport_number);
      rec.passport_issue_date = date(input.passport_issue_date);
      rec.passport_expiry_date = date(input.passport_expiry_date);
      rec.profession = text(input.profession);
      rec.visa_type = text(input.visa_type);
      rec.entry_date = date(input.entry_date);
      rec.icp_file_number = text(input.icp_file_number);
      rec.medical_fitness_date = date(input.medical_fitness_date);
      rec.emirates_id_number = text(input.emirates_id_number);
      rec.emirates_id_expiry = date(input.emirates_id_expiry);
      rec.visa_stamping_date = date(input.visa_stamping_date);
      rec.visa_valid_until = date(input.visa_valid_until);
      rec.work_permit_number = text(input.work_permit_number);
      rec.work_permit_issue_date = date(input.work_permit_issue_date);
      rec.work_permit_expiry = date(input.work_permit_expiry);
      rec.labour_card_number = text(input.labour_card_number);
      rec.status = input.status;
      rec.remarks = text(input.remarks);
      rec.updated_at = nowISO();
      saveAndEmit(['legal_document']);
      return attachLegalVM(rec);
    }
    const rec: DemoLegalDocument = {
      id: uid(),
      company_id: input.company_id,
      company_name: company.name,
      employee_id: input.employee_id ?? null,
      employee_name: name,
      employee_code: text(input.employee_code),
      nationality: text(input.nationality),
      passport_number: text(input.passport_number),
      passport_issue_date: date(input.passport_issue_date),
      passport_expiry_date: date(input.passport_expiry_date),
      profession: text(input.profession),
      visa_type: text(input.visa_type),
      entry_date: date(input.entry_date),
      icp_file_number: text(input.icp_file_number),
      medical_fitness_date: date(input.medical_fitness_date),
      emirates_id_number: text(input.emirates_id_number),
      emirates_id_expiry: date(input.emirates_id_expiry),
      visa_stamping_date: date(input.visa_stamping_date),
      visa_valid_until: date(input.visa_valid_until),
      work_permit_number: text(input.work_permit_number),
      work_permit_issue_date: date(input.work_permit_issue_date),
      work_permit_expiry: date(input.work_permit_expiry),
      labour_card_number: text(input.labour_card_number),
      status: input.status,
      remarks: text(input.remarks),
      created_by: me?.id ?? null,
      created_at: nowISO(),
      updated_at: nowISO(),
    };
    db.legalDocuments.push(rec);
    saveAndEmit(['legal_document']);
    return attachLegalVM(rec);
  },

  /** Remove a visa file row from a company sheet. */
  async deleteLegalDocument(id: string): Promise<void> {
    if (!db.legalDocuments.some((r) => r.id === id)) throw new Error('Record not found');
    db.legalDocuments = db.legalDocuments.filter((r) => r.id !== id);
    saveAndEmit(['legal_document']);
  },

  // ---- ICP expiry tracking (mirrors the 20261218 RPCs) ------------------------
  // Implements the ICP Expiry Tracking PRD: 5-calendar-day advance calculation,
  // appointment workflow with append-only history, change audit, bulk import
  // with duplicate protection and the idempotent hourly notification engine.

  /** demo row → VM (live company / branch names + profile names joined). */
  attachIcpVM(r: DemoIcpRecord): IcpTrackingRecord {
    return {
      ...r,
      company_name: db.companies.find((c) => c.id === r.company_id)?.name ?? r.company_name,
      branch_name: r.branch_id
        ? db.branches.find((b) => b.id === r.branch_id)?.name ?? r.branch_name
        : r.branch_name,
      appointment_booked_by_name: r.appointment_booked_by ? profileName(r.appointment_booked_by) : null,
      created_by_name: r.created_by ? profileName(r.created_by) : null,
    };
  },

  /** Every ICP tracking row of every company — the All Companies sheet is a
   *  client-side consolidation; each row keeps its own company_id. */
  async listIcpRecords(): Promise<IcpTrackingRecord[]> {
    return db.icpRecords.map((r) => this.attachIcpVM(r));
  },

  /** Add / edit one tracking row (inline cell edit, manual dialog, status
   *  workflow). Enforces the PRD rules: calculated = actual − 5d (data-side),
   *  appointment_taken requires a date, completion stamping, audit history,
   *  optimistic concurrency via expected_updated_at. */
  async saveIcpRecord(input: IcpRecordInput): Promise<IcpTrackingRecord> {
    const me = currentProfile();
    const company = db.companies.find((c) => c.id === input.company_id);
    if (!company) throw new Error('Company not found');
    const name = (input.employee_name ?? '').trim();
    if (!name) throw new Error('Worker name is required');
    const STATUSES = ['pending', 'appointment_taken', 'id_printed', 'emirates_id_received', 'cancelled', 'on_hold'];
    if (!STATUSES.includes(input.tracking_status)) throw new Error('Invalid tracking status');
    if (input.tracking_status === 'appointment_taken' && !input.appointment_date) {
      throw new Error('Appointment date is required when the status is Appointment Taken');
    }
    const branch = input.branch_id ? db.branches.find((b) => b.id === input.branch_id) : undefined;
    if (input.branch_id && !branch) throw new Error('Branch not found');

    const text = (v: string | null | undefined): string | null => {
      const t = (v ?? '').trim();
      return t ? t : null;
    };
    const date = (v: string | null | undefined): string | null => {
      const t = text(v);
      return t && /^\d{4}-\d{2}-\d{2}$/.test(t) ? t : null;
    };
    const num = (v: number | null | undefined): number | null =>
      v == null || Number.isNaN(v) ? null : v;
    /** TOTAL = ILOE + WHI + ICP fee + FINES — the stored total is ALWAYS
     *  recomputed from the components; a client-sent total is ignored. */
    const fees = {
      iloe: num(input.iloe),
      whi: num(input.whi),
      icp_fee: num(input.icp_fee),
      fines: num(input.fines),
    };
    const total = icpTotal(fees);

    const actual = date(input.actual_icp_expiry_date);
    const calculated = calcIcpAlertDate(actual); // NEVER trust the client copy

    const existing = input.id ? db.icpRecords.find((r) => r.id === input.id) : undefined;
    if (input.id && !existing) throw new Error('Record not found');

    // optimistic concurrency — another user edited meanwhile → refuse
    if (existing && input.expected_updated_at && existing.updated_at !== input.expected_updated_at) {
      throw new Error('This row was changed by someone else while you were editing — reload the sheet and try again');
    }

    if (existing) {
      const before = { ...existing };
      const prevStatus = existing.tracking_status;
      const prevDate = existing.appointment_date;

      existing.company_id = input.company_id;
      existing.company_name = company.name;
      existing.employee_id = input.employee_id ?? null;
      existing.employee_name = name;
      existing.arabic_name = text(input.arabic_name);
      existing.unified_number = (input.unified_number ?? '').trim();
      existing.profession = text(input.profession);
      existing.nationality = cleanIcpNationality(text(input.nationality));
      existing.actual_icp_expiry_date = actual;
      existing.calculated_expiry_date = calculated;
      existing.icp_status = text(input.icp_status);
      existing.branch_id = input.branch_id ?? null;
      existing.branch_name = branch?.name ?? null;
      existing.class = text(input.class);
      existing.tracking_status = input.tracking_status;
      existing.appointment_date = date(input.appointment_date);
      existing.iloe = fees.iloe;
      existing.whi = fees.whi;
      existing.icp_fee = fees.icp_fee;
      existing.fines = fees.fines;
      existing.icp_id = text(input.icp_id);
      existing.total_expenses = total;

      this.applyIcpWorkflow(existing, prevStatus, prevDate, me?.id ?? null);
      existing.updated_at = nowISO();

      db.icpHistory.push(this.icpHistoryEntry(existing, before, me?.id ?? null));
      saveAndEmit(['icp_tracking_record', 'icp_appointment', 'icp_history']);
      return this.attachIcpVM(existing);
    }

    const rec: DemoIcpRecord = {
      id: uid(),
      company_id: input.company_id,
      company_name: company.name,
      employee_id: input.employee_id ?? null,
      employee_name: name,
      arabic_name: text(input.arabic_name),
      unified_number: (input.unified_number ?? '').trim(),
      profession: text(input.profession),
      nationality: cleanIcpNationality(text(input.nationality)),
      actual_icp_expiry_date: actual,
      calculated_expiry_date: calculated,
      icp_status: text(input.icp_status),
      branch_id: input.branch_id ?? null,
      branch_name: branch?.name ?? null,
      class: text(input.class),
      tracking_status: input.tracking_status,
      appointment_date: date(input.appointment_date),
      appointment_booked_by: null,
      appointment_booked_at: null,
      iloe: fees.iloe,
      whi: fees.whi,
      icp_fee: fees.icp_fee,
      fines: fees.fines,
      icp_id: text(input.icp_id),
      total_expenses: total,
      completed_at: null,
      created_by: me?.id ?? null,
      created_at: nowISO(),
      updated_at: nowISO(),
    };
    this.applyIcpWorkflow(rec, 'pending', null, me?.id ?? null);
    db.icpRecords.push(rec);
    db.icpHistory.push({
      id: uid(),
      record_id: rec.id,
      employee_name: rec.employee_name,
      summary: `Record added to the ${company.name} sheet`,
      changed_by: me?.id ?? null,
      changed_at: nowISO(),
    });
    saveAndEmit(['icp_tracking_record', 'icp_appointment', 'icp_history']);
    return this.attachIcpVM(rec);
  },

  /** Status-transition side effects: appointment booking / rescheduling /
   *  cancellation history + completion stamping (PRD §6.2–§6.4). */
  applyIcpWorkflow(rec: DemoIcpRecord, prevStatus: string, prevDate: string | null, byId: string | null): void {
    const now = nowISO();
    const byName = profileName(byId);
    // booking / rescheduling
    if (rec.tracking_status === 'appointment_taken' && rec.appointment_date) {
      if (prevStatus !== 'appointment_taken') {
        rec.appointment_booked_by = byId;
        rec.appointment_booked_at = now;
        db.icpAppointments.push({
          id: uid(), record_id: rec.id, appointment_date: rec.appointment_date,
          booked_at: now, booked_by: byId, previous_appointment_date: prevDate,
          status: 'booked', cancellation_reason: null,
          notes: `Status set to Appointment Taken (${ICP_STATUS_LABEL[rec.tracking_status] ?? ''})`,
        });
      } else if (prevDate !== rec.appointment_date) {
        db.icpAppointments.push({
          id: uid(), record_id: rec.id, appointment_date: rec.appointment_date,
          booked_at: now, booked_by: byId, previous_appointment_date: prevDate,
          status: 'rescheduled', cancellation_reason: null,
          notes: 'Appointment date changed',
        });
      }
    }
    // cancelled or returned to pending → cancel the active appointment
    if (prevStatus === 'appointment_taken' && rec.tracking_status !== 'appointment_taken') {
      db.icpAppointments.push({
        id: uid(), record_id: rec.id, appointment_date: rec.appointment_date ?? prevDate ?? now.slice(0, 10),
        booked_at: now, booked_by: byId, previous_appointment_date: prevDate,
        status: 'cancelled',
        cancellation_reason: `Status changed to ${ICP_STATUS_LABEL[rec.tracking_status as keyof typeof ICP_STATUS_LABEL] ?? rec.tracking_status}`,
        notes: null,
      });
      rec.appointment_booked_at = null;
    }
    // completion stamping — the process is finished when the ID card is
    // PRINTED or RECEIVED (kept once set; cleared when the status leaves them)
    if (rec.tracking_status === 'id_printed' || rec.tracking_status === 'emirates_id_received') {
      if (!rec.completed_at) rec.completed_at = now;
      if (prevStatus === 'appointment_taken') {
        db.icpAppointments.push({
          id: uid(), record_id: rec.id, appointment_date: rec.appointment_date ?? now.slice(0, 10),
          booked_at: now, booked_by: byId, previous_appointment_date: prevDate,
          status: 'completed', cancellation_reason: null,
          notes: rec.tracking_status === 'id_printed'
            ? 'ID card printed — process finished'
            : 'Emirates ID received — process finished',
        });
      }
    } else {
      rec.completed_at = null;
    }
    void byName;
  },

  /** "Field: old → new" audit line for a record edit. */
  icpHistoryEntry(rec: DemoIcpRecord, before: DemoIcpRecord, byId: string | null): DemoIcpHistoryEntry {
    const FIELDS: (keyof DemoIcpRecord)[] = [
      'employee_name', 'arabic_name', 'unified_number', 'profession', 'nationality',
      'actual_icp_expiry_date', 'icp_status', 'branch_name', 'class',
      'tracking_status', 'appointment_date', 'iloe', 'whi', 'icp_fee', 'fines',
      'icp_id', 'total_expenses',
    ];
    const changes = FIELDS
      .filter((f) => String(before[f] ?? '') !== String(rec[f] ?? ''))
      .map((f) => `${String(f).replace(/_/g, ' ')}: ${String(before[f] ?? '—')} → ${String(rec[f] ?? '—')}`);
    const summary = changes.length === 0
      ? 'Record saved (no field changes)'
      : changes.length <= 6 ? changes.join(' · ') : `${changes.slice(0, 6).join(' · ')} (+${changes.length - 6} more)`;
    return {
      id: uid(),
      record_id: rec.id,
      employee_name: rec.employee_name,
      summary,
      changed_by: byId,
      changed_at: nowISO(),
    };
  },

  /** Remove a tracking row (append a tombstone note to the audit). */
  async deleteIcpRecord(id: string): Promise<void> {
    const rec = db.icpRecords.find((r) => r.id === id);
    if (!rec) throw new Error('Record not found');
    db.icpRecords = db.icpRecords.filter((r) => r.id !== id);
    saveAndEmit(['icp_tracking_record']);
  },

  /** Commit a parsed import batch — the smart-date dedup (PRD §4.3):
   *  a row is a duplicate only when BOTH the name (case-insensitive) and the
   *  unified number match an existing record on the same company sheet. A
   *  duplicate only ever touches the EXPIRY DATE — empty is filled, a changed
   *  date is refreshed to the pasted (latest) one, an identical date (or a
   *  paste without a date) is skipped. Nothing else is overwritten:
   *  appointments, branch, class and the expense columns always stay. */
  async importIcpRecords(payload: {
    company_id: string;
    source: 'icp_paste' | 'excel';
    rows: IcpParsedRow[];
    rawText: string;
  }): Promise<IcpImportResult> {
    const me = currentProfile();
    const company = db.companies.find((c) => c.id === payload.company_id);
    if (!company) throw new Error('Company not found');

    let created = 0;
    let updated = 0;
    let skipped = 0;
    let failed = 0;
    const outcomes: { name: string; uid: string; outcome: string }[] = [];

    payload.rows.forEach((row) => {
      if (row.errors.length > 0 || !row.employee_name.trim()) {
        failed += 1;
        outcomes.push({ name: row.employee_name || '(unnamed)', uid: row.unified_number, outcome: 'failed' });
        return;
      }
      const dup = db.icpRecords.find((r) => isIcpDuplicate(row, r, payload.company_id));
      if (dup) {
        const decision = resolveIcpDuplicate(dup, row);
        if (decision.action === 'skip') {
          skipped += 1;
          outcomes.push({
            name: row.employee_name, uid: row.unified_number,
            outcome: decision.reason === 'same_date' ? 'skipped — same expiry date' : 'skipped — no new expiry date',
          });
          return;
        }
        const before = dup.actual_icp_expiry_date;
        dup.actual_icp_expiry_date = row.actual_icp_expiry_date;
        dup.calculated_expiry_date = calcIcpAlertDate(row.actual_icp_expiry_date);
        dup.updated_at = nowISO();
        db.icpHistory.push({
          id: uid(), record_id: dup.id, employee_name: dup.employee_name,
          summary: decision.wasEmpty
            ? `ICP import set the expiry date to ${row.actual_icp_expiry_date} (was empty) — no other field changed`
            : `ICP import updated the expiry date ${before} → ${row.actual_icp_expiry_date} (latest pasted date) — no other field changed`,
          changed_by: me?.id ?? null, changed_at: nowISO(),
        });
        updated += 1;
        outcomes.push({
          name: row.employee_name, uid: row.unified_number,
          outcome: decision.wasEmpty ? 'expiry date added' : 'expiry date updated',
        });
        return;
      }
      // new row — try to link a directory employee by exact (case-insensitive) name
      const match = db.employees.find((e) =>
        e.full_name.toLowerCase() === row.employee_name.trim().toLowerCase()
        && e.company_name === company.name)
        ?? db.employees.find((e) => e.full_name.toLowerCase() === row.employee_name.trim().toLowerCase());
      db.icpRecords.push({
        id: uid(),
        company_id: payload.company_id,
        company_name: company.name,
        employee_id: match?.id ?? null,
        employee_name: row.employee_name.trim(),
        arabic_name: row.arabic_name,
        unified_number: row.unified_number,
        profession: row.profession,
        nationality: row.nationality,
        actual_icp_expiry_date: row.actual_icp_expiry_date,
        calculated_expiry_date: calcIcpAlertDate(row.actual_icp_expiry_date),
        icp_status: row.icp_status,
        branch_id: null,
        branch_name: null,
        class: null,
        tracking_status: 'pending',
        appointment_date: null,
        appointment_booked_by: null,
        appointment_booked_at: null,
        iloe: null,
        whi: null,
        icp_fee: null,
        fines: null,
        icp_id: null,
        total_expenses: null,
        completed_at: null,
        created_by: me?.id ?? null,
        created_at: nowISO(),
        updated_at: nowISO(),
      });
      created += 1;
      outcomes.push({ name: row.employee_name, uid: row.unified_number, outcome: 'created' });
    });

    const batch: DemoIcpImportBatch = {
      id: uid(),
      company_id: payload.company_id,
      company_name: company.name,
      source: payload.source,
      imported_by: me?.id ?? null,
      imported_at: nowISO(),
      total_detected: payload.rows.length,
      successful: created,
      updated,
      skipped,
      failed,
      source_text: payload.rawText.slice(0, 100000),
      results_json: JSON.stringify(outcomes),
    };
    db.icpImportBatches.push(batch);
    saveAndEmit(['icp_tracking_record', 'icp_import_batch', 'icp_history']);
    const vm: IcpImportBatch = {
      ...batch,
      imported_by_name: profileName(batch.imported_by),
    };
    return { batch: vm, created, updated, skipped, failed };
  },

  /** Import audit history (PRD §4.4). */
  async listIcpImportBatches(): Promise<IcpImportBatch[]> {
    return db.icpImportBatches
      .map((b) => ({ ...b, imported_by_name: profileName(b.imported_by) }))
      .sort((a, b) => b.imported_at.localeCompare(a.imported_at));
  },

  /** Append-only appointment history (PRD §6.3). */
  async listIcpAppointments(recordId?: string): Promise<IcpAppointment[]> {
    return db.icpAppointments
      .filter((a) => !recordId || a.record_id === recordId)
      .map((a) => ({ ...a, booked_by_name: profileName(a.booked_by) }))
      .sort((a, b) => b.booked_at.localeCompare(a.booked_at));
  },

  /** Append-only record change history (audit trail). */
  async listIcpHistory(recordId?: string): Promise<IcpHistoryEntry[]> {
    return db.icpHistory
      .filter((h) => !recordId || h.record_id === recordId)
      .map((h) => ({ ...h, changed_by_name: profileName(h.changed_by) }))
      .sort((a, b) => b.changed_at.localeCompare(a.changed_at));
  },

  /** The hourly notification tick (PRD §7) — demo mode runs it from the page
   *  + a 5-minute interval; the cycle-key log keeps delivery idempotent (one
   *  notification per record × recipient × hour). Recipients = every active
   *  profile with ICP Expiry access. Returns rows created. */
  async processIcpNotifications(): Promise<number> {
    const menu = MENUS.find((m) => m.id === 'icp_expiry');
    const fallback = menu?.defaultOn ?? false;
    const recipients = db.profiles.filter((p) => {
      if (p.role === 'super_admin') return true;
      const rows = db.menuPermissions.filter((x) => x.profile_id === p.id);
      // explicit icp_expiry row wins; a pre-split legal_docs grant carries
      // over until the super admin records explicit rows (legacyMenuGrants)
      const row = rows.find((x) => x.menu_key === 'icp_expiry');
      if (row) return row.allowed;
      return legacyMenuGrants(rows).icp_expiry === true || fallback;
    });
    if (recipients.length === 0) return 0;

    let made = 0;
    const now = new Date();
    db.icpRecords
      .filter((r) => isIcpNotificationEligible(r, now))
      .forEach((r) => {
        const cname = db.companies.find((c) => c.id === r.company_id)?.name ?? r.company_name;
        recipients.forEach((p) => {
          const cycleKey = icpCycleKey(r.id, p.id, now);
          if (db.icpNotificationLogs.some((l) => l.cycle_key === cycleKey)) return;
          db.icpNotificationLogs.push({
            id: cycleKey, record_id: r.id, profile_id: p.id,
            cycle_key: cycleKey, created_at: nowISO(), delivered_at: nowISO(),
          });
          db.notifications.push({
            id: uid(),
            profile_id: p.id,
            title: `ICP expiring — ${r.employee_name}`,
            message: `UID ${r.unified_number || '—'} · ${cname}${r.branch_name ? ` · ${r.branch_name}` : ''} — actual ICP expiry ${r.actual_icp_expiry_date}, alerts began ${r.calculated_expiry_date} (expiry − 5 days). Status: ${ICP_STATUS_LABEL[r.tracking_status] ?? r.tracking_status}. Open Legal/Documentation → ICP Expiry to book the appointment.`,
            type: 'icp',
            read: false,
            is_hidden: false,
            created_at: nowISO(),
          });
          made += 1;
        });
      });
    if (made > 0) saveAndEmit(['notification']);
    return made;
  },

  // ---- trades & salary ---------------------------------------------------------
  async listTrades(): Promise<(Trade & { current_rates: TradeRate[] })[]> {
    const allowed = myBranchAllowance();
    if (allowed === null) return tradesWithRates(db);
    // branch-owned trade books: normal admins get the org-wide shared book
    // PLUS the trades of their granted branches — another branch's book (and
    // its rates) never leaks into their selection
    return tradesWithRates(db).filter(
      (t) => t.branch_id === null || allowed.has(t.branch_id),
    );
  },

  // ---- absent deduction settings (Trade Management → Deductions tab) -----------
  async getDeductionSettings(): Promise<DeductionSettings> {
    return { ...db.deductionSettings };
  },

  async updateDeductionSettings(input: DeductionSettingsInput): Promise<DeductionSettings> {
    const freeDays = Math.round(input.absent_free_days);
    const amount = round2(input.absent_deduction_amount);
    if (!Number.isFinite(freeDays) || freeDays < 0 || freeDays > 31) {
      throw new Error('Free absent days must be a whole number between 0 and 31');
    }
    if (!Number.isFinite(amount) || amount < 0) {
      throw new Error('Deduction per absent day must be 0 or more');
    }
    const me = currentProfile();
    const before = db.deductionSettings;
    db.deductionSettings = {
      absent_free_days: freeDays,
      absent_deduction_amount: amount,
      updated_at: nowISO(),
      updated_by_name: me?.name ?? null,
    };
    if (before.absent_free_days !== freeDays || before.absent_deduction_amount !== amount) {
      db.payrollAudit.push({
        id: uid(), period_id: null, trade_id: null, action: 'deduction_settings',
        actor_id: me?.id ?? null, actor_name: me?.name ?? null,
        details: `Absent deduction rule: first ${freeDays} absence${freeDays === 1 ? '' : 's'} free, `
          + `AED ${amount} per absence after that (was ${before.absent_free_days} free / AED ${before.absent_deduction_amount})`,
        created_at: nowISO(),
      });
    }
    // DRAFT periods recalculate the next time the sheet is viewed — same
    // realtime tables a rate change bumps
    saveAndEmit(['deduction_settings', 'payroll_period', 'payroll_employee']);
    return { ...db.deductionSettings };
  },

  // ---- site settings (Site Settings page — super admin only) ------------------
  /** Public view of the org-wide settings. In DEMO mode the raw AI API key is
   *  also attached (demo data never leaves the browser) so the settings page
   *  can re-test the stored connection; Postgres never returns it. */
  async getSiteSettings(): Promise<SiteSettings> {
    return {
      project_name: db.siteSettings.project_name,
      company_name: db.siteSettings.company_name,
      logo_url: db.siteSettings.logo_url ?? null,
      theme: db.siteSettings.theme,
      accent: db.siteSettings.accent,
      ai_enabled: db.siteSettings.ai_enabled,
      ai_base_url: db.siteSettings.ai_base_url,
      ai_model: db.siteSettings.ai_model,
      ai_api_key_masked: maskApiKey(db.siteSettings.ai_api_key),
      uniform_renewal_months: db.siteSettings.uniform_renewal_months ?? 6,
      notif_icp_expiry_enabled: db.siteSettings.notif_icp_expiry_enabled ?? true,
      notif_camp_rent_enabled: db.siteSettings.notif_camp_rent_enabled ?? true,
      salary_qualification_hours: db.siteSettings.salary_qualification_hours ?? SALARY_THRESHOLD_HOURS,
      salary_qualification_months: db.siteSettings.salary_qualification_months ?? SALARY_THRESHOLD_MONTHS,
      updated_at: db.siteSettings.updated_at,
      updated_by_name: db.siteSettings.updated_by_name,
    };
  },

  async updateSiteSettings(input: SiteSettingsInput): Promise<SiteSettings> {
    const me = currentProfile();
    if (me?.role !== 'super_admin') {
      throw new Error('Only super admins can change site settings');
    }

    const next = { ...db.siteSettings };

    if (input.project_name !== undefined) {
      const name = input.project_name.trim();
      if (!name) throw new Error('Project name cannot be empty');
      if (name.length > 60) throw new Error('Project name is too long (max 60 characters)');
      next.project_name = name;
    }
    if (input.company_name !== undefined) {
      const name = input.company_name.trim();
      if (!name) throw new Error('Company name cannot be empty');
      if (name.length > 120) throw new Error('Company name is too long (max 120 characters)');
      next.company_name = name;
    }
    // logo: undefined = keep, '' = back to the default mark, else a data:/https: URL
    if (input.logo_url !== undefined) {
      const logo = input.logo_url.trim();
      if (logo === '') {
        next.logo_url = null;
      } else {
        if (!/^(data:image\/|https?:\/\/)/.test(logo)) {
          throw new Error('Logo must be an image file or an http(s) URL');
        }
        if (logo.length > 2_000_000) {
          throw new Error('Logo is too large — use an image under ~1.5 MB');
        }
        next.logo_url = logo;
      }
    }
    if (input.theme !== undefined) {
      if (input.theme !== 'dark' && input.theme !== 'light') throw new Error('Unknown theme');
      next.theme = input.theme;
    }
    if (input.accent !== undefined) {
      if (!['violet', 'emerald', 'amber', 'rose'].includes(input.accent)) {
        throw new Error('Unknown accent color');
      }
      next.accent = input.accent;
    }
    if (input.ai_base_url !== undefined) {
      const url = input.ai_base_url.trim().replace(/\/+$/, '');
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error();
      } catch {
        throw new Error('AI base URL must be a valid http(s) URL, e.g. https://api.openai.com/v1');
      }
      next.ai_base_url = url;
    }
    if (input.ai_model !== undefined) {
      const model = input.ai_model.trim();
      if (!model) throw new Error('AI model cannot be empty');
      next.ai_model = model;
    }
    // write-only key: undefined = keep the stored key, '' = clear it
    if (input.ai_api_key !== undefined) {
      const key = input.ai_api_key.trim();
      if (key.includes('•')) {
        throw new Error('That looks like a masked key — paste the full API key or leave the field empty');
      }
      next.ai_api_key = key;
    }
    if (input.ai_enabled !== undefined) {
      if (input.ai_enabled && !next.ai_api_key) {
        throw new Error('Save an API key before enabling the AI assistant');
      }
      next.ai_enabled = input.ai_enabled;
    }
    // uniform / material renewal duration (months, 1–60)
    if (input.uniform_renewal_months !== undefined) {
      const months = Math.round(input.uniform_renewal_months);
      if (!Number.isFinite(months) || months < 1 || months > 60) {
        throw new Error('Uniform renewal duration must be between 1 and 60 months');
      }
      next.uniform_renewal_months = months;
    }
    // popup alert switches — each patches independently (20261231)
    if (input.notif_icp_expiry_enabled !== undefined) {
      next.notif_icp_expiry_enabled = input.notif_icp_expiry_enabled;
    }
    if (input.notif_camp_rent_enabled !== undefined) {
      next.notif_camp_rent_enabled = input.notif_camp_rent_enabled;
    }
    // salary qualification rule (20270102b) — hours 1–99999, months 1–60
    if (input.salary_qualification_hours !== undefined) {
      const hours = Math.round(input.salary_qualification_hours);
      if (!Number.isFinite(hours) || hours < 1 || hours > 99999) {
        throw new Error('Salary qualification hours must be between 1 and 99999');
      }
      next.salary_qualification_hours = hours;
    }
    if (input.salary_qualification_months !== undefined) {
      const months = Math.round(input.salary_qualification_months);
      if (!Number.isFinite(months) || months < 1 || months > 60) {
        throw new Error('Salary qualification months must be between 1 and 60');
      }
      next.salary_qualification_months = months;
    }

    db.siteSettings = {
      ...next,
      updated_at: nowISO(),
      updated_by_name: me?.name ?? null,
    };
    saveAndEmit(['site_settings']);
    return this.getSiteSettings();
  },

  async getTradeRateHistory(tradeId: string): Promise<TradeRate[]> {
    return rateHistoryOf(db, tradeId);
  },

  async createTrade(input: TradeInput): Promise<Trade> {
    const name = input.name.trim();
    if (!name) throw new Error('Trade name is required');
    const me = currentProfile();
    const branchId = input.branch_id ?? null;
    // branch ownership: super admins may create the org-wide shared book or
    // any branch's trade; normal admins only inside their granted branches
    if (me?.role !== 'super_admin') {
      if (!branchId || !(myBranchAllowance()?.has(branchId) ?? false)) {
        throw new Error('Pick one of your granted branches for this trade');
      }
    } else if (branchId && !db.branches.some((b) => b.id === branchId)) {
      throw new Error('Branch not found');
    }
    // the SAME trade name may exist in DIFFERENT branches (each with its own
    // rate book) — but never twice within the same book
    if (db.trades.some((t) =>
      t.name.trim().toLowerCase() === name.toLowerCase()
      && (t.branch_id ?? null) === branchId)) {
      throw new Error(
        branchId === null
          ? `A trade named "${name}" already exists in the shared All-Branches book`
          : `A trade named "${name}" already exists in this branch`,
      );
    }
    const cells = new Set(
      input.rates
        .filter((r) => Number.isFinite(r.hourly_rate) && r.hourly_rate >= 0)
        .map((r) => `${r.salary_role}:${r.experience_tier}`),
    );
    const activate = input.is_active ?? true;
    if (activate && cells.size < 6) {
      throw new Error('Configure all six rate cells (3 salary roles × 2 experience tiers) before activating the trade');
    }
    const branchLabel = branchId
      ? ` (branch: ${db.branches.find((b) => b.id === branchId)?.name ?? 'unknown'})`
      : ' (All Branches)';
    const trade: Trade = {
      id: uid(), name, branch_id: branchId,
      description: input.description?.trim() || null,
      is_active: activate, created_at: nowISO(), updated_at: nowISO(),
    };
    db.trades.push(trade);
    input.rates.forEach((r) => {
      if (!Number.isFinite(r.hourly_rate) || r.hourly_rate < 0) return;
      db.tradeRates.push({
        id: uid(), trade_id: trade.id, salary_role: r.salary_role,
        experience_tier: r.experience_tier, hourly_rate: round2(r.hourly_rate),
        // the FIRST rate set covers all history (mirrors create_trade RPC) —
        // past attendance of assigned employees finds a rate immediately
        effective_from: '1970-01-01', effective_to: null,
        created_by: me?.id ?? null, created_at: nowISO(),
      });
    });
    db.tradeRateAudit.push({
      id: uid(), period_id: null, trade_id: trade.id, action: 'create',
      actor_id: me?.id ?? null, actor_name: me?.name ?? null,
      details: `Trade "${trade.name}"${branchLabel} created with ${cells.size} rate cells`,
      created_at: nowISO(),
    });
    saveAndEmit(['trades', 'trade_rate_history']);
    return { ...trade };
  },

  async updateTrade(tradeId: string, input: { name: string; description: string | null; is_active: boolean; branch_id?: string | null }): Promise<void> {
    const trade = db.trades.find((t) => t.id === tradeId);
    if (!trade) throw new Error('Trade not found');
    const me = currentProfile();
    // normal admins edit only their granted branches' trades — never the
    // shared All-Branches book and never another branch's book
    if (me?.role !== 'super_admin') {
      if (!canManageTrade(trade)) {
        throw new Error('You can only edit trades of your granted branches');
      }
    }
    const name = input.name.trim();
    if (!name) throw new Error('Trade name is required');
    // branch move (super admin only): keep the trade inside a real branch
    // (or hand it to the shared book)
    let nextBranch = trade.branch_id;
    if (input.branch_id !== undefined && me?.role === 'super_admin') {
      if (input.branch_id && !db.branches.some((b) => b.id === input.branch_id)) {
        throw new Error('Branch not found');
      }
      nextBranch = input.branch_id;
    }
    if (db.trades.some((t) =>
      t.name.trim().toLowerCase() === name.toLowerCase()
      && t.id !== tradeId
      && (t.branch_id ?? null) === nextBranch)) {
      throw new Error(
        nextBranch === null
          ? `A trade named "${name}" already exists in the shared All-Branches book`
          : `A trade named "${name}" already exists in this branch`,
      );
    }
    trade.name = name;
    trade.description = input.description?.trim() || null;
    trade.is_active = input.is_active;
    trade.branch_id = nextBranch;
    trade.updated_at = nowISO();
    saveAndEmit(['trades']);
  },

  async saveTradeRates(tradeId: string, rates: TradeRateInput[], effectiveFrom: string): Promise<void> {
    const trade = db.trades.find((t) => t.id === tradeId);
    if (!trade) throw new Error('Trade not found');
    // rate books are branch-owned: a normal admin may only re-price the trades
    // of their granted branches (the shared book = super admin only)
    if (!canManageTrade(trade)) {
      throw new Error('You can only change rates of trades in your granted branches');
    }
    if (rates.length === 0) return;
    const me = currentProfile();
    if (effectiveFrom < localTodayYMD() && me?.role !== 'super_admin') {
      throw new Error('Only super admins can backdate rate changes');
    }
    rates.forEach((r) => {
      if (!Number.isFinite(r.hourly_rate) || r.hourly_rate < 0) {
        throw new Error('Hourly rate must be 0 or more');
      }
    });
    applyTradeRates(db, tradeId, rates, effectiveFrom, me?.id ?? null);
    rates.forEach((r) => {
      db.tradeRateAudit.push({
        id: uid(), period_id: null, trade_id: tradeId, action: 'rate_change',
        actor_id: me?.id ?? null, actor_name: me?.name ?? null,
        details: `${r.salary_role}/${r.experience_tier} = ${round2(r.hourly_rate)} AED/h effective ${effectiveFrom}`,
        created_at: nowISO(),
      });
    });
    saveAndEmit(['trade_rate_history', 'payroll_period', 'payroll_employee']);
  },

  // ---- CUSTOM RATES (Trade / Ded Management → Custom Rates tab, 20270104) ---
  /** Active custom rate overrides: in force today (open or capped by a
   *  future-scheduled change) plus future-scheduled ones. When an employee id
   *  is given only theirs are returned. Trade names resolved here; employee
   *  names are resolved by the caller (permission-scoped). */
  async listEmployeeTradeRates(employeeId?: string | null): Promise<EmployeeTradeRate[]> {
    const today = localTodayYMD();
    return db.employeeTradeRates
      .filter((r) => (r.effective_to == null || r.effective_to >= today)
        && (employeeId == null || r.employee_id === employeeId))
      .map((r) => ({
        id: r.id,
        employee_id: r.employee_id,
        trade_id: r.trade_id,
        trade_name: db.trades.find((t) => t.id === r.trade_id)?.name ?? 'Unknown trade',
        hourly_rate: r.hourly_rate,
        effective_from: r.effective_from,
        effective_to: r.effective_to,
        created_at: r.created_at,
      }));
  },

  /** Add a custom rate card / change the rate (closes the previous period,
   *  exactly like saveTradeRates — historical payroll keeps its price). */
  async upsertEmployeeTradeRate(input: EmployeeTradeRateInput): Promise<void> {
    const emp = db.employees.find((e) => e.id === input.employee_id && e.status !== 'deleted');
    if (!emp) throw new Error('Employee not found');
    const trade = db.trades.find((t) => t.id === input.trade_id);
    if (!trade) throw new Error('Trade not found');
    if (!Number.isFinite(input.hourly_rate) || input.hourly_rate < 0) {
      throw new Error('Hourly rate must be 0 or more');
    }
    const eff = input.effective_from || localTodayYMD();
    const me = currentProfile();
    if (eff < localTodayYMD() && me?.role !== 'super_admin') {
      throw new Error('Only super admins can backdate custom rate changes');
    }

    // a rate scheduled for exactly this date replaces the old one
    db.employeeTradeRates = db.employeeTradeRates.filter(
      (r) => !(r.employee_id === input.employee_id && r.trade_id === input.trade_id
        && r.effective_from === eff),
    );
    // a strictly future-scheduled rate caps the new period (it wins from its date)
    const cap = db.employeeTradeRates
      .filter((r) => r.employee_id === input.employee_id && r.trade_id === input.trade_id
        && r.effective_from > eff)
      .map((r) => r.effective_from)
      .sort()[0];
    // close the currently open period the day before the new effective date
    db.employeeTradeRates.forEach((r) => {
      if (r.employee_id === input.employee_id && r.trade_id === input.trade_id
        && r.effective_from < eff
        && (r.effective_to == null || r.effective_to >= eff)) {
        r.effective_to = addDaysStr(eff, -1);
      }
    });
    db.employeeTradeRates.push({
      id: uid(),
      employee_id: input.employee_id,
      trade_id: input.trade_id,
      hourly_rate: round2(input.hourly_rate),
      effective_from: eff,
      effective_to: cap ? addDaysStr(cap, -1) : null,
      created_by: me?.id ?? null,
      created_at: nowISO(),
    });
    db.payrollAudit.push({
      id: uid(), period_id: null, trade_id: input.trade_id, action: 'custom_rate',
      actor_id: me?.id ?? null, actor_name: me?.name ?? null,
      details: `Custom rate ${round2(input.hourly_rate)} AED/h for ${emp.full_name} — ${trade.name}`
        + ` effective ${eff}`,
      created_at: nowISO(),
    });
    // DRAFT salary sheets recalculate on their next view (same tables a trade
    // rate change bumps)
    saveAndEmit(['employee_trade_rate', 'payroll_period', 'payroll_employee']);
  },

  /** Remove a custom rate card — future periods are deleted outright, a
   *  period already in force is end-dated yesterday: past payroll keeps its
   *  price and the employee rejoins the GLOBAL grid from today. */
  async deleteEmployeeTradeRate(employeeId: string, tradeId: string): Promise<void> {
    const emp = db.employees.find((e) => e.id === employeeId);
    const trade = db.trades.find((t) => t.id === tradeId);
    const me = currentProfile();
    const today = localTodayYMD();
    db.employeeTradeRates = db.employeeTradeRates.filter(
      (r) => !(r.employee_id === employeeId && r.trade_id === tradeId
        && r.effective_from >= today),
    );
    db.employeeTradeRates.forEach((r) => {
      if (r.employee_id === employeeId && r.trade_id === tradeId
        && r.effective_from < today && r.effective_to == null) {
        r.effective_to = addDaysStr(today, -1);
      }
    });
    db.payrollAudit.push({
      id: uid(), period_id: null, trade_id: tradeId, action: 'custom_rate',
      actor_id: me?.id ?? null, actor_name: me?.name ?? null,
      details: `Custom rate removed for ${emp?.full_name ?? 'employee'} — ${trade?.name ?? 'trade'}`
        + ' (global rate grid applies from today; past payroll keeps its price)',
      created_at: nowISO(),
    });
    saveAndEmit(['employee_trade_rate', 'payroll_period', 'payroll_employee']);
  },

  async getEmployeeSalaryEligibility(employeeId: string, asOfDate?: string): Promise<SalaryEligibility> {
    return calcEligibility(db, employeeId, asOfDate);
  },

  async getEmployeeSalaryHistory(employeeId: string): Promise<EmployeeSalaryAssignment[]> {
    return assignmentHistoryOf(db, employeeId);
  },

  async getSalarySheet(year: number, month: number): Promise<SalarySheetReport> {
    // drafts stay live: attendance edits recalculate on every view
    return buildSalarySheet(db, year, month, (y, m) => {
      refreshPayrollPeriod(db, y, m, currentProfile()?.id ?? null, uid);
    });
  },

  async generatePayroll(year: number, month: number): Promise<void> {
    refreshPayrollPeriod(db, year, month, currentProfile()?.id ?? null, uid);
    saveAndEmit(['payroll_period', 'payroll_employee']);
  },

  async updatePayrollAdjustment(payrollEmployeeId: string, input: PayrollAdjustmentInput): Promise<void> {
    const pe = db.payrollEmployees.find((x) => x.id === payrollEmployeeId);
    if (!pe) throw new Error('Payroll employee not found');
    if (pe.payment_status === 'paid') {
      throw new Error('This employee is already marked paid — reopen the payroll to correct it');
    }
    if (!Number.isFinite(input.advance) || input.advance < 0) throw new Error('Advance must be 0 or more');
    if (!Number.isFinite(input.deduction) || input.deduction < 0) throw new Error('Deduction must be 0 or more');
    pe.advance = round2(input.advance);
    pe.deduction = round2(input.deduction);
    pe.notes = input.notes?.trim() || null;
    // THE PAYROLL PAGE VALUE HAS PRIORITY: a hand-entered absent deduction is
    // stored as the ACTUAL amount (flagged) and survives every recalculation;
    // absent_auto returns it to the configured rule. Omitted → untouched.
    if (input.absent_deduction != null) {
      if (!Number.isFinite(input.absent_deduction) || input.absent_deduction < 0) {
        throw new Error('Absent deduction must be 0 or more');
      }
      pe.absent_deduction = round2(input.absent_deduction);
      pe.absent_deduction_edited = true;
    } else if (input.absent_auto) {
      const period = db.payrollPeriods.find((p) => p.id === pe.payroll_period_id);
      pe.absent_deduction = period
        ? absentDeductionOf(db, pe.employee_id, period.year, period.month)
        : pe.absent_deduction;
      pe.absent_deduction_edited = false;
    }
    // net = gross − advance − manual deduction − the EFFECTIVE absent
    // deduction (rule-computed, or the value edited here — which wins)
    // (rows persisted before the absent-deduction feature heal to 0)
    pe.net_salary = round2(
      pe.gross_salary - pe.advance - pe.deduction - (pe.absent_deduction ?? 0),
    );
    saveAndEmit(['payroll_period', 'payroll_employee']);
  },

  async finalizePayroll(payrollPeriodId: string): Promise<void> {
    const me = currentProfile();
    if (me?.role !== 'super_admin') throw new Error('Access denied');
    const period = db.payrollPeriods.find((p) => p.id === payrollPeriodId);
    if (!period) throw new Error('Payroll period not found');
    if (period.status === 'finalized') throw new Error('Payroll is already finalized');
    period.status = 'finalized';
    period.finalized_by = me.id;
    period.finalized_at = nowISO();
    db.payrollAudit.push({
      id: uid(), period_id: period.id, trade_id: null, action: 'finalize',
      actor_id: me.id, actor_name: me.name,
      details: `Payroll ${period.year}/${period.month} finalized — calculation locked`,
      created_at: nowISO(),
    });
    saveAndEmit(['payroll_period', 'payroll_employee']);
  },

  async reopenPayroll(payrollPeriodId: string, reason: string): Promise<void> {
    const me = currentProfile();
    if (me?.role !== 'super_admin') throw new Error('Access denied');
    if (!reason.trim()) throw new Error('A reason is required to reopen a payroll period');
    const period = db.payrollPeriods.find((p) => p.id === payrollPeriodId);
    if (!period) throw new Error('Payroll period not found');
    if (period.status !== 'finalized') throw new Error('Payroll is not finalized');

    const pes = db.payrollEmployees.filter((pe) => pe.payroll_period_id === period.id);
    const totals = `employees=${pes.length}, gross=${round2(pes.reduce((n, p) => n + p.gross_salary, 0))}` +
      `, advances=${round2(pes.reduce((n, p) => n + p.advance, 0))}` +
      `, deductions=${round2(pes.reduce((n, p) => n + p.deduction + (p.absent_deduction ?? 0), 0))}` +
      `, net=${round2(pes.reduce((n, p) => n + p.net_salary, 0))}` +
      `, paid=${pes.filter((p) => p.payment_status === 'paid').length}`;

    period.status = 'draft';
    period.finalized_by = null;
    period.finalized_at = null;
    db.payrollAudit.push({
      id: uid(), period_id: period.id, trade_id: null, action: 'reopen',
      actor_id: me.id, actor_name: me.name,
      details: `Reopened: ${reason.trim()} — previous snapshot: ${totals}`,
      created_at: nowISO(),
    });
    saveAndEmit(['payroll_period', 'payroll_employee']);
  },

  /** Salary Sheet edit-mode save — the sheet record has priority (mirrors
   *  update_salary_sheet_row RPC). */
  async updateSalarySheetRow(input: SalarySheetRowUpdate): Promise<void> {
    const me = currentProfile();
    applySalarySheetRow(db, input, me?.id ?? null, me?.name ?? null, uid);
    saveAndEmit(['payroll_period', 'payroll_employee', 'employee', 'employee_salary_assignment', 'trades']);
  },

  /** Return a hand-edited settlement to automatic calculation (draft only). */
  async resetPayrollEmployeeAuto(payrollEmployeeId: string): Promise<void> {
    const me = currentProfile();
    resetPayrollEmployeeAuto(db, payrollEmployeeId, me?.id ?? null, me?.name ?? null, uid);
    saveAndEmit(['payroll_period', 'payroll_employee']);
  },

  // ---- advance book (the advance ledger — mirrors the 20261113e RPCs) -----

  async getAdvanceBook(): Promise<AdvanceBookReport> {
    const report = buildAdvanceBook(db);
    const allowedSites = mySiteAllowance();
    if (allowedSites === null) return report;
    // BRANCH-SCOPED LEDGER — a normal admin only sees the advance records of
    // employees working at one of their GRANTED sites (branch sites + direct
    // assignments); another branch's ledger never leaks in
    const scopeEmpIds = new Set(
      db.employees
        .filter((e) => e.current_site_id !== null && allowedSites.has(e.current_site_id))
        .map((e) => e.id),
    );
    const records = report.records.filter((r) => scopeEmpIds.has(r.employee_id));
    // totals recomputed from the scoped records (due / overdue / cleared)
    const totals: AdvanceBookTotals = {
      due_count: 0, due_amount: 0, overdue_count: 0, overdue_amount: 0,
      cleared_count: 0, cleared_amount: 0,
    };
    records.forEach((r) => {
      if (r.cleared) {
        totals.cleared_count += 1;
        totals.cleared_amount += r.amount;
      } else {
        totals.due_count += 1;
        totals.due_amount += r.amount;
        if (r.overdue) {
          totals.overdue_count += 1;
          totals.overdue_amount += r.amount;
        }
      }
    });
    return { records, totals };
  },

  async saveAdvanceRecord(input: AdvanceRecordInput): Promise<void> {
    const me = currentProfile();
    const emp = db.employees.find((e) => e.id === input.employee_id && e.status !== 'deleted');
    if (!emp) throw new Error('Employee not found');
    if (emp.status === 'cancelled') {
      throw new Error('This employee is cancelled — restore them before adding advances');
    }
    if (!Number.isFinite(input.amount) || input.amount <= 0) {
      throw new Error('Advance amount must be greater than 0');
    }
    if (!Number.isInteger(input.cut_year) || !Number.isInteger(input.cut_month)
      || input.cut_month < 1 || input.cut_month > 12) {
      throw new Error('A valid cut month is required');
    }
    const note = input.note?.trim() || null;
    const monthName = (y: number, m: number): string =>
      `${MONTH_NAMES[m - 1]} ${y}`;

    if (input.id) {
      const old = db.advanceRecords.find((r) => r.id === input.id);
      if (!old) throw new Error('Advance record not found');
      if (old.employee_id !== input.employee_id) {
        throw new Error('An advance record cannot move to another employee — delete it and add a new one');
      }
      // only DUE records can be edited (cleared = recovered by a paid salary)
      const oldPeriod = db.payrollPeriods.find(
        (p) => p.year === old.cut_year && p.month === old.cut_month);
      const oldRow = oldPeriod
        ? db.payrollEmployees.find((x) => x.payroll_period_id === oldPeriod.id
          && x.employee_id === old.employee_id)
        : undefined;
      if (old.applied_amount > 0 && oldRow?.payment_status === 'paid') {
        throw new Error(`This advance is already cleared — the ${monthName(old.cut_year, old.cut_month)} salary was paid. Add a new record instead.`);
      }
      const oldYm = { y: old.cut_year, m: old.cut_month, a: old.amount };
      old.amount = round2(input.amount);
      old.given_date = input.given_date;
      old.cut_year = input.cut_year;
      old.cut_month = input.cut_month;
      old.note = note;
      old.applied_amount = 0;                    // re-marked by the sync below
      old.updated_at = nowISO();
      syncAdvanceBookPeriod(db, oldYm.y, oldYm.m);
      syncAdvanceBookPeriod(db, input.cut_year, input.cut_month);
      db.payrollAudit.push({
        id: uid(), period_id: db.payrollPeriods.find(
          (p) => p.year === input.cut_year && p.month === input.cut_month)?.id ?? null,
        trade_id: null, action: 'advance_edit', actor_id: me?.id ?? null, actor_name: me?.name ?? null,
        details: `Advance book: record of ${emp.full_name} (${emp.employee_code}) updated — `
          + `${oldYm.a} (${monthName(oldYm.y, oldYm.m)}) → ${round2(input.amount)} `
          + `(${monthName(input.cut_year, input.cut_month)})`,
        created_at: nowISO(),
      });
    } else {
      db.advanceRecords.push({
        id: uid(),
        employee_id: input.employee_id,
        amount: round2(input.amount),
        given_date: input.given_date,
        cut_year: input.cut_year,
        cut_month: input.cut_month,
        applied_amount: 0,
        note,
        source_period_id: null,
        created_by: me?.id ?? null,
        created_at: nowISO(),
        updated_at: nowISO(),
      });
      syncAdvanceBookPeriod(db, input.cut_year, input.cut_month);
      db.payrollAudit.push({
        id: uid(), period_id: db.payrollPeriods.find(
          (p) => p.year === input.cut_year && p.month === input.cut_month)?.id ?? null,
        trade_id: null, action: 'advance_add', actor_id: me?.id ?? null, actor_name: me?.name ?? null,
        details: `Advance book: ${round2(input.amount)} given to ${emp.full_name} `
          + `(${emp.employee_code}) — cutting from ${monthName(input.cut_year, input.cut_month)}`,
        created_at: nowISO(),
      });
    }
    saveAndEmit(['advance_record', 'payroll_period', 'payroll_employee', 'payroll_audit']);
  },

  async deleteAdvanceRecord(id: string): Promise<void> {
    const me = currentProfile();
    const old = db.advanceRecords.find((r) => r.id === id);
    if (!old) throw new Error('Advance record not found');
    const oldPeriod = db.payrollPeriods.find(
      (p) => p.year === old.cut_year && p.month === old.cut_month);
    const oldRow = oldPeriod
      ? db.payrollEmployees.find((x) => x.payroll_period_id === oldPeriod.id
        && x.employee_id === old.employee_id)
      : undefined;
    if (old.applied_amount > 0 && oldRow?.payment_status === 'paid') {
      throw new Error(`This advance is already cleared — the ${MONTH_NAMES[old.cut_month - 1]} ${old.cut_year} salary was paid. Cleared records are kept as history.`);
    }
    const emp = db.employees.find((e) => e.id === old.employee_id);
    db.advanceRecords = db.advanceRecords.filter((r) => r.id !== id);
    syncAdvanceBookPeriod(db, old.cut_year, old.cut_month);
    db.payrollAudit.push({
      id: uid(), period_id: oldPeriod?.id ?? null,
      trade_id: null, action: 'advance_delete', actor_id: me?.id ?? null, actor_name: me?.name ?? null,
      details: `Advance book: record of ${emp?.full_name ?? 'Unknown employee'} `
        + `(${emp?.employee_code ?? '—'}) deleted — ${old.amount} `
        + `(${MONTH_NAMES[old.cut_month - 1]} ${old.cut_year})`,
      created_at: nowISO(),
    });
    saveAndEmit(['advance_record', 'payroll_period', 'payroll_employee', 'payroll_audit']);
  },

  async markPayrollPaid(
    payrollEmployeeId: string,
    input: PayrollAdjustmentInput & { paid?: boolean },
  ): Promise<void> {
    const me = currentProfile();
    const pe = db.payrollEmployees.find((x) => x.id === payrollEmployeeId);
    if (!pe) throw new Error('Payroll employee not found');
    if (pe.payment_status === 'paid') throw new Error('Already marked paid');
    const period = db.payrollPeriods.find((p) => p.id === pe.payroll_period_id);
    if (!period) throw new Error('Payroll period not found');
    // the ONLY requirement: the employee actually has a salary this month
    // (marking paid no longer requires a finalized period)
    if (!(pe.gross_salary > 0)) {
      throw new Error('No salary calculated for this employee this month');
    }
    // optional last-second adjustment values from the payment dialog
    if (input.advance != null || input.deduction != null || input.notes != null) {
      await this.updatePayrollAdjustment(payrollEmployeeId, {
        advance: input.advance ?? pe.advance,
        deduction: input.deduction ?? pe.deduction,
        notes: input.notes ?? pe.notes,
      });
    }
    pe.payment_status = 'paid';
    pe.paid_at = nowISO();
    pe.paid_by = me?.id ?? null;
    const paidEmp = db.employees.find((x) => x.id === pe.employee_id);
    db.payrollAudit.push({
      id: uid(), period_id: period.id, trade_id: null, action: 'payment',
      actor_id: me?.id ?? null, actor_name: me?.name ?? null,
      details: `${paidEmp ? `${paidEmp.full_name} (${paidEmp.employee_code})` : 'Unknown employee'} marked paid`,
      created_at: nowISO(),
    });
    saveAndEmit(['payroll_period', 'payroll_employee']);
  },

  /** Revert a payment — INSTANT toggle on the Payroll page (no confirmation
   *  dialog). Reason optional (defaults to an audit note); permission mirrors
   *  marking paid — still audited (mirrors the relaxed
   *  unmark_employee_salary_paid RPC in 20261113c). */
  async unmarkPayrollPaid(payrollEmployeeId: string, reason?: string): Promise<void> {
    const me = currentProfile();
    const pe = db.payrollEmployees.find((x) => x.id === payrollEmployeeId);
    if (!pe) throw new Error('Payroll employee not found');
    if (pe.payment_status !== 'paid') throw new Error('This salary is not marked paid');
    const period = db.payrollPeriods.find((p) => p.id === pe.payroll_period_id);
    pe.payment_status = 'unpaid';
    pe.paid_at = null;
    pe.paid_by = null;
    const unpaidEmp = db.employees.find((x) => x.id === pe.employee_id);
    db.payrollAudit.push({
      id: uid(), period_id: period?.id ?? null, trade_id: null, action: 'unpayment',
      actor_id: me?.id ?? null, actor_name: me?.name ?? null,
      details: `${unpaidEmp ? `${unpaidEmp.full_name} (${unpaidEmp.employee_code})` : 'Unknown employee'} reverted to unpaid — reason: ${reason?.trim() || 'Unmarked from the Payroll page'}`,
      created_at: nowISO(),
    });
    saveAndEmit(['payroll_period', 'payroll_employee']);
  },

  /** Bulk-save ONE site's approved TIME CARD hours (mirrors the
   *  save_site_time_card_hours RPC in 20261113d). Entries with hours
   *  null/undefined are removed. A NEGATIVE total difference (time card <
   *  attendance) is carried to the NEXT month's advance with a note. */
  async saveSiteTimeCardHours(
    payrollPeriodId: string,
    siteId: string,
    entries: SiteTimeCardEntry[],
  ): Promise<void> {
    const me = currentProfile();
    const period = db.payrollPeriods.find((p) => p.id === payrollPeriodId);
    if (!period) throw new Error('Payroll period not found');
    const site = db.sites.find((s) => s.id === siteId);
    if (!site) throw new Error('Site not found');

    let saved = 0;
    let cleared = 0;
    entries.forEach((en) => {
      const pe = db.payrollEmployees.find(
        (x) => x.payroll_period_id === payrollPeriodId && x.employee_id === en.employee_id,
      );
      if (!pe) throw new Error('Employee is not part of this payroll period');
      if (en.hours == null) {
        const before = db.payrollTimeCards.length;
        db.payrollTimeCards = db.payrollTimeCards.filter(
          (tc) => !(tc.payroll_period_id === payrollPeriodId
            && tc.site_id === siteId && tc.employee_id === en.employee_id),
        );
        if (db.payrollTimeCards.length !== before) cleared += 1;
        return;
      }
      if (!Number.isFinite(en.hours) || en.hours < 0) {
        throw new Error('Time card hours must be 0 or more');
      }
      const existing = db.payrollTimeCards.find(
        (tc) => tc.payroll_period_id === payrollPeriodId
          && tc.site_id === siteId && tc.employee_id === en.employee_id,
      );
      const hours = round2(en.hours);
      if (existing) {
        existing.time_card_hours = hours;
        existing.updated_at = nowISO();
        existing.updated_by = me?.id ?? null;
      } else {
        db.payrollTimeCards.push({
          id: uid(),
          payroll_period_id: payrollPeriodId,
          site_id: siteId,
          employee_id: en.employee_id,
          time_card_hours: hours,
          carryover_applied: 0,
          updated_at: nowISO(),
          updated_by: me?.id ?? null,
        });
      }
      saved += 1;
    });

    if (saved > 0 || cleared > 0) {
      db.payrollAudit.push({
        id: uid(), period_id: payrollPeriodId, trade_id: null, action: 'time_card',
        actor_id: me?.id ?? null, actor_name: me?.name ?? null,
        details: `Time card hours for ${site.name} — ${saved} saved, ${cleared} cleared`,
        created_at: nowISO(),
      });
    }

    // ---- CARRYOVER — a NEGATIVE total difference is recovered from the NEXT
    //      month's salary. It is stored as a NORMAL ADVANCE BOOK RECORD
    //      (source = this period, DEFAULT CUT = the very next month, note =
    //      the calculation) and syncAdvanceBookPeriod folds it into the cut
    //      month's Advance column. Idempotent: the record is matched by
    //      (source period, employee) — re-saving only updates amount + note;
    //      a cut month the user RESCHEDULED to a later month is preserved ---
    const nextY = period.month === 12 ? period.year + 1 : period.year;
    const nextM = period.month === 12 ? 1 : period.month + 1;
    const monthName = MONTH_NAMES[period.month - 1].slice(0, 3);   // 'Oct' — same short form as the SQL side
    const nextMonthName = `${MONTH_NAMES[nextM - 1].slice(0, 3)} ${nextY}`;
    const affectedIds = [...new Set(entries.map((en) => en.employee_id))];

    affectedIds.forEach((employeeId) => {
      const pe = db.payrollEmployees.find(
        (x) => x.payroll_period_id === payrollPeriodId && x.employee_id === employeeId,
      );
      if (!pe) return;
      const tcs = db.payrollTimeCards.filter(
        (tc) => tc.payroll_period_id === payrollPeriodId && tc.employee_id === employeeId,
      );

      // total difference across ALL of the employee's entries this period
      let extra = 0;
      let tcHours = 0;
      tcs.forEach((tc) => {
        const siteRow = db.payrollSites.find(
          (s) => s.payroll_employee_id === pe.id && s.site_id === tc.site_id,
        );
        const siteHours = siteRow?.total_hours ?? 0;
        const rate = siteHours > 0
          ? (siteRow?.gross_salary ?? 0) / siteHours
          : (pe.total_hours > 0 ? pe.gross_salary / pe.total_hours : 0);
        extra += (tc.time_card_hours - siteHours) * rate;
        tcHours += tc.time_card_hours;
      });
      extra = round2(extra);
      const needed = extra < 0 ? round2(-extra) : 0;

      // the carryover record of THIS source period + employee (if any)
      const rec = db.advanceRecords.find(
        (r) => r.source_period_id === payrollPeriodId && r.employee_id === employeeId,
      );
      // nothing to carry over and no record → done
      if (needed === 0 && !rec) return;
      // idempotent no-op: the record already says exactly this
      if (rec && rec.amount === needed && rec.cut_year === nextY && rec.cut_month === nextM) return;

      // a CLEARED record (its cut month's salary was paid with it folded in)
      // is history — the time card cannot rewrite a paid salary
      if (rec && rec.applied_amount > 0) {
        const cutPeriod = db.payrollPeriods.find(
          (p) => p.year === rec.cut_year && p.month === rec.cut_month);
        const cutRow = cutPeriod
          ? db.payrollEmployees.find(
              (x) => x.payroll_period_id === cutPeriod.id && x.employee_id === employeeId)
          : undefined;
        if (cutRow?.payment_status === 'paid') {
          throw new Error(
            `The carryover advance was already cleared — the ${MONTH_NAMES[rec.cut_month - 1]} ${rec.cut_year} salary was paid. Add a new advance record instead.`,
          );
        }
      }

      const emp = db.employees.find((x) => x.id === employeeId);
      const who = emp ? `${emp.full_name} (${emp.employee_code})` : 'Unknown employee';

      if (needed === 0) {
        // the time card now matches the attendance → remove the record
        const cutY = rec!.cut_year;
        const cutM = rec!.cut_month;
        const removedAmount = rec!.amount;
        db.advanceRecords = db.advanceRecords.filter((r) => r.id !== rec!.id);
        syncAdvanceBookPeriod(db, cutY, cutM);
        db.payrollAudit.push({
          id: uid(), period_id: payrollPeriodId, trade_id: null, action: 'time_card_carryover',
          actor_id: me?.id ?? null, actor_name: me?.name ?? null,
          details: `${who} — time card ${round2(tcHours)} h vs attendance ${pe.total_hours} h → matches, carryover record of ${removedAmount} removed from the advance book`,
          created_at: nowISO(),
        });
      } else {
        // the FINAL cut month: the DEFAULT is the very next month; a record
        // the user RESCHEDULED to a later month keeps its cut
        let cutY = nextY;
        let cutM = nextM;
        if (rec && (rec.cut_year !== nextY || rec.cut_month !== nextM)) {
          cutY = rec.cut_year;
          cutM = rec.cut_month;
        } else {
          // ensure NEXT month's payroll period exists (draft) so the record
          // and the advance become visible the moment that month is opened
          const nextPeriod = db.payrollPeriods.find((p) => p.year === nextY && p.month === nextM);
          if (!nextPeriod) {
            db.payrollPeriods.push({
              id: uid(), year: nextY, month: nextM, status: 'draft',
              created_by: me?.id ?? null, finalized_by: null, finalized_at: null,
              created_at: nowISO(),
            });
          } else if (nextPeriod.status === 'finalized') {
            throw new Error(
              `The ${nextMonthName} payroll is already finalized — reopen it before changing time card carryovers`,
            );
          }
        }
        const cutName = `${MONTH_NAMES[cutM - 1].slice(0, 3)} ${cutY}`;
        const note = `[Time card ${monthName} ${period.year}] time card ${round2(tcHours)} h vs attendance ${pe.total_hours} h → ${needed} cutting from ${cutName}`;

        if (!rec) {
          db.advanceRecords.push({
            id: uid(),
            employee_id: employeeId,
            amount: needed,
            given_date: new Date().toISOString().slice(0, 10),
            cut_year: cutY,
            cut_month: cutM,
            applied_amount: 0,
            note,
            source_period_id: payrollPeriodId,
            created_by: me?.id ?? null,
            created_at: nowISO(),
            updated_at: nowISO(),
          });
        } else {
          rec.amount = needed;
          rec.note = note;
          rec.applied_amount = 0;
          rec.updated_at = nowISO();
        }
        syncAdvanceBookPeriod(db, cutY, cutM);
        db.payrollAudit.push({
          id: uid(), period_id: payrollPeriodId, trade_id: null, action: 'time_card_carryover',
          actor_id: me?.id ?? null, actor_name: me?.name ?? null,
          details: `${who} — time card ${round2(tcHours)} h vs attendance ${pe.total_hours} h → ${needed} advance book record cutting from ${cutName}`,
          created_at: nowISO(),
        });
      }

      // rebalance the internal tracking so Σ carryover_applied = the scheduled
      // carryover (the advance_record is the source of truth)
      tcs.forEach((tc) => { tc.carryover_applied = 0; });
      if (tcs.length > 0 && needed !== 0) {
        tcs[0].carryover_applied = needed;
      }
    });

    saveAndEmit(['payroll_time_card', 'payroll_period', 'payroll_employee', 'advance_record']);
  },

  // ---- NOC — No Objection Certificates (Automated NOC Preparation PRD) -------
  // Mirrors the noc_* RPCs: draft workflow, immutable finalisation with the
  // NOC-YYYY-NNNN reference numbering, employee + template snapshots, the
  // per-company branding asset library and the generated-document metadata.

  /** Employee directory search for the NOC builder — name / code / passport /
   *  nationality / trade / company (PRD §5 step 4). Active roster only. */
  async searchNocEmployees(query: string): Promise<NocEmployeeSearchRow[]> {
    const q = query.trim().toLowerCase();
    const rows: NocEmployeeSearchRow[] = db.employees
      .filter((e) => e.status === 'active')
      .map((e) => ({
        id: e.id,
        full_name: e.full_name,
        employee_code: e.employee_code,
        trade: (e.trade_id ? db.trades.find((t) => t.id === e.trade_id)?.name : null) ?? e.position,
        nationality: e.nationality,
        company_name: e.company_name,
        passport_number: e.passport_number,
      }));
    if (!q) return rows.slice(0, 50);
    return rows
      .filter((r) => [r.full_name, r.employee_code, r.passport_number, r.nationality, r.trade, r.company_name]
        .some((v) => (v ?? '').toLowerCase().includes(q)))
      .slice(0, 50);
  },

  async listNocTemplates(): Promise<NocTemplate[]> {
    return [...db.nocTemplates].sort((a, b) => a.name.localeCompare(b.name));
  },

  /** Create or update a master template. Every save bumps the version and
   *  appends a noc_template_version row — previously issued NOCs keep the
   *  frozen version they were generated from (PRD §6.4). */
  async saveNocTemplate(input: NocTemplateInput): Promise<NocTemplate> {
    const me = currentProfile();
    const name = (input.name ?? '').trim();
    const subject = (input.subject ?? '').trim();
    const body = (input.body_content ?? '').trim();
    if (!name) throw new Error('Template name is required');
    if (!subject) throw new Error('Subject is required');
    if (!body) throw new Error('Body content is required');
    const company = input.company_id ? db.companies.find((c) => c.id === input.company_id) : undefined;
    if (input.company_id && !company) throw new Error('Issuing company not found');
    const layout = input.layout_config ?? { ...DEFAULT_NOC_LAYOUT };
    const text = (v: string | null | undefined): string | null => {
      const t = (v ?? '').trim();
      return t ? t : null;
    };

    const existing = input.id ? db.nocTemplates.find((t) => t.id === input.id) : undefined;
    if (input.id && !existing) throw new Error('Template not found');

    if (existing) {
      existing.name = name;
      existing.description = text(input.description);
      existing.company_id = company?.id ?? null;
      existing.company_name = company?.name ?? null;
      existing.subject = subject;
      existing.body_content = body;
      existing.closing_content = (input.closing_content ?? '').trim() || 'Thanks & Regards';
      existing.layout_config = { ...layout };
      existing.is_active = input.is_active ?? existing.is_active;
      existing.version += 1;
      existing.updated_at = nowISO();
      existing.created_by_name = existing.created_by_name ?? me?.name ?? null;
      db.nocTemplateVersions.push({
        id: uid(), template_id: existing.id, template_name: existing.name,
        version_number: existing.version,
        subject: existing.subject, body_content: existing.body_content,
        closing_content: existing.closing_content, layout_config: { ...existing.layout_config },
        created_by_name: me?.name ?? null, created_at: nowISO(),
      });
      saveAndEmit(['noc_template', 'noc_template_version']);
      return { ...existing };
    }

    const tpl: NocTemplate = {
      id: uid(), name, description: text(input.description),
      company_id: company?.id ?? null, company_name: company?.name ?? null,
      subject, body_content: body,
      closing_content: (input.closing_content ?? '').trim() || 'Thanks & Regards',
      layout_config: { ...layout },
      is_active: input.is_active ?? true,
      version: 1,
      created_by_name: me?.name ?? null, created_at: nowISO(), updated_at: nowISO(),
    };
    db.nocTemplates.push(tpl);
    db.nocTemplateVersions.push({
      id: uid(), template_id: tpl.id, template_name: tpl.name, version_number: 1,
      subject: tpl.subject, body_content: tpl.body_content, closing_content: tpl.closing_content,
      layout_config: { ...tpl.layout_config },
      created_by_name: me?.name ?? null, created_at: nowISO(),
    });
    saveAndEmit(['noc_template', 'noc_template_version']);
    return { ...tpl };
  },

  async listNocTemplateVersions(templateId: string): Promise<NocTemplateVersion[]> {
    return db.nocTemplateVersions
      .filter((v) => v.template_id === templateId)
      .sort((a, b) => b.version_number - a.version_number);
  },

  async listNocCompanyAssets(companyId: string): Promise<NocCompanyAsset[]> {
    return db.nocAssets
      .filter((a) => a.company_id === companyId)
      .map((a) => ({
        ...a,
        company_name: db.companies.find((c) => c.id === companyId)?.name ?? a.company_name,
      }))
      .sort((a, b) => a.asset_type.localeCompare(b.asset_type) || a.asset_name.localeCompare(b.asset_name));
  },

  /** Save / update one branding asset. Setting a new default clears the
   *  previous default of the SAME company + type (one default per kind). */
  async saveNocCompanyAsset(input: {
    id?: string;
    company_id: string;
    asset_type: NocCompanyAsset['asset_type'];
    asset_name: string;
    storage_path: string;
    data_url?: string | null;
    mime_type: string;
    is_default?: boolean;
    is_active?: boolean;
  }): Promise<NocCompanyAsset> {
    const company = db.companies.find((c) => c.id === input.company_id);
    if (!company) throw new Error('Company not found');
    const name = (input.asset_name ?? '').trim();
    if (!name) throw new Error('Asset name is required');
    const existing = input.id ? db.nocAssets.find((a) => a.id === input.id) : undefined;
    if (input.id && !existing) throw new Error('Asset not found');

    if (existing) {
      existing.asset_name = name;
      existing.is_active = input.is_active ?? existing.is_active;
      if (input.data_url) existing.data_url = input.data_url;
      if (input.storage_path) existing.storage_path = input.storage_path;
      existing.mime_type = input.mime_type || existing.mime_type;
      if (input.is_default) {
        db.nocAssets
          .filter((a) => a.company_id === existing.company_id && a.asset_type === existing.asset_type)
          .forEach((a) => { a.is_default = a.id === existing.id; });
      }
      saveAndEmit(['noc_company_asset']);
      return { ...existing };
    }

    const asset: NocCompanyAsset = {
      id: uid(), company_id: input.company_id, company_name: company.name,
      asset_type: input.asset_type, asset_name: name,
      storage_path: input.storage_path || `demo://${input.company_id}/${input.asset_type}/${uid()}`,
      data_url: input.data_url ?? null,
      mime_type: input.mime_type || 'image/png',
      is_default: input.is_default ?? false,
      is_active: input.is_active ?? true,
      created_at: nowISO(),
    };
    // first asset of a company + kind becomes the default automatically
    const siblings = db.nocAssets.filter((a) => a.company_id === asset.company_id && a.asset_type === asset.asset_type);
    if (asset.is_default || siblings.length === 0) {
      siblings.forEach((a) => { a.is_default = false; });
      asset.is_default = true;
    }
    db.nocAssets.push(asset);
    saveAndEmit(['noc_company_asset']);
    return { ...asset };
  },

  /** Deactivate (archive) a branding asset — never a hard delete, issued NOCs
   *  may still reference it (PRD §7.2). */
  async deleteNocCompanyAsset(id: string): Promise<void> {
    const asset = db.nocAssets.find((a) => a.id === id);
    if (!asset) throw new Error('Asset not found');
    asset.is_active = false;
    asset.is_default = false;
    // promote the next active sibling to default so the company always has one
    const next = db.nocAssets.find((a) => a.company_id === asset.company_id && a.asset_type === asset.asset_type && a.is_active && a.id !== asset.id);
    if (next) next.is_default = true;
    saveAndEmit(['noc_company_asset']);
  },

  /** Every NOC record (drafts, generated, archived) — the dashboard list. */
  async listNocRecords(): Promise<NocRecord[]> {
    return [...db.nocRecords]
      .sort((a, b) => (b.finalised_at ?? b.created_at).localeCompare(a.finalised_at ?? a.created_at));
  },

  async getNocRecord(id: string): Promise<NocRecord> {
    const noc = db.nocRecords.find((r) => r.id === id);
    if (!noc) throw new Error('NOC record not found');
    return { ...noc, employees: [...noc.employees].sort((a, b) => a.serial_number - b.serial_number) };
  },

  /** Shared draft writer — resolves the live employee details into snapshot
   *  rows (trade falls back to the position, exactly like the employee VM)
   *  and keeps every NOC-level field editable until finalisation. */
  applyNocInput(existing: NocRecord | null, input: NocRecordInput): NocRecord {
    const me = currentProfile();
    const company = db.companies.find((c) => c.id === input.issuing_company_id);
    if (!company) throw new Error('Issuing company not found');
    const branch = input.branch_id ? db.branches.find((b) => b.id === input.branch_id) ?? null : null;
    if (input.branch_id && !branch) throw new Error('Branch not found');
    const template = input.template_id ? db.nocTemplates.find((t) => t.id === input.template_id) ?? null : null;
    const layout = input.layout_config ?? template?.layout_config ?? { ...DEFAULT_NOC_LAYOUT };
    const text = (v: string | null | undefined): string | null => {
      const t = (v ?? '').trim();
      return t ? t : null;
    };
    // employee snapshot rows — duplicates are refused client-side, but the
    // engine guards too (PRD §5: never the same employee twice)
    const seen = new Set<string>();
    const employees = input.employees
      .filter((sel) => {
        if (seen.has(sel.employee_id)) return false;
        seen.add(sel.employee_id);
        return true;
      })
      .map((sel, i) => {
        const emp = db.employees.find((e) => e.id === sel.employee_id);
        if (!emp) throw new Error('A selected employee no longer exists on the roster');
        return {
          id: uid(),
          noc_id: existing?.id ?? '',
          employee_id: emp.id,
          serial_number: i + 1,
          employee_name: emp.full_name,
          trade: (emp.trade_id ? db.trades.find((t) => t.id === emp.trade_id)?.name : null) ?? emp.position,
          company: text(sel.company_override) ?? emp.company_name,
          nationality: emp.nationality,
          passport_number: emp.passport_number,
          company_override: text(sel.company_override),
        };
      });

    const base: NocRecord = existing ?? {
      id: uid(),
      noc_reference: null,
      status: 'draft',
      issuing_company_id: company.id,
      issuing_company_name: company.name,
      template_id: template?.id ?? null,
      template_version_id: template ? db.nocTemplateVersions.find((v) => v.template_id === template.id && v.version_number === template.version)?.id ?? null : null,
      template_name: template?.name ?? 'Custom NOC',
      template_version: template?.version ?? null,
      recipient_company: '',
      recipient_po_box: null,
      recipient_location: null,
      project_name: '',
      branch_id: null,
      branch_name: null,
      created_site_id: null,
      created_site_name: null,
      noc_date: '',
      subject: '',
      body_content: '',
      closing_content: 'Thanks & Regards',
      closing_company_name: null,
      letterhead_asset_id: null,
      footer_asset_id: null,
      sign_and_seal_asset_id: null,
      signature_name: null,
      signature_phone: null,
      signature_email: null,
      layout_config: { ...layout },
      employees: [],
      created_by_name: me?.name ?? null,
      finalised_at: null,
      created_at: nowISO(),
      updated_at: nowISO(),
    };
    base.issuing_company_id = company.id;
    base.issuing_company_name = company.name;
    base.template_id = template?.id ?? null;
    base.template_name = template?.name ?? 'Custom NOC';
    base.template_version = template?.version ?? null;
    base.template_version_id = template ? db.nocTemplateVersions.find((v) => v.template_id === template.id && v.version_number === template.version)?.id ?? null : null;
    base.recipient_company = (input.recipient_company ?? '').trim();
    base.recipient_po_box = text(input.recipient_po_box);
    base.recipient_location = text(input.recipient_location);
    base.project_name = (input.project_name ?? '').trim();
    base.branch_id = branch?.id ?? null;
    base.branch_name = branch?.name ?? null;
    base.noc_date = input.noc_date;
    base.subject = (input.subject ?? '').trim();
    base.body_content = (input.body_content ?? '').trim();
    base.closing_content = (input.closing_content ?? '').trim() || 'Thanks & Regards';
    base.closing_company_name = text(input.closing_company_name);
    base.letterhead_asset_id = input.letterhead_asset_id ?? null;
    base.footer_asset_id = input.footer_asset_id ?? null;
    base.sign_and_seal_asset_id = input.sign_and_seal_asset_id ?? null;
    base.signature_name = text(input.signature_name);
    base.signature_phone = text(input.signature_phone);
    base.signature_email = text(input.signature_email);
    base.layout_config = { ...layout };
    base.employees = employees.map((e) => ({ ...e, noc_id: base.id }));
    base.updated_at = nowISO();
    return base;
  },

  async createNocDraft(input: NocRecordInput): Promise<NocRecord> {
    const issues = validateNoc(input, 'draft');
    if (issues.length > 0) throw new Error(issues[0].message);
    const noc = this.applyNocInput(null, input);
    db.nocRecords.push(noc);
    saveAndEmit(['noc_record', 'noc_employee']);
    return { ...noc, employees: noc.employees.map((e) => ({ ...e })) };
  },

  async updateNocDraft(id: string, input: NocRecordInput): Promise<NocRecord> {
    const existing = db.nocRecords.find((r) => r.id === id);
    if (!existing) throw new Error('NOC record not found');
    if (existing.status === 'archived') {
      throw new Error('This NOC is archived — restore it before editing');
    }
    // a FINALISED NOC stays editable: the reference, finalisation date and
    // the site it auto-registered are preserved — only the document content
    // + branding snapshots refresh (validation stays at finalise strictness
    // so an issued document never goes half-filled)
    const editingFinalised = existing.status === 'generated';
    const issues = validateNoc(input, editingFinalised ? 'finalise' : 'draft');
    if (issues.length > 0) throw new Error(issues[0].message);
    const merged = this.applyNocInput(existing, input);
    if (editingFinalised) {
      merged.noc_reference = existing.noc_reference;
      merged.status = 'generated';
      merged.finalised_at = existing.finalised_at;
      merged.created_site_id = existing.created_site_id;
      merged.created_site_name = existing.created_site_name;
    }
    Object.assign(existing, merged);
    if (editingFinalised) {
      // generated-document metadata follows the (possibly renamed) recipient
      db.nocDocuments = db.nocDocuments.filter((d) => d.noc_id !== existing.id);
      (['with_letterhead', 'without_letterhead'] as const).forEach((document_type) => {
        db.nocDocuments.push({
          id: uid(), noc_id: existing.id, document_type,
          file_name: `${existing.noc_reference}-${document_type === 'with_letterhead' ? 'with' : 'without'}-letterhead.pdf`,
          file_size: null,
          storage_path: `demo://generated/${existing.id}/${document_type}`,
          created_at: nowISO(),
        });
      });
    }
    saveAndEmit(['noc_record', 'noc_employee', ...(editingFinalised ? ['noc_document'] as const : [] as const)]);
    return { ...existing, employees: existing.employees.map((e) => ({ ...e })) };
  },

  /** Finalise: validate everything, freeze the snapshots, assign the unique
   *  NOC-YYYY-NNNN reference (transactional in prod) and record the two
   *  generated-document metadata rows (PRD §10). When the project is not a
   *  known site yet, it auto-registers as a NEW site under the NOC's branch
   *  with the listed employees as its team (team leader set later). */
  async finaliseNoc(id: string, input?: NocRecordInput): Promise<NocRecord> {
    const existing = db.nocRecords.find((r) => r.id === id);
    if (!existing) throw new Error('NOC record not found');
    if (existing.status !== 'draft') throw new Error('This NOC is already finalised');

    const draftInput: NocRecordInput = input ?? {
      issuing_company_id: existing.issuing_company_id,
      template_id: existing.template_id,
      recipient_company: existing.recipient_company,
      recipient_po_box: existing.recipient_po_box,
      recipient_location: existing.recipient_location,
      project_name: existing.project_name,
      branch_id: existing.branch_id ?? null,
      noc_date: existing.noc_date,
      subject: existing.subject,
      body_content: existing.body_content,
      closing_content: existing.closing_content,
      closing_company_name: existing.closing_company_name,
      letterhead_asset_id: existing.letterhead_asset_id,
      footer_asset_id: existing.footer_asset_id,
      sign_and_seal_asset_id: existing.sign_and_seal_asset_id,
      signature_name: existing.signature_name,
      signature_phone: existing.signature_phone,
      signature_email: existing.signature_email,
      layout_config: existing.layout_config,
      employees: existing.employees.map((e) => ({ employee_id: e.employee_id ?? '', company_override: e.company_override })),
    };
    const issues = validateNoc(draftInput, 'finalise');
    if (issues.length > 0) throw new Error(issues[0].message);

    const merged = this.applyNocInput(existing, draftInput);
    Object.assign(existing, merged);

    const year = Number.parseInt((existing.noc_date || '').slice(0, 4), 10) || new Date().getFullYear();
    const refs = db.nocRecords.map((r) => r.noc_reference).filter((r): r is string => !!r);
    existing.noc_reference = nextNocReference(refs, year);
    existing.status = 'generated';
    existing.finalised_at = nowISO();
    existing.updated_at = nowISO();

    // auto-register the project as a site — only when it isn't a known site
    // yet (case-insensitive name match, same rule as createSite). The NOC's
    // employees become the new site's team; the team leader is set later
    // from the site details, exactly like a manually created site.
    const projectName = existing.project_name.trim();
    const branch = existing.branch_id ? db.branches.find((b) => b.id === existing.branch_id) ?? null : null;
    const knownSite = projectName
      ? db.sites.find((s) => s.name.toLowerCase() === projectName.toLowerCase()) ?? null
      : null;
    if (projectName && !knownSite) {
      const site: Site = {
        id: uid(),
        name: projectName,
        client_name: existing.recipient_company || null,
        project_name: projectName,
        supervisor: null,
        branch_id: branch?.id ?? null,
        is_active: true,
        created_at: nowISO(),
      };
      db.sites.push(site);
      existing.created_site_id = site.id;
      existing.created_site_name = site.name;
      existing.employees.forEach((row) => {
        if (!row.employee_id) return;
        const emp = db.employees.find((e) => e.id === row.employee_id);
        if (!emp || !isRosterEmployee(emp) || emp.current_site_id === site.id) return;
        db.siteTransfers.push({
          id: uid(),
          employee_id: emp.id,
          from_site_id: emp.current_site_id,
          to_site_id: site.id,
          effective_date: toYMD(new Date()),
          created_at: nowISO(),
        });
        emp.current_site_id = site.id;
        // deployed to the new project → any leadership/supervision of a
        // previous site ends (same rule as updateSite/deleteSite); the NEW
        // site starts leaderless and designations are set later from the
        // site details
        if (emp.is_team_leader && emp.team_leader_site_id !== site.id) {
          emp.is_team_leader = false;
          emp.team_leader_site_id = null;
        }
        if (emp.is_site_supervisor && emp.supervisor_site_id !== site.id) {
          emp.is_site_supervisor = false;
          emp.supervisor_site_id = null;
        }
        emp.updated_at = nowISO();
      });
    }

    // generated-document metadata (both output modes) — the PDFs themselves
    // are regenerated on demand from this frozen snapshot
    db.nocDocuments = db.nocDocuments.filter((d) => d.noc_id !== existing.id);
    (['with_letterhead', 'without_letterhead'] as const).forEach((document_type) => {
      db.nocDocuments.push({
        id: uid(), noc_id: existing.id, document_type,
        file_name: `${existing.noc_reference}-${document_type === 'with_letterhead' ? 'with' : 'without'}-letterhead.pdf`,
        file_size: null,
        storage_path: `demo://generated/${existing.id}/${document_type}`,
        created_at: nowISO(),
      });
    });
    // site / employee / site_transfer / branch so every page watching those
    // (Sites, Branches, attendance…) refreshes with the auto-registered site
    saveAndEmit(['noc_record', 'noc_employee', 'noc_document', 'site', 'employee', 'site_transfer', 'branch']);
    return { ...existing, employees: existing.employees.map((e) => ({ ...e })) };
  },

  /** Duplicate any NOC into a fresh draft (PRD §20-B) — recipient, project,
   *  branch, template, branding and employee selection (incl. per-employee
   *  company overrides) all carry over; the reference stays unassigned and
   *  any site the original auto-registered is forgotten (this copy registers
   *  its own at finalisation, if the project still isn't a known site). */
  async duplicateNoc(id: string): Promise<NocRecord> {
    const src = db.nocRecords.find((r) => r.id === id);
    if (!src) throw new Error('NOC record not found');
    const me = currentProfile();
    const newId = uid();
    const copy: NocRecord = {
      ...src,
      id: newId,
      noc_reference: null,
      status: 'draft',
      finalised_at: null,
      created_site_id: null,
      created_site_name: null,
      created_by_name: me?.name ?? src.created_by_name,
      created_at: nowISO(),
      updated_at: nowISO(),
      employees: src.employees.map((e) => ({ ...e, id: uid(), noc_id: newId })),
    };
    db.nocRecords.push(copy);
    saveAndEmit(['noc_record', 'noc_employee']);
    return { ...copy, employees: copy.employees.map((e) => ({ ...e })) };
  },

  /** Archive ↔ restore. Archived NOCs leave the default listing but keep
   *  their history; restoring returns a finalised NOC to "generated" (a
   *  draft-era archive returns to draft). */
  async archiveNoc(id: string, archive = true): Promise<NocRecord> {
    const noc = db.nocRecords.find((r) => r.id === id);
    if (!noc) throw new Error('NOC record not found');
    if (archive) {
      noc.status = 'archived';
    } else {
      noc.status = noc.finalised_at ? 'generated' : 'draft';
    }
    noc.updated_at = nowISO();
    saveAndEmit(['noc_record']);
    return { ...noc, employees: noc.employees.map((e) => ({ ...e })) };
  },

  async getNocDocuments(nocId: string): Promise<NocDocumentMeta[]> {
    return db.nocDocuments
      .filter((d) => d.noc_id === nocId)
      .sort((a, b) => a.document_type.localeCompare(b.document_type));
  },

  // ---- realtime ------------------------------------------------------------------------------
  subscribe(onChange: (tables: string[]) => void): () => void {
    return subscribeDemo(onChange);
  },

  // demo-only helpers
  async resetDemoData(): Promise<void> {
    const { resetDemo } = await import('./demo-store');
    resetDemo();
  },
};

export type { VM };
