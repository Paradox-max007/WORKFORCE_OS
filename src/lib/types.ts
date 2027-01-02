// ============================================================================
// PULSE Workforce OS — Shared domain types
// ============================================================================

// Menu configuration lives in lib/menus.ts (single source of truth) — the
// key type is re-exported here for convenience.
import type { MenuKey } from './menus';
export type { MenuKey };

export type Role = 'super_admin' | 'admin' | 'pending';
export type ThemeMode = 'dark' | 'light';
export type AccentColor = 'violet' | 'emerald' | 'amber' | 'rose';

export interface Profile {
  id: string;
  email: string;
  name: string;
  role: Role;
  theme: ThemeMode;
  accent: AccentColor;
  created_at: string;
}

export interface Site {
  id: string;
  name: string;
  client_name: string | null;
  project_name: string | null;
  /** attendance marker who marks this site's sheet (free-text person name) */
  supervisor: string | null;
  /** owner branch — a branch owns multiple sites; null = not assigned yet */
  branch_id: string | null;
  is_active: boolean;
  created_at: string;
}

export interface SiteWithCount extends Site {
  employee_count: number;
}

/** A regional branch that owns multiple work sites. Normal admins only see
 *  the branches assigned to them (admin_branch); super admins see all. */
export interface Branch {
  id: string;
  name: string;
  location: string | null;
  notes: string | null;
  is_active: boolean;
  created_at: string;
}

export interface BranchWithCount extends Branch {
  /** sites owned by this branch */
  site_count: number;
  /** employees currently working at those sites */
  employee_count: number;
}

/** An admin account assigned to mark a site's attendance (Admins page).
 *  Powers "View by Supervisors" alongside the free-text Site.supervisor. */
export interface AdminSiteAssignment {
  profileId: string;
  profileName: string;
  siteId: string;
}

// Accommodation camp where employees stay (one employee → at most one camp)
export interface Camp {
  id: string;
  name: string;
  location: string | null;
  capacity: number | null;
  notes: string | null;
  /** next camp RENT due date (yyyy-mm-dd) — drives the coloured status chip
   *  on the Camps page and the hourly rent popup (≤ 7 days). Marking the rent
   *  paid rolls it to the next month (or a manually entered date). */
  rent_due_date: string | null;
  is_active: boolean;
  created_at: string;
}

export interface CampWithCount extends Camp {
  employee_count: number;
  /** distinct occupied room numbers (non-blank employee.camp_room) among the
   *  camp's roster residents — shown on the Camps page card next to the
   *  resident count; block numbers are NOT counted (rooms are unique within
   *  a camp, blocks group rooms). */
  room_count: number;
}

/** 'cancelled' = removed from the roster via an approved Cancellation
 *  Request — the employee stays in the Cancelled list with ALL past records
 *  (attendance, salary, advances, uniforms…) kept for future reference.
 *  ON LEAVE is a COMPUTED status: an active employee inside an approved
 *  leave period (start date → end date) displays as on_leave — see
 *  lib/leave.ts effectiveEmployeeStatus(). It is never stored. */
export type EmployeeStatus = 'active' | 'on_leave' | 'pending_deletion' | 'deleted' | 'cancelled';
export type DocumentStatus = 'Valid' | 'Expired' | 'N/A';

/** A manpower / contracting company employees work under (its own table). */
export interface Company {
  id: string;
  name: string;
  created_at: string;
}

/** How an employee receives their salary: cash or a payroll card. */
export type PaymentType = 'cash' | 'card';

/** A payroll card type (Lulu Card, C3 Card, …) — its own table, grows via
 *  the "+ Add New Card Type…" option in the employee Document Details card. */
export interface CardType {
  id: string;
  name: string;
  created_at: string;
}

/** A quick sticky-note style comment about an employee (Payroll page icon).
 *  Employee-level — not tied to a payroll period. */
export interface EmployeeNote {
  id: string;
  employee_id: string;
  note: string;
  author_name: string | null;
  created_at: string;
}

export interface Employee {
  id: string;
  full_name: string;
  employee_code: string; // PUL-YYYY-NNN
  nationality: string | null;
  date_of_birth: string | null; // YYYY-MM-DD
  phone: string | null;
  email: string | null;
  address: string | null;
  emergency_contact: string | null;
  position: string | null;
  join_date: string | null; // YYYY-MM-DD
  company_name: string | null;
  passport_number: string | null;
  passport_status: DocumentStatus | null;
  id_number: string | null;
  id_status: DocumentStatus | null;
  current_site_id: string | null;
  /** Explicit employee branch — set from the Add / Edit Employee form. The
   *  employee's displayed branch prefers this and falls back to the branch of
   *  the current site (site-based grouping elsewhere is unaffected). */
  branch_id?: string | null;
  camp_id: string | null;
  /** Block number within the assigned camp */
  camp_block: string | null;
  /** Room number within the assigned camp */
  camp_room: string | null;
  rating: number;
  status: EmployeeStatus;
  photo: string | null;
  /** How this employee is paid: cash / card (set from the details page) */
  payment_type: PaymentType | null;
  /** Which payroll card (card_type table) — meaningful when payment_type = 'card' */
  card_type_id: string | null;
  is_team_leader: boolean;
  team_leader_site_id: string | null;
  /** Site SUPERVISOR designation (Sites page — multiple supervisors allowed
   *  per site). Mirrors is_team_leader / team_leader_site_id (20270102c). */
  is_site_supervisor?: boolean;
  supervisor_site_id?: string | null;
  /** Historical working hours accumulated BEFORE PULSE started tracking
   *  attendance (opening balance). Lifetime hours = this + Σ attendance.hours.
   *  Kept separate from attendance — never imported as fake daily records. */
  opening_hours: number;
  /** Trade driving the salary rate (Trade Management list) */
  trade_id: string | null;
  /** Salary classification: standard / team_leader / supervisor */
  salary_role: SalaryRole;
  created_at: string;
  updated_at: string;
}

export interface EmployeeVM extends Employee {
  site_name: string | null;
  /** the employee's branch — the EXPLICIT branch (employee.branch_id) when
   *  one is set, otherwise the owner branch of the current site */
  branch_name: string | null;
  leader_site_name: string | null;
  /** name of the site this employee supervises (when is_site_supervisor) */
  supervisor_site_name?: string | null;
  camp_name: string | null;
  trade_name: string | null;
  card_type_name: string | null;
}

export type AttendanceStatus = 'present' | 'absent' | 'not_marked';

/**
 * One recorded site move. Written automatically whenever an employee's work
 * site changes (employee form, site transfer, remove-from-site). The
 * attendance sheet uses this log to keep moved employees under the site they
 * started the month at — bottom of the crew, faded — with the destination site
 * shown across the merged moved-days cells.
 */
export interface SiteTransfer {
  id: string;
  employee_id: string;
  from_site_id: string | null; // null = was unassigned / idle
  to_site_id: string | null;   // null = moved to unassigned / idle
  effective_date: string;      // YYYY-MM-DD — the day the move takes effect
  created_at: string;          // exact timestamp of the move (e.g. 25th 8 PM)
}

export interface Attendance {
  id: string;
  employee_id: string;
  date: string; // YYYY-MM-DD
  status: AttendanceStatus;
  /** Worked hours for the day (custom hours per site); null when absent/unmarked */
  hours: number | null;
  /** Free-text marker typed into the sheet (e.g. "OT", "H", "travel").
   *  ANY text other than "A" is stored here, shown in the cell and is NEVER
   *  counted as absent — it is a present day with no tracked hours.
   *  Optional: records persisted before this field existed don't have it. */
  note?: string | null;
  is_hidden: boolean;
  created_at: string;
}

export interface Notification {
  id: string;
  profile_id: string;
  title: string;
  message: string;
  type: 'request' | 'warning' | 'fine' | 'termination' | 'icp';
  read: boolean;
  is_hidden: boolean;
  created_at: string;
}

export interface Warning {
  id: string;
  employee_id: string;
  reason: string;
  is_auto_generated: boolean;
  absent_dates: string[] | null;
  created_by: string | null;
  is_hidden: boolean;
  created_at: string;
}

export interface WarningVM extends Warning {
  employee_name: string;
  employee_code: string;
  issued_by_name: string;
}

