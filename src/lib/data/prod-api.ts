// ============================================================================
// PULSE Workforce OS — Production data API (Supabase-backed)
// ----------------------------------------------------------------------------
// Reads use supabase-js (RLS-protected) and all business-rule writes go
// through the Postgres RPC functions defined in supabase/schema.sql.
// ============================================================================

import { type RealtimeChannel } from '@supabase/supabase-js';
import { supabase } from '@/lib/supabase/client';
import { effectiveEmployeeStatus, type LeaveLike } from '@/lib/leave';
import {
  type AdminSiteAssignment,
  type Attendance,
  type BulkAttendanceEntry,
  type Branch,
  type BranchWithCount,
  type AdvanceBookReport,
  type AdvanceRecordInput,
  type Camp,
  type CampWithCount,
  type CardType,
  type Company,
  type CancellationRequestVM,
  type EmployeeInput,
  type EmployeeNote,
  type EmployeeSalaryAssignment,
  type EmployeeVM,
  type EmployeeWorkingHoursReport,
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
  type MenuPermissionMap,
  type AdminAccess,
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
  type RealtimeTable,
  type SalaryEligibility,
  type SalarySheetReport,
  type SalarySheetRowUpdate,
  type SalaryRole,
  type SharedSheetPayload,
  type SharedSheetSubmitEntry,
  type SharedSheetSubmitMeta,
  type SharedSheetSubmitResult,
  type SiteTimeCardEntry,
  type AttendanceShareLink,
  type DeductionSettings,
  type DeductionSettingsInput,
  type Site,
  type SiteSettings,
  type SiteSettingsInput,
  type SiteTransfer,
  type SiteWithCount,
  type Trade,
  type TradeInput,
  type TradeRate,
  type TradeRateInput,
  type EmployeeTradeRate,
  type EmployeeTradeRateInput,
  type TerminationLetter,
  type TerminationLetterVM,
  type TerminationNoticeBasis,
  type UniformEntry,
  type UniformEntryInput,
  type UniformEntryUpdate,
  type UniformMaterial,
  type UniformMaterialInput,
  type Warning,
  type WarningVM,
} from '@/lib/types';
import { ABSENT_DEDUCTION_FREE_DAYS, ABSENT_DEDUCTION_RATE, DEFAULT_SITE_SETTINGS } from '@/lib/types';
import { MENUS, defaultPermissionMap, legacyMenuGrants, permissionLabel, type PermissionKey } from '@/lib/menus';

const sb = () => {
  if (!supabase) throw new Error('Supabase is not configured');
  return supabase;
};

const assertOk = (error: { message: string } | null): void => {
  if (error) throw new Error(error.message);
};

/** Relay a NocRecordInput to the save_noc_record / finalise_noc RPCs — the
 *  JSON payload shape both share (nulls instead of undefined; employees as
 *  {employee_id, company_override} pairs, snapshots resolved server-side). */
function nocPayload(input: NocRecordInput): Record<string, unknown> {
  return {
    id: input.id ?? null,
    issuing_company_id: input.issuing_company_id,
    template_id: input.template_id ?? null,
    recipient_company: input.recipient_company,
    recipient_po_box: input.recipient_po_box ?? null,
    recipient_location: input.recipient_location ?? null,
    project_name: input.project_name,
    branch_id: input.branch_id ?? null,
    noc_date: input.noc_date,
    subject: input.subject,
    body_content: input.body_content,
    closing_content: input.closing_content ?? null,
    closing_company_name: input.closing_company_name ?? null,
    letterhead_asset_id: input.letterhead_asset_id ?? null,
    footer_asset_id: input.footer_asset_id ?? null,
    sign_and_seal_asset_id: input.sign_and_seal_asset_id ?? null,
    signature_name: input.signature_name ?? null,
    signature_phone: input.signature_phone ?? null,
    signature_email: input.signature_email ?? null,
    layout_config: input.layout_config ?? null,
    employees: (input.employees ?? []).map((e) => ({
      employee_id: e.employee_id,
      company_override: e.company_override ?? null,
    })),
  };
}

/**
 * Headers for the service-role API routes (/api/admin-users): attaches the
 * signed-in admin's Supabase access token so the route can verify the caller
 * is a super admin (its Authorization header is mandatory — without it the
 * route responds 401 "Missing authorization").
 */
async function authJsonHeaders(): Promise<Record<string, string>> {
  const { data: { session } } = await sb().auth.getSession();
  return {
    'Content-Type': 'application/json',
    ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
  };
}

/** Local-time today as YYYY-MM-DD — the effective date of a recorded site move. */
const localTodayYMD = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

// ---------------------------------------------------------------------------
// API implementation
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Shared Realtime channel & subscriber registry (avoids duplicate channels/listeners on hot reloads & multiple components)
// ---------------------------------------------------------------------------
let activeRealtimeChannel: RealtimeChannel | null = null;
const realtimeListeners = new Set<(tables: RealtimeTable[] | string[]) => void>();
let teardownTimeout: ReturnType<typeof setTimeout> | null = null;

/** Local "your own write" notification — fires the realtime listeners for the
 *  given tables WITHOUT waiting for the Supabase postgres_changes round-trip.
 *  This is the exact contract the demo engine's saveAndEmit gives every
 *  mutation (own writes included): views depending on useRealtimeVersion
 *  refetch immediately, so the user NEVER has to reload after acting — even
 *  when the project's realtime delivery is delayed or the channel flaps.
 *  Duplicate bumps (real event arriving afterwards) are harmless: the version
 *  counter is debounced and refetches are idempotent. */
function notifyLocal(tables: string[]): void {
  realtimeListeners.forEach((listener) => {
    try {
      listener(tables);
    } catch (err) {
      console.error('Realtime listener error:', err);
    }
  });
}

function ensureRealtimeChannel(): void {
  if (teardownTimeout) {
    clearTimeout(teardownTimeout);
    teardownTimeout = null;
  }

  if (activeRealtimeChannel || !supabase) return;

  const client = supabase;
  const tables: RealtimeTable[] = [
    'profiles',
    'menu_permission',
    'admin_site',
    'branch',
    'admin_branch',
    'site',
    'camp',
    'employee',
    'attendance',
    'notification',
    'warning',
    'fine',
    'leave_request',
    'cancellation_request',
    'uniform_registry',
    'site_transfer',
    'company',
    'card_type',
    'employee_note',
    'trades',
    'trade_rate_history',
    'employee_salary_assignment',
    'employee_trade_rate',
    'payroll_period',
    'payroll_employee',
    'attendance_share_link',
    'advance_record',
    'site_settings',
    'termination_letter',
    'medicine',
    'medicine_record',
    'uniform_material',
    'legal_document',
    'icp_tracking_record',
    'noc_template',
    'noc_template_version',
    'noc_company_asset',
    'noc_record',
    'noc_document',
  ];

  // Clean up any stale channel on the same topic before subscribing
  const existing = client.getChannels().find((c) => c.topic === 'realtime:pulse-db-changes');
  if (existing) {
    client.removeChannel(existing);
  }

  const channel = client.channel('pulse-db-changes');
  tables.forEach((t) => {
    channel.on('postgres_changes', { event: '*', schema: 'public', table: t }, () => {
      realtimeListeners.forEach((listener) => {
        try {
          listener([t]);
        } catch (err) {
          console.error('Realtime listener error:', err);
        }
      });
    });
  });

  channel.subscribe();
  activeRealtimeChannel = channel;
}

