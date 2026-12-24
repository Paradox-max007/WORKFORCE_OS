'use client';

// ============================================================================
// PULSE Workforce OS — App view store (Zustand)
// ============================================================================

import { create } from 'zustand';
import type { EmployeeVM, PayrollEmployeeVM } from '@/lib/types';

export type AppView =
  | 'dashboard'
  | 'employees'
  | 'employee_details'
  | 'employee_form'
  | 'employee_export'
  | 'branches'
  | 'sites'
  | 'camps'
  | 'attendance'
  | 'working_hours'
  | 'salary_sheet'
  | 'payroll'
  | 'payroll_export'
  | 'advance_book'
  | 'attendance_calendar'
  | 'trade_management'
  | 'uniform_registry'
  | 'medicine_registry'
  | 'legal_docs'
  | 'leave_requests'
  | 'cancellation_requests'
  | 'notifications'
  | 'admins'
  | 'site_settings'
  | 'my_settings'
  | 'site_timesheets';

export const VIEW_TITLES: Record<AppView, string> = {
  dashboard: 'Dashboard',
  employees: 'Employee Management',
  employee_details: 'Employee Details',
  employee_form: 'Add / Edit Employee',
  employee_export: 'Excel Export Preview',
  branches: 'Branch Management',
  sites: 'Site Management',
  camps: 'Camp Management',
  attendance: 'Attendance',
  working_hours: 'Working Hours',
  salary_sheet: 'Salary Sheet',
  payroll: 'Payroll',
  payroll_export: 'Payroll Excel Preview',
  advance_book: 'Advance Book',
  attendance_calendar: 'Attendance Record',
  trade_management: 'Trade / Deduction Management',
  uniform_registry: 'Uniform Registry',
  medicine_registry: 'Medicine Registry',
  legal_docs: 'Legal / Documentation',
  leave_requests: 'Leave Requests',
  cancellation_requests: 'Cancellation Requests',
  notifications: 'Notifications Hub',
  admins: 'Admin Management',
  site_settings: 'Site Settings',
  my_settings: 'My Settings',
  site_timesheets: 'Site Timesheets / Time Cards',
};