export interface Fine {
  id: string;
  employee_id: string;
  reason: string;
  amount: number;
  created_by: string | null;
  is_hidden: boolean;
  created_at: string;
}

export interface FineVM extends Fine {
  employee_name: string;
  employee_code: string;
  issued_by_name: string;
}

/** Contractual basis of a termination letter. */
export type TerminationNoticeBasis = 'immediate' | 'with_notice' | 'payment_in_lieu';

/** Formal termination letter issued from the Notifications Hub (Letters tab). */
export interface TerminationLetter {
  id: string;
  employee_id: string;
  reason: string;
  /** last working day (YYYY-MM-DD) */
  effective_date: string;
  notice_basis: TerminationNoticeBasis;
  /** free-text letter body — null = standard company format */
  custom_body: string | null;
  created_by: string | null;
  is_hidden: boolean;
  created_at: string;
}

export interface TerminationLetterVM extends TerminationLetter {
  employee_name: string;
  employee_code: string;
  created_by_name: string;
}

export type LeaveType = 'casual' | 'sick' | 'annual' | 'emergency' | 'marriage' | 'other';

export interface LeaveRequest {
  id: string;
  employee_id: string;
  leave_type: LeaveType;
  other_type_text: string | null;
  start_date: string;
  end_date: string;
  total_days: number;
  reason: string;
  status: 'pending' | 'approved' | 'rejected';
  created_by: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  is_hidden: boolean;
  created_at: string;
}

export interface LeaveRequestVM extends LeaveRequest {
  employee_name: string;
  employee_code: string;
  employee_position: string | null;
  employee_phone: string | null;
  employee_nationality: string | null;
  employee_company: string | null;
  created_by_name: string | null;
  reviewed_by_name: string | null;
}

export interface CancellationRequest {
  id: string;
  employee_id: string;
  reason: string | null;
  status: 'pending' | 'approved' | 'rejected';
  requested_by: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  is_hidden: boolean;
  created_at: string;
}

export interface CancellationRequestVM extends CancellationRequest {
  employee_name: string;
  employee_code: string;
  employee_position: string | null;
  employee_status: EmployeeStatus;
  requested_by_name: string | null;
  reviewed_by_name: string | null;
}

export interface UniformEntry {
  id: string;
  uniform_id: number;
  token_number: number;
  employee_id: string;
  employee_name: string;
  document_type: 'id' | 'passport';
  document_number: string;
  /** legacy checkbox flags (UNIFORM_ITEMS keys, or material NAMES on newer
   *  entries) — kept so old records keep rendering; new records carry the
   *  richer `line_items` snapshot (material, qty, size) */
  items: Record<string, boolean>;
  /** issued material LINES (snapshot: survives renames / deletes of the
   *  catalog entry) — [] on legacy records that predate the catalog */
  line_items: UniformLineItem[];
  site_name: string | null;
  team_leader_name: string | null;
  is_renewal: boolean;
  previous_token_id: number | null;
  is_deleted: boolean;
  is_hidden: boolean;
  created_at: string;
  renewal_date: string;
}

// ----------------------------------------------------------------------------
// Uniform materials — the stock catalog the Uniform Registry issues from
// ----------------------------------------------------------------------------
/** One material of the uniform store (uniforms, shoes, safety gear, …):
 *  how many units are in stock and whether a SIZE must be recorded when it
 *  is issued (shoes / uniforms). */