export const prodApi = {
  mode: 'supabase' as const,

  // ---- auth ---------------------------------------------------------------
  async hasProfiles(): Promise<boolean> {
    const { data, error } = await sb().rpc('has_any_profiles');
    assertOk(error);
    return Boolean(data);
  },

  async signIn(email: string, password: string): Promise<Profile> {
    const { error } = await sb().auth.signInWithPassword({ email, password });
    if (error) {
      // GoTrue 500 "Database error querying schema" = the account's auth row
      // has NULL in a column Auth scans as a non-nullable string (typical
      // for SQL-seeded logins). Point the admin at the one-file fix.
      if (/database error querying schema/i.test(error.message)) {
        throw new Error(
          "This account's login record is damaged (a known Supabase issue for SQL-seeded accounts). " +
            'Run supabase/migrations/20261113b_auth_user_null_backfill.sql in the Supabase SQL editor to repair all accounts at once, ' +
            'or ask a super admin to reset this password from Admin Management (it auto-repairs the account).',
        );
      }
      throw new Error(error.message);
    }
    const profile = await this.getSessionProfile();
    if (!profile) throw new Error('Signed in but no profile found — did you run the schema.sql migration?');
    if (profile.role === 'pending') {
      await this.signOut();
      throw new Error('Your account is awaiting approval by a super admin.');
    }
    return profile;
  },

  async signUpInitial(name: string, email: string, password: string): Promise<Profile> {
    const { data, error } = await sb().auth.signUp({
      email,
      password,
      options: { data: { name } },
    });
    if (error) throw new Error(error.message);
    if (!data.session) {
      throw new Error('Email confirmation is required. Confirm your email, then sign in (or disable "Confirm email" in Supabase Auth settings).');
    }
    const profile = await this.getSessionProfile();
    if (!profile) throw new Error('Profile creation failed — did you run the schema.sql migration (handle_new_user trigger)?');
    return profile;
  },

  async signOut(): Promise<void> {
    await sb().auth.signOut();
  },

  async getSessionProfile(): Promise<Profile | null> {
    const { data: { user } } = await sb().auth.getUser();
    if (!user) return null;
    const { data, error } = await sb().from('profiles').select('*').eq('id', user.id).maybeSingle();
    if (error) return null;
    return (data as Profile | null);
  },

  // ---- profiles / admins ------------------------------------------------------
  async listProfiles(): Promise<Profile[]> {
    const { data, error } = await sb().from('profiles').select('*').order('created_at');
    assertOk(error);
    return ((data ?? []) as Profile[]).sort((a, b) =>
      a.role === b.role ? a.name.localeCompare(b.name) : a.role === 'super_admin' ? -1 : 1,
    );
  },

  async createProfile(email: string, name: string, password: string, role: 'admin' | 'super_admin'): Promise<Profile> {
    const res = await fetch('/api/admin-users', {
      method: 'POST',
      headers: await authJsonHeaders(),
      body: JSON.stringify({ action: 'create', email, name, password, role }),
    });
    const json = (await res.json()) as { error?: string; profile?: Profile };
    if (!res.ok || json.error) throw new Error(json.error ?? 'Failed to create user');
    return json.profile as Profile;
  },

  async updateProfile(
    id: string,
    input: { name?: string; email?: string; password?: string; role?: 'admin' | 'super_admin' },
  ): Promise<Profile> {
    // Fetch current profile first: GoTrue rejects updateUserById when the email
    // is identical to the current one, so only send it when it really changed.
    const { data: existing } = await sb().from('profiles').select('*').eq('id', id).maybeSingle();
    const emailChanged = Boolean(
      input.email && existing && input.email.toLowerCase() !== existing.email.toLowerCase(),
    );
    if (emailChanged || input.password) {
      const res = await fetch('/api/admin-users', {
        method: 'POST',
        headers: await authJsonHeaders(),
        body: JSON.stringify({
          action: 'update',
          id,
          email: emailChanged ? input.email : undefined,
          password: input.password || undefined,
        }),
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok || json.error) throw new Error(json.error ?? 'Failed to update user');
    }
    if (input.name !== undefined || input.role !== undefined) {
      const { data, error } = await sb().rpc('update_profile_admin', {
        p_id: id,
        p_name: input.name ?? existing?.name ?? 'User',
        p_role: input.role ?? existing?.role,
      });
      assertOk(error);
      return data as unknown as Profile;
    }
    const profile = await this.getSessionProfile();
    const { data } = await sb().from('profiles').select('*').eq('id', id).maybeSingle();
    return (data as Profile) ?? profile!;
  },

  async deleteProfile(id: string): Promise<void> {
    const res = await fetch('/api/admin-users', {
      method: 'POST',
      headers: await authJsonHeaders(),
      body: JSON.stringify({ action: 'delete', id }),
    });
    const json = (await res.json()) as { error?: string };
    if (!res.ok || json.error) throw new Error(json.error ?? 'Failed to delete user');
  },

  async setPreferences(theme: 'dark' | 'light', accent: 'violet' | 'emerald' | 'amber' | 'rose', name?: string): Promise<Profile> {
    const { data, error } = await sb().rpc('set_preferences', {
      p_name: name ?? null,
      p_theme: theme,
      p_accent: accent,
    });
    assertOk(error);
    return data as unknown as Profile;
  },

  /** Self-service password change (My Settings page): verifies the CURRENT
   *  password by re-authenticating with it, then updates the session user. */
  async changeOwnPassword(currentPassword: string, newPassword: string): Promise<void> {
    const { data: { user: u } } = await sb().auth.getUser();
    if (!u?.email) throw new Error('No signed-in session found.');
    const { error: authError } = await sb().auth.signInWithPassword({ email: u.email, password: currentPassword });
    if (authError) throw new Error('The current password is incorrect.');
    const { error } = await sb().auth.updateUser({ password: newPassword });
    if (error) throw new Error(error.message);
  },

  async getMenuPermissions(profileId: string): Promise<MenuPermissionMap> {
    const { data, error } = await sb().from('menu_permission')
      .select('menu_key, allowed').eq('profile_id', profileId);
    assertOk(error);
    // start from the menu config defaults (lib/menus.ts) so newly added
    // sidebar menus appear for every admin until a super admin toggles them
    const map = defaultPermissionMap();
    const rows = (data ?? []) as { menu_key: string; allowed: boolean }[];
    rows.forEach((row) => {
      if (row.menu_key in map) map[row.menu_key as keyof MenuPermissionMap] = row.allowed;
    });
    // grandfather pre-split grants (the old single legal_docs menu became
    // the icp_expiry + noc pair) for databases not yet migrated — an
    // explicit row for a new key always wins
    Object.entries(legacyMenuGrants(rows)).forEach(([k, v]) => {
      if (k in map) (map as unknown as Record<string, boolean>)[k] = v;
    });
    return map;
  },

  async setMenuPermission(profileId: string, menuKey: keyof MenuPermissionMap, allowed: boolean): Promise<void> {
    const { error } = await sb().rpc('set_menu_permission', {
      p_profile_id: profileId, p_menu_key: menuKey, p_allowed: allowed,
    });
    assertOk(error);
  },

  // ---- admin site assignments (attendance scoping) ---------------------------
  async getSiteAssignments(profileId: string): Promise<string[]> {
    const { data, error } = await sb().from('admin_site')
      .select('site_id').eq('profile_id', profileId);
    assertOk(error);
    return ((data ?? []) as { site_id: string }[]).map((r) => r.site_id);
  },

  async setSiteAssignment(profileId: string, siteId: string, allowed: boolean): Promise<void> {
    const { error } = await sb().rpc('set_admin_site', {
      p_profile_id: profileId, p_site_id: siteId, p_allowed: allowed,
    });
    assertOk(error);
  },

  /** All admin→site assignments with the admin's display name — powers the
   *  "View by Supervisors" drill-down on the attendance page (super admins
   *  see every assignment; normal admins only their own via RLS). */
  async listAdminSiteAssignments(): Promise<AdminSiteAssignment[]> {
    const { data, error } = await sb().from('admin_site')
      .select('profile_id, site_id, profiles(name)');
    assertOk(error);
    // many-to-one embeds arrive as an object, but supabase-js types them
    // loosely — accept both shapes
    const rows = (data ?? []) as unknown as {
      profile_id: string; site_id: string;
      profiles: { name: string } | { name: string }[] | null;
    }[];
    return rows.map((r) => {
      const p = Array.isArray(r.profiles) ? r.profiles[0] : r.profiles;
      return {
        profileId: r.profile_id,
        profileName: p?.name?.trim() || 'Unknown admin',
        siteId: r.site_id,
      };
    });
  },

  /** Full admin-access snapshot for the Smart Assistant: role + EFFECTIVE
   *  menu permissions (defaults + explicit toggles) + granted branches +
   *  directly assigned sites. Super admins carry everything. RLS: a normal
   *  admin only sees their own account/assignments — same as listProfiles. */
  async listAdminAccess(): Promise<AdminAccess[]> {
    const [profiles, permRows, branchRows, siteRows, branches, sites] = await Promise.all([
      sb().from('profiles').select('id, email, name, role, created_at').order('created_at'),
      sb().from('menu_permission').select('profile_id, menu_key, allowed'),
      sb().from('admin_branch').select('profile_id, branch_id'),
      sb().from('admin_site').select('profile_id, site_id'),
      sb().from('branch').select('id, name'),
      sb().from('site').select('id, name'),
    ]);
    [profiles, permRows, branchRows, siteRows, branches, sites].forEach((r) => assertOk(r.error));

    const branchName = new Map(((branches.data ?? []) as { id: string; name: string }[]).map((b) => [b.id, b.name]));
    const siteName = new Map(((sites.data ?? []) as { id: string; name: string }[]).map((s) => [s.id, s.name]));
    const allBranchNames = [...branchName.values()];
    const allSiteNames = [...siteName.values()];
    const permsByProfile = new Map<string, { menu_key: string; allowed: boolean }[]>();
    ((permRows.data ?? []) as { profile_id: string; menu_key: string; allowed: boolean }[])
      .forEach((r) => {
        const list = permsByProfile.get(r.profile_id) ?? [];
        list.push(r);
        permsByProfile.set(r.profile_id, list);
      });

    return ((profiles.data ?? []) as { id: string; email: string; name: string; role: 'super_admin' | 'admin' | 'pending'; created_at: string }[])
      .map((p): AdminAccess => {
        if (p.role === 'super_admin') {
          return {
            profileId: p.id, name: p.name, email: p.email, role: p.role,
            created: p.created_at.slice(0, 10),
            menus: MENUS.map((m) => m.label),
            branches: allBranchNames,
            sites: allSiteNames,
          };
        }
        const map = defaultPermissionMap();
        (permsByProfile.get(p.id) ?? []).forEach((r) => {
          if (r.menu_key in map) map[r.menu_key as PermissionKey] = r.allowed;
        });
        return {
          profileId: p.id, name: p.name, email: p.email, role: p.role,
          created: p.created_at.slice(0, 10),
          menus: (Object.keys(map) as PermissionKey[]).filter((k) => map[k]).map(permissionLabel),
          branches: ((branchRows.data ?? []) as { profile_id: string; branch_id: string }[])
            .filter((r) => r.profile_id === p.id)
            .map((r) => branchName.get(r.branch_id) ?? 'unknown branch'),
          sites: ((siteRows.data ?? []) as { profile_id: string; site_id: string }[])
            .filter((r) => r.profile_id === p.id)
            .map((r) => siteName.get(r.site_id) ?? 'unknown site'),
        };
      });
  },

  // ---- branches (regional site groups) ---------------------------------------
  /** Branches the signed-in admin may access, with site + employee counts.
   *  Super admins → every branch; normal admins → only assigned branches
   *  (RLS on public.branch). */
  async listBranches(): Promise<BranchWithCount[]> {
    const { data, error } = await sb().rpc('list_branches');
    assertOk(error);
    return ((data ?? []) as unknown as BranchWithCount[]);
  },

  async createBranch(name: string, location: string | null, notes: string | null): Promise<Branch> {
    const { data, error } = await sb().rpc('create_branch', {
      p_name: name, p_location: location, p_notes: notes,
    });
    assertOk(error);
    return data as unknown as Branch;
  },

  async updateBranch(
    id: string,
    input: { name: string; location: string | null; notes: string | null; is_active: boolean },
  ): Promise<Branch> {
    const { data, error } = await sb().rpc('update_branch', {
      p_id: id, p_name: input.name, p_location: input.location,
      p_notes: input.notes, p_is_active: input.is_active,
    });
    assertOk(error);
    return data as unknown as Branch;
  },

  async deleteBranch(id: string): Promise<void> {
    const { error } = await sb().rpc('delete_branch', { p_id: id });
    assertOk(error);
  },

  /** Move a site to another branch (null = unassign). Super admin only. */
  async setSiteBranch(siteId: string, branchId: string | null): Promise<void> {
    const { error } = await sb().rpc('set_site_branch', {
      p_site_id: siteId, p_branch_id: branchId,
    });
    assertOk(error);
  },

  /** Branch ids a normal admin may access (Admin Management dialog). */
  async getBranchAssignments(profileId: string): Promise<string[]> {
    const { data, error } = await sb().from('admin_branch')
      .select('branch_id').eq('profile_id', profileId);
    assertOk(error);
    return ((data ?? []) as { branch_id: string }[]).map((r) => r.branch_id);
  },

  async setBranchAssignment(profileId: string, branchId: string, allowed: boolean): Promise<void> {
    const { error } = await sb().rpc('set_admin_branch', {
      p_profile_id: profileId, p_branch_id: branchId, p_allowed: allowed,
    });
    assertOk(error);
  },

  // ---- sites -----------------------------------------------------------------
  async listSites(): Promise<SiteWithCount[]> {
    const [sitesRes, empRes] = await Promise.all([
      sb().from('site').select('*').order('created_at'),
      sb().from('employee').select('current_site_id').neq('status', 'deleted'),
    ]);
    assertOk(sitesRes.error);
    assertOk(empRes.error);
    const counts = new Map<string, number>();
    ((empRes.data ?? []) as { current_site_id: string | null }[]).forEach((r) => {
      if (r.current_site_id) counts.set(r.current_site_id, (counts.get(r.current_site_id) ?? 0) + 1);
    });
    return ((sitesRes.data ?? []) as Site[]).map((s) => ({
      ...s,
      employee_count: counts.get(s.id) ?? 0,
    }));
  },

  async createSite(
    name: string, clientName: string | null, projectName: string | null, supervisor: string | null,
    branchId: string | null = null,
  ): Promise<Site> {
    const { data, error } = await sb().rpc('create_site', {
      p_name: name, p_client_name: clientName, p_project_name: projectName, p_supervisor: supervisor,
      p_branch_id: branchId,
    });
    assertOk(error);
    return data as unknown as Site;
  },

  async updateSite(
    id: string,
    input: { name: string; client_name: string | null; project_name: string | null; supervisor: string | null; is_active: boolean; branch_id?: string | null },
  ): Promise<{ unassignedCount: number }> {
    const { data, error } = await sb().rpc('update_site', {
      p_id: id, p_name: input.name, p_client_name: input.client_name,
      p_project_name: input.project_name, p_is_active: input.is_active, p_supervisor: input.supervisor,
      p_branch_id: input.branch_id === undefined ? null : input.branch_id,
    });
    assertOk(error);
    const json = (data ?? {}) as { unassignedCount?: number };
    return { unassignedCount: json.unassignedCount ?? 0 };
  },

  async deleteSite(id: string): Promise<void> {
    const { error } = await sb().rpc('delete_site', { p_id: id });
    assertOk(error);
  },

  // ---- camps (accommodation) ------------------------------------------------
  async listCamps(): Promise<CampWithCount[]> {
    const [campsRes, empRes] = await Promise.all([
      sb().from('camp').select('*').order('created_at'),
      sb().from('employee').select('camp_id, camp_room').neq('status', 'deleted'),
    ]);
    assertOk(campsRes.error);
    assertOk(empRes.error);
    const counts = new Map<string, number>();
    // distinct non-blank room numbers per camp (same filter as employee_count)
    const rooms = new Map<string, Set<string>>();
    ((empRes.data ?? []) as { camp_id: string | null; camp_room: string | null }[]).forEach((r) => {
      if (!r.camp_id) return;
      counts.set(r.camp_id, (counts.get(r.camp_id) ?? 0) + 1);
      const room = (r.camp_room ?? '').trim();
      if (room !== '') {
        const set = rooms.get(r.camp_id);
        if (set) set.add(room);
        else rooms.set(r.camp_id, new Set([room]));
      }
    });
    return ((campsRes.data ?? []) as Camp[]).map((c) => ({
      ...c,
      employee_count: counts.get(c.id) ?? 0,
      room_count: rooms.get(c.id)?.size ?? 0,
    }));
  },

  async createCamp(
    name: string, location: string | null, capacity: number | null, notes: string | null,
    rentDueDate: string | null = null,
  ): Promise<Camp> {
    const { data, error } = await sb().rpc('create_camp', {
      p_name: name, p_location: location, p_capacity: capacity, p_notes: notes,
      p_rent_due_date: rentDueDate,
    });
    assertOk(error);
    // own-write refresh — never wait for the realtime round-trip (20270102a)
    notifyLocal(['camp']);
    return data as unknown as Camp;
  },

  async updateCamp(id: string, input: {
    name: string; location: string | null; capacity: number | null; notes: string | null;
    is_active: boolean; rent_due_date?: string | null;
  }): Promise<Camp> {
    const { data, error } = await sb().rpc('update_camp', {
      p_id: id, p_name: input.name, p_location: input.location,
      p_capacity: input.capacity, p_notes: input.notes, p_is_active: input.is_active,
      // undefined = leave the stored due date untouched (SQL default)
      p_rent_due_date: input.rent_due_date ?? null,
    });
    assertOk(error);
    // own-write refresh — the rent chip / popup must update IMMEDIATELY,
    // even when the realtime event lags (20270102a)
    notifyLocal(['camp']);
    return data as unknown as Camp;
  },

  /** Mark the camp rent PAID — the server rolls the due date EXACTLY one
   *  month after the previous due date when `nextDueDate` is null, or takes
   *  the manually entered date (mark_camp_rent_paid RPC, 20261231). */
  async markCampRentPaid(campId: string, nextDueDate: string | null): Promise<Camp> {
    const { data, error } = await sb().rpc('mark_camp_rent_paid', {
      p_id: campId, p_next_due_date: nextDueDate,
    });
    assertOk(error);
    // own-write refresh — the rent chip / popup must update IMMEDIATELY,
    // even when the realtime event lags (20270102a)
    notifyLocal(['camp']);
    return data as unknown as Camp;
  },

  async deleteCamp(id: string): Promise<void> {
    const { error } = await sb().rpc('delete_camp', { p_id: id });
    assertOk(error);
    notifyLocal(['camp', 'employee']);
  },

  // ---- companies (manpower companies — own table) ------------------------------
  async listCompanies(): Promise<Company[]> {
    const { data, error } = await sb().from('company').select('*').order('name');
    assertOk(error);
    return (data ?? []) as Company[];
  },

  async createCompany(name: string): Promise<Company> {
    const { data, error } = await sb().rpc('create_company', { p_name: name });
    assertOk(error);
    return data as unknown as Company;
  },

  // ---- payroll card types (Lulu Card, C3 Card, … — own table) ---------------
  async listCardTypes(): Promise<CardType[]> {
    const { data, error } = await sb().from('card_type').select('*').order('name');
    assertOk(error);
    return (data ?? []) as CardType[];
  },

  async createCardType(name: string): Promise<CardType> {
    const { data, error } = await sb().rpc('create_card_type', { p_name: name });
    assertOk(error);
    return data as unknown as CardType;
  },

  /** Set / clear how an employee is paid (Employee Details → Document
   *  Details). 'card' requires an existing card type; 'cash'/null clears it. */
  async setEmployeePaymentMethod(
    employeeId: string,
    paymentType: PaymentType | null,
    cardTypeId: string | null,
  ): Promise<EmployeeVM> {
    const { data, error } = await sb().rpc('set_employee_payment_method', {
      p_employee_id: employeeId,
      p_payment_type: paymentType,
      p_card_type_id: cardTypeId,
    });
    assertOk(error);
    const updated = data as unknown as Record<string, unknown>;
    return {
      ...(updated as unknown as EmployeeVM),
      site_name: null,
      branch_name: null,
      leader_site_name: null,
      camp_name: null,
      card_type_name: null,
    };
  },

  // ---- employee sticky notes (Payroll page quick-reference comments) --------
  async listEmployeeNotes(): Promise<EmployeeNote[]> {
    const { data, error } = await sb().rpc('list_employee_notes');
    assertOk(error);
    return (data ?? []) as EmployeeNote[];
  },

  async addEmployeeNote(employeeId: string, note: string): Promise<EmployeeNote> {
    const { data, error } = await sb().rpc('add_employee_note', {
      p_employee_id: employeeId,
      p_note: note,
    });
    assertOk(error);
    return data as unknown as EmployeeNote;
  },

  async deleteEmployeeNote(id: string): Promise<void> {
    const { error } = await sb().rpc('delete_employee_note', { p_id: id });
    assertOk(error);
  },

  async assignEmployeeCamp(
    employeeId: string, campId: string | null,
    block?: string | null, room?: string | null,
  ): Promise<EmployeeVM> {
    const { data, error } = await sb().rpc('assign_employee_camp', {
      p_employee_id: employeeId, p_camp_id: campId,
      p_block: block ?? null, p_room: room ?? null,
    });
    assertOk(error);
    const updated = data as unknown as Record<string, unknown>;
    return {
      ...(updated as unknown as EmployeeVM),
      site_name: null,
      branch_name: null,
      leader_site_name: null,
      camp_name: null,
    };
  },

  // ---- employees ---------------------------------------------------------------
  async listEmployees(): Promise<EmployeeVM[]> {
    // the WORKING roster — cancelled (archived) and deleted employees are
    // served by listCancelledEmployees / stay gone; both keep their records.
    // branch_name prefers the EXPLICIT employee branch (employee.branch_id)
    // and falls back to the owning branch of the current site.
    //
    // ON LEAVE is computed here (never stored): an active employee inside an
    // approved leave period (start → end date) is returned with status
    // 'on_leave' — see lib/leave.ts. The approved-leave ranges are fetched in
    // the same round trip.
    const [empRes, leaveRes] = await Promise.all([
      sb().from('employee')
        .select('*, branch:branch_id(name), site:current_site_id(name, branch:branch_id(name)), leader_site:team_leader_site_id(name), supervisor_site:supervisor_site_id(name), camp:camp_id(name), trade:trade_id(name), card_type:card_type_id(name)')
        .in('status', ['active', 'pending_deletion'])
        .order('created_at'),
      sb().from('leave_request')
        .select('employee_id, status, start_date, end_date')
        .eq('status', 'approved')
        .eq('is_hidden', false),
    ]);
    assertOk(empRes.error);
    assertOk(leaveRes.error);
    const approvedLeaves = (leaveRes.data ?? []) as unknown as LeaveLike[];
    return ((empRes.data ?? []) as unknown as {
      branch: { name: string } | null;
      site: { name: string; branch: { name: string } | null } | null; leader_site: { name: string } | null;
      supervisor_site: { name: string } | null; camp: { name: string } | null;
      trade: { name: string } | null; card_type: { name: string } | null;
      [k: string]: unknown;
    }[]).map((row) => ({
      ...(row as unknown as EmployeeVM),
      status: effectiveEmployeeStatus(
        (row as unknown as EmployeeVM).status,
        approvedLeaves,
        (row as unknown as EmployeeVM).id,
      ),
      site_name: row.site?.name ?? null,
      branch_name: row.branch?.name ?? row.site?.branch?.name ?? null,
      leader_site_name: row.leader_site?.name ?? null,
      supervisor_site_name: row.supervisor_site?.name ?? null,
      camp_name: row.camp?.name ?? null,
      trade_name: row.trade?.name ?? null,
      card_type_name: row.card_type?.name ?? null,
    }));
  },

  async listSiteTransfers(): Promise<SiteTransfer[]> {
    const { data, error } = await sb().from('site_transfer').select('*').order('created_at');
    assertOk(error);
    return (data ?? []) as SiteTransfer[];
  },

  /** Archived employees — the Employees page "Cancelled / Deleted" status
   *  filter: CANCELLED ones (approved Cancellation Requests) plus SOFT-DELETED
   *  ones (super-admin delete never removes rows, it only hides them).
   *  All past records remain available and restorable. */
  async listCancelledEmployees(): Promise<EmployeeVM[]> {
    const { data, error } = await sb().from('employee')
      .select('*, branch:branch_id(name), site:current_site_id(name, branch:branch_id(name)), leader_site:team_leader_site_id(name), supervisor_site:supervisor_site_id(name), camp:camp_id(name), trade:trade_id(name), card_type:card_type_id(name)')
      .in('status', ['cancelled', 'deleted'])
      .order('updated_at', { ascending: false });
    assertOk(error);
    return ((data ?? []) as unknown as {
      branch: { name: string } | null;
      site: { name: string; branch: { name: string } | null } | null; leader_site: { name: string } | null;
      supervisor_site: { name: string } | null; camp: { name: string } | null;
      trade: { name: string } | null; card_type: { name: string } | null;
      [k: string]: unknown;
    }[]).map((row) => ({
      ...(row as unknown as EmployeeVM),
      site_name: row.site?.name ?? null,
      branch_name: row.branch?.name ?? row.site?.branch?.name ?? null,
      leader_site_name: row.leader_site?.name ?? null,
      supervisor_site_name: row.supervisor_site?.name ?? null,
      camp_name: row.camp?.name ?? null,
      trade_name: row.trade?.name ?? null,
      card_type_name: row.card_type?.name ?? null,
    }));
  },

  /** Super admin brings an archived employee back to the active roster
   *  (restore_employee RPC — cancelled AND soft-deleted employees; the
   *  20261120 migration made restore unhide the records a soft delete
   *  hid). */
  async restoreEmployee(id: string): Promise<void> {
    const { error } = await sb().rpc('restore_employee', { p_id: id });
    assertOk(error);
  },

  /** Lifetime working-hours report — all aggregation happens in Postgres
   *  (get_employee_working_hours RPC): opening balance + per-month/per-site
   *  attendance totals with date-effective site attribution. */
  async getEmployeeWorkingHours(employeeId: string): Promise<EmployeeWorkingHoursReport> {
    const { data, error } = await sb().rpc('get_employee_working_hours', {
      p_employee_id: employeeId,
    });
    assertOk(error);
    const r = (data ?? {}) as {
      employee_id: string; full_name: string; employee_code: string; position: string | null;
      site_id: string | null; site_name: string | null; join_date: string | null;
      status: EmployeeWorkingHoursReport['status']; photo: string | null;
      opening_hours: number | string; tracked_hours: number | string; lifetime_hours: number | string;
      monthly_breakdown: {
        year: number; month: number; total_hours: number | string; attendance_days: number;
        sites: { site_id: string | null; site_name: string; total_hours: number | string }[];
      }[] | null;
    };
    return {
      employeeId: r.employee_id,
      fullName: r.full_name,
      employeeCode: r.employee_code,
      position: r.position,
      siteId: r.site_id,
      siteName: r.site_name,
      joinDate: r.join_date,
      status: r.status,
      photo: r.photo,
      openingHours: Number(r.opening_hours ?? 0),
      trackedHours: Number(r.tracked_hours ?? 0),
      lifetimeHours: Number(r.lifetime_hours ?? 0),
      monthlyBreakdown: (r.monthly_breakdown ?? []).map((m) => ({
        year: m.year,
        month: m.month,
        totalHours: Number(m.total_hours ?? 0),
        attendanceDays: m.attendance_days ?? 0,
        sites: (m.sites ?? []).map((s) => ({
          siteId: s.site_id,
          siteName: s.site_name,
          totalHours: Number(s.total_hours ?? 0),
        })),
      })),
    };
  },

  async createEmployee(input: EmployeeInput): Promise<EmployeeVM> {
    // NOTE: jsonb params must be passed as plain objects — pre-stringifying
    // (JSON.stringify) double-encodes them: PostgREST then delivers a jsonb
    // STRING scalar, `p_employee->>'full_name'` returns null and the insert
    // fails with a not-null violation.
    const { data, error } = await sb().rpc('create_employee', {
      p_employee: input,
    });
    assertOk(error);
    const created = data as unknown as Record<string, unknown>;
    return {
      ...(created as unknown as EmployeeVM),
      site_name: null,
      branch_name: null,
      leader_site_name: null,
      supervisor_site_name: null,
    };
  },

  async updateEmployee(id: string, input: EmployeeInput): Promise<EmployeeVM> {
    // plain object for the jsonb param — see the note in createEmployee
    const { data, error } = await sb().rpc('update_employee', {
      p_id: id, p_employee: input, p_effective_date: localTodayYMD(),
    });
    assertOk(error);
    // own-write refresh — the attendance page's Add Employee flow (and the
    // Sites page picker) must show the moved crew immediately, without
    // waiting for the postgres_changes event
    notifyLocal(['employee', 'site_transfer', 'employee_salary_assignment']);
    const updated = data as unknown as Record<string, unknown>;
    return {
      ...(updated as unknown as EmployeeVM),
      site_name: null,
      branch_name: null,
      leader_site_name: null,
      supervisor_site_name: null,
    };
  },

  async deleteEmployeeCascade(id: string): Promise<void> {
    // SOFT delete — the delete_employee_cascade RPC never removes a row:
    // the employee gets status 'deleted' and related records are hidden;
    // restore_employee (cancelled or deleted) brings everything back.
    const { error } = await sb().rpc('delete_employee_cascade', { p_id: id });
    assertOk(error);
  },

  async requestEmployeeDeletion(id: string, reason: string | null): Promise<void> {
    const { error } = await sb().rpc('request_employee_deletion', {
      p_employee_id: id, p_reason: reason,
    });
    assertOk(error);
  },

  // ---- attendance --------------------------------------------------------------
  async getMonthAttendance(month: string): Promise<Attendance[]> {
    const { data, error } = await sb().rpc('get_month_attendance', { p_month: month });
    assertOk(error);
    return (data ?? []) as unknown as Attendance[];
  },

  async markAttendance(employeeId: string, date: string, value: string | null): Promise<void> {
    const { error } = await sb().rpc('mark_attendance', {
      p_employee_id: employeeId, p_date: date, p_value: value,
    });
    assertOk(error);
  },

  async bulkMarkAttendance(entries: BulkAttendanceEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const { error } = await sb().rpc('bulk_mark_attendance', {
      p_entries: entries.map((e) => ({
        employee_id: e.employee_id,
        date: e.date,
        value: e.value,
      })),
    });
    assertOk(error);
  },

  // ---- shareable digital attendance sheets (per-site WhatsApp links) ------
  async listAttendanceShareLinks(): Promise<AttendanceShareLink[]> {
    const { data, error } = await sb().rpc('list_attendance_share_links');
    assertOk(error);
    return (data ?? []) as unknown as AttendanceShareLink[];
  },

  async createAttendanceShareLink(siteId: string, monthKey: string): Promise<AttendanceShareLink> {
    const { data, error } = await sb().rpc('create_attendance_share_link', {
      p_site_id: siteId,
      p_month: monthKey,
    });
    assertOk(error);
    return data as unknown as AttendanceShareLink;
  },

  async grantAttendanceShareEdit(token: string): Promise<void> {
    const { error } = await sb().rpc('grant_attendance_share_edit', { p_token: token });
    assertOk(error);
  },

  /** PUBLIC — called from /share/[token] without a session (anon-key RPC). */
  async getSharedAttendanceSheet(token: string): Promise<SharedSheetPayload> {
    const { data, error } = await sb().rpc('get_shared_attendance_sheet', { p_token: token });
    assertOk(error);
    return data as unknown as SharedSheetPayload;
  },

  /** PUBLIC — one-time submit of a shared sheet (token-gated RPC). The
   * paper form's date + EXTRA EMPLOYEES rows are frozen with the snapshot;
   * signature marks flow into the same attendance table as the Excel. */
  async submitSharedAttendanceSheet(
    token: string,
    entries: SharedSheetSubmitEntry[],
    submittedBy?: string | null,
    meta?: SharedSheetSubmitMeta,
  ): Promise<SharedSheetSubmitResult> {
    const { data, error } = await sb().rpc('submit_shared_attendance_sheet', {
      p_token: token,
      p_entries: entries,
      p_submitted_by: submittedBy ?? null,
      p_paper_date: meta?.paper_date ?? null,
      p_extras: meta?.extras ?? [],
    });
    assertOk(error);
    return data as unknown as SharedSheetSubmitResult;
  },

  async getMonthlyAttendanceSummary(months = 6): Promise<MonthlySummaryRow[]> {
    const { data, error } = await sb().rpc('get_monthly_attendance_summary', { p_months: months });
    assertOk(error);
    return (data ?? []) as unknown as MonthlySummaryRow[];
  },

  // ---- leave requests --------------------------------------------------------------
  async listLeaveRequests(): Promise<LeaveRequestVM[]> {
    const { data, error } = await sb().from('leave_request')
      .select(`*, employee:employee_id(full_name, employee_code, position, phone, nationality, company_name),
        creator:created_by(name), reviewer:reviewed_by(name)`)
      .eq('is_hidden', false)
      .order('created_at', { ascending: false });
    assertOk(error);
    return ((data ?? []) as unknown as Record<string, unknown>[]).map((row) => {
      const e = row.employee as { full_name: string; employee_code: string; position: string | null; phone: string | null; nationality: string | null; company_name: string | null } | null;
      return {
        ...(row as unknown as LeaveRequestVM),
        employee_name: e?.full_name ?? 'Unknown',
        employee_code: e?.employee_code ?? '—',
        employee_position: e?.position ?? null,
        employee_phone: e?.phone ?? null,
        employee_nationality: e?.nationality ?? null,
        employee_company: e?.company_name ?? null,
        created_by_name: (row.creator as { name: string } | null)?.name ?? null,
        reviewed_by_name: (row.reviewer as { name: string } | null)?.name ?? null,
      };
    });
  },

  async createLeaveRequest(input: LeaveRequestInput): Promise<void> {
    const { error } = await sb().rpc('create_leave_request', {
      p_employee_id: input.employee_id,
      p_leave_type: input.leave_type,
      p_other_type_text: input.other_type_text,
      p_start_date: input.start_date,
      p_end_date: input.end_date,
      p_total_days: input.total_days,
      p_reason: input.reason,
    });
    assertOk(error);
  },

  async reviewLeaveRequest(id: string, approve: boolean): Promise<void> {
    const { error } = await sb().rpc('review_leave_request', { p_id: id, p_approve: approve });
    assertOk(error);
  },

  // ---- cancellation requests ------------------------------------------------------------
  async listCancellationRequests(): Promise<CancellationRequestVM[]> {
    const { data, error } = await sb().from('cancellation_request')
      .select(`*, employee:employee_id(full_name, employee_code, position, status),
        requester:requested_by(name), reviewer:reviewed_by(name)`)
      .eq('is_hidden', false)
      .order('created_at', { ascending: false });
    assertOk(error);
    return ((data ?? []) as unknown as Record<string, unknown>[]).map((row) => {
      const e = row.employee as { full_name: string; employee_code: string; position: string | null; status: CancellationRequestVM['employee_status'] } | null;
      return {
        ...(row as unknown as CancellationRequestVM),
        employee_name: e?.full_name ?? 'Unknown',
        employee_code: e?.employee_code ?? '—',
        employee_position: e?.position ?? null,
        employee_status: e?.status ?? 'deleted',
        requested_by_name: (row.requester as { name: string } | null)?.name ?? null,
        reviewed_by_name: (row.reviewer as { name: string } | null)?.name ?? null,
      };
    });
  },

  async createCancellationRequest(employeeId: string, reason: string | null): Promise<void> {
    const { error } = await sb().rpc('request_employee_deletion', {
      p_employee_id: employeeId, p_reason: reason,
    });
    assertOk(error);
  },

  async reviewCancellationRequest(id: string, approve: boolean): Promise<void> {
    const { error } = await sb().rpc('review_cancellation_request', { p_id: id, p_approve: approve });
    assertOk(error);
  },

  // ---- warnings + fines ---------------------------------------------------------------
  async listWarnings(): Promise<WarningVM[]> {
    const { data, error } = await sb().from('warning')
      .select('*, employee:employee_id(full_name, employee_code), creator:created_by(name)')
      .eq('is_hidden', false)
      .order('created_at', { ascending: false });
    assertOk(error);
    return ((data ?? []) as unknown as Record<string, unknown>[]).map((row) => {
      const e = row.employee as { full_name: string; employee_code: string } | null;
      return {
        ...(row as unknown as WarningVM),
        employee_name: e?.full_name ?? 'Unknown',
        employee_code: e?.employee_code ?? '—',
        issued_by_name: (row.creator as { name: string } | null)?.name ?? 'System',
      };
    });
  },

  async issueWarning(employeeId: string, reason: string): Promise<Warning | null> {
    const { data, error } = await sb().rpc('issue_warning', { p_employee_id: employeeId, p_reason: reason });
    assertOk(error);
    return ((data ?? null) as Warning | null);
  },

  async listFines(): Promise<FineVM[]> {
    const { data, error } = await sb().from('fine')
      .select('*, employee:employee_id(full_name, employee_code), creator:created_by(name)')
      .eq('is_hidden', false)
      .order('created_at', { ascending: false });
    assertOk(error);
    return ((data ?? []) as unknown as Record<string, unknown>[]).map((row) => {
      const e = row.employee as { full_name: string; employee_code: string } | null;
      return {
        ...(row as unknown as FineVM),
        employee_name: e?.full_name ?? 'Unknown',
        employee_code: e?.employee_code ?? '—',
        issued_by_name: (row.creator as { name: string } | null)?.name ?? 'System',
      };
    });
  },

  async issueFine(employeeId: string, reason: string, amount: number): Promise<Fine | null> {
    const { data, error } = await sb().rpc('issue_fine', {
      p_employee_id: employeeId, p_reason: reason, p_amount: amount,
    });
    assertOk(error);
    return ((data ?? null) as Fine | null);
  },

  // ---- termination letters ---------------------------------------------------------------
  async listTerminationLetters(): Promise<TerminationLetterVM[]> {
    const { data, error } = await sb().from('termination_letter')
      .select('*, employee:employee_id(full_name, employee_code), creator:created_by(name)')
      .eq('is_hidden', false)
      .order('created_at', { ascending: false });
    assertOk(error);
    return ((data ?? []) as unknown as Record<string, unknown>[]).map((row) => {
      const e = row.employee as { full_name: string; employee_code: string } | null;
      return {
        ...(row as unknown as TerminationLetterVM),
        employee_name: e?.full_name ?? 'Unknown',
        employee_code: e?.employee_code ?? '—',
        created_by_name: (row.creator as { name: string } | null)?.name ?? 'System',
      };
    });
  },

  async createTerminationLetter(
    employeeId: string,
    reason: string,
    effectiveDate: string,
    noticeBasis: TerminationNoticeBasis,
    customBody: string | null,
  ): Promise<TerminationLetter | null> {
    const { data, error } = await sb().rpc('create_termination_letter', {
      p_employee_id: employeeId,
      p_reason: reason,
      p_effective_date: effectiveDate,
      p_notice_basis: noticeBasis,
      p_custom_body: customBody?.trim() ? customBody.trim() : null,
    });
    assertOk(error);
    return ((data ?? null) as TerminationLetter | null);
  },

  // ---- notifications ---------------------------------------------------------------------
  async listNotifications(profileId?: string): Promise<Notification[]> {
    const { data, error } = await sb().from('notification')
      .select('*')
      .eq('is_hidden', false)
      .order('created_at', { ascending: false });
    assertOk(error);
    const rows = (data ?? []) as Notification[];
    return profileId ? rows.filter((n) => n.profile_id === profileId) : rows;
  },

  async getUnreadNotificationCount(): Promise<number> {
    const { count, error } = await sb().from('notification')
      .select('id', { count: 'exact', head: true })
      .eq('read', false)
      .eq('is_hidden', false);
    if (error) return 0;
    return count ?? 0;
  },

  async markNotificationRead(id: string): Promise<void> {
    const { error } = await sb().from('notification').update({ read: true }).eq('id', id);
    assertOk(error);
  },

  async markAllNotificationsRead(): Promise<void> {
    const { error } = await sb().rpc('mark_all_notifications_read');
    assertOk(error);
  },

  // ---- uniform registry ---------------------------------------------------------------------
  async listUniformEntries(): Promise<UniformEntry[]> {
    const { data, error } = await sb().from('uniform_registry')
      .select('*')
      .eq('is_deleted', false)
      .eq('is_hidden', false)
      .order('created_at', { ascending: false });
    assertOk(error);
    return (data ?? []) as unknown as UniformEntry[];
  },

  async listEmployeeUniforms(employeeId: string): Promise<UniformEntry[]> {
    const { data, error } = await sb().from('uniform_registry')
      .select('*')
      .eq('employee_id', employeeId)
      .eq('is_deleted', false)
      .eq('is_hidden', false)
      .order('created_at', { ascending: false });
    assertOk(error);
    return (data ?? []) as unknown as UniformEntry[];
  },

  async createUniformEntry(input: UniformEntryInput): Promise<UniformEntry> {
    const { data, error } = await sb().rpc('create_uniform_entry', {
      p_employee_id: input.employee_id,
      p_document_type: input.document_type,
      p_document_number: input.document_number,
      // plain object for the jsonb param (double-encoding breaks item flags)
      p_items: input.items,
      p_site_name: input.site_name,
      p_team_leader_name: input.team_leader_name,
      p_created_at: input.created_at,
      p_token_number: input.token_number,
      p_is_renewal: input.is_renewal,
      p_previous_token_id: input.previous_token_id,
      p_line_items: input.line_items ?? [],
    });
    assertOk(error);
    // own-write refresh — the registry list AND the material stock update now
    notifyLocal(['uniform_registry', 'uniform_material']);
    return data as unknown as UniformEntry;
  },

  async updateUniformEntry(id: string, input: UniformEntryUpdate): Promise<UniformEntry> {
    const { data, error } = await sb().rpc('update_uniform_entry', {
      p_id: id,
      p_token_number: input.token_number,
      p_document_type: input.document_type,
      p_document_number: input.document_number,
      // plain object for the jsonb param (double-encoding breaks item flags)
      p_items: input.items,
      p_site_name: input.site_name,
      p_team_leader_name: input.team_leader_name,
      p_created_at: input.created_at,
      p_line_items: input.line_items ?? null,
    });
    assertOk(error);
    notifyLocal(['uniform_registry', 'uniform_material']);
    return data as unknown as UniformEntry;
  },

  async deleteUniformEntry(id: string): Promise<void> {
    const { error } = await sb().rpc('delete_uniform_entry', { p_id: id });
    assertOk(error);
    // the deleted entry's stock is restored → refresh the materials too
    notifyLocal(['uniform_registry', 'uniform_material']);
  },

  // ---- uniform material catalog (20261127b RPCs) ------------------------------

  async listUniformMaterials(): Promise<UniformMaterial[]> {
    const { data, error } = await sb().from('uniform_material')
      .select('*')
      .order('name', { ascending: true });
    assertOk(error);
    return (data ?? []) as unknown as UniformMaterial[];
  },

  async saveUniformMaterial(input: UniformMaterialInput): Promise<UniformMaterial> {
    const { data, error } = await sb().rpc('save_uniform_material', {
      p_payload: {
        id: input.id ?? null,
        name: input.name,
        needs_size: input.needs_size ?? null,
        quantity_available: input.quantity_available,
        is_active: input.is_active ?? null,
      },
    });
    assertOk(error);
    notifyLocal(['uniform_material']);
    return data as unknown as UniformMaterial;
  },

  async deleteUniformMaterial(id: string): Promise<void> {
    const { error } = await sb().rpc('delete_uniform_material', { p_id: id });
    assertOk(error);
    notifyLocal(['uniform_material']);
  },

  // ---- medicine registry (20261126 RPCs) --------------------------------------

  async listMedicines(): Promise<Medicine[]> {
    const { data, error } = await sb().from('medicine')
      .select('*')
      .order('name', { ascending: true });
    assertOk(error);
    return (data ?? []) as unknown as Medicine[];
  },

  async saveMedicine(input: MedicineInput): Promise<Medicine> {
    const { data, error } = await sb().rpc('save_medicine', {
      p_payload: {
        id: input.id ?? null,
        name: input.name,
        rate_per_tablet: input.rate_per_tablet,
        quantity_available: input.quantity_available,
        is_active: input.is_active ?? null,
      },
    });
    assertOk(error);
    notifyLocal(['medicine']);
    return data as unknown as Medicine;
  },

  async deleteMedicine(id: string): Promise<void> {
    const { error } = await sb().rpc('delete_medicine', { p_id: id });
    assertOk(error);
    notifyLocal(['medicine']);
  },

  async dispenseMedicine(input: MedicineDispenseInput): Promise<MedicineRecordVM> {
    const { data, error } = await sb().rpc('dispense_medicine', {
      p_payload: {
        employee_id: input.employee_id,
        items: input.items,
        paid: input.paid,
        dispensed_at: input.dispensed_at ?? null,
      },
    });
    assertOk(error);
    // own-write refresh — the stock list, records list AND the payroll pages
    // (MED tag deduction) all update immediately
    notifyLocal(['medicine', 'medicine_record', 'payroll_period', 'payroll_employee']);
    return data as unknown as MedicineRecordVM;
  },

  async markMedicineRecordPaid(id: string): Promise<void> {
    const { error } = await sb().rpc('set_medicine_record_paid', { p_id: id });
    assertOk(error);
    notifyLocal(['medicine_record', 'payroll_period', 'payroll_employee']);
  },

  async deleteMedicineRecord(id: string): Promise<void> {
    const { error } = await sb().rpc('delete_medicine_record', { p_id: id });
    assertOk(error);
    notifyLocal(['medicine', 'medicine_record', 'payroll_period', 'payroll_employee']);
  },

  async listMedicineRecords(): Promise<MedicineRecordVM[]> {
    const { data, error } = await sb().rpc('list_medicine_records');
    assertOk(error);
    return (data ?? []) as unknown as MedicineRecordVM[];
  },

  // ---- legal / documentation (20261212 RPCs) ---------------------------------

  async listLegalDocuments(): Promise<LegalDocumentRecord[]> {
    const { data, error } = await sb().rpc('list_legal_documents');
    assertOk(error);
    return (data ?? []) as unknown as LegalDocumentRecord[];
  },

  async saveLegalDocument(input: LegalDocumentInput): Promise<LegalDocumentRecord> {
    const { data, error } = await sb().rpc('save_legal_document', {
      p_payload: {
        id: input.id ?? null,
        company_id: input.company_id,
        employee_id: input.employee_id ?? null,
        employee_name: input.employee_name,
        employee_code: input.employee_code ?? null,
        nationality: input.nationality ?? null,
        passport_number: input.passport_number ?? null,
        passport_issue_date: input.passport_issue_date ?? null,
        passport_expiry_date: input.passport_expiry_date ?? null,
        profession: input.profession ?? null,
        visa_type: input.visa_type ?? null,
        entry_date: input.entry_date ?? null,
        icp_file_number: input.icp_file_number ?? null,
        medical_fitness_date: input.medical_fitness_date ?? null,
        emirates_id_number: input.emirates_id_number ?? null,
        emirates_id_expiry: input.emirates_id_expiry ?? null,
        visa_stamping_date: input.visa_stamping_date ?? null,
        visa_valid_until: input.visa_valid_until ?? null,
        work_permit_number: input.work_permit_number ?? null,
        work_permit_issue_date: input.work_permit_issue_date ?? null,
        work_permit_expiry: input.work_permit_expiry ?? null,
        labour_card_number: input.labour_card_number ?? null,
        status: input.status,
        remarks: input.remarks ?? null,
      },
    });
    assertOk(error);
    notifyLocal(['legal_document']);
    return data as unknown as LegalDocumentRecord;
  },

  async deleteLegalDocument(id: string): Promise<void> {
    const { error } = await sb().rpc('delete_legal_document', { p_id: id });
    assertOk(error);
    notifyLocal(['legal_document']);
  },

  // ---- ICP expiry tracking (20261218 RPCs) ------------------------------------
  // Mirrors the demo engine: the SQL side owns the 5-day generated column,
  // appointment / completion stamping + audit history; the client only sends
  // the field values (calculated dates are never trusted from the browser).

  async listIcpRecords(): Promise<IcpTrackingRecord[]> {
    const { data, error } = await sb().rpc('list_icp_records');
    assertOk(error);
    return (data ?? []) as unknown as IcpTrackingRecord[];
  },

  async saveIcpRecord(input: IcpRecordInput): Promise<IcpTrackingRecord> {
    const { data, error } = await sb().rpc('save_icp_record', {
      p_payload: {
        id: input.id ?? null,
        company_id: input.company_id,
        employee_id: input.employee_id ?? null,
        employee_name: input.employee_name,
        arabic_name: input.arabic_name ?? null,
        unified_number: input.unified_number ?? null,
        profession: input.profession ?? null,
        nationality: input.nationality ?? null,
        actual_icp_expiry_date: input.actual_icp_expiry_date ?? null,
        icp_status: input.icp_status ?? null,
        branch_id: input.branch_id ?? null,
        class: input.class ?? null,
        tracking_status: input.tracking_status,
        appointment_date: input.appointment_date ?? null,
        iloe: input.iloe ?? null,
        whi: input.whi ?? null,
        icp_fee: input.icp_fee ?? null,
        fines: input.fines ?? null,
        icp_id: input.icp_id ?? null,
        // ignored server-side — the RPC computes ILOE + WHI + ICP fee + FINES
        total_expenses: input.total_expenses ?? null,
        expected_updated_at: input.expected_updated_at ?? null,
      },
    });
    assertOk(error);
    notifyLocal(['icp_tracking_record', 'icp_appointment', 'icp_history']);
    return data as unknown as IcpTrackingRecord;
  },

  async deleteIcpRecord(id: string): Promise<void> {
    const { error } = await sb().rpc('delete_icp_record', { p_id: id });
    assertOk(error);
    notifyLocal(['icp_tracking_record']);
  },

  async importIcpRecords(payload: {
    company_id: string;
    source: 'icp_paste' | 'excel';
    rows: IcpParsedRow[];
    rawText: string;
  }): Promise<IcpImportResult> {
    // duplicate resolution is fully server-side (import_icp_records RPC):
    // matched on name + unified number, only the expiry date is ever refreshed
    const { data, error } = await sb().rpc('import_icp_records', {
      p_payload: {
        company_id: payload.company_id,
        source: payload.source,
        rows: payload.rows.map((r) => ({
          employee_name: r.employee_name,
          arabic_name: r.arabic_name,
          unified_number: r.unified_number,
          profession: r.profession,
          nationality: r.nationality,
          actual_icp_expiry_date: r.actual_icp_expiry_date,
          icp_status: r.icp_status,
        })),
        raw_text: payload.rawText.slice(0, 100000),
      },
    });
    assertOk(error);
    notifyLocal(['icp_tracking_record', 'icp_import_batch', 'icp_history']);
    return data as unknown as IcpImportResult;
  },

  async listIcpImportBatches(): Promise<IcpImportBatch[]> {
    const { data, error } = await sb().rpc('list_icp_import_batches');
    assertOk(error);
    return (data ?? []) as unknown as IcpImportBatch[];
  },

  async listIcpAppointments(recordId?: string): Promise<IcpAppointment[]> {
    const { data, error } = await sb().rpc('list_icp_appointments', { p_record_id: recordId ?? null });
    assertOk(error);
    return (data ?? []) as unknown as IcpAppointment[];
  },

  async listIcpHistory(recordId?: string): Promise<IcpHistoryEntry[]> {
    const { data, error } = await sb().rpc('list_icp_history', { p_record_id: recordId ?? null });
    assertOk(error);
    return (data ?? []) as unknown as IcpHistoryEntry[];
  },

  /** Hourly engine tick — in prod this runs server-side (Vercel cron →
   *  /api/legal/icp/notifications/process → icp_process_notifications RPC).
   *  Exposed on the client API only so the Legal page can nudge a tick after
   *  big edits; the RPC is idempotent per hourly cycle key. */
  async processIcpNotifications(): Promise<number> {
    const { data, error } = await sb().rpc('icp_process_notifications');
    assertOk(error);
    return Number(data ?? 0);
  },

  // ---- trades & salary --------------------------------------------------------
  async listTrades(): Promise<(Trade & { current_rates: TradeRate[] })[]> {
    const { data, error } = await sb().rpc('list_trades');
    assertOk(error);
    return ((data ?? []) as unknown as Record<string, unknown>[]).map((row) => ({
      id: row.id as string,
      name: row.name as string,
      branch_id: (row.branch_id as string | null) ?? null,
      description: (row.description as string | null) ?? null,
      is_active: Boolean(row.is_active),
      created_at: row.created_at as string,
      updated_at: row.updated_at as string,
      current_rates: ((row.current_rates ?? []) as Record<string, unknown>[]).map((r) => ({
        id: r.id as string,
        trade_id: r.trade_id as string,
        salary_role: r.salary_role as SalaryRole,
        experience_tier: r.experience_tier as ExperienceTier,
        hourly_rate: Number(r.hourly_rate ?? 0),
        effective_from: r.effective_from as string,
        effective_to: (r.effective_to as string | null) ?? null,
        created_at: r.created_at as string,
      })),
    }));
  },

  async getTradeRateHistory(tradeId: string): Promise<TradeRate[]> {
    const { data, error } = await sb().rpc('get_trade_rate_history', { p_trade_id: tradeId });
    assertOk(error);
    return ((data ?? []) as unknown as Record<string, unknown>[]).map((r) => ({
      id: r.id as string,
      trade_id: r.trade_id as string,
      salary_role: r.salary_role as SalaryRole,
      experience_tier: r.experience_tier as ExperienceTier,
      hourly_rate: Number(r.hourly_rate ?? 0),
      effective_from: r.effective_from as string,
      effective_to: (r.effective_to as string | null) ?? null,
      created_at: r.created_at as string,
    }));
  },

  async createTrade(input: TradeInput): Promise<Trade> {
    const { data, error } = await sb().rpc('create_trade', {
      p_name: input.name,
      p_description: input.description,
      // plain array for the jsonb param (double-encoding breaks it)
      p_rates: input.rates,
      p_activate: input.is_active ?? true,
      p_branch_id: input.branch_id ?? null,
    });
    assertOk(error);
    return data as unknown as Trade;
  },

  async updateTrade(tradeId: string, input: { name: string; description: string | null; is_active: boolean; branch_id?: string | null }): Promise<void> {
    const { error } = await sb().rpc('update_trade', {
      p_trade_id: tradeId,
      p_name: input.name,
      p_description: input.description,
      p_is_active: input.is_active,
      // undefined = keep the trade in its current book; otherwise the
      // (possibly new) owning branch — null moves it to the shared book
      p_branch_id: input.branch_id ?? null,
      p_keep_branch: input.branch_id === undefined,
    });
    assertOk(error);
  },

  async saveTradeRates(tradeId: string, rates: TradeRateInput[], effectiveFrom: string): Promise<void> {
    if (rates.length === 0) return;
    const { error } = await sb().rpc('update_trade_rates', {
      p_trade_id: tradeId,
      p_rates: rates,
      p_effective_from: effectiveFrom,
    });
    assertOk(error);
  },

  // ---- CUSTOM RATES (Trade / Ded Management → Custom Rates tab, 20270104) ---
  async listEmployeeTradeRates(employeeId?: string | null): Promise<EmployeeTradeRate[]> {
    const { data, error } = await sb().rpc('list_employee_trade_rates', {
      p_employee_id: employeeId ?? null,
    });
    assertOk(error);
    return ((data ?? []) as unknown as Record<string, unknown>[]).map((r) => ({
      id: r.id as string,
      employee_id: r.employee_id as string,
      trade_id: r.trade_id as string,
      trade_name: (r.trade_name as string | null) ?? 'Unknown trade',
      hourly_rate: Number(r.hourly_rate ?? 0),
      effective_from: r.effective_from as string,
      effective_to: (r.effective_to as string | null) ?? null,
      created_at: r.created_at as string,
    }));
  },

  async upsertEmployeeTradeRate(input: EmployeeTradeRateInput): Promise<void> {
    const { error } = await sb().rpc('upsert_employee_trade_rate', {
      p_employee_id: input.employee_id,
      p_trade_id: input.trade_id,
      p_hourly_rate: input.hourly_rate,
      p_effective_from: input.effective_from,
    });
    assertOk(error);
    // own-write refresh (realtime covers other viewers)
    notifyLocal(['employee_trade_rate', 'payroll_period', 'payroll_employee']);
  },

  async deleteEmployeeTradeRate(employeeId: string, tradeId: string): Promise<void> {
    const { error } = await sb().rpc('delete_employee_trade_rate', {
      p_employee_id: employeeId,
      p_trade_id: tradeId,
    });
    assertOk(error);
    notifyLocal(['employee_trade_rate', 'payroll_period', 'payroll_employee']);
  },

  // ---- absent deduction settings (Trade Management → Deductions tab) ----------
  async getDeductionSettings(): Promise<DeductionSettings> {
    const { data, error } = await sb().rpc('get_deduction_settings');
    assertOk(error);
    const row = (data ?? {}) as Record<string, unknown>;
    return {
      absent_free_days: Number(row.absent_free_days ?? ABSENT_DEDUCTION_FREE_DAYS),
      absent_deduction_amount: Number(row.absent_deduction_amount ?? ABSENT_DEDUCTION_RATE),
      updated_at: (row.updated_at as string | null) ?? null,
      updated_by_name: (row.updated_by_name as string | null) ?? null,
    };
  },

  async updateDeductionSettings(input: DeductionSettingsInput): Promise<DeductionSettings> {
    const { data, error } = await sb().rpc('update_deduction_settings', {
      p_free_days: input.absent_free_days,
      p_amount: input.absent_deduction_amount,
    });
    assertOk(error);
    const row = (data ?? {}) as Record<string, unknown>;
    return {
      absent_free_days: Number(row.absent_free_days ?? input.absent_free_days),
      absent_deduction_amount: Number(row.absent_deduction_amount ?? input.absent_deduction_amount),
      updated_at: (row.updated_at as string | null) ?? null,
      updated_by_name: (row.updated_by_name as string | null) ?? null,
    };
  },

  // ---- site settings (Site Settings page — super admin only) ------------------
  async getSiteSettings(): Promise<SiteSettings> {
    try {
      const { data, error } = await sb().rpc('get_site_settings');
      if (error) throw error;
      const row = (data ?? {}) as Record<string, unknown>;
      return {
        project_name: (row.project_name as string) || DEFAULT_SITE_SETTINGS.project_name,
        company_name: (row.company_name as string) || DEFAULT_SITE_SETTINGS.company_name,
        logo_url: (row.logo_url as string | null) ?? null,
        theme: (row.theme as SiteSettings['theme']) || DEFAULT_SITE_SETTINGS.theme,
        accent: (row.accent as SiteSettings['accent']) || DEFAULT_SITE_SETTINGS.accent,
        ai_enabled: Boolean(row.ai_enabled),
        ai_base_url: (row.ai_base_url as string) || DEFAULT_SITE_SETTINGS.ai_base_url,
        ai_model: (row.ai_model as string) || DEFAULT_SITE_SETTINGS.ai_model,
        ai_api_key_masked: (row.ai_api_key_masked as string) ?? '',
        uniform_renewal_months: Number(row.uniform_renewal_months ?? DEFAULT_SITE_SETTINGS.uniform_renewal_months),
        notif_icp_expiry_enabled: row.notif_icp_expiry_enabled === undefined
          ? DEFAULT_SITE_SETTINGS.notif_icp_expiry_enabled
          : Boolean(row.notif_icp_expiry_enabled),
        notif_camp_rent_enabled: row.notif_camp_rent_enabled === undefined
          ? DEFAULT_SITE_SETTINGS.notif_camp_rent_enabled
          : Boolean(row.notif_camp_rent_enabled),
        salary_qualification_hours: Number(row.salary_qualification_hours ?? DEFAULT_SITE_SETTINGS.salary_qualification_hours),
        salary_qualification_months: Number(row.salary_qualification_months ?? DEFAULT_SITE_SETTINGS.salary_qualification_months),
        updated_at: (row.updated_at as string | null) ?? null,
        updated_by_name: (row.updated_by_name as string | null) ?? null,
      };
    } catch {
      // fresh DB without the settings row / RPC yet → ship the defaults
      return { ...DEFAULT_SITE_SETTINGS };
    }
  },

  async updateSiteSettings(input: SiteSettingsInput): Promise<SiteSettings> {
    const { data, error } = await sb().rpc('update_site_settings', {
      p_project_name: input.project_name ?? null,
      p_company_name: input.company_name ?? null,
      // undefined = keep the stored logo, '' = reset to the default mark
      p_logo_url: input.logo_url ?? null,
      p_theme: input.theme ?? null,
      p_accent: input.accent ?? null,
      p_ai_enabled: input.ai_enabled ?? null,
      p_ai_base_url: input.ai_base_url ?? null,
      p_ai_model: input.ai_model ?? null,
      // null = keep the stored key, '' = clear it
      p_ai_api_key: input.ai_api_key ?? null,
      p_uniform_renewal_months: input.uniform_renewal_months ?? null,
      p_notif_icp_expiry_enabled: input.notif_icp_expiry_enabled ?? null,
      p_notif_camp_rent_enabled: input.notif_camp_rent_enabled ?? null,
      p_salary_qualification_hours: input.salary_qualification_hours ?? null,
      p_salary_qualification_months: input.salary_qualification_months ?? null,
    });
    assertOk(error);
    const row = (data ?? {}) as Record<string, unknown>;
    return {
      project_name: (row.project_name as string) || DEFAULT_SITE_SETTINGS.project_name,
      company_name: (row.company_name as string) || DEFAULT_SITE_SETTINGS.company_name,
      logo_url: (row.logo_url as string | null) ?? null,
      theme: (row.theme as SiteSettings['theme']) || DEFAULT_SITE_SETTINGS.theme,
      accent: (row.accent as SiteSettings['accent']) || DEFAULT_SITE_SETTINGS.accent,
      ai_enabled: Boolean(row.ai_enabled),
      ai_base_url: (row.ai_base_url as string) || DEFAULT_SITE_SETTINGS.ai_base_url,
      ai_model: (row.ai_model as string) || DEFAULT_SITE_SETTINGS.ai_model,
      ai_api_key_masked: (row.ai_api_key_masked as string) ?? '',
      uniform_renewal_months: Number(row.uniform_renewal_months ?? DEFAULT_SITE_SETTINGS.uniform_renewal_months),
      notif_icp_expiry_enabled: row.notif_icp_expiry_enabled === undefined
        ? DEFAULT_SITE_SETTINGS.notif_icp_expiry_enabled
        : Boolean(row.notif_icp_expiry_enabled),
      notif_camp_rent_enabled: row.notif_camp_rent_enabled === undefined
        ? DEFAULT_SITE_SETTINGS.notif_camp_rent_enabled
        : Boolean(row.notif_camp_rent_enabled),
      salary_qualification_hours: Number(row.salary_qualification_hours ?? DEFAULT_SITE_SETTINGS.salary_qualification_hours),
      salary_qualification_months: Number(row.salary_qualification_months ?? DEFAULT_SITE_SETTINGS.salary_qualification_months),
      updated_at: (row.updated_at as string | null) ?? null,
      updated_by_name: (row.updated_by_name as string | null) ?? null,
    };
  },

  async getEmployeeSalaryEligibility(employeeId: string, asOfDate?: string): Promise<SalaryEligibility> {
    const { data, error } = await sb().rpc('get_employee_salary_eligibility', {
      p_employee_id: employeeId,
      p_as_of: asOfDate ?? null,
    });
    assertOk(error);
    const r = (data ?? {}) as Record<string, unknown>;
    return {
      employee_id: r.employee_id as string,
      full_name: r.full_name as string,
      employee_code: r.employee_code as string,
      join_date: (r.join_date as string | null) ?? null,
      opening_hours: Number(r.opening_hours ?? 0),
      tracked_hours: Number(r.tracked_hours ?? 0),
      lifetime_hours: Number(r.lifetime_hours ?? 0),
      six_month_date: (r.six_month_date as string | null) ?? null,
      threshold_hours: Number(r.threshold_hours ?? 1000),
      threshold_date: (r.threshold_date as string | null) ?? null,
      hours_to_threshold: Number(r.hours_to_threshold ?? 0),
      progress_percent: Number(r.progress_percent ?? 0),
      qualified: Boolean(r.qualified),
      qualification_date: (r.qualification_date as string | null) ?? null,
      qualification_reason: (r.qualification_reason as SalaryEligibility['qualification_reason']) ?? null,
      as_of: r.as_of as string,
      trade_id: (r.trade_id as string | null) ?? null,
      trade_name: (r.trade_name as string | null) ?? null,
      salary_role: (r.salary_role as SalaryRole) ?? 'standard',
      current_rate: r.current_rate == null ? null : Number(r.current_rate),
    };
  },

  async getEmployeeSalaryHistory(employeeId: string): Promise<EmployeeSalaryAssignment[]> {
    const { data, error } = await sb().rpc('get_employee_salary_history', {
      p_employee_id: employeeId,
    });
    assertOk(error);
    return ((data ?? []) as unknown as Record<string, unknown>[]).map((r) => ({
      id: r.id as string,
      employee_id: r.employee_id as string,
      employee_name: r.employee_name as string,
      trade_id: r.trade_id as string,
      trade_name: r.trade_name as string,
      salary_role: r.salary_role as SalaryRole,
      effective_from: r.effective_from as string,
      effective_to: (r.effective_to as string | null) ?? null,
      created_at: r.created_at as string,
    }));
  },

  async getSalarySheet(year: number, month: number): Promise<SalarySheetReport> {
    const { data, error } = await sb().rpc('get_salary_sheet', { p_year: year, p_month: month });
    assertOk(error);
    return data as unknown as SalarySheetReport;
  },

  async generatePayroll(year: number, month: number): Promise<void> {
    const { error } = await sb().rpc('generate_payroll_period', { p_year: year, p_month: month });
    assertOk(error);
  },

  async updatePayrollAdjustment(payrollEmployeeId: string, input: PayrollAdjustmentInput): Promise<void> {
    const { error } = await sb().rpc('update_payroll_adjustment', {
      p_payroll_employee_id: payrollEmployeeId,
      p_advance: input.advance,
      p_deduction: input.deduction,
      p_notes: input.notes,
      // PRESENT → store as the ACTUAL absent deduction (flagged — the Payroll
      // page value has priority); absent_auto → back to the configured rule
      p_absent_deduction: input.absent_deduction ?? null,
      p_absent_auto: input.absent_auto ?? false,
    });
    assertOk(error);
  },

  async finalizePayroll(payrollPeriodId: string): Promise<void> {
    const { error } = await sb().rpc('finalize_payroll_period', { p_payroll_period_id: payrollPeriodId });
    assertOk(error);
  },

  async reopenPayroll(payrollPeriodId: string, reason: string): Promise<void> {
    const { error } = await sb().rpc('reopen_payroll_period', {
      p_payroll_period_id: payrollPeriodId, p_reason: reason,
    });
    assertOk(error);
  },

  async markPayrollPaid(
    payrollEmployeeId: string,
    input: PayrollAdjustmentInput & { paid?: boolean },
  ): Promise<void> {
    const { error } = await sb().rpc('mark_employee_salary_paid', {
      p_payroll_employee_id: payrollEmployeeId,
      p_advance: input.advance,
      p_deduction: input.deduction,
      p_notes: input.notes,
    });
    assertOk(error);
  },

  /** Revert a payment — instant toggle on the Payroll page. Reason OPTIONAL
   *  (the RPC defaults it to an audit note); permission = salary_sheet /
   *  payroll (mirrors marking paid); still audited
   *  (unmark_employee_salary_paid RPC, relaxed in 20261113c). */
  async unmarkPayrollPaid(payrollEmployeeId: string, reason?: string): Promise<void> {
    const { error } = await sb().rpc('unmark_employee_salary_paid', {
      p_payroll_employee_id: payrollEmployeeId,
      p_reason: reason ?? null,
    });
    assertOk(error);
  },

  /** Bulk-save ONE site's approved TIME CARD hours for a payroll period
   *  (save_site_time_card_hours RPC in 20261113c_payroll_time_card.sql).
   *  Entries with hours null are removed. */
  async saveSiteTimeCardHours(
    payrollPeriodId: string,
    siteId: string,
    entries: SiteTimeCardEntry[],
  ): Promise<void> {
    const { error } = await sb().rpc('save_site_time_card_hours', {
      p_period_id: payrollPeriodId,
      p_site_id: siteId,
      p_entries: entries.map((en) => ({
        employee_id: en.employee_id,
        hours: en.hours,
      })),
    });
    assertOk(error);
  },

  /** Salary Sheet edit-mode save — the sheet record has priority (see
   *  update_salary_sheet_row RPC in 20261103b_salary_sheet_edit.sql). */
  async updateSalarySheetRow(input: SalarySheetRowUpdate): Promise<void> {
    const { error } = await sb().rpc('update_salary_sheet_row', { p_payload: input });
    assertOk(error);
  },

  /** Return a hand-edited settlement to automatic calculation (draft only). */
  async resetPayrollEmployeeAuto(payrollEmployeeId: string): Promise<void> {
    const { error } = await sb().rpc('reset_payroll_employee_auto', {
      p_payroll_employee_id: payrollEmployeeId,
    });
    assertOk(error);
  },

  // ---- advance book (the advance ledger — 20261113e) ----------------------

  /** The whole advance ledger with DERIVED status (due / cleared / overdue)
   *  + totals (get_advance_book RPC). */
  async getAdvanceBook(): Promise<AdvanceBookReport> {
    const { data, error } = await sb().rpc('get_advance_book');
    assertOk(error);
    return data as unknown as AdvanceBookReport;
  },

  /** Add an advance record, or edit / reschedule a DUE one
   *  (save_advance_record RPC — folds the record into the cut month's
   *  Advance column via the sync). */
  async saveAdvanceRecord(input: AdvanceRecordInput): Promise<void> {
    const { error } = await sb().rpc('save_advance_record', { p_payload: input });
    assertOk(error);
  },

  /** Remove a DUE record (cleared ones are kept as history). */
  async deleteAdvanceRecord(id: string): Promise<void> {
    const { error } = await sb().rpc('delete_advance_record', { p_id: id });
    assertOk(error);
  },

  // ---- NOC — No Objection Certificates (Automated NOC Preparation PRD) ------
  // All business rules live in the 20261224 + 20261227 noc_* RPCs (permission-
  // gated on the noc menu, template versioning, snapshot finalisation, the
  // transactional NOC-YYYY-NNNN numbering, and the branch-scoped auto site
  // registration at finalisation). The client only relays payloads.

  async searchNocEmployees(query: string): Promise<NocEmployeeSearchRow[]> {
    const { data, error } = await sb().rpc('search_noc_employees', { p_query: query });
    assertOk(error);
    return (data ?? []) as unknown as NocEmployeeSearchRow[];
  },

  async listNocTemplates(): Promise<NocTemplate[]> {
    const { data, error } = await sb().rpc('list_noc_templates');
    assertOk(error);
    return (data ?? []) as unknown as NocTemplate[];
  },

  async saveNocTemplate(input: NocTemplateInput): Promise<NocTemplate> {
    const { data, error } = await sb().rpc('save_noc_template', {
      p_payload: {
        id: input.id ?? null,
        name: input.name,
        description: input.description ?? null,
        company_id: input.company_id ?? null,
        subject: input.subject,
        body_content: input.body_content,
        closing_content: input.closing_content ?? null,
        layout_config: input.layout_config ?? null,
        is_active: input.is_active ?? null,
      },
    });
    assertOk(error);
    notifyLocal(['noc_template', 'noc_template_version']);
    return data as unknown as NocTemplate;
  },

  async listNocTemplateVersions(templateId: string): Promise<NocTemplateVersion[]> {
    const { data, error } = await sb().rpc('list_noc_template_versions', { p_template_id: templateId });
    assertOk(error);
    return (data ?? []) as unknown as NocTemplateVersion[];
  },

  async listNocCompanyAssets(companyId: string): Promise<NocCompanyAsset[]> {
    const { data, error } = await sb().rpc('list_noc_company_assets', { p_company_id: companyId });
    assertOk(error);
    const rows = ((data ?? []) as unknown as NocCompanyAsset[]).slice();
    // resolve short-lived signed URLs for stored binaries — the DB keeps the
    // stable storage_path, never the temporary URL (PRD §12)
    await Promise.all(rows.map(async (r) => {
      if (!r.storage_path || r.storage_path.startsWith('demo://')) return;
      try {
        const { data: signed } = await sb().storage.from('noc-assets').createSignedUrl(r.storage_path, 3600);
        r.data_url = signed?.signedUrl ?? null;
      } catch {
        r.data_url = null;
      }
    }));
    return rows;
  },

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
    const { data, error } = await sb().rpc('save_noc_company_asset', {
      p_payload: {
        id: input.id ?? null,
        company_id: input.company_id,
        asset_type: input.asset_type,
        asset_name: input.asset_name,
        storage_path: input.storage_path,
        mime_type: input.mime_type,
        is_default: input.is_default ?? null,
        is_active: input.is_active ?? null,
      },
    });
    assertOk(error);
    notifyLocal(['noc_company_asset']);
    return data as unknown as NocCompanyAsset;
  },

  async deleteNocCompanyAsset(id: string): Promise<void> {
    const { error } = await sb().rpc('delete_noc_company_asset', { p_id: id });
    assertOk(error);
    notifyLocal(['noc_company_asset']);
  },

  async listNocRecords(): Promise<NocRecord[]> {
    const { data, error } = await sb().rpc('list_noc_records');
    assertOk(error);
    return (data ?? []) as unknown as NocRecord[];
  },

  async getNocRecord(id: string): Promise<NocRecord> {
    const { data, error } = await sb().rpc('get_noc_record', { p_id: id });
    assertOk(error);
    return data as unknown as NocRecord;
  },

  async createNocDraft(input: NocRecordInput): Promise<NocRecord> {
    const { data, error } = await sb().rpc('save_noc_record', {
      p_payload: { ...nocPayload(input), id: null },
    });
    assertOk(error);
    notifyLocal(['noc_record', 'noc_employee']);
    return data as unknown as NocRecord;
  },

  async updateNocDraft(id: string, input: NocRecordInput): Promise<NocRecord> {
    const { data, error } = await sb().rpc('save_noc_record', {
      p_payload: { ...nocPayload(input), id },
    });
    assertOk(error);
    notifyLocal(['noc_record', 'noc_employee']);
    return data as unknown as NocRecord;
  },

  async finaliseNoc(id: string, input?: NocRecordInput): Promise<NocRecord> {
    const { data, error } = await sb().rpc('finalise_noc', {
      p_id: id,
      p_payload: input ? nocPayload(input) : null,
    });
    assertOk(error);
    notifyLocal(['noc_record', 'noc_employee', 'noc_document']);
    return data as unknown as NocRecord;
  },

  async duplicateNoc(id: string): Promise<NocRecord> {
    const { data, error } = await sb().rpc('duplicate_noc', { p_id: id });
    assertOk(error);
    notifyLocal(['noc_record', 'noc_employee']);
    return data as unknown as NocRecord;
  },

  async archiveNoc(id: string, archive = true): Promise<NocRecord> {
    const { data, error } = await sb().rpc('archive_noc', { p_id: id, p_archive: archive });
    assertOk(error);
    notifyLocal(['noc_record']);
    return data as unknown as NocRecord;
  },

  async getNocDocuments(nocId: string): Promise<NocDocumentMeta[]> {
    const { data, error } = await sb().rpc('get_noc_documents', { p_noc_id: nocId });
    assertOk(error);
    return (data ?? []) as unknown as NocDocumentMeta[];
  },

  // ---- realtime (Supabase postgres_changes) ------------------------------------------------
  subscribe(onChange: (tables: RealtimeTable[] | string[]) => void): () => void {
    if (!supabase) return () => undefined;

    realtimeListeners.add(onChange);
    ensureRealtimeChannel();

    return () => {
      realtimeListeners.delete(onChange);
      if (realtimeListeners.size === 0 && activeRealtimeChannel && supabase) {
        if (teardownTimeout) clearTimeout(teardownTimeout);
        teardownTimeout = setTimeout(() => {
          if (realtimeListeners.size === 0 && activeRealtimeChannel && supabase) {
            supabase.removeChannel(activeRealtimeChannel);
            activeRealtimeChannel = null;
          }
        }, 5000);
      }
    };
  },
};