interface AppStore {
  currentView: AppView;
  sidebarOpen: boolean;
  employeeFilter: string; // 'idle' | 'working' | '' cross-page filter
  /** Employee whose dedicated details page is open (employee_details view) */
  selectedEmployeeId: string | null;
  /** Dedicated add/edit employee form page state */
  employeeFormMode: 'create' | 'edit';
  employeeFormId: string | null;
  /** Where the Back button and post-save navigation should return to */
  employeeFormReturnTo: 'employees' | 'employee_details';
  /** Payload of the Excel export preview page (filtered rows + filename) */
  exportPreview: { rows: EmployeeVM[]; fileName: string } | null;
  /** Payload of the PAYROLL Excel export preview page — the currently
   *  filtered rows of the selected period, the active filter chips and the
   *  pre-built download filename. */
  payrollExportPreview: {
    rows: PayrollEmployeeVM[];
    year: number;
    month: number;
    fileName: string;
    filters: string[];
    totalCount: number;
  } | null;
  /** Payload of the dedicated ATTENDANCE CALENDAR page — opened by clicking
   *  the deduction amount of an employee on the Payroll page. Shows the
   *  employee's month as one calendar per site (absent deduction breakdown). */
  attendanceCalendar: {
    employee: PayrollEmployeeVM;
    year: number;
    month: number;
  } | null;
  /** Shared payroll month selection — Salary Sheet and Payroll use the SAME
   *  period; switching pages keeps the month. */
  salaryPeriodYear: number;
  salaryPeriodMonth: number;
  setSalaryPeriod: (year: number, month: number) => void;
  /** Shared payroll BRANCH scope — Salary Sheet and Payroll are separated
   *  branch-wise: 'all' (every branch the viewer may access), a branch id,
   * or '__none__' (sites without an owner branch). Switching pages keeps it. */
  salaryPeriodBranchId: string;
  setSalaryPeriodBranch: (branchId: string) => void;
  /** Which tab the Notifications Hub opens on (deep links from other pages) */
  notificationsTab: 'requests' | 'warnings' | 'fines' | 'letters';
  /** Deep-link payload for the Advance Book — set when another page (e.g. the
   *  Payroll red time-card carryover line under Net Payable) sends the user to
   *  a SPECIFIC employee's advance record. The page scrolls to the record(s),
   *  highlights them, then CONSUMES the payload (one-shot). */
  advanceBookFocus: {
    employeeId: string;
    employeeName: string;
    /** true → focus the record(s) born from a time-card carryover */
    timeCard?: boolean;
  } | null;
  /** Site whose Timesheets / Time Cards page is open (deep link from the
   *  Sites page "Timesheet / Time Cards" button on each site card). */
  selectedSiteId: string | null;
  /** Deep link for the ICP expiry sheet — set by the GLOBAL expiry alert's
   *  "Go to record" button (it can fire from any page): opens Legal /
   *  Documentation with that record's file open. Consumed once by the sheet. */
  icpFocusRecordId: string | null;
  /** ICP record whose DEDICATED details page is open inside Legal /
   *  Documentation. The tracker sheet stays mounted underneath (hidden), so
   *  Back returns to the EXACT list state — filters, search, sheet tab, sort,
   *  scroll and undo history. */
  icpViewingRecordId: string | null;
  /** Which SECTION of Legal / Documentation is open — the ICP expiry tracker
   *  or the NOC system (PRD: NOCs live under the same menu). Switching keeps
   *  BOTH mounted (hidden) so neither side loses its state. */
  legalDocsSection: 'icp' | 'noc';
  /** The active NOCs inner tab (records dashboard / create / templates /
   *  company branding assets). */
  nocTab: 'records' | 'create' | 'templates' | 'assets';
  /** NOC whose dedicated view page is open (dashboard stays mounted under
   *  it — Back returns to the exact list state). */
  nocViewingId: string | null;
  /** Draft the Create NOC page is editing (null = brand-new NOC). */
  nocEditingDraftId: string | null;
  /** Existing NOC the Create page should duplicate as a starting point. */
  nocDuplicateFromId: string | null;
  navigateTo: (view: AppView) => void;
  navigateToNotifications: (tab?: 'requests' | 'warnings' | 'fines' | 'letters') => void;
  navigateToEmployees: (filter?: string) => void;
  navigateToEmployeeDetails: (employeeId: string) => void;
  navigateToEmployeeForm: (
    mode: 'create' | 'edit',
    employeeId?: string,
    returnTo?: 'employees' | 'employee_details',
  ) => void;
  /** Export Excel flow — opens the preview page for the filtered rows */
  navigateToExportPreview: (rows: EmployeeVM[], fileName: string) => void;
  /** Payroll Export Excel flow — opens the payroll preview page for the
   *  currently filtered rows (columns are picked on the preview itself). */
  navigateToPayrollExport: (
    rows: PayrollEmployeeVM[],
    year: number,
    month: number,
    fileName: string,
    filters: string[],
    totalCount: number,
  ) => void;
  /** Attendance calendar flow — opens the dedicated per-site calendar page
   *  for one employee's payroll month (click on the deduction amount). */
  navigateToAttendanceCalendar: (
    employee: PayrollEmployeeVM,
    year: number,
    month: number,
  ) => void;
  /** Advance Book deep link — opens the ledger focused on one employee's
   *  record(s) (the Payroll page's red "→ next month" carryover line). */
  navigateToAdvanceBook: (focus: {
    employeeId: string;
    employeeName: string;
    timeCard?: boolean;
  }) => void;
  /** Site Timesheets / Time Cards page — opens the monthly document archive
   *  of one site (time card PDF + timesheet XLSX/PDF per month). */
  navigateToSiteTimesheets: (siteId: string) => void;
  /** Legal / Documentation deep link — opens the ICP sheet with the given
   *  record's file open (the global hourly expiry alert's "Go to record").
   *  Also opens the record's DEDICATED details page directly. */
  navigateToIcpRecord: (recordId: string) => void;
  /** Clear the pending ICP deep link (one-shot consumption). */
  clearIcpFocusRecord: () => void;
  /** Open one ICP record's dedicated details page (Legal / Documentation). */
  openIcpRecord: (recordId: string) => void;
  /** Leave the details page — Back to the sheet with its state intact. */
  closeIcpRecord: () => void;
  /** Switch Legal / Documentation between the ICP tracker and the NOCs. */
  setLegalDocsSection: (section: 'icp' | 'noc') => void;
  /** Switch the NOCs inner tab. */
  setNocTab: (tab: 'records' | 'create' | 'templates' | 'assets') => void;
  /** Open one NOC's dedicated view page (records dashboard stays mounted). */
  openNocRecord: (nocId: string) => void;
  /** Leave the NOC view page — Back to the records dashboard. */
  closeNocRecord: () => void;
  /** Open the Create NOC page — fresh, editing a draft, or duplicating an
   *  existing NOC (PRD §20-B reuse flow). */
  startNocCreate: (opts?: { editId?: string; duplicateFromId?: string }) => void;
  setSidebarOpen: (open: boolean) => void;
  consumeEmployeeFilter: () => string;
}