export interface UniformMaterial {
  id: string;
  name: string;
  /** true → issuing this material asks for a size (e.g. 42, L, XL) */
  needs_size: boolean;
  /** units currently in stock (decremented on every issue, restored on delete) */
  quantity_available: number;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

/** Add / edit payload — save_uniform_material RPC. */
export interface UniformMaterialInput {
  /** present → edit an existing material; absent → add a new one */
  id?: string;
  name: string;
  needs_size?: boolean;
  quantity_available: number;
  is_active?: boolean;
}

/** One issued material line on a uniform entry (SNAPSHOT — survives renames
 *  / deletes of the catalog entry, so every token stays readable). */
export interface UniformLineItem {
  material_id: string;
  material_name: string;
  /** how many units were issued */
  qty: number;
  /** size recorded at issue time (shoes / uniforms) — null when not needed */
  size: string | null;
}

// ============================================================================
// Medicine Registry — basic medicines handed to employees
// ============================================================================
/** One basic medicine in the dispensary stock (rate per tablet + quantity). */
export interface Medicine {
  id: string;
  name: string;
  /** price per tablet / capsule / sachet charged when dispensed */
  rate_per_tablet: number;
  /** units currently in stock */
  quantity_available: number;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

/** Add / edit payload — save_medicine RPC. */
export interface MedicineInput {
  /** present → edit an existing medicine; absent → add a new one */
  id?: string;
  name: string;
  rate_per_tablet: number;
  quantity_available: number;
  is_active?: boolean;
}

/** One dispensed medicine line (SNAPSHOT — survives renames / deletes of the
 *  stock entry, so every record stays readable as history). */
export interface MedicineLineItem {
  medicine_id: string;
  medicine_name: string;
  rate_per_tablet: number;
  quantity: number;
  amount: number;
}

/** One medicine dispense record: WHAT an employee took, WHEN (date + time)
 *  and whether they PAID. UNPAID records deduct from the coming salary —
 *  medicine_deduction_sync_period folds the amount into that month's payroll
 *  Deduction column and the Payroll page shows it with a MED tag. Status is
 *  DERIVED (can never drift): cleared = the cut month's salary was PAID with
 *  this record folded in (applied_amount > 0). Paid records never touch
 *  payroll — deduction only happens when NOT paid. */
export interface MedicineRecordVM {
  id: string;
  employee_id: string;
  employee_name: string;
  employee_code: string;
  photo: string | null;
  /** the employee's site (their current site — null when idle) */
  site_name: string | null;
  /** date AND time the employee took the medicines */
  dispensed_at: string;
  items: MedicineLineItem[];
  total_amount: number;
  /** true → the employee paid (at the counter, or marked paid later) */
  paid: boolean;
  paid_at: string | null;
  /** salary month an UNPAID record deducts from (null when paid) */
  cut_year: number | null;
  cut_month: number | null;
  /** how much of this record currently sits inside the cut month's Deduction */
  applied_amount: number;
  /** true → recovered by the cut month's PAID salary */
  cleared: boolean;
  cleared_at: string | null;
  created_by_name: string | null;
  created_at: string;
}

/** Dispense payload — dispense_medicine RPC. */
export interface MedicineDispenseInput {
  employee_id: string;
  items: { medicine_id: string; quantity: number }[];
  /** true → paid at the counter (no salary deduction) */
  paid: boolean;
  /** override the taken moment (defaults to now) */
  dispensed_at?: string | null;
}

// ============================================================================
// Legal / Documentation — per-company visa & legal sheets (ICP + MOHRE)
// ============================================================================
/** Where a visa file stands: being processed / approved / rejected / done. */
export type LegalDocStatus = 'in_process' | 'approved' | 'rejected' | 'completed';

/** One row of a company's Legal / Documentation sheet — the visa & legal
 *  details of an employee (or an incoming new joiner not yet on the employee
 *  directory). The page renders ONE SHEET PER COMPANY (like the tabs of an
 *  Excel workbook); this record belongs to exactly one of those sheets. */
export interface LegalDocumentRecord {
  id: string;
  company_id: string;
  /** live company name (joined) with the stored snapshot as fallback */
  company_name: string;
  /** optional link to the employee directory row (new joiners may not have one) */
  employee_id: string | null;
  employee_name: string;
  employee_code: string | null;
  nationality: string | null;
  // ---- passport ----
  passport_number: string | null;
  passport_issue_date: string | null; // YYYY-MM-DD
  passport_expiry_date: string | null;
  // ---- entry & visa ----
  /** profession as printed on the visa (may differ from the directory position) */
  profession: string | null;
  visa_type: string | null;
  /** date the employee entered the UAE */
  entry_date: string | null;
  // ---- ICP — residence file ----
  icp_file_number: string | null;
  medical_fitness_date: string | null;
  emirates_id_number: string | null;
  emirates_id_expiry: string | null;
  visa_stamping_date: string | null;
  visa_valid_until: string | null;
  // ---- MOHRE — labour ----
  work_permit_number: string | null;
  work_permit_issue_date: string | null;
  work_permit_expiry: string | null;
  labour_card_number: string | null;
  // ---- bookkeeping ----
  status: LegalDocStatus;
  remarks: string | null;
  created_by_name: string | null;
  created_at: string;
  updated_at: string;
}

/** Add / edit payload — save_legal_document RPC. Every date is YYYY-MM-DD or
 *  null; only company, employee name and status are required. */
export interface LegalDocumentInput {
  /** present → edit an existing row; absent → add a new one */
  id?: string;
  company_id: string;
  employee_id?: string | null;
  employee_name: string;
  employee_code?: string | null;
  nationality?: string | null;
  passport_number?: string | null;
  passport_issue_date?: string | null;
  passport_expiry_date?: string | null;
  profession?: string | null;
  visa_type?: string | null;
  entry_date?: string | null;
  icp_file_number?: string | null;
  medical_fitness_date?: string | null;
  emirates_id_number?: string | null;
  emirates_id_expiry?: string | null;
  visa_stamping_date?: string | null;
  visa_valid_until?: string | null;
  work_permit_number?: string | null;
  work_permit_issue_date?: string | null;
  work_permit_expiry?: string | null;
  labour_card_number?: string | null;
  status: LegalDocStatus;
  remarks?: string | null;
}

import type { PermissionKey } from './menus';

// ============================================================================
// ICP Expiry Tracking & Legal Documentation (20261218 PRD)
// ============================================================================
/** Where an ICP tracking row stands in the appointment workflow (PRD §6.1).
 *  id_printed (2027-01-05): the ID card was printed at ICP but is not in hand
 *  yet — it already completes the due/pending workflow (no more reminders),
 *  while emirates_id_received stays the terminal "card in hand" state. */
export type IcpTrackingStatus =
  | 'pending'
  | 'appointment_taken'
  | 'id_printed'
  | 'emirates_id_received'
  | 'cancelled'
  | 'on_hold';

/** One row of the ICP expiry tracking spreadsheet (PRD §9.1). Every row
 *  belongs to ONE company sheet; the "All Companies" sheet is a consolidated
 *  query over these rows — edits there update the original company record.
 *  calculated_expiry_date is ALWAYS actual − 5 calendar days and is computed
 *  by the data layer (SQL generated column / demo-api) — never trusted
 *  from the client. Unified Numbers are TEXT to preserve formatting. */
export interface IcpTrackingRecord {
  id: string;
  company_id: string;
  /** live company name (joined) with the stored snapshot as fallback */
  company_name: string;
  /** optional link to the employee directory (unmatched ICP rows stay null) */
  employee_id: string | null;
  employee_name: string;
  arabic_name: string | null;
  /** UID — stored as TEXT, never a number (PRD §4.2) */
  unified_number: string;
  profession: string | null;
  nationality: string | null;
  /** actual ICP expiry (YYYY-MM-DD) — null = "No Expiry Date" (no alerts) */
  actual_icp_expiry_date: string | null;
  /** actual − 5 calendar days (data-layer computed; notification start date) */
  calculated_expiry_date: string | null;
  /** ICP status token (ACTIVE / USED / …) */
  icp_status: string | null;
  branch_id: string | null;
  /** live branch name (joined) with snapshot fallback */
  branch_name: string | null;
  /** user-typed worker class */
  class: string | null;
  tracking_status: IcpTrackingStatus;
  appointment_date: string | null;
  appointment_booked_by_name: string | null;
  appointment_booked_at: string | null;
  /** manual numeric fields (ILOE / WHI / ICP fee / fines) */
  iloe: number | null;
  whi: number | null;
  icp_fee: number | null;
  fines: number | null;
  icp_id: string | null;
  /** ALWAYS ILOE + WHI + ICP fee + FINES — computed by the data layer
   *  (null when all four components are empty), never a manual entry */
  total_expenses: number | null;
  /** stamped when the process completes — ID card printed or received */
  completed_at: string | null;
  created_by_name: string | null;
  created_at: string;
  updated_at: string;
}

/** Add / edit payload for save_icp_record. Only company + name + status are
 *  required; everything else is optional. expected_updated_at enables
 *  optimistic-concurrency (a mismatch = someone else edited first). */
export interface IcpRecordInput {
  id?: string;
  company_id: string;
  employee_id?: string | null;
  employee_name: string;
  arabic_name?: string | null;
  unified_number?: string | null;
  profession?: string | null;
  nationality?: string | null;
  actual_icp_expiry_date?: string | null;
  icp_status?: string | null;
  branch_id?: string | null;
  class?: string | null;
  tracking_status: IcpTrackingStatus;
  appointment_date?: string | null;
  iloe?: number | null;
  whi?: number | null;
  icp_fee?: number | null;
  fines?: number | null;
  icp_id?: string | null;
  /** ignored by the data layer — the total is always computed */
  total_expenses?: number | null;
  /** the updated_at the editor last saw — mismatch rejects the save */
  expected_updated_at?: string | null;
}

/** One parsed block of an ICP paste / Excel row (PRD §4.2 output shape).
 *  warnings never block an import; errors do. raw keeps the source block. */
export interface IcpParsedRow {
  employee_name: string;
  arabic_name: string | null;
  unified_number: string;
  profession: string | null;
  actual_icp_expiry_date: string | null;
  nationality: string | null;
  icp_status: string | null;
  warnings: string[];
  errors: string[];
  raw: string;
}

/** Import audit batch (PRD §4.4). */
export interface IcpImportBatch {
  id: string;
  company_id: string;
  company_name: string;
  source: 'icp_paste' | 'excel';
  imported_by_name: string | null;
  imported_at: string;
  total_detected: number;
  successful: number;
  updated: number;
  skipped: number;
  failed: number;
  /** original pasted text (audited verbatim) */
  source_text: string;
  /** JSON summary of per-row outcomes */
  results_json: string;
}

/** Append-only appointment history (PRD §6.3). */
export interface IcpAppointment {
  id: string;
  record_id: string;
  appointment_date: string;
  booked_at: string;
  booked_by_name: string | null;
  previous_appointment_date: string | null;
  status: 'booked' | 'rescheduled' | 'cancelled' | 'completed';
  cancellation_reason: string | null;
  notes: string | null;
}

/** Append-only change history (audit trail, PRD §9.1 icp_tracking_history). */
export interface IcpHistoryEntry {
  id: string;
  record_id: string;
  employee_name: string;
  summary: string;
  changed_by_name: string | null;
  changed_at: string;
}

/** Idempotency log for the hourly notification engine (PRD §7.4):
 *  one row per record × recipient × hourly cycle — the PK IS the cycle key. */
export interface IcpNotificationLog {
  id: string;
  record_id: string;
  profile_id: string;
  cycle_key: string;
  created_at: string;
  delivered_at: string | null;
}

/** Result of committing an ICP import batch. */
export interface IcpImportResult {
  batch: IcpImportBatch;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
}

/** Per-admin permission map: every sidebar menu key plus the permission-only
 *  extras (EXTRA_PERMISSIONS in lib/menus.ts — e.g. employees_all_branches). */
export type MenuPermissionMap = {
  [K in PermissionKey]: boolean;
};

/** Everything the Smart Assistant knows about an admin account — the
 *  Admin Management picture in one row: identity + role + EFFECTIVE menu
 *  permissions (defaults + explicit toggles) + granted branches + directly
 *  assigned sites. Super admins carry every menu / branch / site. */
export interface AdminAccess {
  profileId: string;
  name: string;
  email: string;
  role: Role;
  /** account creation date (YYYY-MM-DD) */
  created: string;
  /** effective ALLOWED menu labels (super_admin → every menu) */
  menus: string[];
  /** supervised branch names (super_admin → every branch) */
  branches: string[];
  /** directly assigned site names — attendance marking scope
   *  (super_admin → every site) */
  sites: string[];
}

// ============================================================================
// NOC — No Objection Certificates (Automated NOC Preparation System PRD)
// ----------------------------------------------------------------------------
// Lives under the NOC menu permission (its own sidebar toggle since the
// Legal/Documentation dropdown split into ICP Expiry + NOC). The
// whole module is snapshot-based: finalised NOCs freeze the template content
// and every employee row so later edits to templates / employee profiles
// never rewrite an issued document.
// ============================================================================

/** The two PDF output modes (PRD §8). Both share IDENTICAL content
 *  positioning — only the full-page letterhead background image differs. */
export type NocOutputMode = 'with_letterhead' | 'without_letterhead';

/** The branding asset kinds stored per company (PRD §7). The old separate
 *  "seal" + "signature" kinds are merged into ONE "sign_and_seal" stamp
 *  (a single uploaded image), and "footer" joins "letterhead" as a
 *  per-page artwork slot. */
export type NocAssetType = 'letterhead' | 'footer' | 'sign_and_seal';

/** draft → finalised (generated) → archived. DRAFTs are editable; a
 *  FINALISED NOC stays editable too (its reference and finalisation date
 *  never change — only archived records are locked). */
export type NocStatus = 'draft' | 'generated' | 'archived';

/** Page layout configuration carried by every template and frozen into each
 *  NOC snapshot. Reserves are in MILLIMETRES on A4 portrait (210 × 297). */
export interface NocLayoutConfig {
  /** vertical space the letterhead artwork occupies at the top of the page —
   *  the NOC content starts below it in BOTH PDF modes (the hard-copy PDF
   *  leaves the same band blank for pre-printed paper) */
  letterhead_reserve_mm: number;
  /** vertical space kept free at the bottom for the letterhead's footer band */
  footer_reserve_mm: number;
  /** message centred in the footer bar of every soft-copy page (empty → bar
   *  still prints, without text). Frozen per NOC so issued documents never
   *  change when the template is edited. */
  footer_tagline?: string | null;
  /** issuer address line printed on the built-in letterhead's left zone
   *  (e.g. "P.O. Box 97480, Sharjah, UAE") — null hides the line */
  issuer_address?: string | null;
  /** issuer website printed on the built-in letterhead's right zone
   *  (e.g. "www.asmcontracting.ae") — null hides the line */
  issuer_website?: string | null;
}

/** The reference letterhead's footer message (visible on every soft-copy page). */
export const NOC_FOOTER_TAGLINE = 'Combination of Skills, Strength, Life & Ethics';

export const DEFAULT_NOC_LAYOUT: NocLayoutConfig = {
  letterhead_reserve_mm: 36,
  footer_reserve_mm: 14,
  footer_tagline: NOC_FOOTER_TAGLINE,
};

/** Master NOC template (PRD §6). The body / closing / subject hold the
 *  {{placeholder}} tokens resolved at render time (lib/noc.ts). */
export interface NocTemplate {
  id: string;
  name: string;
  description: string | null;
  /** optional issuing-company restriction — null = usable by every company */
  company_id: string | null;
  company_name: string | null;
  subject: string;
  body_content: string;
  closing_content: string;
  layout_config: NocLayoutConfig;
  is_active: boolean;
  /** current version number — bumped on every save (PRD §6.4) */
  version: number;
  created_by_name: string | null;
  created_at: string;
  updated_at: string;
}

/** One frozen historical version of a template (PRD §6.4). Generated NOCs
 *  reference the version they were issued from. */
export interface NocTemplateVersion {
  id: string;
  template_id: string;
  template_name: string;
  version_number: number;
  /** frozen subject / body / closing / layout at save time */
  subject: string;
  body_content: string;
  closing_content: string;
  layout_config: NocLayoutConfig;
  created_by_name: string | null;
  created_at: string;
}

/** Create / update payload for a NOC template. On update the engine bumps the
 *  version and appends a noc_template_version row — old NOCs keep theirs. */
export interface NocTemplateInput {
  id?: string;
  name: string;
  description?: string | null;
  company_id?: string | null;
  subject: string;
  body_content: string;
  closing_content?: string | null;
  layout_config?: NocLayoutConfig;
  is_active?: boolean;
}

/** A company branding asset (PRD §7). In production storage_path points into
 *  the private noc-assets bucket and data_url carries the (short-lived)
 *  signed URL resolved by listNocCompanyAssets; in demo mode storage_path is
 *  decorative and data_url IS the inline PNG data URL. */
export interface NocCompanyAsset {
  id: string;
  company_id: string;
  company_name: string;
  asset_type: NocAssetType;
  asset_name: string;
  storage_path: string;
  /** displayable image URL — demo: inline data URL; prod: signed bucket URL */
  data_url: string | null;
  mime_type: string;
  is_default: boolean;
  is_active: boolean;
  created_at: string;
}

/** Asset upload payload — the client uploads the binary first (Supabase
 *  storage in prod / nothing in demo), then saves the metadata row. */
export interface NocAssetInput {
  id?: string;
  company_id: string;
  asset_type: NocAssetType;
  asset_name: string;
  storage_path: string;
  /** demo mode only — the inline data URL persisted to localStorage */
  data_url?: string | null;
  mime_type: string;
  is_default?: boolean;
  is_active?: boolean;
}

/** One employee row of one NOC — a SNAPSHOT of the employee details as they
 *  appeared when the NOC was saved / finalised (PRD §5 employee data
 *  snapshot). company may be overridden per NOC without touching the profile. */
export interface NocEmployeeRow {
  id: string;
  noc_id: string;
  employee_id: string | null;
  serial_number: number;
  employee_name: string;
  trade: string | null;
  company: string | null;
  nationality: string | null;
  passport_number: string | null;
  /** true when the company value was overridden for this NOC only */
  company_override: string | null;
}

/** Employee selection while building a NOC (draft state). The engine resolves
 *  the live employee details at save time; company_override wins when set. */
export interface NocEmployeeInput {
  employee_id: string;
  company_override?: string | null;
}

/** A NOC record — draft or finalised document (PRD §11.2-D/E). */
export interface NocRecord {
  id: string;
  /** NOC-YYYY-NNNN — assigned once, at finalisation */
  noc_reference: string | null;
  status: NocStatus;
  issuing_company_id: string;
  issuing_company_name: string;
  /** template it was built from (null = the template was deleted) */
  template_id: string | null;
  template_version_id: string | null;
  template_name: string;
  template_version: number | null;
  recipient_company: string;
  recipient_po_box: string | null;
  recipient_location: string | null;
  project_name: string;
  /** the branch this NOC is prepared for — the project auto-registers as a
   *  site under this branch at finalisation when it isn't a known site yet */
  branch_id: string | null;
  branch_name: string | null;
  /** site auto-created by THIS NOC at finalisation (null = the project was
   *  already a known site, or the NOC is still a draft) */
  created_site_id: string | null;
  created_site_name: string | null;
  /** NOC date (YYYY-MM-DD) — defaults to today, editable */
  noc_date: string;
  subject: string;
  body_content: string;
  closing_content: string;
  /** company name printed under the closing ("Thanks & Regard" block) —
   *  null = the full issuing company name. Set it to print an abbreviation
   *  (e.g. "ASM" instead of "ASM Contracting LLC"). */
  closing_company_name: string | null;
  letterhead_asset_id: string | null;
  /** footer artwork (bottom band of every soft-copy page) — null = built-in
   *  footer bar / the letterhead artwork governs */
  footer_asset_id: string | null;
  /** the combined signature + seal stamp image on the closing block */
  sign_and_seal_asset_id: string | null;
  /** signatory block (rendered under the sign & seal stamp + used by placeholders) */
  signature_name: string | null;
  signature_phone: string | null;
  signature_email: string | null;
  /** frozen page layout (from the template at creation time, editable) */
  layout_config: NocLayoutConfig;
  /** employee snapshot rows in serial order */
  employees: NocEmployeeRow[];
  created_by_name: string | null;
  finalised_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Draft create / update payload (finalisation uses the same shape + locks). */
export interface NocRecordInput {
  id?: string;
  issuing_company_id: string;
  template_id?: string | null;
  recipient_company: string;
  recipient_po_box?: string | null;
  recipient_location?: string | null;
  project_name: string;
  /** the branch this NOC is prepared for (required at finalisation — the
   *  auto-registered site lands under it) */
  branch_id?: string | null;
  noc_date: string;
  subject: string;
  body_content: string;
  closing_content?: string | null;
  /** company name printed under the closing — null/empty = issuing company */
  closing_company_name?: string | null;
  letterhead_asset_id?: string | null;
  footer_asset_id?: string | null;
  sign_and_seal_asset_id?: string | null;
  signature_name?: string | null;
  signature_phone?: string | null;
  signature_email?: string | null;
  layout_config?: NocLayoutConfig;
  employees: NocEmployeeInput[];
}

/** Metadata of a generated PDF document (PRD §11.2-F). The PDF bytes are
 *  regenerated on demand from the frozen snapshot (identical output), so this
 *  row is the audit / storage record rather than the only copy. */
export interface NocDocumentMeta {
  id: string;
  noc_id: string;
  document_type: NocOutputMode;
  file_name: string;
  file_size: number | null;
  storage_path: string | null;
  created_at: string;
}

/** Employee directory hit for the NOC employee search (PRD §5 step 4). */
export interface NocEmployeeSearchRow {
  id: string;
  full_name: string;
  employee_code: string;
  trade: string | null;
  nationality: string | null;
  company_name: string | null;
  passport_number: string | null;
}

// ============================================================================
// Input payloads
// ============================================================================

export interface EmployeeInput {
  full_name: string;
  /** Manual employee ID — when blank the system auto-generates one (PUL-YYYY-NNN) */
  employee_code?: string | null;
  nationality: string | null;
  date_of_birth: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  emergency_contact: string | null;
  position: string | null;
  join_date: string | null;
  company_name: string | null;
  passport_number: string | null;
  passport_status: DocumentStatus | null;
  id_number: string | null;
  id_status: DocumentStatus | null;
  current_site_id: string | null;
  /** Branch picked in the Add / Edit Employee form — SAVED on the employee.
   *  undefined = "leave the stored branch untouched" (used by the site-move
   *  helpers); null = "no explicit branch" (falls back to the site's branch). */
  branch_id?: string | null;
  camp_id: string | null;
  camp_block: string | null;
  camp_room: string | null;
  photo: string | null;
  is_team_leader: boolean;
  team_leader_site_id: string | null;
  /** Site SUPERVISOR designation — OPTIONAL with keep-if-missing semantics on
   *  update: undefined = leave the stored designation untouched (the employee
   *  form and site-move helpers omit it); false clears it. On create the
   *  default is "not a supervisor". */
  is_site_supervisor?: boolean;
  supervisor_site_id?: string | null;
  /** Opening balance — blank/null keeps the stored value on update, 0 on create */
  opening_hours?: number | null;
  /** Trade (from the Trade Management list) driving the salary rate */
  trade_id?: string | null;
  /** Salary classification: standard / team_leader / supervisor */
  salary_role?: SalaryRole | null;
}

// ============================================================================
// Working Hours report (Employee Working Hours module)
// ============================================================================

/** Hours one employee accumulated at one site within one month. */
export interface WorkingHoursSiteTotal {
  siteId: string | null; // null → recorded without a site (idle)
  siteName: string;
  totalHours: number;
}

/** One month of an employee's tracked working hours, split by site. */
export interface WorkingHoursMonth {
  year: number;
  month: number; // 1–12
  totalHours: number;
  /** Days with recorded working hours (absent / unmarked days excluded) */
  attendanceDays: number;
  sites: WorkingHoursSiteTotal[];
}

/** Lifetime working-hours report for one employee (database-side aggregation).
 *  Invariants: lifetimeHours = openingHours + Σ monthlyBreakdown.totalHours and
 *  every month's totalHours = Σ its sites' totalHours. */
export interface EmployeeWorkingHoursReport {
  employeeId: string;
  fullName: string;
  employeeCode: string;
  position: string | null;
  siteId: string | null;
  siteName: string | null;
  joinDate: string | null;
  status: EmployeeStatus;
  photo: string | null;
  /** historical balance from before PULSE tracking (never spread over months) */
  openingHours: number;
  /** Σ attendance.hours over all visible records (date-effective per site) */
  trackedHours: number;
  /** openingHours + trackedHours */
  lifetimeHours: number;
  /** newest month first; empty when the employee has no attendance history */
  monthlyBreakdown: WorkingHoursMonth[];
}

export interface LeaveRequestInput {
  employee_id: string;
  leave_type: LeaveType;
  other_type_text: string | null;
  start_date: string;
  end_date: string;
  total_days: number;
  reason: string;
}

export interface UniformEntryInput {
  employee_id: string;
  document_type: 'id' | 'passport';
  document_number: string;
  items: Record<string, boolean>;
  /** issued material lines (stock is decremented per line) */
  line_items: UniformLineItem[];
  site_name: string | null;
  team_leader_name: string | null;
  created_at: string; // ISO or YYYY-MM-DD
  token_number: number | null;
  is_renewal: boolean;
  previous_token_id: number | null;
}

export interface UniformEntryUpdate {
  token_number: number;
  document_type: 'id' | 'passport';
  document_number: string;
  items: Record<string, boolean>;
  /** issued material lines — stock deltas are applied against the old lines */
  line_items: UniformLineItem[];
  site_name: string | null;
  team_leader_name: string | null;
  created_at: string;
}

// ============================================================================
// Trade & Salary system
// ============================================================================

export type SalaryRole = 'standard' | 'team_leader' | 'supervisor';
/** 'manual' marks a salary line created by a Salary Sheet manual edit */
export type ExperienceTier = 'below_threshold' | 'qualified' | 'manual';

export const SALARY_ROLES: { value: SalaryRole; label: string }[] = [
  { value: 'standard', label: 'Standard' },
  { value: 'team_leader', label: 'Team Leader' },
  { value: 'supervisor', label: 'Supervisor' },
];

export const EXPERIENCE_TIERS: { value: ExperienceTier; label: string }[] = [
  { value: 'below_threshold', label: 'Below threshold' },
  { value: 'qualified', label: 'Qualified' },
];
/** Hours at which an employee qualifies for the experienced rate (lifetime) */
export const SALARY_THRESHOLD_HOURS = 1000;

/** Calendar months of employment after which the experienced rate applies */
export const SALARY_THRESHOLD_MONTHS = 6;

/** ABSENT DEDUCTION RULE — the first N absent days of a payroll month are
 *  free; every absent day from the (N+1)th onwards costs
 *  `absent_deduction_amount` (AED). N and the amount are CONFIGURABLE in
 *  Trade Management → Deductions (stored in the deduction_settings table,
 *  see the 20261111c SQL migration); these constants are only the DEFAULTS
 *  used when no settings row exists. The deduction is computed when the
 *  payroll is generated and stored on the settlement as `absent_deduction`
 *  (separate from the manually edited `deduction`). */
export const ABSENT_DEDUCTION_FREE_DAYS = 2;
export const ABSENT_DEDUCTION_RATE = 25;

/** Effective absent-deduction rule (Trade Management → Deductions tab).
 *  `absent_free_days` = how many absences per payroll month are free;
 *  `absent_deduction_amount` = AED charged per absence beyond those. */
export interface DeductionSettings {
  absent_free_days: number;
  absent_deduction_amount: number;
  updated_at: string | null;
  updated_by_name: string | null;
}

/** Payload for updating the absent-deduction rule. */
export interface DeductionSettingsInput {
  absent_free_days: number;
  absent_deduction_amount: number;
}

/** Fallback when no settings row exists yet (fresh DB / RPC failure). */
export const DEFAULT_DEDUCTION_SETTINGS: DeductionSettings = {
  absent_free_days: ABSENT_DEDUCTION_FREE_DAYS,
  absent_deduction_amount: ABSENT_DEDUCTION_RATE,
  updated_at: null,
  updated_by_name: null,
};

/** ------------------------------------------------------------------------
 *  SITE SETTINGS — org-wide configuration edited on the Site Settings page
 *  (super admin only). Covers branding (project + company name shown in the
 *  sidebar, auth screens, attendance paper…), the default look (theme +
 *  accent applied for EVERY admin) and the AI assistant connection the
 *  upcoming in-app AI bot will use (OpenAI-compatible base URL + API key +
 *  model). Mirrored by the site_settings Postgres singleton — see the
 *  20261114 SQL migration.
 *  ------------------------------------------------------------------------ */
export interface SiteSettings {
  /** display name of the project (sidebar, browser title, auth screens) */
  project_name: string;
  /** legal company name printed on the attendance paper */
  company_name: string;
  /** custom company logo (data: or https: URL) — null = the default PULSE mark */
  logo_url: string | null;
  /** org-wide look — applied for every signed-in admin */
  theme: ThemeMode;
  accent: AccentColor;
  /** AI assistant (upcoming in-app bot) connection */
  ai_enabled: boolean;
  /** OpenAI-compatible endpoint, e.g. https://api.openai.com/v1 */
  ai_base_url: string;
  /** model id, e.g. gpt-4o-mini or glm-4.6 */
  ai_model: string;
  /** masked view of the stored API key (never the raw key), '' when unset */
  ai_api_key_masked: string;
  /** how many MONTHS a uniform / material issue lasts before the Uniform
   *  Registry's Renewal column flags it (default 6, super-admin editable) */
  uniform_renewal_months: number;
  /** popup alert switches (Site Settings → Notifications). Turning one off
   *  stops that popup for EVERY admin — the ICP and camp-rent alerts are
   *  completely independent (separate toggles + separate snooze states). */
  notif_icp_expiry_enabled: boolean;
  notif_camp_rent_enabled: boolean;
  /** Experienced (qualified) rate rule (Site Settings → Salary
   *  Qualification): an employee qualifies at salary_qualification_hours
   *  LIFETIME working hours OR salary_qualification_months calendar months
   *  of employment — whichever comes first (20270102b). */
  salary_qualification_hours: number;
  salary_qualification_months: number;
  updated_at: string | null;
  updated_by_name: string | null;
}

/** Payload for updating site settings — every field optional (patch). The
 *  raw API key is WRITE-ONLY: undefined = keep the stored key, '' = clear it. */
export interface SiteSettingsInput {
  project_name?: string;
  company_name?: string;
  /** undefined = keep, '' = reset to the default logo, otherwise a data:/https: URL */
  logo_url?: string;
  theme?: ThemeMode;
  accent?: AccentColor;
  ai_enabled?: boolean;
  ai_base_url?: string;
  ai_model?: string;
  ai_api_key?: string;
  /** uniform / material renewal duration in months (1–60) */
  uniform_renewal_months?: number;
  /** popup alert switches — patch one without touching the other */
  notif_icp_expiry_enabled?: boolean;
  notif_camp_rent_enabled?: boolean;
  /** salary qualification rule (hours 1–99999, months 1–60) */
  salary_qualification_hours?: number;
  salary_qualification_months?: number;
}

/** Fallback when no settings row exists yet (fresh DB / RPC failure). */
export const DEFAULT_SITE_SETTINGS: SiteSettings = {
  project_name: 'PULSE Workforce',
  company_name: 'PULSE WORKFORCE OS LLC.',
  logo_url: null,
  theme: 'dark',
  accent: 'violet',
  ai_enabled: false,
  ai_base_url: 'https://api.openai.com/v1',
  ai_model: 'gpt-4o-mini',
  ai_api_key_masked: '',
  uniform_renewal_months: 6,
  notif_icp_expiry_enabled: true,
  notif_camp_rent_enabled: true,
  salary_qualification_hours: SALARY_THRESHOLD_HOURS,
  salary_qualification_months: SALARY_THRESHOLD_MONTHS,
  updated_at: null,
  updated_by_name: null,
};

/** Mask an API key for display: keep only the last 4 characters. */
export const maskApiKey = (key: string): string =>
  key ? `••••••••${key.slice(-4)}` : '';

/** A trade (Electrician, Plumber, …) with its own effective-dated rate grid.
 *  Trades are BRANCH-OWNED: `branch_id` pins a trade (and its whole rate
 *  book) to one branch, so the SAME trade name can carry DIFFERENT rates in
 *  different branches — they never mix. `branch_id: null` marks an org-wide
 *  "All Branches" trade shared by every branch (super admins only). */
export interface Trade {
  id: string;
  name: string;
  /** owning branch — null = the shared "All Branches" trade book */
  branch_id: string | null;
  description: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

/** A CUSTOM (per-employee × trade) flat hourly rate override — the Custom
 *  Rates tab of Trade / Deduction Management (20270104). When in force it
 *  replaces the trade's WHOLE role × tier grid for that one employee; every
 *  other employee keeps following the global rate system. Effective-dated
 *  like TradeRate so historical payroll never silently re-prices. */
export interface EmployeeTradeRate {
  id: string;
  employee_id: string;
  trade_id: string;
  /** resolved trade name (join) */
  trade_name: string;
  hourly_rate: number;
  effective_from: string; // YYYY-MM-DD
  effective_to: string | null;
  created_at: string;
}

export interface EmployeeTradeRateInput {
  employee_id: string;
  trade_id: string;
  hourly_rate: number;
  /** default today; future allowed — backdating is super-admin only */
  effective_from: string;
}

/** One effective-dated rate cell (trade × salary role × experience tier) */
export interface TradeRate {
  id: string;
  trade_id: string;
  salary_role: SalaryRole;
  experience_tier: ExperienceTier;
  hourly_rate: number;
  effective_from: string; // YYYY-MM-DD
  effective_to: string | null;
  created_at: string;
}

export interface TradeRateInput {
  salary_role: SalaryRole;
  experience_tier: ExperienceTier;
  hourly_rate: number;
}

export interface TradeInput {
  name: string;
  description: string | null;
  /** owning branch — null = the shared org-wide trade (super admin only);
   *  normal admins must pick one of their granted branches */
  branch_id?: string | null;
  /** false → inactive draft (hidden from new employee selection, not used for salary) */
  is_active?: boolean;
  /** initial effective-dated rates (today); may be partial when is_active=false */
  rates: TradeRateInput[];
}

/** Effective-dated employee trade/role assignment (historical payroll accuracy) */
export interface EmployeeSalaryAssignment {
  id: string;
  employee_id: string;
  employee_name: string;
  trade_id: string;
  trade_name: string;
  salary_role: SalaryRole;
  effective_from: string;
  effective_to: string | null;
  created_at: string;
}

/** Eligibility snapshot for the experienced (qualified) rate.
 *  Q = min(join_date + 6 calendar months, date lifetime hours reach 1,000). */
export interface SalaryEligibility {
  employee_id: string;
  full_name: string;
  employee_code: string;
  join_date: string | null;
  opening_hours: number;
  tracked_hours: number;
  lifetime_hours: number;
  /** join_date + 6 calendar months (month-end clamped) */
  six_month_date: string | null;
  threshold_hours: number;
  /** date on which cumulative lifetime hours reach the threshold (null if never) */
  threshold_date: string | null;
  /** hours still needed to reach the threshold (0 when reached) */
  hours_to_threshold: number;
  /** 0–100 progress toward the threshold */
  progress_percent: number;
  qualified: boolean;
  qualification_date: string | null;
  qualification_reason: 'opening_balance' | 'six_months' | 'thousand_hours' | null;
  as_of: string;
  trade_id: string | null;
  trade_name: string | null;
  salary_role: SalaryRole;
  /** rate applicable right now for trade × role × current tier */
  current_rate: number | null;
  /** true → current_rate comes from a CUSTOM per-employee rate (20270104) */
  has_custom_rate?: boolean;
}

export type PayrollPeriodStatus = 'draft' | 'finalized';
export type PaymentStatus = 'unpaid' | 'paid';

export interface PayrollPeriodVM {
  id: string;
  year: number;
  month: number;
  status: PayrollPeriodStatus;
  created_by: string | null;
  finalized_by: string | null;
  finalized_at: string | null;
  created_at: string;
}

/** One rate-segment salary line (explainable, auditable payroll) */
export interface PayrollSalaryLineVM {
  site_id: string | null;
  site_name: string;
  date: string;
  trade_id: string | null;
  trade_name: string;
  salary_role: SalaryRole;
  experience_tier: ExperienceTier;
  hours: number;
  hourly_rate: number;
  gross_amount: number;
  /** true → priced by a CUSTOM per-employee rate (Custom Rates tab) —
   *  painted TEAL in the Salary Sheet; the unique custom-rate color */
  is_custom_rate?: boolean;
}

/** Employee × site × month aggregate (Salary Sheet site group row) */
export interface PayrollEmployeeSiteVM {
  site_id: string | null;
  site_name: string;
  total_hours: number;
  below_threshold_hours: number;
  qualified_hours: number;
  standard_hours: number;
  team_leader_hours: number;
  supervisor_hours: number;
  gross_salary: number;
  has_missing_rate: boolean;
  /** true → hand-edited in the Salary Sheet; recalculation never touches it */
  manually_edited?: boolean;
  /** true → Idle Employees placeholder row (no real site row behind it) */
  synthetic?: boolean;
  /** approved time card hours at THIS site (null → not entered); present on
   * the Salary Sheet site-group rows and the Payroll e.sites[] rows */
  time_card_hours?: number | null;
  /** per-site time card DIFFERENCE amount = (time card hours − attendance
   * hours) × rate (rate = site gross ÷ site hours) — null → not entered */
  time_card_amount?: number | null;
  lines: PayrollSalaryLineVM[];
}

/** One entry of a site's time card — hours null → remove the entry */
export interface SiteTimeCardEntry {
  employee_id: string;
  hours: number | null;
}

/** Employee × month consolidated settlement (advance/deduction/net once) */
export interface PayrollEmployeeVM {
  id: string;
  payroll_period_id: string;
  employee_id: string;
  full_name: string;
  employee_code: string;
  nationality: string | null;
  photo: string | null;
  status: EmployeeStatus;
  /** accommodation camp (Payroll filters — same data as the Employees page) */
  camp_id: string | null;
  camp_name: string | null;
  trade_id: string | null;
  trade_name: string | null;
  /** how this employee is paid (live employee field — read at report time) */
  payment_type: PaymentType | null;
  /** card type NAME when payment_type = 'card' (Payroll column + filter) */
  card_type: string | null;
  salary_role: SalaryRole;
  total_hours: number;
  opening_lifetime_hours: number;
  closing_lifetime_hours: number;
  below_threshold_hours: number;
  qualified_hours: number;
  /** hours with a trade but no effective rate on that date */
  unrated_hours: number;
  /** hours without any trade assigned */
  unassigned_hours: number;
  /** approved TIME CARD hours of the month (Σ per-site entries, entered per
   * site on the Salary Sheet) — null → nothing entered yet; the Final Hours
   * + Balance columns render only when present */
  time_card_hours: number | null;
  /** Σ per-site (time card − attendance hours) × rate — the time card
   * difference. POSITIVE → added to the Payroll net payable (shown as
   * "base + extra = total"); NEGATIVE → carried to the NEXT month's advance
   * (added there by the save RPC, with a note). null → nothing entered */
  time_card_amount: number | null;
  gross_salary: number;
  advance: number;
  /** how much of the stored advance came from the Advance Book (due
   *  records scheduled for THIS period — folded in by the sync). The rest of
   *  the advance is manual entry + the time-card carryover. */
  advance_book_applied: number;
  /** the employee's DUE advance records (any cut month) — the Payroll Advance
   *  popover lists them; rescheduling one to this month folds it in */
  advance_book_due: AdvanceBookDueRecord[];
  deduction: number;
  /** automatic absent deduction — absences beyond the configured free days
 *  of the month × the configured amount (Trade Management → Deductions);
 *  counted from attendance records with status 'absent'. When edited on the
 *  Payroll page this holds the ACTUAL (hand-entered) amount and
 *  absent_deduction_edited is true — the Payroll page value has priority
 *  over the rule and survives every recalculation */
  absent_deduction: number;
  /** true → absent_deduction was hand-edited on the Payroll page (the stored
 *   amount is the actual deduction; reset returns it to the rule) */
  absent_deduction_edited?: boolean;
  net_salary: number;
  payment_status: PaymentStatus;
  paid_at: string | null;
  paid_by: string | null;
  paid_by_name: string | null;
  notes: string | null;
  /** true → hand-edited in the Salary Sheet; recalculation never touches it */
  manually_edited?: boolean;
  /** qualification inputs for the Payroll hours tooltip (from sheet data) */
  join_date: string | null;
  /** join date + 6 calendar months (the alternative qualification route) */
  six_month_date: string | null;
  /** first date the lifetime cumulative (opening + tracked hours) reached 1,000 h */
  threshold_date: string | null;
  sites: PayrollEmployeeSiteVM[];
}

export interface SalarySheetTotals {
  employees: number;
  total_hours: number;
  gross_salary: number;
  advances: number;
  deductions: number;
  net_payable: number;
  paid_count: number;
  unpaid_count: number;
}

export interface SalarySheetSiteGroup {
  site_id: string | null;
  site_name: string;
  employees: number;
  total_hours: number;
  gross_salary: number;
  /** Σ approved time card hours of this site's employees (null → none) */
  time_card_total?: number | null;
  /** Σ per-site time card difference amounts of this site's employees
   * (null → none) — powers the site header indicator + Difference column */
  time_card_amount_total?: number | null;
  /** true → the trailing "Idle Employees" group (no current site / unassigned hours) */
  idle?: boolean;
  rows: (PayrollEmployeeSiteVM & {
    employee_id: string;
    full_name: string;
    employee_code: string;
    nationality: string | null;
    photo: string | null;
    trade_name: string | null;
    salary_role: SalaryRole;
  })[];
}

export interface SalarySheetReport {
  exists: boolean;
  period: PayrollPeriodVM | null;
  totals: SalarySheetTotals;
  sites: SalarySheetSiteGroup[];
  employees: PayrollEmployeeVM[];
  audit: {
    id: string;
    action: string;
    actor_name: string | null;
    details: string | null;
    created_at: string;
  }[];
}

export interface PayrollAdjustmentInput {
  advance: number;
  deduction: number;
  notes: string | null;
  /** PRESENT → store this as the ACTUAL absent deduction (flagged — the
   *  Payroll page value has priority and survives every recalculation).
 *  Omit it to leave the absent deduction untouched. */
  absent_deduction?: number;
  /** true → recompute the absent deduction from the configured rule and
   *  clear the edited flag (ignored when absent_deduction is present). */
  absent_auto?: boolean;
}

// ============================================================================
// Advance Book — the advance ledger (due / cleared + cut-month scheduling)
// ============================================================================

/** A DUE advance record attached to a Payroll row (subset of AdvanceRecordVM). */
export interface AdvanceBookDueRecord {
  id: string;
  amount: number;
  given_date: string;
  cut_year: number;
  cut_month: number;
  note: string | null;
}

/** One advance ledger row — status is DERIVED from the payroll data:
 *  cleared = the cut month's salary was PAID with this advance folded in. */
export interface AdvanceRecordVM {
  id: string;
  employee_id: string;
  full_name: string;
  employee_code: string;
  photo: string | null;
  amount: number;
  given_date: string;
  cut_year: number;
  cut_month: number;
  note: string | null;
  /** true → born from a time-card carryover (source = a payroll period's
   *  time card), not added by hand; optional until the 20261113f migration
   *  has run (older prod data omits it) */
  from_time_card?: boolean;
  cleared: boolean;
  cleared_at: string | null;
  /** true → the amount is currently inside the cut month's Advance column */
  applied: boolean;
  /** due + the cut month already passed without the salary being paid */
  overdue: boolean;
  created_by_name: string | null;
  created_at: string;
}

export interface AdvanceBookTotals {
  due_count: number;
  due_amount: number;
  overdue_count: number;
  overdue_amount: number;
  cleared_count: number;
  cleared_amount: number;
}

export interface AdvanceBookReport {
  records: AdvanceRecordVM[];
  totals: AdvanceBookTotals;
}

/** Add / edit (reschedule) payload — save_advance_record RPC. */
export interface AdvanceRecordInput {
  /** present → edit an existing DUE record; absent → add a new one */
  id?: string;
  employee_id: string;
  amount: number;
  given_date: string;
  cut_year: number;
  cut_month: number;
  note?: string | null;
}

/** One manually overridden employee × site row of the Salary Sheet */
export interface SalarySheetSiteUpdate {
  /** null → the "No site" row */
  site_id: string | null;
  total_hours: number;
  hourly_rate: number | null;
  gross_salary: number;
}

/** Salary Sheet edit-mode save. THE SHEET RECORD HAS PRIORITY: manual site
 *  values overwrite the calculated data and are preserved on recalculation;
 *  a trade picked here overwrites the employee's stored trade. The absent
 *  deduction follows the SAME rule as the Payroll page: a value present in
 *  the payload is stored as the actual amount (flagged); absent_auto returns
 *  it to the configured rule. */
export interface SalarySheetRowUpdate {
  payroll_employee_id: string;
  /** present → overwrite the stored trade (null = no trade) */
  trade_id?: string | null;
  advance?: number;
  deduction?: number;
  notes?: string | null;
  /** present → store as the ACTUAL absent deduction (flagged, priority) */
  absent_deduction?: number;
  /** true → absent deduction back to the configured rule */
  absent_auto?: boolean;
  /** manual site-row overrides; any entry freezes the settlement */
  sites?: SalarySheetSiteUpdate[];
}

// ============================================================================
// Realtime
// ============================================================================

export type RealtimeTable =
  | 'profiles'
  | 'menu_permission'
  | 'admin_site'
  | 'branch'
  | 'admin_branch'
  | 'site'
  | 'camp'
  | 'employee'
  | 'attendance'
  | 'notification'
  | 'warning'
  | 'fine'
  | 'termination_letter'
  | 'leave_request'
  | 'cancellation_request'
  | 'uniform_registry'
  | 'uniform_material'
  | 'medicine'
  | 'medicine_record'
  | 'legal_document'
  | 'icp_tracking_record'
  | 'icp_import_batch'
  | 'icp_appointment'
  | 'icp_history'
  | 'noc_template'
  | 'noc_template_version'
  | 'noc_company_asset'
  | 'noc_record'
  | 'noc_employee'
  | 'noc_document'
  | 'site_transfer'
  | 'company'
  | 'card_type'
  | 'employee_note'
  | 'trades'
  | 'trade_rate_history'
  | 'employee_salary_assignment'
  | 'employee_trade_rate'
  | 'payroll_period'
  | 'payroll_employee'
  | 'payroll_time_card'
  | 'advance_record'
  | 'deduction_settings'
  | 'attendance_share_link'
  | 'site_settings';

export interface MonthlySummaryRow {
  month: string; // YYYY-MM
  status: AttendanceStatus;
  count: number;
}

/** One row of a bulk day-entry batch (same value semantics as markAttendance) */
export interface BulkAttendanceEntry {
  employee_id: string;
  date: string; // YYYY-MM-DD
  /** 'A' (absent) | numeric hours text ('10', '8.5') | '' / null (clear) */
  value: string | null;
}

// ============================================================================
// Shareable digital attendance sheets (per-site links sent over WhatsApp)
// ============================================================================

/** A one-time share link row as shown in the attendance page's right sidebar */
export interface AttendanceShareLink {
  id: string;
  token: string;
  site_id: string | null;
  site_name: string;
  month_key: string; // YYYY-MM
  created_by: string | null;
  created_by_name?: string | null;
  created_at: string;
  /** active = editable through the link; submitted = locked (saved sheet) */
  status: 'active' | 'submitted';
  submitted_at: string | null;
  submitted_by: string | null;
  submit_count: number;
  edit_granted_at: string | null;
  edit_granted_by: string | null;
  /** create only: true when today's link for this site + month already
   *  existed and was handed back instead of creating a new one (ONE link
   *  per site per day — clicking Send Link again just opens the sidebar) */
  reused?: boolean;
}

/** One employee row of a shared digital sheet */
export interface SharedSheetEmployee {
  id: string;
  name: string;
  code: string;
  trade: string | null;
  /** paper row tints + trade suffixes (TL / SUPERVISOR), as on the A4 form */
  is_team_leader?: boolean;
  is_supervisor?: boolean;
  /** 'YYYY-MM-DD' → cell text ('' | hours | 'A' | free-text marker) */
  cells: Record<string, string>;
  /** dates the employee belongs to the link's site (date-effective) */
  markable: string[];
  /** snapshot rows carry their frozen totals */
  total_hours?: number;
  absents?: number;
}

/** An EXTRA EMPLOYEES row of the shared paper (walk-ins: kept with the saved
 * form only — they have no employee record, so they never reach the
 * attendance table) */
export interface SharedSheetExtra {
  name: string;
  code: string;
  trade: string;
  /** signature-column mark: hours | 'A' | short free text | '' */
  mark: string;
}

/** The frozen copy stored when a shared sheet is submitted */
export interface SharedSheetSnapshot {
  saved_at: string;
  site_name: string;
  client_name?: string | null;
  project_name?: string | null;
  month_key: string;
  year: number;
  month: number;
  days: number;
  employees: SharedSheetEmployee[];
  totals: { hours: number; absents: number };
  /** the date the submitted paper was showing (YYYY-MM-DD) */
  paper_date?: string;
  /** the paper's EXTRA EMPLOYEES rows at save time */
  extras?: SharedSheetExtra[];
  /** the paper's TOTAL PRESENT / TOTAL ABSENT boxes (server-computed) */
  total_present?: number;
  total_absent?: number;
}

/** get_shared_attendance_sheet payload — active link: live crew; submitted: snapshot */
export interface SharedSheetPayload {
  exists: boolean;
  token: string;
  site_id?: string | null;
  site_name: string;
  month_key: string;
  year?: number;
  month?: number;
  days?: number;
  /** paper header fields (active links; submitted → snapshot carries them) */
  client_name?: string | null;
  project_name?: string | null;
  status: 'active' | 'submitted';
  submitted_at: string | null;
  submitted_by: string | null;
  submit_count?: number;
  edit_granted_at: string | null;
  created_at: string;
  today: string;
  /** crew + current marks (status = 'active' only) */
  employees: SharedSheetEmployee[];
  /** the saved sheet (status = 'submitted' only) */
  snapshot: SharedSheetSnapshot | null;
}

/** One changed cell of a shared-sheet submission */
export interface SharedSheetSubmitEntry {
  employee_id: string;
  date: string; // YYYY-MM-DD
  value: string | null;
}

/** The paper-form metadata frozen with a submission (20261108b): the date
 * the paper was showing and its EXTRA EMPLOYEES rows. Totals are computed
 * server-side from the final marks. */
export interface SharedSheetSubmitMeta {
  paper_date: string; // YYYY-MM-DD
  extras: SharedSheetExtra[];
}

/** submit_shared_attendance_sheet result */
export interface SharedSheetSubmitResult {
  ok: boolean;
  applied: number;
  skipped: number;
  saved_at: string;
  paper_date?: string;
  total_present?: number;
  total_absent?: number;
}

// ============================================================================
// Constants used across the app
// ============================================================================

export const UNIFORM_ITEMS: { key: string; label: string; emoji: string }[] = [
  { key: 'uniform', label: 'Uniform', emoji: '👕' },
  { key: 'shoes', label: 'Shoes', emoji: '👟' },
  { key: 'helmet', label: 'Helmet', emoji: '🪖' },
  { key: 'bottle', label: 'Bottle', emoji: '🧴' },
  { key: 'safetyJacket', label: 'Safety Jacket', emoji: '🦺' },
  { key: 'mattress', label: 'Mattress', emoji: '🛏️' },
  { key: 'pillow', label: 'Pillow', emoji: '🛋️' },
];

export const LEAVE_TYPES: { value: LeaveType; label: string }[] = [
  { value: 'casual', label: 'Casual Leave' },
  { value: 'sick', label: 'Sick Leave' },
  { value: 'annual', label: 'Annual Leave' },
  { value: 'emergency', label: 'Emergency Leave' },
  { value: 'marriage', label: 'Marriage Leave' },
  { value: 'other', label: 'Other' },
];

export const ATTENDANCE_STATUSES: {
  value: AttendanceStatus;
  label: string;
  short: string;
  color: string;
}[] = [
  { value: 'present', label: 'Present', short: 'P', color: '#22c55e' },
  { value: 'absent', label: 'Absent', short: 'A', color: '#ef4444' },
];

// MENU_KEYS / MenuKey now live in lib/menus.ts (auto-synced with the sidebar).
export { MENU_KEYS } from './menus';
export type { PermissionKey, ExtraPermissionKey } from './menus';