export const useAppStore = create<AppStore>((set, get) => ({
  currentView: 'dashboard',
  sidebarOpen: true,
  employeeFilter: '',
  selectedEmployeeId: null,
  employeeFormMode: 'create' as const,
  employeeFormId: null,
  employeeFormReturnTo: 'employees' as const,
  exportPreview: null,
  payrollExportPreview: null,
  attendanceCalendar: null,
  salaryPeriodYear: new Date().getFullYear(),
  salaryPeriodMonth: new Date().getMonth() + 1,
  setSalaryPeriod: (year, month) => set({ salaryPeriodYear: year, salaryPeriodMonth: month }),
  salaryPeriodBranchId: 'all',
  setSalaryPeriodBranch: (branchId) => set({ salaryPeriodBranchId: branchId }),
  notificationsTab: 'requests' as const,
  advanceBookFocus: null,
  selectedSiteId: null,
  icpFocusRecordId: null,
  icpViewingRecordId: null,
  legalDocsSection: 'icp' as const,
  nocTab: 'records' as const,
  nocViewingId: null,
  nocEditingDraftId: null,
  nocDuplicateFromId: null,
  navigateTo: (view) => set(
    // plain sidebar navigation to the hub always opens the default Requests
    // tab — only the deep links (navigateToNotifications) preselect a tab
    view === 'notifications'
      ? { currentView: view, notificationsTab: 'requests' as const }
      : { currentView: view },
  ),
  navigateToNotifications: (tab = 'requests') =>
    set({ currentView: 'notifications', notificationsTab: tab }),
  navigateToEmployees: (filter = '') => set({ currentView: 'employees', employeeFilter: filter }),
  navigateToEmployeeDetails: (employeeId) =>
    set({ currentView: 'employee_details', selectedEmployeeId: employeeId }),
  navigateToEmployeeForm: (mode, employeeId, returnTo = 'employees') =>
    set({ currentView: 'employee_form', employeeFormMode: mode, employeeFormId: employeeId ?? null, employeeFormReturnTo: returnTo }),
  navigateToExportPreview: (rows, fileName) =>
    set({ currentView: 'employee_export', exportPreview: { rows, fileName } }),
  navigateToPayrollExport: (rows, year, month, fileName, filters, totalCount) =>
    set({
      currentView: 'payroll_export',
      payrollExportPreview: { rows, year, month, fileName, filters, totalCount },
    }),
  navigateToAttendanceCalendar: (employee, year, month) =>
    set({ currentView: 'attendance_calendar', attendanceCalendar: { employee, year, month } }),
  navigateToAdvanceBook: (focus) =>
    set({ currentView: 'advance_book', advanceBookFocus: focus }),
  navigateToSiteTimesheets: (siteId) =>
    set({ currentView: 'site_timesheets', selectedSiteId: siteId }),
  navigateToIcpRecord: (recordId) =>
    set({ currentView: 'legal_docs', icpFocusRecordId: recordId, icpViewingRecordId: recordId }),
  clearIcpFocusRecord: () => set({ icpFocusRecordId: null }),
  openIcpRecord: (recordId) => set({ currentView: 'legal_docs', icpViewingRecordId: recordId }),
  closeIcpRecord: () => set({ icpViewingRecordId: null }),
  setLegalDocsSection: (section) => set({ legalDocsSection: section }),
  setNocTab: (tab) => set({ nocTab: tab }),
  openNocRecord: (nocId) => set({ currentView: 'legal_docs', legalDocsSection: 'noc', nocViewingId: nocId }),
  closeNocRecord: () => set({ nocViewingId: null }),
  startNocCreate: (opts) => set({
    currentView: 'legal_docs',
    legalDocsSection: 'noc',
    nocTab: 'create',
    nocViewingId: null,
    nocEditingDraftId: opts?.editId ?? null,
    nocDuplicateFromId: opts?.duplicateFromId ?? null,
  }),
  setSidebarOpen: (open) => set({ sidebarOpen: open }),
  consumeEmployeeFilter: () => {
    const f = get().employeeFilter;
    if (f) set({ employeeFilter: '' });
    return f;
  },
}));
