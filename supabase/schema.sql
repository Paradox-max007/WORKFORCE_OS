-- ============================================================================
-- PULSE Workforce OS — Complete Supabase Database Schema
-- ============================================================================
-- Run this file in the Supabase SQL Editor (Dashboard → SQL → New query).
-- It creates everything from scratch:
--   • Tables with proper FK relationships + indexes
--   • Row Level Security policies
--   • All business logic as Postgres functions (RPC)
--   • Triggers (new-user profile, updated_at, attendance engine)
--   • Realtime publication for live updates
-- ============================================================================

create extension if not exists pgcrypto;

-- ============================================================================
-- 1. TABLES
-- ============================================================================

-- App users (mirrors auth.users — first ever user becomes super_admin)
create table if not exists public.profiles (
  id          uuid primary key references auth.users(id) on delete cascade,
  email       text not null unique,
  name        text not null default 'User',
  role        text not null default 'pending' check (role in ('super_admin','admin','pending')),
  theme       text not null default 'dark'    check (theme in ('dark','light')),
  accent      text not null default 'violet'  check (accent in ('violet','emerald','amber','rose')),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- Per-admin menu access toggles (UI-level gating for admins)
create table if not exists public.menu_permission (
  id          uuid primary key default gen_random_uuid(),
  profile_id  uuid not null references public.profiles(id) on delete cascade,
  -- menu keys are driven by the client config (src/lib/menus.ts) — no CHECK
  -- constraint here, so newly added sidebar menus can be toggled without a
  -- schema change
  menu_key    text not null,
  allowed     boolean not null default false,
  unique (profile_id, menu_key)
);

-- Regional branches — a branch owns multiple work sites (site.branch_id).
-- Normal admins only see the branches assigned to them (admin_branch);
-- super admins see and manage every branch.
create table if not exists public.branch (
  id         uuid primary key default gen_random_uuid(),
  name       text not null unique,
  location   text,
  notes      text,
  is_active  boolean not null default true,
  created_at timestamptz not null default now()
);

-- Work sites
create table if not exists public.site (
  id           uuid primary key default gen_random_uuid(),
  name         text not null unique,
  client_name  text,
  project_name text,
  supervisor   text,                            -- attendance marker who marks this site's sheet
  branch_id    uuid references public.branch(id) on delete set null,  -- owner branch
  is_active    boolean not null default true,
  created_at   timestamptz not null default now()
);

-- attendance marker (supervisor) — added for existing databases; the create
-- table above already covers fresh ones
alter table public.site add column if not exists supervisor text;
-- owner branch — added for existing databases (20261112_branches.sql)
alter table public.site add column if not exists branch_id uuid references public.branch(id) on delete set null;

-- Accommodation camps (where employees stay; one employee → at most one camp)
-- NOTE: created BEFORE public.employee because employee.camp_id references it —
-- on a fresh database a forward FK reference aborts the whole script with
-- "relation public.camp does not exist".
create table if not exists public.camp (
  id          uuid primary key default gen_random_uuid(),
  name        text not null unique,
  location    text,
  capacity    int check (capacity is null or capacity >= 0),
  notes       text,
  -- next rent due date — colours the Camps page chip + hourly popup (20261231)
  rent_due_date date,
  is_active   boolean not null default true,
  created_at  timestamptz not null default now()
);

-- Employees
create table if not exists public.employee (
  id                  uuid primary key default gen_random_uuid(),
  full_name           text not null,
  employee_code       text not null unique,            -- ASM-YYYY-NNN
  nationality         text,
  date_of_birth       date,
  phone               text,
  email               text,
  address             text,
  emergency_contact   text,
  position            text,
  join_date           date,
  company_name        text,
  passport_number     text,
  passport_status     text check (passport_status in ('Valid','Expired','N/A')),
  id_number           text,
  id_status           text check (id_status in ('Valid','Expired','N/A')),
  current_site_id     uuid references public.site(id) on delete set null,
  camp_id             uuid references public.camp(id) on delete set null,
  camp_block          text,                           -- block number inside the camp
  camp_room           text,                           -- room number inside the camp
  rating              numeric(2,1) not null default 5.0 check (rating >= 0 and rating <= 5),
  status              text not null default 'active' check (status in ('active','pending_deletion','deleted','cancelled')),
  photo               text,                            -- base64 data-url
  is_team_leader      boolean not null default false,
  team_leader_site_id uuid references public.site(id) on delete set null,
  -- explicit employee branch (Add / Edit Employee form — 20261219b)
  branch_id           uuid references public.branch(id) on delete set null,
  -- site SUPERVISOR designation (Sites page — 20270102c); multiple per site
  is_site_supervisor  boolean not null default false,
  supervisor_site_id  uuid references public.site(id) on delete set null,
  -- lifetime working hours = opening_hours (accumulated before PULSE started
  -- tracking attendance) + SUM(attendance.hours). Never written into the
  -- attendance table — it stays a separate, super-admin-adjustable balance.
  opening_hours       numeric(12,2) not null default 0 check (opening_hours >= 0),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

-- Sites assigned to normal admins: they can only MARK ATTENDANCE for the crews
-- of the sites assigned here (super admins can mark every site).
create table if not exists public.admin_site (
  id         uuid primary key default gen_random_uuid(),
  profile_id uuid not null references public.profiles(id) on delete cascade,
  site_id    uuid not null references public.site(id) on delete cascade,
  unique (profile_id, site_id)
);

-- Branches a normal admin may ACCESS (Branches & branch-wise Sites pages —
-- super admins can access every branch).
create table if not exists public.admin_branch (
  id         uuid primary key default gen_random_uuid(),
  profile_id uuid not null references public.profiles(id) on delete cascade,
  branch_id  uuid not null references public.branch(id) on delete cascade,
  unique (profile_id, branch_id)
);

-- Site transfer log: one row is written automatically whenever an employee's
-- work site changes (employee form, per-site transfer, remove-from-site).
-- The attendance sheet uses it to place moved employees at the bottom of their
-- original site's crew (faded) with the new site shown across the moved days.
create table if not exists public.site_transfer (
  id             uuid primary key default gen_random_uuid(),
  employee_id    uuid not null references public.employee(id) on delete cascade,
  from_site_id   uuid references public.site(id) on delete set null,
  to_site_id     uuid references public.site(id) on delete set null,
  effective_date date not null default current_date,
  created_at     timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Migration guards (make re-running this file safe on older installs)
-- ---------------------------------------------------------------------------
-- older installs created menu_permission with a hardcoded menu key CHECK —
-- drop it so any menu key from the client config (src/lib/menus.ts) is valid
alter table public.menu_permission drop constraint if exists menu_permission_menu_key_check;
-- camp block / room columns for older installs
alter table public.employee add column if not exists camp_block text;
alter table public.employee add column if not exists camp_room text;
-- historical opening-hours balance (Working Hours module) for older installs;
-- the create table above already covers fresh ones
alter table public.employee add column if not exists opening_hours numeric(12,2) not null default 0;
alter table public.employee drop constraint if exists employee_opening_hours_check;
alter table public.employee add constraint employee_opening_hours_check check (opening_hours >= 0);

-- Daily attendance (Excel-style marking: hours worked, absent, or any
-- free-text marker — only "A" counts as absent, everything else is stored
-- in `note` as a present day with no tracked hours)
create table if not exists public.attendance (
  id             uuid primary key default gen_random_uuid(),
  employee_id    uuid not null references public.employee(id) on delete cascade,
  date           date not null,
  status         text not null default 'present' check (status in ('present','absent','not_marked')),
  hours          numeric(4,2) check (hours is null or (hours >= 0 and hours <= 24)),
  note           text,
  is_hidden      boolean not null default false,
  created_at     timestamptz not null default now(),
  unique (employee_id, date)
);

-- In-app notifications for admin profiles
create table if not exists public.notification (
  id          uuid primary key default gen_random_uuid(),
  profile_id  uuid not null references public.profiles(id) on delete cascade,
  title       text not null,
  message     text not null,
  type        text not null check (type in ('request','warning','fine')),
  read        boolean not null default false,
  is_hidden   boolean not null default false,
  created_at  timestamptz not null default now()
);

-- Disciplinary warnings
create table if not exists public.warning (
  id               uuid primary key default gen_random_uuid(),
  employee_id      uuid not null references public.employee(id) on delete cascade,
  reason           text not null,
  is_auto_generated boolean not null default false,
  absent_dates     jsonb,          -- array of "YYYY-MM-DD" for auto warnings
  created_by       uuid references public.profiles(id) on delete set null,
  is_hidden        boolean not null default false,
  created_at       timestamptz not null default now()
);

-- Fines
create table if not exists public.fine (
  id          uuid primary key default gen_random_uuid(),
  employee_id uuid not null references public.employee(id) on delete cascade,
  reason      text not null,
  amount      numeric(10,2) not null default 0 check (amount >= 0),
  created_by  uuid references public.profiles(id) on delete set null,
  is_hidden   boolean not null default false,
  created_at  timestamptz not null default now()
);

-- Leave requests
create table if not exists public.leave_request (
  id              uuid primary key default gen_random_uuid(),
  employee_id     uuid not null references public.employee(id) on delete cascade,
  leave_type      text not null check (leave_type in ('casual','sick','annual','emergency','marriage','other')),
  other_type_text text,
  start_date      date not null,
  end_date        date not null,
  total_days      int not null default 1 check (total_days >= 1),
  reason          text not null,
  status          text not null default 'pending' check (status in ('pending','approved','rejected')),
  created_by      uuid references public.profiles(id) on delete set null,
  reviewed_by     uuid references public.profiles(id) on delete set null,
  reviewed_at     timestamptz,
  is_hidden       boolean not null default false,
  created_at      timestamptz not null default now()
);

-- Cancellation requests (employee removal workflow)
create table if not exists public.cancellation_request (
  id           uuid primary key default gen_random_uuid(),
  employee_id  uuid not null references public.employee(id) on delete cascade,
  reason       text,
  status       text not null default 'pending' check (status in ('pending','approved','rejected')),
  requested_by uuid references public.profiles(id) on delete set null,
  reviewed_by  uuid references public.profiles(id) on delete set null,
  reviewed_at  timestamptz,
  is_hidden    boolean not null default false,
  created_at   timestamptz not null default now()
);

-- Uniform registry (renewal cycle length is super-admin configurable —
-- site_settings.uniform_renewal_months, default 6 months; see 20261127b)
create table if not exists public.uniform_registry (
  id                uuid primary key default gen_random_uuid(),
  uniform_id        int not null unique,
  token_number      int not null,
  employee_id       uuid not null references public.employee(id) on delete cascade,
  employee_name     text not null,
  document_type     text not null check (document_type in ('id','passport')),
  document_number   text not null,
  items             jsonb not null default '{}',
  -- issued material LINES (snapshots: material_id, material_name, qty, size)
  line_items        jsonb not null default '[]',
  site_name         text,
  team_leader_name  text,
  is_renewal        boolean not null default false,
  previous_token_id int,
  is_deleted        boolean not null default false,
  is_hidden         boolean not null default false,
  created_at        timestamptz not null default now(),
  renewal_date      timestamptz not null default (now() + interval '6 months')
);

-- Uniform materials — the stock catalog the Uniform Registry issues from
-- (name, size-required flag, quantity available, active switch). Uniforms
-- and shoes ship with needs_size = true. (20261127b)
create table if not exists public.uniform_material (
  id                 uuid primary key default gen_random_uuid(),
  name               text not null,
  needs_size         boolean not null default false,
  quantity_available int not null default 0 check (quantity_available >= 0),
  is_active          boolean not null default true,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create index if not exists idx_uniform_material_name on public.uniform_material(name);

alter table public.uniform_material enable row level security;
drop policy if exists uniform_material_select on public.uniform_material;
create policy uniform_material_select on public.uniform_material
  for select using (public.is_staff());

-- (is_active falls back to its default true — the VALUES produce 3 columns,
-- so the target list must name exactly those 3)
insert into public.uniform_material (name, needs_size, quantity_available)
select name, needs_size, qty from (values
  ('Uniform',       true,  50),
  ('Shoes',         true,  50),
  ('Helmet',        false, 50),
  ('Bottle',        false, 50),
  ('Safety Jacket', false, 50),
  ('Mattress',      false, 50),
  ('Pillow',        false, 50)
) as seed(name, needs_size, qty)
where not exists (select 1 from public.uniform_material);

-- ============================================================================
-- 2. INDEXES
-- ============================================================================
create index if not exists idx_employee_site        on public.employee(current_site_id);
create index if not exists idx_employee_camp        on public.employee(camp_id);
create index if not exists idx_employee_status      on public.employee(status);
create index if not exists idx_employee_code        on public.employee(employee_code);
create index if not exists idx_camp_active          on public.camp(is_active);
create index if not exists idx_attendance_emp       on public.attendance(employee_id);
create index if not exists idx_attendance_date      on public.attendance(date);
create index if not exists idx_attendance_hidden    on public.attendance(is_hidden);
-- working-hours aggregation scans one employee's visible records
create index if not exists idx_attendance_emp_hours on public.attendance(employee_id, date) where is_hidden = false;
create index if not exists idx_notification_profile on public.notification(profile_id);
create index if not exists idx_notification_hidden  on public.notification(is_hidden);
create index if not exists idx_warning_emp          on public.warning(employee_id);
create index if not exists idx_warning_hidden       on public.warning(is_hidden);
create index if not exists idx_fine_emp             on public.fine(employee_id);
create index if not exists idx_fine_hidden          on public.fine(is_hidden);
create index if not exists idx_leave_emp            on public.leave_request(employee_id);
create index if not exists idx_leave_status         on public.leave_request(status);
create index if not exists idx_leave_created        on public.leave_request(created_at);
create index if not exists idx_cancellation_emp     on public.cancellation_request(employee_id);
create index if not exists idx_cancellation_status  on public.cancellation_request(status);
create index if not exists idx_uniform_emp          on public.uniform_registry(employee_id);
create index if not exists idx_uniform_token        on public.uniform_registry(token_number);
create index if not exists idx_uniform_created      on public.uniform_registry(created_at);
create index if not exists idx_menu_perm_profile    on public.menu_permission(profile_id);
create index if not exists idx_admin_site_profile   on public.admin_site(profile_id);
create index if not exists idx_admin_site_site      on public.admin_site(site_id);
create index if not exists idx_site_transfer_emp   on public.site_transfer(employee_id);
create index if not exists idx_site_transfer_date  on public.site_transfer(effective_date);

-- ============================================================================
-- 3. HELPER + SECURITY FUNCTIONS
-- ============================================================================

-- Am I a super admin?
create or replace function public.is_super_admin()
returns boolean language sql stable
security definer set search_path = public
as $$ select exists(select 1 from public.profiles where id = auth.uid() and role = 'super_admin'); $$;

-- Am I staff (admin or super_admin)?
create or replace function public.is_staff()
returns boolean language sql stable
security definer set search_path = public
as $$ select exists(select 1 from public.profiles where id = auth.uid() and role in ('super_admin','admin')); $$;

-- Does the current admin hold a given menu permission (super admins always true)?
-- A missing row falls back to the default-allow set: menus that ship visible to
-- every admin (keep in sync with defaultOn:true in src/lib/menus.ts).
create or replace function public.has_menu_permission(p_menu_key text)
returns boolean language sql stable
security definer set search_path = public
as $$
  select
    exists(select 1 from public.profiles where id = auth.uid() and role = 'super_admin')
    or coalesce(
      (
        select mp.allowed
        from public.menu_permission mp
        join public.profiles p on p.id = mp.profile_id
        where mp.profile_id = auth.uid() and mp.menu_key = p_menu_key and p.role = 'admin'
      ),
      p_menu_key in ('uniform_registry')
    );
$$;

-- Fan-out a notification to every super admin
create or replace function public.notify_super_admins(p_title text, p_message text, p_type text)
returns void language plpgsql
security definer set search_path = public
as $$
begin
  if not public.is_staff() then raise exception 'Access denied'; end if;
  insert into public.notification (profile_id, title, message, type)
  select id, p_title, p_message, p_type from public.profiles where role = 'super_admin';
end; $$;

-- Clamp helper for rating adjustments
create or replace function public.clamp_rating(v numeric)
returns numeric language sql immutable as $$ select greatest(0, least(5, round(v, 1))); $$;

-- Anon-accessible check: does the system have a super admin yet?
-- (used by the login page to show "Initialize System" instead of "Sign In")
create or replace function public.has_any_profiles()
returns boolean language sql stable
security definer set search_path = public
as $$ select exists(select 1 from public.profiles where role = 'super_admin'); $$;

-- Function execution grants:
--   • authenticated users may call every business function (guards inside)
--   • anonymous users may ONLY check whether initial setup is needed
revoke execute on all functions in schema public from anon;
grant execute on all functions in schema public to authenticated;
grant execute on function public.has_any_profiles() to anon;

-- ============================================================================
-- 4. TRIGGERS
-- ============================================================================

-- New auth user → profile row (first user becomes super_admin, others 'pending'
-- until a super admin promotes them from Admin Management)
create or replace function public.handle_new_user()
returns trigger language plpgsql
security definer set search_path = public
as $$
begin
  insert into public.profiles (id, email, name, role)
  values (
    new.id,
    lower(new.email),
    coalesce(new.raw_user_meta_data->>'name', split_part(new.email, '@', 1)),
    case when (select count(*) from public.profiles) = 0 then 'super_admin' else 'pending' end
  )
  on conflict (id) do nothing;
  return new;
end; $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- updated_at touch for employee + profiles
create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end; $$;

drop trigger if exists trg_employee_touch on public.employee;
create trigger trg_employee_touch before update on public.employee
  for each row execute function public.touch_updated_at();

drop trigger if exists trg_profiles_touch on public.profiles;
create trigger trg_profiles_touch before update on public.profiles
  for each row execute function public.touch_updated_at();

-- ============================================================================
-- 5. ROW LEVEL SECURITY
-- ============================================================================

alter table public.profiles            enable row level security;
alter table public.menu_permission     enable row level security;
alter table public.admin_site         enable row level security;
alter table public.site                enable row level security;
alter table public.camp                enable row level security;
alter table public.employee            enable row level security;
alter table public.attendance          enable row level security;
alter table public.notification        enable row level security;
alter table public.warning             enable row level security;
alter table public.fine                enable row level security;
alter table public.leave_request       enable row level security;
alter table public.cancellation_request enable row level security;
alter table public.uniform_registry    enable row level security;
alter table public.site_transfer       enable row level security;
alter table public.branch              enable row level security;
alter table public.admin_branch        enable row level security;

-- profiles: every admin (admin / super_admin) reads the directory — powers the
-- Sites attendance-marker picker (20261118c_profiles_staff_read.sql)
drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles
  for select using (public.is_staff());

-- menu permissions: read self, super admins read all
drop policy if exists menu_perm_select on public.menu_permission;
create policy menu_perm_select on public.menu_permission
  for select using (profile_id = auth.uid() or public.is_super_admin());

-- site assignments: read self, super admins read all (writes via RPC below)
drop policy if exists admin_site_select on public.admin_site;
create policy admin_site_select on public.admin_site
  for select using (profile_id = auth.uid() or public.is_super_admin());

-- branches: super admins read all, normal admins only their assigned
-- branches (Branches page + branch-wise Sites page)
drop policy if exists branch_select on public.branch;
create policy branch_select on public.branch
  for select using (
    public.is_super_admin()
    or exists (
      select 1 from public.admin_branch ab
      where ab.profile_id = auth.uid() and ab.branch_id = branch.id
    )
  );

-- branch assignments: read self, super admins read all (writes via RPC below)
drop policy if exists admin_branch_select on public.admin_branch;
create policy admin_branch_select on public.admin_branch
  for select using (profile_id = auth.uid() or public.is_super_admin());

-- notifications: read + update (mark read) own rows
drop policy if exists notification_select on public.notification;
create policy notification_select on public.notification
  for select using (profile_id = auth.uid() or public.is_super_admin());
drop policy if exists notification_update on public.notification;
create policy notification_update on public.notification
  for update using (profile_id = auth.uid()) with check (profile_id = auth.uid());

-- operational data: every signed-in staff member can READ (menu-level
-- restrictions are enforced in the UI + RPC write guards below)
drop policy if exists site_select on public.site;
create policy site_select on public.site for select using (public.is_staff());
drop policy if exists camp_select on public.camp;
create policy camp_select on public.camp for select using (public.is_staff());
drop policy if exists employee_select on public.employee;
create policy employee_select on public.employee for select using (public.is_staff());
drop policy if exists site_transfer_select on public.site_transfer;
create policy site_transfer_select on public.site_transfer
  for select using (public.is_staff());
drop policy if exists attendance_select on public.attendance;
create policy attendance_select on public.attendance for select using (public.is_staff());
drop policy if exists warning_select on public.warning;
create policy warning_select on public.warning for select using (public.is_staff());
drop policy if exists fine_select on public.fine;
create policy fine_select on public.fine for select using (public.is_staff());
drop policy if exists leave_select on public.leave_request;
create policy leave_select on public.leave_request for select using (public.is_staff());
drop policy if exists cancellation_select on public.cancellation_request;
create policy cancellation_select on public.cancellation_request for select using (public.is_staff());
drop policy if exists uniform_select on public.uniform_registry;
create policy uniform_select on public.uniform_registry for select using (public.is_staff());

-- All WRITES go through the RPC functions below (security definer with their
-- own role/permission guards) or the service-role API route for user admin.

-- ============================================================================
-- 6. SELF-SERVICE / ADMIN PROFILE RPCs
-- ============================================================================

-- Update own display name + theme + accent
create or replace function public.set_preferences(p_name text default null, p_theme text default null, p_accent text default null)
returns public.profiles language plpgsql
security definer set search_path = public
as $$
declare result public.profiles;
begin
  update public.profiles set
    name   = coalesce(p_name, name),
    theme  = coalesce(nullif(p_theme, ''), theme),
    accent = coalesce(nullif(p_accent, ''), accent)
  where id = auth.uid()
  returning * into result;
  return result;
end; $$;

-- Super admin edits another profile's name / role (email + password go via the
-- service-role API route). Last-super-admin protection included.
create or replace function public.update_profile_admin(p_id uuid, p_name text, p_role text)
returns public.profiles language plpgsql
security definer set search_path = public
as $$
declare result public.profiles;
declare target_count int;
begin
  if not public.is_super_admin() then raise exception 'Only super admins can manage profiles'; end if;
  if p_role not in ('admin','super_admin') then raise exception 'Invalid role'; end if;

  -- last super admin protection
  if (select role from public.profiles where id = p_id) = 'super_admin' and p_role <> 'super_admin' then
    select count(*) into target_count from public.profiles where role = 'super_admin';
    if target_count <= 1 then raise exception 'Cannot demote the last super admin'; end if;
  end if;

  update public.profiles set name = p_name, role = p_role, updated_at = now()
  where id = p_id returning * into result;
  return result;
end; $$;

-- Super admin deletes a profile (last-super-admin protected). The auth.users
-- row is removed separately by the service-role API route.
create or replace function public.delete_profile_admin(p_id uuid)
returns void language plpgsql
security definer set search_path = public
as $$
declare target_count int;
begin
  if not public.is_super_admin() then raise exception 'Only super admins can delete profiles'; end if;
  if (select role from public.profiles where id = p_id) = 'super_admin' then
    select count(*) into target_count from public.profiles where role = 'super_admin';
    if target_count <= 1 then raise exception 'Cannot delete the last super admin'; end if;
  end if;
  delete from public.profiles where id = p_id;
end; $$;

-- Grant / revoke a menu permission for an admin
create or replace function public.set_menu_permission(p_profile_id uuid, p_menu_key text, p_allowed boolean)
returns void language plpgsql
security definer set search_path = public
as $$
begin
  if not public.is_super_admin() then raise exception 'Only super admins can manage permissions'; end if;
  if (select role from public.profiles where id = p_profile_id) = 'super_admin' then
    raise exception 'Super admins always have full access';
  end if;
  insert into public.menu_permission (profile_id, menu_key, allowed)
  values (p_profile_id, p_menu_key, p_allowed)
  on conflict (profile_id, menu_key) do update set allowed = p_allowed;
end; $$;

-- Assign / unassign a site to a normal admin (super admin only). Assigned admins
-- can mark attendance for the crews of their assigned sites only.
create or replace function public.set_admin_site(p_profile_id uuid, p_site_id uuid, p_allowed boolean)
returns void language plpgsql
security definer set search_path = public
as $$
begin
  if not public.is_super_admin() then raise exception 'Only super admins can assign sites'; end if;
  if (select role from public.profiles where id = p_profile_id) = 'super_admin' then
    raise exception 'Super admins can access every site already';
  end if;
  if p_allowed then
    if not exists (select 1 from public.site where id = p_site_id) then
      raise exception 'Site not found';
    end if;
    insert into public.admin_site (profile_id, site_id) values (p_profile_id, p_site_id)
    on conflict (profile_id, site_id) do nothing;
  else
    delete from public.admin_site where profile_id = p_profile_id and site_id = p_site_id;
  end if;
end; $$;

-- ============================================================================
-- 7. SITE RPCs
-- ============================================================================
-- drop pre-supervisor / pre-branch signatures first: create or replace with
-- a different parameter count creates an OVERLOAD, leaving a stale function
-- PostgREST could still resolve to (no-ops on fresh databases)
drop function if exists public.create_site(text, text, text);
drop function if exists public.create_site(text, text, text, text);
drop function if exists public.update_site(uuid, text, text, text, boolean);
drop function if exists public.update_site(uuid, text, text, text, boolean, text);

create or replace function public.create_site(
  p_name text, p_client_name text default null, p_project_name text default null,
  p_supervisor text default null, p_branch_id uuid default null
)
returns public.site language plpgsql
security definer set search_path = public
as $$
declare result public.site;
begin
  if not public.has_menu_permission('sites') then raise exception 'Access denied'; end if;
  if exists (select 1 from public.site where lower(name) = lower(p_name)) then
    raise exception 'A site with this name already exists';
  end if;
  if p_branch_id is not null and not exists (select 1 from public.branch where id = p_branch_id) then
    raise exception 'Branch not found';
  end if;
  insert into public.site (name, client_name, project_name, supervisor, branch_id)
  values (p_name, p_client_name, p_project_name, nullif(trim(p_supervisor), ''), p_branch_id)
  returning * into result;
  return result;
end; $$;

-- Returns the site + how many employees got unassigned when deactivating.
create or replace function public.update_site(
  p_id uuid, p_name text, p_client_name text, p_project_name text, p_is_active boolean,
  p_supervisor text default null, p_branch_id uuid default null
)
returns jsonb language plpgsql
security definer set search_path = public
as $$
declare result public.site;
declare unassigned_count int := 0;
declare was_active boolean;
begin
  if not public.has_menu_permission('sites') then raise exception 'Access denied'; end if;
  if exists (select 1 from public.site where lower(name) = lower(p_name) and id <> p_id) then
    raise exception 'A site with this name already exists';
  end if;
  if p_branch_id is not null and not exists (select 1 from public.branch where id = p_branch_id) then
    raise exception 'Branch not found';
  end if;

  select is_active into was_active from public.site where id = p_id;
  update public.site set name = p_name, client_name = p_client_name, project_name = p_project_name,
    supervisor = nullif(trim(p_supervisor), ''), is_active = p_is_active, branch_id = p_branch_id
  where id = p_id returning * into result;

  if was_active = true and p_is_active = false then
    select count(*) into unassigned_count from public.employee where current_site_id = p_id and status <> 'deleted';
    update public.employee set current_site_id = null where current_site_id = p_id;
    update public.employee set is_team_leader = false, team_leader_site_id = null
      where team_leader_site_id = p_id or (current_site_id = p_id and is_team_leader);
  end if;

  return jsonb_build_object('site', to_jsonb(result), 'unassignedCount', unassigned_count);
end; $$;

drop function if exists public.delete_site(uuid);

create or replace function public.delete_site(p_id uuid)
returns void language plpgsql
security definer set search_path = public
as $$
begin
  if not public.has_menu_permission('sites') then raise exception 'Access denied'; end if;
  update public.employee set current_site_id = null where current_site_id = p_id;
  update public.employee set is_team_leader = false, team_leader_site_id = null where team_leader_site_id = p_id;
  update public.employee set is_site_supervisor = false, supervisor_site_id = null where supervisor_site_id = p_id;
  delete from public.site where id = p_id;
end; $$;
grant execute on function public.delete_site(uuid) to authenticated;
-- ============================================================================
-- 6z. BRANCH RPCs (regional site groups — 20261112_branches.sql)
-- ============================================================================

-- Scoped branch list with live counts. Powers the Branches page and the
-- branch-wise Sites page (super admin: every branch; admin: assigned only).
create or replace function public.list_branches()
returns jsonb language sql stable
security definer set search_path = public
as $$
  select coalesce(jsonb_agg(row_to_json(t) order by t.name), '[]'::jsonb)
  from (
    select
      b.id, b.name, b.location, b.notes, b.is_active, b.created_at,
      (select count(*)::int from public.site s where s.branch_id = b.id) as site_count,
      (select count(*)::int from public.employee e
         join public.site s on s.id = e.current_site_id
        where s.branch_id = b.id and e.status <> 'deleted') as employee_count
    from public.branch b
    where public.is_super_admin()
       or exists (
         select 1 from public.admin_branch ab
         where ab.profile_id = auth.uid() and ab.branch_id = b.id
       )
  ) t;
$$;

create or replace function public.create_branch(
  p_name text, p_location text default null, p_notes text default null
)
returns public.branch language plpgsql
security definer set search_path = public
as $$
declare result public.branch;
begin
  if not public.is_super_admin() then raise exception 'Only super admins can manage branches'; end if;
  if exists (select 1 from public.branch where lower(name) = lower(p_name)) then
    raise exception 'A branch with this name already exists';
  end if;
  insert into public.branch (name, location, notes)
  values (p_name, nullif(trim(p_location), ''), nullif(trim(p_notes), ''))
  returning * into result;
  return result;
end; $$;

create or replace function public.update_branch(
  p_id uuid, p_name text, p_location text, p_notes text, p_is_active boolean
)
returns public.branch language plpgsql
security definer set search_path = public
as $$
declare result public.branch;
begin
  if not public.is_super_admin() then raise exception 'Only super admins can manage branches'; end if;
  if exists (select 1 from public.branch where lower(name) = lower(p_name) and id <> p_id) then
    raise exception 'A branch with this name already exists';
  end if;
  update public.branch set name = p_name, location = nullif(trim(p_location), ''),
    notes = nullif(trim(p_notes), ''), is_active = p_is_active
  where id = p_id returning * into result;
  return result;
end; $$;

create or replace function public.delete_branch(p_id uuid)
returns void language plpgsql
security definer set search_path = public
as $$
begin
  if not public.is_super_admin() then raise exception 'Only super admins can manage branches'; end if;
  -- sites fall back to "no branch" (FK on delete set null); admin_branch
  -- rows cascade; employees are untouched
  delete from public.branch where id = p_id;
end; $$;

-- Move a site to another branch (null = unassign). Super admin only.
create or replace function public.set_site_branch(
  p_site_id uuid, p_branch_id uuid default null
)
returns void language plpgsql
security definer set search_path = public
as $$
begin
  if not public.is_super_admin() then raise exception 'Only super admins can assign sites to branches'; end if;
  if p_branch_id is not null and not exists (select 1 from public.branch where id = p_branch_id) then
    raise exception 'Branch not found';
  end if;
  update public.site set branch_id = p_branch_id where id = p_site_id;
end; $$;

-- Grant / revoke a branch to a normal admin (super admin only). Assigned
-- admins see that branch (and its sites) on the Branches & Sites pages.
create or replace function public.set_admin_branch(
  p_profile_id uuid, p_branch_id uuid, p_allowed boolean
)
returns void language plpgsql
security definer set search_path = public
as $$
begin
  if not public.is_super_admin() then raise exception 'Only super admins can assign branches'; end if;
  if (select role from public.profiles where id = p_profile_id) = 'super_admin' then
    raise exception 'Super admins can access every branch already';
  end if;
  if p_allowed then
    if not exists (select 1 from public.branch where id = p_branch_id) then
      raise exception 'Branch not found';
    end if;
    insert into public.admin_branch (profile_id, branch_id) values (p_profile_id, p_branch_id)
    on conflict (profile_id, branch_id) do nothing;
  else
    delete from public.admin_branch where profile_id = p_profile_id and branch_id = p_branch_id;
  end if;
end; $$;

-- ============================================================================
-- 7b. CAMP RPCs (accommodation management)
-- ============================================================================

create or replace function public.create_camp(
  p_name text, p_location text default null, p_capacity int default null,
  p_notes text default null, p_rent_due_date date default null
)
returns public.camp language plpgsql
security definer set search_path = public
as $$
declare result public.camp;
begin
  if not public.has_menu_permission('camps') then raise exception 'Access denied'; end if;
  if exists (select 1 from public.camp where lower(name) = lower(p_name)) then
    raise exception 'A camp with this name already exists';
  end if;
  if p_capacity is not null and p_capacity < 0 then raise exception 'Capacity cannot be negative'; end if;
  insert into public.camp (name, location, capacity, notes, rent_due_date)
  values (p_name, nullif(p_location,''), p_capacity, nullif(p_notes,''), p_rent_due_date)
  returning * into result;
  return result;
end; $$;

-- Update a camp. Deactivating keeps assignments (unlike sites) — camps are
-- living quarters; an inactive camp just stops accepting new assignments.
-- p_rent_due_date is the INTENDED value: a date sets it, null clears it.
create or replace function public.update_camp(
  p_id uuid, p_name text, p_location text, p_capacity int, p_notes text,
  p_is_active boolean, p_rent_due_date date default null
)
returns public.camp language plpgsql
security definer set search_path = public
as $$
declare result public.camp;
begin
  if not public.has_menu_permission('camps') then raise exception 'Access denied'; end if;
  if exists (select 1 from public.camp where lower(name) = lower(p_name) and id <> p_id) then
    raise exception 'A camp with this name already exists';
  end if;
  if p_capacity is not null and p_capacity < 0 then raise exception 'Capacity cannot be negative'; end if;
  update public.camp set
    name = p_name, location = nullif(p_location,''), capacity = p_capacity,
    notes = nullif(p_notes,''), is_active = p_is_active, rent_due_date = p_rent_due_date
  where id = p_id returning * into result;
  if result.id is null then raise exception 'Camp not found'; end if;
  return result;
end; $$;

-- Mark the camp rent PAID — rolls the due date EXACTLY one month after the
-- PREVIOUS due date (month-end clamped: Jan 31 → Feb 28), or takes a manually
-- entered date. The hourly rent popup keeps repeating until this happens
-- (20261231).
create or replace function public.mark_camp_rent_paid(
  p_id uuid,
  p_next_due_date date default null   -- null = previous due date + 1 month
)
returns public.camp language plpgsql
security definer set search_path = public
as $$
declare
  c public.camp;
  v_next date;
begin
  if not public.has_menu_permission('camps') then raise exception 'Access denied'; end if;
  select * into c from public.camp where id = p_id;
  if c.id is null then raise exception 'Camp not found'; end if;
  if c.rent_due_date is null then
    raise exception 'This camp has no rent due date set — add one from Edit camp';
  end if;
  if p_next_due_date is null then
    v_next := (c.rent_due_date + interval '1 month')::date;
  else
    v_next := p_next_due_date;
  end if;
  update public.camp set rent_due_date = v_next where id = p_id returning * into c;
  return c;
end; $$;

-- Delete a camp (employees fall back to "no camp"; they are never deleted)
create or replace function public.delete_camp(p_id uuid)
returns void language plpgsql
security definer set search_path = public
as $$
begin
  if not public.has_menu_permission('camps') then raise exception 'Access denied'; end if;
  update public.employee set camp_id = null where camp_id = p_id;
  delete from public.camp where id = p_id;
end; $$;

-- Move an employee to a camp (one employee → exactly one camp; p_camp_id null
-- unassigns and clears the block/room). p_block / p_room capture where inside
-- the camp the employee stays.
create or replace function public.assign_employee_camp(
  p_employee_id uuid, p_camp_id uuid default null,
  p_block text default null, p_room text default null
)
returns public.employee language plpgsql
security definer set search_path = public
as $$
declare result public.employee;
begin
  if not public.has_menu_permission('camps') and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;
  if p_camp_id is not null and not exists (select 1 from public.camp where id = p_camp_id and is_active) then
    raise exception 'The selected camp does not exist or is inactive';
  end if;
  update public.employee
     set camp_id    = p_camp_id,
         camp_block = case when p_camp_id is null then null else nullif(btrim(coalesce(p_block, '')), '') end,
         camp_room  = case when p_camp_id is null then null else nullif(btrim(coalesce(p_room, '')), '') end,
         updated_at = now()
   where id = p_employee_id and status <> 'deleted'
  returning * into result;
  if result.id is null then raise exception 'Employee not found'; end if;
  return result;
end; $$;

-- ============================================================================
-- 8. EMPLOYEE RPCs
-- ============================================================================

-- Next employee code in the ASM-YYYY-NNN sequence (max NNN for the year + 1)
create or replace function public.next_employee_code()
returns text language sql stable
security definer set search_path = public
as $$
  select 'ASM-' || to_char(now(), 'YYYY') || '-' ||
         lpad((coalesce(max(substring(employee_code from '[0-9]+$')::int), 0) + 1)::text, 3, '0')
  from public.employee
  where employee_code like 'ASM-' || to_char(now(), 'YYYY') || '-%';
$$;

create or replace function public.create_employee(p_employee jsonb)
returns public.employee language plpgsql
security definer set search_path = public
as $$
declare result public.employee;
-- tolerate double-encoded payloads: an app build that sent JSON.stringify(p_employee)
-- delivers a jsonb STRING — unwrap it once, up front, so every `->>` below works
-- (declare defaults run before the body, so the unwrap must live HERE)
declare v_payload jsonb := case when jsonb_typeof(p_employee) = 'string'
                                 then (p_employee #>> '{}')::jsonb else p_employee end;
declare v_site uuid := nullif(v_payload->>'current_site_id','');
declare v_camp uuid := nullif(v_payload->>'camp_id','');
declare v_block text := nullif(btrim(coalesce(v_payload->>'camp_block','')), '');
declare v_room  text := nullif(btrim(coalesce(v_payload->>'camp_room','')), '');
declare v_leader_site uuid := nullif(v_payload->>'team_leader_site_id','');
declare v_is_leader boolean := coalesce((v_payload->>'is_team_leader')::boolean, false);
-- historical opening balance: blank / missing / null → 0 (new employees)
declare v_opening numeric := coalesce(nullif(v_payload->>'opening_hours','')::numeric, 0);
-- manual employee ID: use it as-is; blank → auto-generate (PUL-YYYY-NNN)
declare v_code text := nullif(btrim(coalesce(v_payload->>'employee_code','')), '');
declare conflicting public.employee;
begin
  if not public.has_menu_permission('employees') then raise exception 'Access denied'; end if;

  -- the payload must be a JSON object (after unwrapping) — anything else is a
  -- broken client and must fail loudly instead of silently nulling columns
  if v_payload is null or jsonb_typeof(v_payload) <> 'object' then
    raise exception 'Invalid employee payload — expected a JSON object';
  end if;

  -- full_name is required — fail with a clear message instead of the raw
  -- not-null constraint error
  if coalesce(btrim(v_payload->>'full_name'), '') = '' then
    raise exception 'Full name is required';
  end if;

  -- manual IDs must be unique (case-insensitive)
  if v_code is not null then
    select * into conflicting from public.employee
      where lower(employee_code) = lower(v_code) limit 1;
    if conflicting.id is not null then
      raise exception 'Employee ID "%" is already taken by % — use another ID or leave it blank to auto-generate', v_code, conflicting.full_name;
    end if;
  end if;

  -- site must exist and be active
  if v_site is not null and not exists (select 1 from public.site where id = v_site and is_active) then
    raise exception 'The selected site does not exist or is inactive';
  end if;
  -- camp must exist and be active
  if v_camp is not null and not exists (select 1 from public.camp where id = v_camp and is_active) then
    raise exception 'The selected camp does not exist or is inactive';
  end if;
  -- block/room only make sense while the employee stays in a camp
  if v_camp is null then
    v_block := null;
    v_room := null;
  end if;

  -- opening balance validation (frontend validates too — never trust it alone)
  if v_opening < 0 or v_opening <> v_opening then
    raise exception 'Previous working hours cannot be negative';
  end if;
  if v_opening > 9999999999.99 then
    raise exception 'Previous working hours are unrealistically large';
  end if;

  -- one team leader per site
  if v_is_leader and v_leader_site is not null then
    select * into conflicting from public.employee
      where is_team_leader and team_leader_site_id = v_leader_site and status <> 'deleted' limit 1;
    if conflicting.id is not null then
      raise exception 'Another employee (%) is already the team leader of this site', conflicting.full_name;
    end if;
  end if;

  insert into public.employee (
    full_name, employee_code, nationality, date_of_birth, phone, email, address,
    emergency_contact, position, join_date, company_name, passport_number, passport_status,
    id_number, id_status, current_site_id, rating, status, photo, is_team_leader, team_leader_site_id,
    camp_id, camp_block, camp_room, opening_hours
  ) values (
    btrim(v_payload->>'full_name'), coalesce(v_code, public.next_employee_code()),
    nullif(v_payload->>'nationality',''), (v_payload->>'date_of_birth')::date,
    nullif(v_payload->>'phone',''), nullif(v_payload->>'email',''), nullif(v_payload->>'address',''),
    nullif(v_payload->>'emergency_contact',''), nullif(v_payload->>'position',''),
    (v_payload->>'join_date')::date, nullif(v_payload->>'company_name',''),
    nullif(v_payload->>'passport_number',''), nullif(v_payload->>'passport_status',''),
    nullif(v_payload->>'id_number',''), nullif(v_payload->>'id_status',''),
    v_site, 5.0, 'active', nullif(v_payload->>'photo',''), v_is_leader, v_leader_site, v_camp,
    v_block, v_room, round(v_opening, 2)
  ) returning * into result;
  return result;
end; $$;

create or replace function public.update_employee(p_id uuid, p_employee jsonb, p_effective_date date default null)
returns public.employee language plpgsql
security definer set search_path = public
as $$
declare result public.employee;
-- tolerate double-encoded payloads (see create_employee)
declare v_payload jsonb := case when jsonb_typeof(p_employee) = 'string'
                                 then (p_employee #>> '{}')::jsonb else p_employee end;
declare v_site uuid := nullif(v_payload->>'current_site_id','');
declare v_camp uuid := nullif(v_payload->>'camp_id','');
declare v_block text := nullif(btrim(coalesce(v_payload->>'camp_block','')), '');
declare v_room  text := nullif(btrim(coalesce(v_payload->>'camp_room','')), '');
declare v_leader_site uuid := nullif(v_payload->>'team_leader_site_id','');
declare v_is_leader boolean := coalesce((v_payload->>'is_team_leader')::boolean, false);
-- opening balance: NULL/blank in the payload → keep the stored value; a number
-- → set it, but only a super admin may actually CHANGE it (the form always
-- sends the current value back, so normal edits pass through untouched)
declare v_opening numeric := nullif(v_payload->>'opening_hours','')::numeric;
declare v_prev_site uuid;
declare v_prev_opening numeric;
declare conflicting public.employee;
begin
  if not public.has_menu_permission('employees') then raise exception 'Access denied'; end if;

  -- the payload must be a JSON object (after unwrapping) — anything else is a
  -- broken client and must fail loudly instead of silently nulling columns
  if v_payload is null or jsonb_typeof(v_payload) <> 'object' then
    raise exception 'Invalid employee payload — expected a JSON object';
  end if;

  if v_site is not null and not exists (select 1 from public.site where id = v_site and is_active) then
    raise exception 'The selected site does not exist or is inactive';
  end if;
  if v_camp is not null and not exists (select 1 from public.camp where id = v_camp and is_active) then
    raise exception 'The selected camp does not exist or is inactive';
  end if;
  -- block/room only make sense while the employee stays in a camp
  if v_camp is null then
    v_block := null;
    v_room := null;
  end if;

  if v_is_leader and v_leader_site is not null then
    select * into conflicting from public.employee
      where is_team_leader and team_leader_site_id = v_leader_site
        and status <> 'deleted' and id <> p_id limit 1;
    if conflicting.id is not null then
      raise exception 'Another employee (%) is already the team leader of this site', conflicting.full_name;
    end if;
  end if;

  -- remember the previous site so the move can be logged below
  select current_site_id, opening_hours into v_prev_site, v_prev_opening from public.employee where id = p_id;

  -- historical opening balance: validated like on create; changing it is a
  -- super-admin-only adjustment so a lifetime total can never drift silently
  if v_opening is not null then
    if v_opening < 0 or v_opening <> v_opening then
      raise exception 'Previous working hours cannot be negative';
    end if;
    if v_opening > 9999999999.99 then
      raise exception 'Previous working hours are unrealistically large';
    end if;
    if v_opening <> v_prev_opening and not public.is_super_admin() then
      raise exception 'Only super admins can adjust the historical opening balance';
    end if;
  end if;

  update public.employee set
    -- keep the stored name when a partial payload arrives without one —
    -- never null out a NOT NULL column
    full_name         = coalesce(nullif(btrim(coalesce(v_payload->>'full_name','')), ''), public.employee.full_name),
    nationality       = nullif(v_payload->>'nationality',''),
    date_of_birth     = (v_payload->>'date_of_birth')::date,
    phone             = nullif(v_payload->>'phone',''),
    email             = nullif(v_payload->>'email',''),
    address           = nullif(v_payload->>'address',''),
    emergency_contact = nullif(v_payload->>'emergency_contact',''),
    position          = nullif(v_payload->>'position',''),
    join_date         = (v_payload->>'join_date')::date,
    company_name      = nullif(v_payload->>'company_name',''),
    passport_number   = nullif(v_payload->>'passport_number',''),
    passport_status   = nullif(v_payload->>'passport_status',''),
    id_number         = nullif(v_payload->>'id_number',''),
    id_status         = nullif(v_payload->>'id_status',''),
    current_site_id   = v_site,
    camp_id           = v_camp,
    camp_block        = v_block,
    camp_room         = v_room,
    photo             = nullif(v_payload->>'photo',''),
    is_team_leader    = v_is_leader,
    team_leader_site_id = case when v_is_leader then v_leader_site else null end,
    opening_hours     = coalesce(round(v_opening, 2), public.employee.opening_hours),
    updated_at        = now()
  where id = p_id returning * into result;

  -- log the site move (site → site, site → idle, idle → site) so the attendance
  -- sheet can keep the row under the original site with the new site shown
  -- across the merged moved-days cells
  if v_prev_site is distinct from v_site then
    insert into public.site_transfer (employee_id, from_site_id, to_site_id, effective_date)
    values (p_id, v_prev_site, v_site,
            coalesce(p_effective_date, (now() at time zone 'Asia/Dubai')::date));
  end if;
  return result;
end; $$;

-- Super-admin hard delete: soft-hide cascade (all related data preserved but hidden)
create or replace function public.delete_employee_cascade(p_id uuid)
returns void language plpgsql
security definer set search_path = public
as $$
declare emp public.employee;
begin
  if not public.has_menu_permission('employees') then raise exception 'Access denied'; end if;
  select * into emp from public.employee where id = p_id;
  if emp.id is null then raise exception 'Employee not found'; end if;
  if emp.status = 'pending_deletion' then
    raise exception 'This employee already has a pending deletion request';
  end if;

  update public.attendance           set is_hidden = true where employee_id = p_id;
  update public.warning              set is_hidden = true where employee_id = p_id;
  update public.fine                 set is_hidden = true where employee_id = p_id;
  update public.leave_request        set is_hidden = true where employee_id = p_id;
  update public.cancellation_request set is_hidden = true where employee_id = p_id;
  update public.uniform_registry     set is_deleted = true, is_hidden = true where employee_id = p_id;

  -- hide notifications that mention this employee
  update public.notification set is_hidden = true
  where (lower(title) like '%' || lower(emp.full_name) || '%'
      or lower(message) like '%' || lower(emp.full_name) || '%'
      or lower(message) like '%' || lower(emp.employee_code) || '%');

  update public.employee set status = 'deleted', current_site_id = null,
    is_team_leader = false, team_leader_site_id = null
  where id = p_id;
end; $$;

-- Admin-initiated removal request → CancellationRequest + pending_deletion + notify
create or replace function public.request_employee_deletion(p_employee_id uuid, p_reason text default null)
returns public.cancellation_request language plpgsql
security definer set search_path = public
as $$
declare result public.cancellation_request;
declare emp public.employee;
begin
  if not public.is_staff() then raise exception 'Access denied'; end if;
  select * into emp from public.employee where id = p_employee_id;
  if emp.id is null then raise exception 'Employee not found'; end if;
  if emp.status = 'deleted' then raise exception 'This employee is already deleted'; end if;
  if emp.status = 'cancelled' then raise exception 'This employee is already cancelled'; end if;
  if emp.status = 'pending_deletion' then raise exception 'This employee already has a pending deletion request'; end if;

  insert into public.cancellation_request (employee_id, reason, status, requested_by)
  values (p_employee_id, p_reason, 'pending', auth.uid()) returning * into result;

  update public.employee set status = 'pending_deletion' where id = p_employee_id;

  perform public.notify_super_admins(
    'New Cancellation Request',
    emp.full_name || ' (' || emp.employee_code || ') is pending deletion approval' ||
    case when coalesce(p_reason,'') <> '' then ' — ' || p_reason else '' end,
    'request'
  );
  return result;
end; $$;

-- Review a cancellation request (super admin only)
create or replace function public.review_cancellation_request(p_id uuid, p_approve boolean)
returns void language plpgsql
security definer set search_path = public
as $$
declare req public.cancellation_request;
declare emp public.employee;
begin
  if not public.is_super_admin() then raise exception 'Only super admins can review requests'; end if;
  select * into req from public.cancellation_request where id = p_id;
  if req.id is null then raise exception 'Request not found'; end if;
  if req.status <> 'pending' then raise exception 'Only pending requests can be reviewed'; end if;
  select * into emp from public.employee where id = req.employee_id;

  if p_approve then
    update public.cancellation_request set status = 'approved', reviewed_by = auth.uid(), reviewed_at = now() where id = p_id;
    -- CANCEL, not delete: the employee keeps every past record for future
    -- reference (see the 20261115 migration)
    update public.employee set status = 'cancelled', current_site_id = null, is_team_leader = false, team_leader_site_id = null
      where id = req.employee_id;
  else
    update public.cancellation_request set status = 'rejected', reviewed_by = auth.uid(), reviewed_at = now() where id = p_id;
    update public.employee set status = 'active' where id = req.employee_id and status = 'pending_deletion';
  end if;

  if req.requested_by is not null then
    insert into public.notification (profile_id, title, message, type)
    values (req.requested_by,
      'Cancellation Request ' || case when p_approve then 'Approved' else 'Rejected' end,
      'The cancellation request for ' || coalesce(emp.full_name,'the employee') || ' has been ' ||
        case when p_approve
          then 'approved — the employee was moved to the cancelled list (all past records kept).'
          else 'rejected and the employee was restored.' end,
      'request');
  end if;
end; $$;

-- Super admin brings a cancelled employee back to 'active' (20261115)
create or replace function public.restore_employee(p_id uuid)
returns void language plpgsql
security definer set search_path = public
as $$
declare emp public.employee;
begin
  if not public.is_super_admin() then raise exception 'Only super admins can restore archived employees'; end if;
  select * into emp from public.employee where id = p_id;
  if emp.id is null then raise exception 'Employee not found'; end if;
  if emp.status not in ('cancelled', 'deleted') then
    raise exception 'Only cancelled or deleted employees can be restored';
  end if;

  -- a soft delete only HID the employee's records — restoring one brings
  -- every hidden row back (attendance, warnings, fines, leaves, uniforms…)
  if emp.status = 'deleted' then
    update public.attendance           set is_hidden = false where employee_id = p_id;
    update public.warning              set is_hidden = false where employee_id = p_id;
    update public.fine                 set is_hidden = false where employee_id = p_id;
    update public.leave_request        set is_hidden = false where employee_id = p_id;
    update public.cancellation_request set is_hidden = false where employee_id = p_id;
    update public.uniform_registry     set is_deleted = false, is_hidden = false where employee_id = p_id;
  end if;

  update public.employee set status = 'active' where id = p_id;
end; $$;

grant execute on function public.restore_employee(uuid) to authenticated;

-- ============================================================================
-- 9. ATTENDANCE RPCs
-- ============================================================================

-- Fetch one month's REAL attendance records (un-entered days stay blank in the
-- marking sheet). Normal admins only receive rows for employees working at THEIR assigned sites.
-- ---------------------------------------------------------------------------
-- Date-effective employee site assignment (mirrors src/lib/site-timeline.ts).
--
-- Answers "which site did this employee belong to on THIS date" from the
-- site_transfer log — NOT from employee.current_site_id (that only reflects
-- the present and breaks historical attendance after a move).
--
-- The "25th at 8 PM" rule: a day already marked at the OLD site before the
-- move was recorded keeps its old-site assignment — the move is enforced from
-- the first day that was NOT already marked (marked on the 25th + moved on
-- the 25th → effective from the 26th). Existing attendance records are never
-- rewritten. Multiple transfers fold chronologically (effective_date, then
-- created_at), so A → B → C in one month resolves correctly per date.
-- ---------------------------------------------------------------------------
create or replace function public.emp_site_on_date(p_emp uuid, p_date date)
returns uuid
language plpgsql
stable
security definer set search_path = public
as $$
declare
  t record;
  v_site uuid;
  v_first uuid;
  v_start date;
begin
  -- no logged move → the employee simply sits at their current site
  if not exists (select 1 from public.site_transfer where employee_id = p_emp) then
    return (select current_site_id from public.employee where id = p_emp);
  end if;

  -- site before any logged move = where the earliest move started from
  select st.from_site_id into v_first
    from public.site_transfer st
    where st.employee_id = p_emp
    order by st.effective_date, st.created_at
    limit 1;
  v_site := v_first;

  -- fold every move whose display date is on/before the requested date
  for t in
    select st.from_site_id, st.to_site_id, st.effective_date, st.created_at
    from public.site_transfer st
    where st.employee_id = p_emp
    order by st.effective_date, st.created_at
  loop
    -- display date: skip days already marked at the old site BEFORE this
    -- move was recorded (bounded by the requested date)
    v_start := t.effective_date;
    while v_start <= p_date and exists (
      select 1 from public.attendance a
      where a.employee_id = p_emp
        and a.date = v_start
        and a.created_at <= t.created_at
    ) loop
      v_start := v_start + 1;
    end loop;
    if v_start <= p_date then
      v_site := t.to_site_id;
    end if;
  end loop;

  return v_site;
end; $$;

grant execute on function public.emp_site_on_date(uuid, date) to authenticated;

-- 6z2. BRANCH-SCOPED SITE ACCESS GUARD (20261112b_branch_scoped_site_access.sql)
-- "Granted access" for a normal admin = the sites of the branches granted to
-- them (admin_branch) PLUS any directly assigned site (admin_site). One
-- shared guard keeps every attendance data-plane check in sync.
create or replace function public.site_access_allowed(p_site_id uuid)
returns boolean language plpgsql
stable security definer set search_path = public
as $$
begin
  -- not signed in / not staff → nothing is allowed
  if not public.is_staff() then
    return false;
  end if;

  -- super admins see and manage every site
  if public.is_super_admin() then
    return true;
  end if;

  -- directly assigned site (Admin Management → Site Access)
  if exists (
    select 1 from public.admin_site a
    where a.profile_id = auth.uid() and a.site_id = p_site_id
  ) then
    return true;
  end if;

  -- any site owned by a branch granted to this admin
  -- (Admin Management → Manage Permissions → Branch access)
  return exists (
    select 1
    from public.site s
    join public.admin_branch ab on ab.branch_id = s.branch_id
    where s.id = p_site_id
      and ab.profile_id = auth.uid()
  );
end; $$;

comment on function public.site_access_allowed(uuid) is
  'True when the caller may view / mark / share the site: super admin, direct admin_site assignment, or the site belongs to a branch granted via admin_branch.';

revoke execute on function public.site_access_allowed(uuid) from public;
revoke execute on function public.site_access_allowed(uuid) from anon;
grant execute on function public.site_access_allowed(uuid) to authenticated, service_role;

create or replace function public.get_month_attendance(p_month text)
returns setof public.attendance language plpgsql
security definer set search_path = public
as $$
begin
  if not public.has_menu_permission('attendance') and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;

  -- Only REAL records are returned: days with no record simply stay blank in
  -- the marking sheet (no auto-created 8h defaults). Future days render blank
  -- and are locked client-side.
  -- Site authorization is DATE-EFFECTIVE: a normal admin sees a record when
  -- the employee belonged to one of their GRANTED sites (branch sites +
  -- direct assignments) on that record's date (an employee moved mid-month
  -- keeps their old site's history visible there).
  return query
    select a.* from public.attendance a
    join public.employee e on e.id = a.employee_id
    where to_char(a.date, 'YYYY-MM') = p_month
      and not a.is_hidden
      and e.status <> 'deleted'
      and (
        public.is_super_admin()
        or public.site_access_allowed(public.emp_site_on_date(e.id, a.date))
      )
    order by a.date;
end; $$;

-- Mark one day Excel-style (upsert) with rating engine + auto-warning on 3 consecutive absences.
--   p_value: 'A' (absent) | numeric hours text e.g. '8', '10.5' (present) | '' / null (clear cell)
create or replace function public.mark_attendance(
  p_employee_id uuid, p_date date, p_value text default null
)
returns public.attendance language plpgsql
security definer set search_path = public
as $$
declare
  result public.attendance;
  prev public.attendance;
  v_hours numeric := null;
  v_status text;
  v_note text := null;
  ot_delta numeric := 0;
  walk date;
  absent_dates date[] := array[p_date];
  v_emp_site uuid;
  v_trimmed text;
begin
  if not public.has_menu_permission('attendance') and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;

  -- site-scoped marking is DATE-EFFECTIVE: normal admins may only mark days
  -- the employee belonged to one of their assigned sites on (an employee
  -- moved mid-month stays markable at the old site for the days before the
  -- move and at the new site afterwards). Idle days remain super-admin only.
  select public.emp_site_on_date(p_employee_id, p_date) into v_emp_site;
  if not public.is_super_admin() then
    if v_emp_site is null then
      raise exception 'This employee has no site on this date — only super admins can mark idle employees';
    end if;
    if not exists (
      select 1 from public.admin_site where profile_id = auth.uid() and site_id = v_emp_site
    ) then
      raise exception 'Access denied — you can only mark attendance for your assigned sites';
    end if;
  end if;

  -- parse the cell value
  v_trimmed := btrim(coalesce(p_value, ''));
  if v_trimmed = '' then
    -- cleared cell: remove the record entirely
    delete from public.attendance where employee_id = p_employee_id and date = p_date;
    return prev;
  elsif lower(v_trimmed) = 'a' then
    -- ONLY "A" marks a day absent — any other free text never does
    v_status := 'absent';
  else
    -- numeric → hours; anything else → free-text marker (present, no hours)
    begin
      v_hours := v_trimmed::numeric;
    exception when others then
      v_hours := null;
    end;
    if v_hours is not null then
      if v_hours < 0 or v_hours > 24 then
        raise exception 'Hours must be between 0 and 24';
      end if;
      v_status := 'present';
    else
      if length(v_trimmed) > 40 then
        raise exception 'Free-text markers are limited to 40 characters — only A counts as absent';
      end if;
      v_status := 'present';
      v_note := v_trimmed;
    end if;
  end if;

  select * into prev from public.attendance
    where employee_id = p_employee_id and date = p_date;
  if prev.id is not null then
    ot_delta := greatest(0, coalesce(v_hours,0) - 8) - greatest(0, coalesce(prev.hours,0) - 8);
  else
    ot_delta := greatest(0, coalesce(v_hours,0) - 8);
  end if;

  insert into public.attendance (employee_id, date, status, hours, note)
  values (p_employee_id, p_date, v_status,
          case when v_status = 'present' then v_hours else null end,
          v_note)
  on conflict (employee_id, date) do update set
    status = excluded.status,
    hours = excluded.hours,
    note = excluded.note
  returning * into result;

  -- rating: +/- 0.2 stars per overtime-hour delta (hours above 8/day)
  if ot_delta <> 0 then
    update public.employee set rating = public.clamp_rating(rating + 0.2 * ot_delta) where id = p_employee_id;
  end if;

  -- auto-warning: 3 consecutive absences (walking back, skipping Fridays)
  if v_status = 'absent' then
    walk := p_date - 1;
    while walk >= p_date - 7 loop
      if extract(isodow from walk) = 5 then walk := walk - 1; continue; end if;
      exit when not exists (
        select 1 from public.attendance
        where employee_id = p_employee_id and date = walk and status = 'absent' and not is_hidden
      );
      absent_dates := walk || absent_dates;
      walk := walk - 1;
    end loop;

    if array_length(absent_dates, 1) >= 3 then
      insert into public.warning (employee_id, reason, is_auto_generated, absent_dates, created_by)
      values (p_employee_id,
              'Auto-generated: ' || array_length(absent_dates,1) || ' consecutive absences detected (' ||
              (select string_agg(to_char(d,'YYYY-MM-DD'), ', ') from unnest(absent_dates) d) || ')',
              true, to_jsonb(absent_dates), auth.uid());
      update public.employee set rating = public.clamp_rating(rating - 0.5) where id = p_employee_id;
      perform public.notify_super_admins(
        'Auto-Generated Warning',
        (select full_name || ' (' || employee_code || ') was absent 3+ consecutive days' from public.employee where id = p_employee_id),
        'warning'
      );
    end if;
  end if;

  return result;
end; $$;

-- Bulk day entry: apply the same Excel-style marking to many employees in ONE
-- round-trip (used by the "Bulk Day Entry" dialog). Each entry reuses the full
-- mark_attendance engine — including the DATE-EFFECTIVE site authorization
-- (emp_site_on_date), rating, auto-warnings — so bulk and single-cell marking
-- can never disagree.
--   p_entries: [{"employee_id": uuid, "date": "YYYY-MM-DD", "value": "10" | "A" | ""}]
-- Returns the number of applied entries.
create or replace function public.bulk_mark_attendance(p_entries jsonb)
returns integer language plpgsql
security definer set search_path = public
as $$
declare
  entry jsonb;
  v_emp uuid;
  v_date date;
  v_value text;
  applied integer := 0;
begin
  if not public.has_menu_permission('attendance') and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;

  if p_entries is null or jsonb_typeof(p_entries) <> 'array' then
    raise exception 'p_entries must be a JSON array';
  end if;

  for entry in select * from jsonb_array_elements(p_entries) loop
    v_emp := null; v_date := null; v_value := null;
    begin
      v_emp := (entry->>'employee_id')::uuid;
      v_date := (entry->>'date')::date;
      v_value := entry->>'value';
    exception when others then
      raise exception 'Invalid bulk entry: %', entry::text;
    end;

    if v_emp is null or v_date is null then
      raise exception 'Invalid bulk entry (missing employee_id or date): %', entry::text;
    end if;

    perform public.mark_attendance(v_emp, v_date, v_value);
    applied := applied + 1;
  end loop;

  return applied;
end; $$;

-- Full rating recompute from a month's attendance:
-- (worked days / working days excluding Fridays) * 5
create or replace function public.recalc_employee_rating(p_employee_id uuid, p_month text)
returns numeric language plpgsql
security definer set search_path = public
as $$
declare
  worked int;
  workdays int;
  new_rating numeric;
begin
  select count(*) into worked from public.attendance
    where employee_id = p_employee_id and to_char(date,'YYYY-MM') = p_month
      and status = 'present' and not is_hidden;
  select count(*) into workdays from generate_series(
    to_date(p_month || '-01','YYYY-MM-DD'),
    least(current_date, (to_date(p_month || '-01','YYYY-MM-DD') + interval '1 month - 1 day')::date),
    interval '1 day') d
  where extract(isodow from d) <> 5;

  new_rating := public.clamp_rating(case when workdays > 0 then (worked::numeric / workdays) * 5 else 5 end);
  update public.employee set rating = new_rating where id = p_employee_id;
  return new_rating;
end; $$;

-- Dashboard chart data: per-status counts for the last N months (incl current)
create or replace function public.get_monthly_attendance_summary(p_months int default 6)
returns table (month text, status text, count bigint) language plpgsql
security definer set search_path = public
as $$
begin
  if not public.is_staff() then raise exception 'Access denied'; end if;
  return query
    with months as (
      select to_char(date_trunc('month', current_date) - (n || ' month')::interval, 'YYYY-MM') as m
      from generate_series(0, p_months - 1) n
    )
    select months.m,
           a.status,
           count(*)::bigint
    from months
    join public.attendance a on to_char(a.date, 'YYYY-MM') = months.m
    join public.employee e on e.id = a.employee_id
    where not a.is_hidden and e.status <> 'deleted' and a.status <> 'not_marked'
    group by months.m, a.status
    order by months.m;
end; $$;

-- ============================================================================
-- 9b. WORKING HOURS REPORT RPC (Employee Working Hours module)
-- ----------------------------------------------------------------------------
-- One database-side aggregation answers "how many hours has this employee
-- worked in their life, split by month and site":
--   • opening_hours (historical balance from before PULSE tracking) +
--   • SUM(attendance.hours) over every non-hidden record, where each record's
--     site is resolved by emp_site_on_date() — the SAME date-effective transfer
--     rule the marking sheet uses (a day already marked at the old site before
--     the move was recorded stays at the old site).
-- Reconciliation guarantees: monthly total = sum of its site totals, and
-- lifetime = opening + sum of all monthly totals (never counted twice).
-- Requires the 'employees' menu permission (Working Hours shares it).
-- ============================================================================
create or replace function public.get_employee_working_hours(p_employee_id uuid)
returns jsonb language plpgsql
stable
security definer set search_path = public
as $$
declare
  emp record;
  v_opening numeric;
  v_tracked numeric;
  v_monthly jsonb;
begin
  if not public.has_menu_permission('working_hours') and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;

  select e.*, s.name as site_name into emp
  from public.employee e
  left join public.site s on s.id = e.current_site_id
  where e.id = p_employee_id and e.status <> 'deleted';
  if emp.id is null then raise exception 'Employee not found'; end if;

  v_opening := coalesce(emp.opening_hours, 0);

  with recs as (
    select a.date,
           a.hours,
           public.emp_site_on_date(p_employee_id, a.date) as site_id
    from public.attendance a
    where a.employee_id = p_employee_id
      and not a.is_hidden
      and a.hours is not null
      and a.hours > 0
  ),
  site_month as (
    select extract(year from date)::int  as yr,
           extract(month from date)::int as mo,
           site_id,
           sum(hours)  as hrs,
           count(*)    as days
    from recs
    group by 1, 2, 3
  ),
  month_agg as (
    select sm.yr, sm.mo,
           sum(sm.hrs)::numeric  as total,
           sum(sm.days)::int     as days,
           jsonb_agg(
             jsonb_build_object(
               'site_id',     sm.site_id,
               'site_name',   coalesce(s.name, 'No site'),
               'total_hours', round(sm.hrs::numeric, 2)
             ) order by sm.hrs desc
           ) as sites
    from site_month sm
    left join public.site s on s.id = sm.site_id
    group by sm.yr, sm.mo
  )
  select
    coalesce((select round(sum(total), 2) from month_agg), 0),
    coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'year',            yr,
          'month',           mo,
          'total_hours',     round(total, 2),
          'attendance_days', days,
          'sites',           sites
        ) order by yr desc, mo desc
      ) from month_agg
    ), '[]'::jsonb)
  into v_tracked, v_monthly;

  return jsonb_build_object(
    'employee_id',       emp.id,
    'full_name',         emp.full_name,
    'employee_code',     emp.employee_code,
    'position',          emp.position,
    'site_id',           emp.current_site_id,
    'site_name',         emp.site_name,
    'join_date',         emp.join_date,
    'status',            emp.status,
    'is_team_leader',    emp.is_team_leader,
    'photo',             emp.photo,
    'opening_hours',     round(v_opening, 2),
    'tracked_hours',     v_tracked,
    'lifetime_hours',    round(v_opening + v_tracked, 2),
    'monthly_breakdown', v_monthly
  );
end; $$;

-- ============================================================================
-- 10. LEAVE REQUEST RPCs
-- ============================================================================

create or replace function public.create_leave_request(
  p_employee_id uuid, p_leave_type text,
  p_start_date date, p_end_date date, p_total_days int, p_reason text,
  p_other_type_text text default null
)
returns public.leave_request language plpgsql
security definer set search_path = public
as $$
declare result public.leave_request;
declare emp public.employee;
begin
  if p_leave_type not in ('casual','sick','annual','emergency','marriage','other') then
    raise exception 'Invalid leave type';
  end if;
  if not public.is_staff() then raise exception 'Access denied'; end if;
  select * into emp from public.employee where id = p_employee_id;
  if emp.id is null then raise exception 'Employee not found'; end if;

  insert into public.leave_request
    (employee_id, leave_type, other_type_text, start_date, end_date, total_days, reason, status, created_by)
  values
    (p_employee_id, p_leave_type, nullif(p_other_type_text,''), p_start_date, p_end_date, p_total_days, p_reason, 'pending', auth.uid())
  returning * into result;

  perform public.notify_super_admins(
    'New Leave Request',
    emp.full_name || ' (' || emp.employee_code || ') requested ' ||
      coalesce(nullif(p_other_type_text,''), p_leave_type) || ' leave for ' || p_total_days || ' day(s)',
    'request'
  );
  return result;
end; $$;

create or replace function public.review_leave_request(p_id uuid, p_approve boolean)
returns void language plpgsql
security definer set search_path = public
as $$
declare req public.leave_request;
begin
  if not public.is_super_admin() then raise exception 'Only super admins can review requests'; end if;
  select * into req from public.leave_request where id = p_id;
  if req.id is null then raise exception 'Request not found'; end if;
  if req.status <> 'pending' then raise exception 'Only pending requests can be reviewed'; end if;

  update public.leave_request
    set status = case when p_approve then 'approved' else 'rejected' end,
        reviewed_by = auth.uid(), reviewed_at = now()
    where id = p_id;

  if req.created_by is not null then
    insert into public.notification (profile_id, title, message, type)
    values (req.created_by,
      'Leave Request ' || case when p_approve then 'Approved' else 'Rejected' end,
      'The leave request (' || coalesce(nullif(req.other_type_text,''), req.leave_type) || ', ' || req.total_days || ' day(s)) has been ' ||
        case when p_approve then 'approved.' else 'rejected.' end,
      'request');
  end if;
end; $$;

-- ============================================================================
-- 11. WARNING + FINE RPCs
-- ============================================================================

create or replace function public.issue_warning(p_employee_id uuid, p_reason text)
returns public.warning language plpgsql
security definer set search_path = public
as $$
declare result public.warning;
declare emp public.employee;
begin
  if not public.has_menu_permission('notifications') and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;
  select * into emp from public.employee where id = p_employee_id;
  if emp.id is null then raise exception 'Employee not found'; end if;

  insert into public.warning (employee_id, reason, created_by) values (p_employee_id, p_reason, auth.uid())
  returning * into result;

  update public.employee set rating = public.clamp_rating(rating - 0.5) where id = p_employee_id;

  perform public.notify_super_admins('New Warning Issued',
    emp.full_name || ' (' || emp.employee_code || ') received a warning: ' || p_reason, 'warning');
  return result;
end; $$;

create or replace function public.issue_fine(p_employee_id uuid, p_reason text, p_amount numeric)
returns public.fine language plpgsql
security definer set search_path = public
as $$
declare result public.fine;
declare emp public.employee;
begin
  if not public.has_menu_permission('notifications') and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;
  if p_amount < 0 then raise exception 'Fine amount cannot be negative'; end if;
  select * into emp from public.employee where id = p_employee_id;
  if emp.id is null then raise exception 'Employee not found'; end if;

  insert into public.fine (employee_id, reason, amount, created_by) values (p_employee_id, p_reason, p_amount, auth.uid())
  returning * into result;

  update public.employee set rating = public.clamp_rating(rating - 1.0) where id = p_employee_id;

  perform public.notify_super_admins('New Fine Issued',
    emp.full_name || ' (' || emp.employee_code || ') was fined SAR ' || p_amount::text || ': ' || p_reason, 'fine');
  return result;
end; $$;

-- ============================================================================
-- 12. NOTIFICATION RPCs
-- ============================================================================

create or replace function public.mark_all_notifications_read(p_type text default null)
returns void language plpgsql
security definer set search_path = public
as $$
begin
  update public.notification set read = true
  where profile_id = auth.uid() and not read
    and (p_type is null or type = p_type);
end; $$;

-- ============================================================================
-- 13. UNIFORM REGISTRY RPCs (+ material catalog, 20261127b)
-- ============================================================================

create or replace function public.create_uniform_entry(
  p_employee_id uuid, p_document_type text, p_document_number text, p_items jsonb,
  p_site_name text default null, p_team_leader_name text default null,
  p_created_at timestamptz default now(), p_token_number int default null,
  p_is_renewal boolean default false, p_previous_token_id int default null,
  p_line_items jsonb default '[]'::jsonb
)
returns public.uniform_registry language plpgsql volatile
security definer set search_path = public
as $$
declare
  result public.uniform_registry;
  emp public.employee;
  v_uniform_id int;
  v_token int;
  v_months int;
  -- tolerate double-encoded payloads (see create_employee)
  v_items jsonb := case when jsonb_typeof(p_items) = 'string'
                        then (p_items #>> '{}')::jsonb else p_items end;
  v_lines jsonb := case when jsonb_typeof(p_line_items) = 'string'
                        then (p_line_items #>> '{}')::jsonb else p_line_items end;
  line jsonb;
  v_mat public.uniform_material;
  v_qty int;
begin
  if not public.has_menu_permission('uniform_registry') and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;
  if p_document_type not in ('id','passport') then raise exception 'Invalid document type'; end if;
  select * into emp from public.employee where id = p_employee_id;
  if emp.id is null then raise exception 'Employee not found'; end if;

  -- validate every issued line BEFORE touching the stock
  if v_lines is not null and jsonb_typeof(v_lines) = 'array' then
    for line in select * from jsonb_array_elements(v_lines) loop
      v_qty := (line->>'qty')::int;
      if v_qty is null or v_qty < 1 then
        raise exception 'Quantity must be at least 1 for %', coalesce(line->>'material_name', 'every material');
      end if;
      select * into v_mat from public.uniform_material where id = (line->>'material_id')::uuid;
      if v_mat.id is null or not v_mat.is_active then
        raise exception 'Material "%" not found or inactive', coalesce(line->>'material_name', line->>'material_id');
      end if;
      if v_qty > v_mat.quantity_available then
        raise exception 'Only % × % left in stock', v_mat.quantity_available, v_mat.name;
      end if;
    end loop;
  else
    v_lines := '[]'::jsonb;
  end if;

  -- derive the legacy items record from the lines (material name → true)
  if jsonb_array_length(v_lines) > 0 then
    select jsonb_object_agg(l->>'material_name', 'true'::jsonb) into v_items
    from jsonb_array_elements(v_lines) l;
  end if;

  select coalesce(max(uniform_id),0) + 1 into v_uniform_id from public.uniform_registry;
  select coalesce(max(token_number),0) + 1 into v_token from public.uniform_registry;
  if p_token_number is not null and p_token_number > 0 then v_token := p_token_number; end if;
  if exists (select 1 from public.uniform_registry where uniform_id = v_uniform_id) then
    v_uniform_id := v_uniform_id + 1;
  end if;

  -- renewal duration: super-admin configurable (site_settings), default 6
  select coalesce(max(uniform_renewal_months), 6) into v_months from public.site_settings where id = 1;

  insert into public.uniform_registry
    (uniform_id, token_number, employee_id, employee_name, document_type, document_number,
     items, line_items, site_name, team_leader_name, is_renewal, previous_token_id,
     created_at, renewal_date)
  values
    (v_uniform_id, v_token, p_employee_id, emp.full_name, p_document_type, p_document_number,
     coalesce(v_items, '{}'::jsonb), v_lines, nullif(p_site_name,''), nullif(p_team_leader_name,''),
     p_is_renewal, p_previous_token_id, p_created_at, p_created_at + make_interval(months => v_months))
  returning * into result;

  -- decrement the stock per line
  for line in select * from jsonb_array_elements(v_lines) loop
    update public.uniform_material set
      quantity_available = quantity_available - (line->>'qty')::int,
      updated_at = now()
    where id = (line->>'material_id')::uuid;
  end loop;

  return result;
end; $$;

create or replace function public.update_uniform_entry(
  p_id uuid, p_token_number int, p_document_type text, p_document_number text,
  p_items jsonb, p_site_name text default null, p_team_leader_name text default null,
  p_created_at timestamptz default now(),
  p_line_items jsonb default null
)
returns public.uniform_registry language plpgsql volatile
security definer set search_path = public
as $$
declare
  result public.uniform_registry;
  old_row public.uniform_registry;
  v_months int;
  v_items jsonb := case when jsonb_typeof(p_items) = 'string'
                        then (p_items #>> '{}')::jsonb else p_items end;
  v_lines jsonb := case when jsonb_typeof(p_line_items) = 'string'
                        then (p_line_items #>> '{}')::jsonb else p_line_items end;
  line jsonb;
  v_mat public.uniform_material;
  v_qty int;
begin
  if not public.has_menu_permission('uniform_registry') and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;
  if p_document_type not in ('id','passport') then raise exception 'Invalid document type'; end if;

  select * into old_row from public.uniform_registry
  where id = p_id and not is_deleted and not is_hidden;
  if old_row.id is null then raise exception 'Entry not found'; end if;

  select coalesce(max(uniform_renewal_months), 6) into v_months from public.site_settings where id = 1;

  if v_lines is not null and jsonb_typeof(v_lines) = 'array' then
    -- (a) give the old lines back to the stock
    if jsonb_typeof(old_row.line_items) = 'array' then
      for line in select * from jsonb_array_elements(old_row.line_items) loop
        update public.uniform_material set
          quantity_available = quantity_available + coalesce((line->>'qty')::int, 0),
          updated_at = now()
        where id = (line->>'material_id')::uuid;
      end loop;
    end if;

    -- (b) validate the new lines against the RESTORED stock
    for line in select * from jsonb_array_elements(v_lines) loop
      v_qty := (line->>'qty')::int;
      if v_qty is null or v_qty < 1 then
        raise exception 'Quantity must be at least 1 for %', coalesce(line->>'material_name', 'every material');
      end if;
      select * into v_mat from public.uniform_material where id = (line->>'material_id')::uuid;
      if v_mat.id is null or not v_mat.is_active then
        raise exception 'Material "%" not found or inactive', coalesce(line->>'material_name', line->>'material_id');
      end if;
      if v_qty > v_mat.quantity_available then
        raise exception 'Only % × % left in stock', v_mat.quantity_available, v_mat.name;
      end if;
    end loop;

    -- (c) derive the legacy flags + deduct the new lines
    select jsonb_object_agg(l->>'material_name', 'true'::jsonb) into v_items
    from jsonb_array_elements(v_lines) l;
    for line in select * from jsonb_array_elements(v_lines) loop
      update public.uniform_material set
        quantity_available = quantity_available - (line->>'qty')::int,
        updated_at = now()
      where id = (line->>'material_id')::uuid;
    end loop;
  else
    -- no lines supplied → keep the stored lines and flags untouched
    v_lines := old_row.line_items;
    v_items := coalesce(v_items, old_row.items);
  end if;

  update public.uniform_registry set
    token_number = p_token_number,
    document_type = p_document_type,
    document_number = p_document_number,
    items = coalesce(v_items, '{}'::jsonb),
    line_items = coalesce(v_lines, '[]'::jsonb),
    site_name = nullif(p_site_name,''),
    team_leader_name = nullif(p_team_leader_name,''),
    created_at = p_created_at,
    renewal_date = p_created_at + make_interval(months => v_months)
  where id = p_id and not is_deleted and not is_hidden
  returning * into result;
  if result.id is null then raise exception 'Entry not found'; end if;
  return result;
end; $$;

create or replace function public.delete_uniform_entry(p_id uuid)
returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  old_row public.uniform_registry;
  line jsonb;
begin
  if not public.has_menu_permission('uniform_registry') and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;
  select * into old_row from public.uniform_registry
  where id = p_id and not is_deleted and not is_hidden;
  if old_row.id is null then return; end if;

  -- the issue is annulled → the units go back to the stock
  if jsonb_typeof(old_row.line_items) = 'array' then
    for line in select * from jsonb_array_elements(old_row.line_items) loop
      update public.uniform_material set
        quantity_available = quantity_available + coalesce((line->>'qty')::int, 0),
        updated_at = now()
      where id = (line->>'material_id')::uuid;
    end loop;
  end if;

  update public.uniform_registry set is_deleted = true where id = p_id and not is_deleted;
end; $$;

-- Uniform material catalog — add / edit / delete (20261127b)
create or replace function public.save_uniform_material(p_payload jsonb)
returns public.uniform_material language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_id uuid := nullif(p_payload->>'id', '')::uuid;
  v_name text := btrim(coalesce(p_payload->>'name', ''));
  v_size boolean := nullif(p_payload->>'needs_size', '')::boolean;
  v_qty int := (p_payload->>'quantity_available')::int;
  v_active boolean := nullif(p_payload->>'is_active', '')::boolean;
  v_mat public.uniform_material;
begin
  if not public.has_menu_permission('uniform_registry')
     and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;
  if v_name is null or length(v_name) = 0 then
    raise exception 'Material name is required';
  end if;
  if v_qty is null or v_qty < 0 then
    raise exception 'Quantity available must be 0 or more';
  end if;
  if exists (select 1 from public.uniform_material
             where lower(name) = lower(v_name) and id is distinct from v_id) then
    raise exception '"%" already exists in the materials list', v_name;
  end if;

  if v_id is not null then
    update public.uniform_material set
      name = v_name,
      needs_size = coalesce(v_size, public.uniform_material.needs_size),
      quantity_available = v_qty,
      is_active = coalesce(v_active, public.uniform_material.is_active),
      updated_at = now()
    where id = v_id
    returning * into v_mat;
    if v_mat.id is null then raise exception 'Material not found'; end if;
    return v_mat;
  end if;

  insert into public.uniform_material (name, needs_size, quantity_available, is_active)
  values (v_name, coalesce(v_size, false), v_qty, coalesce(v_active, true))
  returning * into v_mat;
  return v_mat;
end; $$;

create or replace function public.delete_uniform_material(p_id uuid)
returns void language plpgsql volatile
security definer set search_path = public
as $$
begin
  if not public.has_menu_permission('uniform_registry')
     and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;
  if not exists (select 1 from public.uniform_material where id = p_id) then
    raise exception 'Material not found';
  end if;
  delete from public.uniform_material where id = p_id;
end; $$;

-- ============================================================================
-- 14. REALTIME PUBLICATION
-- ============================================================================
-- Adds every operational table to the Supabase Realtime stream so the UI gets
-- live updates (postgres_changes) as data changes anywhere.
do $$
begin
  alter publication supabase_realtime add table public.profiles;
  alter publication supabase_realtime add table public.menu_permission;
  alter publication supabase_realtime add table public.admin_site;
  alter publication supabase_realtime add table public.branch;
  alter publication supabase_realtime add table public.admin_branch;
  alter publication supabase_realtime add table public.site;
  alter publication supabase_realtime add table public.camp;
  alter publication supabase_realtime add table public.employee;
  alter publication supabase_realtime add table public.attendance;
  alter publication supabase_realtime add table public.notification;
  alter publication supabase_realtime add table public.warning;
  alter publication supabase_realtime add table public.fine;
  alter publication supabase_realtime add table public.leave_request;
  alter publication supabase_realtime add table public.cancellation_request;
  alter publication supabase_realtime add table public.uniform_registry;
  alter publication supabase_realtime add table public.uniform_material;
  alter publication supabase_realtime add table public.site_transfer;
exception
  when duplicate_object then null; -- already in publication
end $$;

-- REPLICA IDENTITY FULL — with RLS enabled and the DEFAULT replica identity,
-- Supabase Realtime cannot evaluate the old row's visibility and DROPS
-- UPDATE/DELETE postgres_changes events. These tables are UPDATED by core
-- flows that open pages watch live (update_employee moves an employee in the
-- attendance Add Employee flow, medicine stock decrements on dispense,
-- medicine_record mark-paid / delete, payroll_employee deduction folds,
-- uniform_material stock changes on issue / restore), so they must stream
-- their UPDATEs too. (20261127 / 20261127b)
alter table public.employee         replica identity full;
alter table public.uniform_registry replica identity full;
alter table public.uniform_material replica identity full;
-- camp UPDATEs (rent due date / mark paid) must stream too — without this,
-- Realtime DROPS camp UPDATE events and the Camps page waits for a refresh
alter table public.camp              replica identity full;
-- (payroll_employee is created in the Payroll section below, medicine +
-- medicine_record in the Medicine Registry section — their replica identity
-- alters live next to their DDL)

-- ============================================================================
-- 15. FUNCTION GRANTS (final pass)
-- ============================================================================
-- The grant block in section 3 only covers functions that existed when it ran.
-- The RPCs in sections 6–13 are created AFTER it, so they fall back to the
-- Postgres default (PUBLIC = everyone, including anon). Re-applying the grants
-- here — at the very end — keeps the rule true for every function no matter
-- where it lives in this file:
--   • authenticated + service_role may call every business function
--     (the permission guards live inside each function)
--   • anonymous users may ONLY check whether initial setup is needed
revoke execute on all functions in schema public from public;
revoke execute on all functions in schema public from anon;
grant execute on all functions in schema public to authenticated, service_role;
grant execute on function public.has_any_profiles() to anon;


-- ============================================================================
-- 20261103 — Trade & Salary system
-- ----------------------------------------------------------------------------
-- Implements the confirmed business rules:
--   • Eligibility is OR: 6 calendar months from join_date OR 1,000 lifetime
--     working hours (opening balance INCLUDED), whichever happens first.
--   • Hours are split at the qualification point (mid-shift for the 1,000-hour
--     route; whole-day for the six-month anniversary date).
--   • No retroactive rate changes — rates are effective-dated
--     (trade_rate_history), assignments are effective-dated
--     (employee_salary_assignment).
--   • Site attribution is historical: every hour belongs to the site the
--     employee actually worked at on that date (emp_site_on_date).
--   • Payroll is a snapshot: drafts recalculate live, finalization locks the
--     calculation, reopening is audited.
--
-- ADDITIVE only — no existing table or column is dropped or narrowed.
-- Idempotent: safe to run any number of times.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. TABLES
-- ---------------------------------------------------------------------------

-- 1a. Trades (Electrician, Plumber, …) --------------------------------------
create table if not exists public.trades (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  description text,
  is_active   boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- case/whitespace-insensitive unique trade name
create unique index if not exists trades_name_unique_idx
  on public.trades (lower(trim(name)));

-- 1b. Employee columns (trade + salary classification) ----------------------
alter table public.employee add column if not exists trade_id uuid references public.trades(id);
alter table public.employee add column if not exists salary_role text not null default 'standard';
alter table public.employee drop constraint if exists employee_salary_role_check;
alter table public.employee add constraint employee_salary_role_check
  check (salary_role in ('standard', 'team_leader', 'supervisor'));

-- 1c. Effective-dated trade rates --------------------------------------------
-- An admin edits a rate → the previous period is closed (effective_to) and a
-- new record starts. Historical payroll never re-prices itself silently.
create table if not exists public.trade_rate_history (
  id               uuid primary key default gen_random_uuid(),
  trade_id         uuid not null references public.trades(id) on delete cascade,
  salary_role      text not null check (salary_role in ('standard', 'team_leader', 'supervisor')),
  experience_tier  text not null check (experience_tier in ('below_threshold', 'qualified')),
  hourly_rate      numeric(10,2) not null check (hourly_rate >= 0),
  effective_from   date not null,
  effective_to     date,
  created_by       uuid,
  created_at       timestamptz not null default now(),
  check (effective_to is null or effective_to > effective_from)
);
create index if not exists idx_trade_rate_trade on public.trade_rate_history(trade_id);
create index if not exists idx_trade_rate_cell on public.trade_rate_history(trade_id, salary_role, experience_tier, effective_from);

-- 1c-2. CUSTOM RATES — per-employee × trade flat hourly rate override
-- (Trade / Deduction Management → Custom Rates tab, 20270104). A custom rate
-- replaces the WHOLE role × tier grid for that employee on that trade;
-- effective-dated like trade_rate_history so history keeps its price.
create table if not exists public.employee_trade_rate (
  id             uuid primary key default gen_random_uuid(),
  employee_id    uuid not null references public.employee(id) on delete cascade,
  trade_id       uuid not null references public.trades(id) on delete cascade,
  hourly_rate    numeric(10,2) not null check (hourly_rate >= 0),
  effective_from date not null,
  effective_to   date,
  created_by     uuid,
  created_at     timestamptz not null default now(),
  -- single-day periods (from = to) are valid: closing a rate that started
  -- TODAY ahead of a change effective TOMORROW yields from = to = today
  check (effective_to is null or effective_to >= effective_from)
);
create index if not exists idx_emp_trade_rate_lookup
  on public.employee_trade_rate(employee_id, trade_id, effective_from);

-- 1d. Effective-dated employee trade/role assignments ------------------------
-- Changing trade or salary role mid-month keeps old work at the old
-- classification — the old assignment applies before the effective date.
create table if not exists public.employee_salary_assignment (
  id             uuid primary key default gen_random_uuid(),
  employee_id    uuid not null references public.employee(id) on delete cascade,
  trade_id       uuid not null references public.trades(id) on delete restrict,
  salary_role    text not null check (salary_role in ('standard', 'team_leader', 'supervisor')),
  effective_from date not null,
  effective_to   date,
  created_by     uuid,
  created_at     timestamptz not null default now()
);
create index if not exists idx_salary_assign_emp on public.employee_salary_assignment(employee_id, effective_from);

-- 1e. Payroll period (one per month) -----------------------------------------
create table if not exists public.payroll_period (
  id           uuid primary key default gen_random_uuid(),
  year         int  not null check (year between 2000 and 2100),
  month        int  not null check (month between 1 and 12),
  status       text not null default 'draft' check (status in ('draft', 'finalized')),
  created_by   uuid,
  finalized_by uuid,
  finalized_at timestamptz,
  created_at   timestamptz not null default now(),
  unique (year, month)
);

-- 1f. Payroll employee (one per employee per month — settlement unit) --------
create table if not exists public.payroll_employee (
  id                      uuid primary key default gen_random_uuid(),
  payroll_period_id       uuid not null references public.payroll_period(id) on delete cascade,
  employee_id             uuid not null references public.employee(id) on delete cascade,
  opening_lifetime_hours  numeric(12,2) not null default 0,
  closing_lifetime_hours  numeric(12,2) not null default 0,
  total_hours             numeric(12,2) not null default 0,
  below_threshold_hours   numeric(12,2) not null default 0,
  qualified_hours         numeric(12,2) not null default 0,
  unrated_hours           numeric(12,2) not null default 0,
  unassigned_hours        numeric(12,2) not null default 0,
  gross_salary            numeric(12,2) not null default 0,
  advance                 numeric(12,2) not null default 0 check (advance >= 0),
  deduction               numeric(12,2) not null default 0 check (deduction >= 0),
  -- automatic absent deduction: absences beyond the first 2 of the month × AED 25
  absent_deduction        numeric(12,2) not null default 0,
  -- true → the absent deduction was EDITED on the Payroll page; the stored
  -- amount is the ACTUAL deduction and survives every recalculation
  absent_deduction_edited boolean not null default false,
  net_salary              numeric(12,2) not null default 0,
  payment_status          text not null default 'unpaid' check (payment_status in ('unpaid', 'paid')),
  paid_at                 timestamptz,
  paid_by                 uuid,
  notes                   text,
  trade_id_snapshot       uuid,
  salary_role_snapshot    text,
  updated_at              timestamptz not null default now(),
  unique (payroll_period_id, employee_id)
);
create index if not exists idx_payroll_emp_period on public.payroll_employee(payroll_period_id);
-- replica identity full — moved here from the block above so it runs after
-- this table exists (20261127 ordering fix)
alter table public.payroll_employee replica identity full;

-- 1g. Payroll employee × site (Salary Sheet site-group rows) ------------------
create table if not exists public.payroll_employee_site (
  id                    uuid primary key default gen_random_uuid(),
  payroll_employee_id   uuid not null references public.payroll_employee(id) on delete cascade,
  site_id               uuid,
  site_name_snapshot    text not null,
  total_hours           numeric(12,2) not null default 0,
  below_threshold_hours numeric(12,2) not null default 0,
  qualified_hours       numeric(12,2) not null default 0,
  standard_hours        numeric(12,2) not null default 0,
  team_leader_hours     numeric(12,2) not null default 0,
  supervisor_hours      numeric(12,2) not null default 0,
  gross_salary          numeric(12,2) not null default 0,
  has_missing_rate      boolean not null default false,
  calculation_details   jsonb
);
-- site_id is nullable (hours at no site) — a plain UNIQUE would treat NULLs as
-- distinct, so uniqueness is enforced on the coalesced key.
create unique index if not exists idx_payroll_emp_site_key
  on public.payroll_employee_site (payroll_employee_id, coalesce(site_id, '00000000-0000-0000-0000-000000000000'::uuid));

-- 1h. Salary lines (one row = hours × one rate; explainable payroll) ---------
create table if not exists public.payroll_salary_line (
  id                  uuid primary key default gen_random_uuid(),
  payroll_employee_id uuid not null references public.payroll_employee(id) on delete cascade,
  site_id             uuid,
  site_name_snapshot  text not null,
  attendance_date     date not null,
  trade_id            uuid,
  trade_name_snapshot text not null,
  salary_role_snapshot text not null,
  experience_tier     text not null check (experience_tier in ('below_threshold', 'qualified')),
  hours               numeric(12,2) not null check (hours > 0),
  hourly_rate         numeric(10,2) not null,
  gross_amount        numeric(12,2) not null,
  -- true → priced by a CUSTOM per-employee rate (Custom Rates tab); the
  -- Salary Sheet paints these lines teal (20270104)
  is_custom_rate      boolean not null default false
);
create index if not exists idx_payroll_line_emp on public.payroll_salary_line(payroll_employee_id);

-- 1i. Payroll audit log (finalize / reopen / payment / backdated rates) -------
create table if not exists public.payroll_audit_log (
  id          uuid primary key default gen_random_uuid(),
  period_id   uuid references public.payroll_period(id) on delete cascade,
  action      text not null,
  actor_id    uuid,
  actor_name  text,
  details     text,
  -- clock_timestamp(): events logged inside one transaction still order
  -- chronologically (now() is transaction-stable and would tie)
  created_at  timestamptz not null default clock_timestamp()
);
create index if not exists idx_payroll_audit_period on public.payroll_audit_log(period_id, created_at);

-- rate-change audit (works even outside payroll periods)
create table if not exists public.trade_rate_audit_log (
  id          uuid primary key default gen_random_uuid(),
  trade_id    uuid not null references public.trades(id) on delete cascade,
  action      text not null,
  actor_id    uuid,
  actor_name  text,
  details     text,
  created_at  timestamptz not null default clock_timestamp()
);
-- re-run safety: fix tables created by an earlier partial run of this migration
alter table public.payroll_audit_log   alter column created_at set default clock_timestamp();
alter table public.trade_rate_audit_log alter column created_at set default clock_timestamp();

-- 20261111c — CONFIGURABLE ABSENT DEDUCTION (Deduction Management singleton)
-- Rule: absent_deduction = greatest(absent_count - absent_free_days, 0)
--                             * absent_deduction_amount
create table if not exists public.deduction_settings (
  id                      int primary key default 1 check (id = 1),
  -- how many absences per payroll month are free of charge
  absent_free_days        int not null default 2 check (absent_free_days between 0 and 31),
  -- AED charged per absence beyond the free days
  absent_deduction_amount numeric(12,2) not null default 25 check (absent_deduction_amount >= 0),
  updated_at              timestamptz,
  updated_by              uuid
);

insert into public.deduction_settings (id, absent_free_days, absent_deduction_amount)
values (1, 2, 25)
on conflict (id) do nothing;

alter table public.deduction_settings enable row level security;

-- Org-wide site settings singleton (20261114 + 20261115 logo + 20261127b
-- uniform renewal months) — all access flows through the security-definer
-- RPCs (see the 20261114 / 20261115 / 20261127b migrations).
create table if not exists public.site_settings (
  id           int primary key default 1 check (id = 1),
  -- display name of the project (sidebar, browser title, auth screens)
  project_name text not null default 'PULSE Workforce',
  -- legal company name printed on the attendance paper
  company_name text not null default 'PULSE WORKFORCE OS LLC.',
  -- custom company logo (data: or https: URL — null = the default PULSE mark)
  logo_url     text,
  -- org-wide look
  theme        text not null default 'dark' check (theme in ('dark', 'light')),
  accent       text not null default 'violet' check (accent in ('violet', 'emerald', 'amber', 'rose')),
  -- AI assistant connection (OpenAI-compatible endpoint)
  ai_enabled   boolean not null default false,
  ai_base_url  text not null default 'https://api.openai.com/v1',
  ai_model     text not null default 'gpt-4o-mini',
  ai_api_key   text not null default '',
  -- how many MONTHS a uniform / material issue lasts before renewal
  uniform_renewal_months int not null default 6 check (uniform_renewal_months between 1 and 60),
  -- popup alert switches (20261231) — ICP expiry + camp rent are independent
  notif_icp_expiry_enabled boolean not null default true,
  notif_camp_rent_enabled boolean not null default true,
  -- experienced (qualified) rate rule (20270102b) — Site Settings page
  salary_qualification_hours int not null default 1000 check (salary_qualification_hours between 1 and 99999),
  salary_qualification_months int not null default 6 check (salary_qualification_months between 1 and 60),
  updated_at   timestamptz,
  updated_by   uuid
);

insert into public.site_settings (id) values (1) on conflict (id) do nothing;

alter table public.site_settings enable row level security;

-- ---------------------------------------------------------------------------
-- 2. NON-OVERLAP GUARDS (triggers — no extension required)
-- ---------------------------------------------------------------------------

create or replace function public.trg_trade_rate_no_overlap()
returns trigger language plpgsql as $$
declare v_overlap int;
begin
  select count(*) into v_overlap from public.trade_rate_history r
  where r.trade_id = new.trade_id
    and r.salary_role = new.salary_role
    and r.experience_tier = new.experience_tier
    and r.id <> new.id
    and coalesce(new.effective_to, 'infinity'::date) >= r.effective_from
    and coalesce(r.effective_to, 'infinity'::date) >= new.effective_from;
  if v_overlap > 0 then
    raise exception 'Overlapping rate periods for trade % (% / %) — close the previous period first',
      new.trade_id, new.salary_role, new.experience_tier;
  end if;
  return new;
end; $$;
drop trigger if exists trade_rate_no_overlap on public.trade_rate_history;
create trigger trade_rate_no_overlap before insert or update on public.trade_rate_history
  for each row execute function public.trg_trade_rate_no_overlap();

create or replace function public.trg_salary_assign_no_overlap()
returns trigger language plpgsql as $$
declare v_overlap int;
begin
  select count(*) into v_overlap from public.employee_salary_assignment a
  where a.employee_id = new.employee_id
    and a.id <> new.id
    and coalesce(new.effective_to, 'infinity'::date) >= a.effective_from
    and coalesce(a.effective_to, 'infinity'::date) >= new.effective_from;
  if v_overlap > 0 then
    raise exception 'Overlapping trade assignments for employee % — close the previous assignment first',
      new.employee_id;
  end if;
  return new;
end; $$;
drop trigger if exists salary_assign_no_overlap on public.employee_salary_assignment;
create trigger salary_assign_no_overlap before insert or update on public.employee_salary_assignment
  for each row execute function public.trg_salary_assign_no_overlap();

-- trades.updated_at touch
drop trigger if exists trg_trades_touch on public.trades;
create trigger trg_trades_touch before update on public.trades
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- 3. RLS — salary data is RPC-only; trades readable by staff
-- ---------------------------------------------------------------------------
alter table public.trades                  enable row level security;
alter table public.trade_rate_history      enable row level security;
alter table public.employee_salary_assignment enable row level security;
alter table public.payroll_period          enable row level security;
alter table public.payroll_employee        enable row level security;
alter table public.payroll_employee_site   enable row level security;
alter table public.payroll_salary_line     enable row level security;
alter table public.payroll_audit_log       enable row level security;
alter table public.trade_rate_audit_log    enable row level security;
alter table public.employee_trade_rate     enable row level security;

drop policy if exists trades_select on public.trades;
create policy trades_select on public.trades for select using (public.is_staff());

-- payroll / rate history / assignments: NO direct table policies — every read
-- and write goes through the security-definer RPCs below, which check menu
-- permissions (has_menu_permission) per operation.

-- ---------------------------------------------------------------------------
-- 4. HELPER LOOKUPS
-- ---------------------------------------------------------------------------

-- Trade + salary role applicable to an employee on a given date.
-- Prefers the effective-dated assignment; falls back to the employee row
-- (legacy employees mapped before the assignment table existed).
create or replace function public.emp_trade_on_date(p_employee_id uuid, p_date date)
returns jsonb language sql stable
security definer set search_path = public
as $$
  select coalesce(
    (select jsonb_build_object('trade_id', a.trade_id, 'salary_role', a.salary_role)
     from public.employee_salary_assignment a
     where a.employee_id = p_employee_id
       and a.effective_from <= p_date
       and (a.effective_to is null or a.effective_to >= p_date)
     order by a.effective_from desc limit 1),
    (select jsonb_build_object('trade_id', e.trade_id, 'salary_role', e.salary_role)
     from public.employee e where e.id = p_employee_id)
  );
$$;

-- Effective hourly rate for a trade × role × tier on a date (null = unrated).
create or replace function public.trade_rate_on(
  p_trade_id uuid, p_salary_role text, p_experience_tier text, p_date date
) returns numeric language sql stable
security definer set search_path = public
as $$
  select r.hourly_rate
  from public.trade_rate_history r
  where r.trade_id = p_trade_id
    and r.salary_role = p_salary_role
    and r.experience_tier = p_experience_tier
    and r.effective_from <= p_date
    and (r.effective_to is null or r.effective_to >= p_date)
  order by r.effective_from desc limit 1;
$$;

-- ---------------------------------------------------------------------------
-- 5. ELIGIBILITY
--    Q = min(join_date + 6 calendar months, date lifetime hours reach 1,000)
--    Opening balance counts toward the 1,000 hours; >= 1,000 opening hours
--    qualifies from the employment start date.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- Configurable salary qualification rule (20270102b) — the experienced
-- (qualified) rate applies at salary_qualification_hours lifetime hours OR
-- salary_qualification_months months of employment (Site Settings page).
-- ---------------------------------------------------------------------------
create or replace function public.salary_qual_hours()
returns int language sql stable
security definer set search_path = public
as $$
  select coalesce(
    (select salary_qualification_hours from public.site_settings where id = 1),
    1000);
$$;

create or replace function public.salary_qual_months()
returns int language sql stable
security definer set search_path = public
as $$
  select coalesce(
    (select salary_qualification_months from public.site_settings where id = 1),
    6);
$$;
create or replace function public.get_employee_salary_eligibility(
  p_employee_id uuid, p_as_of date default null
) returns jsonb language plpgsql stable
security definer set search_path = public
as $$
declare
  -- configurable qualification rule (site_settings → Salary Qualification)
  v_qual_hours int := public.salary_qual_hours();
  v_qual_months int := public.salary_qual_months();
  emp record;
  v_as_of date := coalesce(p_as_of, (now() at time zone 'Asia/Dubai')::date);
  v_six_month date;
  v_threshold_date date;
  v_tracked numeric;
  v_lifetime numeric;
  v_opening numeric;
  v_qual_date date;
  v_reason text;
  v_current jsonb;
  v_current_rate numeric;
  v_tier text;
  v_custom_rate numeric;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;

  select e.*, t.name as trade_name into emp
  from public.employee e
  left join public.trades t on t.id = e.trade_id
  where e.id = p_employee_id and e.status <> 'deleted';
  if emp.id is null then raise exception 'Employee not found'; end if;

  v_opening := coalesce(emp.opening_hours, 0);

  -- configured calendar months from employment start (Postgres clamps
  -- month-end: Aug 31 + N months = clamped to the last day)
  v_six_month := (coalesce(emp.join_date, emp.created_at::date) + make_interval(months => v_qual_months))::date;

  -- first date where opening + cumulative attendance hours reach the threshold
  select d, cum into v_threshold_date, v_lifetime from (
    select a.date as d,
           v_opening + sum(a.hours) over (order by a.date) as cum
    from public.attendance a
    where a.employee_id = p_employee_id
      and not a.is_hidden and a.hours is not null and a.hours > 0
    order by a.date
  ) t where cum >= v_qual_hours order by d limit 1;

  select coalesce(sum(a.hours), 0) into v_tracked
  from public.attendance a
  where a.employee_id = p_employee_id
    and not a.is_hidden and a.hours is not null and a.hours > 0;

  v_lifetime := round(v_opening + v_tracked, 2);

  -- qualification = the EARLIER route (opening >= threshold → from employment start)
  if v_opening >= v_qual_hours then
    v_qual_date := coalesce(emp.join_date, emp.created_at::date);
    v_reason := 'opening_balance';
  else
    v_qual_date := least(v_six_month, coalesce(v_threshold_date, '9999-12-31'::date));
    if v_qual_date = '9999-12-31'::date then
      v_qual_date := null;
    elsif v_threshold_date is not null and v_threshold_date < v_six_month then
      v_reason := 'thousand_hours';
    else
      v_reason := 'six_months';
    end if;
  end if;

  -- current applicable rate — a CUSTOM rate (per-employee × trade) wins over
  -- the trade's role × tier grid cell
  v_current := public.emp_trade_on_date(p_employee_id, v_as_of);
  if (v_current->>'trade_id') is not null then
    v_custom_rate := public.employee_rate_on(
      p_employee_id, (v_current->>'trade_id')::uuid, v_as_of);
    if v_custom_rate is not null then
      v_current_rate := v_custom_rate;
    else
      v_tier := case when v_qual_date is not null and v_as_of >= v_qual_date
                     then 'qualified' else 'below_threshold' end;
      v_current_rate := public.trade_rate_on(
        (v_current->>'trade_id')::uuid, v_current->>'salary_role', v_tier, v_as_of);
    end if;
  end if;

  return jsonb_build_object(
    'employee_id',        emp.id,
    'full_name',          emp.full_name,
    'employee_code',      emp.employee_code,
    'join_date',          emp.join_date,
    'opening_hours',      round(v_opening, 2),
    'tracked_hours',      round(v_tracked, 2),
    'lifetime_hours',     v_lifetime,
    'six_month_date',     v_six_month,
    'threshold_hours',    v_qual_hours,
    'threshold_date',     v_threshold_date,
    'hours_to_threshold', greatest(0, round(v_qual_hours - v_lifetime, 2)),
    'progress_percent',   least(100, round(100.0 * v_lifetime / v_qual_hours, 1)),
    'qualified',          v_qual_date is not null and v_as_of >= v_qual_date,
    'qualification_date', v_qual_date,
    'qualification_reason', v_reason,
    'as_of',              v_as_of,
    'trade_id',           (v_current->>'trade_id'),
    'trade_name',         case when (v_current->>'trade_id') is not null
                               then coalesce((select name from public.trades where id = (v_current->>'trade_id')::uuid), null)
                          end,
    'salary_role',        coalesce(v_current->>'salary_role', emp.salary_role),
    'current_rate',       v_current_rate,
    'has_custom_rate',    v_custom_rate is not null
  );
end; $$;-- Assignment history for one employee (newest first).
create or replace function public.get_employee_salary_history(p_employee_id uuid)
returns jsonb language plpgsql stable
security definer set search_path = public
as $$
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;
  return (
    select coalesce(jsonb_agg(
             jsonb_build_object(
               'id', a.id,
               'employee_id', a.employee_id,
               'employee_name', e.full_name,
               'trade_id', a.trade_id,
               'trade_name', t.name,
               'salary_role', a.salary_role,
               'effective_from', a.effective_from,
               'effective_to', a.effective_to,
               'created_at', a.created_at
             ) order by a.effective_from desc
           ), '[]'::jsonb)
    from public.employee_salary_assignment a
    join public.employee e on e.id = a.employee_id
    join public.trades t on t.id = a.trade_id
    where a.employee_id = p_employee_id
  );
end; $$;

-- ---------------------------------------------------------------------------
-- 6. THE CALCULATION ENGINE (single source of truth — frontend never computes)
-- ---------------------------------------------------------------------------
create or replace function public.calculate_employee_payroll(
  p_employee_id uuid, p_year int, p_month int
) returns jsonb language plpgsql stable
security definer set search_path = public
as $$
declare
  emp record;
  v_month_start date := make_date(p_year, p_month, 1);
  v_month_end   date := (make_date(p_year, p_month, 1) + interval '1 month' - interval '1 day')::date;
  v_six_month date;
  v_cum numeric;              -- lifetime hours BEFORE the current record
  v_opening numeric;
  v_total_hours numeric := 0;
  v_opening_lifetime numeric := 0;
  v_closing_lifetime numeric := 0;
  v_b numeric; v_q numeric;   -- below-threshold / qualified hours of the record
  v_day_qualified boolean;
  v_rate numeric;
  v_assignment jsonb;
  v_trade_id uuid; v_role text; v_trade_name text;
  v_site_id uuid; v_site_name text;
  r record;
  v_lines jsonb := '[]'::jsonb;
  v_line jsonb;
  v_unrated numeric := 0;
  v_unassigned numeric := 0;
  v_gross numeric := 0;
begin
  if not public.has_menu_permission('salary_sheet') then raise exception 'Access denied'; end if;

  select e.* into emp from public.employee e
  where e.id = p_employee_id and e.status <> 'deleted';
  if emp.id is null then raise exception 'Employee not found'; end if;

  v_opening := coalesce(emp.opening_hours, 0);
  v_six_month := (coalesce(emp.join_date, emp.created_at::date) + interval '6 months')::date;
  v_cum := v_opening;

  for r in
    select a.date, a.hours, public.emp_site_on_date(p_employee_id, a.date) as site_id
    from public.attendance a
    where a.employee_id = p_employee_id
      and not a.is_hidden
      and a.hours is not null and a.hours > 0
      and a.date <= v_month_end          -- history after the month cannot affect cumulation
    order by a.date
  loop
    -- resolve trade & role for THAT date (effective-dated, historical)
    v_assignment := public.emp_trade_on_date(p_employee_id, r.date);
    v_trade_id := (v_assignment->>'trade_id')::uuid;
    v_role     := v_assignment->>'salary_role';

    -- tier split at the qualification point
    --   • whole-day qualified on/after the six-month anniversary (start of day)
    --   • mid-record split when the 1,000-hour threshold is crossed
    --   • already >= 1,000 cumulative (incl. opening) → qualified
    v_day_qualified := (r.date >= v_six_month) or (v_cum >= 1000);
    if v_day_qualified then
      v_b := 0; v_q := r.hours;
    elsif v_cum + r.hours >= 1000 then
      v_b := 1000 - v_cum;                -- hours still below the threshold
      v_q := r.hours - v_b;               -- remainder at the qualified rate
    else
      v_b := r.hours; v_q := 0;
    end if;
    v_cum := v_cum + r.hours;

    if r.date < v_month_start then
      v_opening_lifetime := v_cum;        -- lifetime balance entering the month
    else
      v_total_hours := v_total_hours + r.hours;
      v_closing_lifetime := v_cum;

      if v_trade_id is null then
        v_unassigned := v_unassigned + r.hours;
      else
        select name into v_trade_name from public.trades where id = v_trade_id;
        select coalesce(s.name, 'No site') into v_site_name
        from public.site s where s.id = r.site_id;
        -- below-threshold segment
        if v_b > 0 then
          v_rate := public.trade_rate_on(v_trade_id, v_role, 'below_threshold', r.date);
          if v_rate is null then v_unrated := v_unrated + v_b;
          else
            v_line := jsonb_build_object(
              'site_id', r.site_id, 'site_name', v_site_name, 'date', r.date,
              'trade_id', v_trade_id, 'trade_name', v_trade_name,
              'salary_role', v_role, 'experience_tier', 'below_threshold',
              'hours', round(v_b, 2), 'hourly_rate', v_rate,
              'gross_amount', round(v_b * v_rate, 2));
            v_lines := v_lines || v_line;
            v_gross := v_gross + (v_line->>'gross_amount')::numeric;
          end if;
        end if;
        -- qualified segment
        if v_q > 0 then
          v_rate := public.trade_rate_on(v_trade_id, v_role, 'qualified', r.date);
          if v_rate is null then v_unrated := v_unrated + v_q;
          else
            v_line := jsonb_build_object(
              'site_id', r.site_id, 'site_name', v_site_name, 'date', r.date,
              'trade_id', v_trade_id, 'trade_name', v_trade_name,
              'salary_role', v_role, 'experience_tier', 'qualified',
              'hours', round(v_q, 2), 'hourly_rate', v_rate,
              'gross_amount', round(v_q * v_rate, 2));
            v_lines := v_lines || v_line;
            v_gross := v_gross + (v_line->>'gross_amount')::numeric;
          end if;
        end if;
      end if;
    end if;
  end loop;

  if v_opening_lifetime = 0 then v_opening_lifetime := v_opening; end if;
  if v_closing_lifetime = 0 then v_closing_lifetime := v_opening_lifetime; end if;

  return jsonb_build_object(
    'employee_id',              p_employee_id,
    'total_hours',              round(v_total_hours, 2),
    'opening_lifetime_hours',   round(v_opening_lifetime, 2),
    'closing_lifetime_hours',   round(v_closing_lifetime, 2),
    'below_threshold_hours',    0,  -- filled by the aggregates below
    'qualified_hours',          0,
    'unrated_hours',            round(v_unrated, 2),
    'unassigned_hours',         round(v_unassigned, 2),
    'gross_salary',             round(v_gross, 2),
    'lines',                    v_lines
  );
end; $$;

-- ---------------------------------------------------------------------------
-- 7. PAYROLL GENERATION / LIFECYCLE
-- ---------------------------------------------------------------------------

-- Internal: recalculate one employee's month into the (draft) period.
-- Preserves manually entered advance / deduction / notes / payment state.
create or replace function public.payroll_upsert_employee(
  p_period public.payroll_period, p_employee_id uuid
) returns void language plpgsql
security definer set search_path = public
as $$
declare
  emp record;
  calc jsonb;
  v_pe public.payroll_employee;
  v_pe_id uuid;
  v_site jsonb;
  v_line jsonb;
  v_role_hours numeric;
  v_tier_hours numeric;
  v_site_row jsonb;
  v_key text;
  v_sites jsonb := '{}'::jsonb;   -- coalesced site key → aggregate object
  v_agg jsonb;
begin
  if not public.has_menu_permission('salary_sheet') then raise exception 'Access denied'; end if;

  select e.*, t.name as trade_name into emp
  from public.employee e left join public.trades t on t.id = e.trade_id
  where e.id = p_employee_id and e.status <> 'deleted';
  if emp.id is null then return; end if;

  calc := public.calculate_employee_payroll(p_employee_id, p_period.year, p_period.month);

  -- aggregate lines into site buckets
  for v_line in select * from jsonb_array_elements(calc->'lines') loop
    v_key := coalesce(v_line->>'site_id', '__none__');
    v_agg := v_sites->v_key;
    if v_agg is null then
      v_agg := jsonb_build_object(
        'site_id', (v_line->'site_id'),
        'site_name', v_line->>'site_name',
        'total_hours', 0, 'below_threshold_hours', 0, 'qualified_hours', 0,
        'standard_hours', 0, 'team_leader_hours', 0, 'supervisor_hours', 0,
        'gross_salary', 0, 'has_missing_rate', false);
    end if;
    v_agg := jsonb_set(v_agg, '{total_hours}',
      to_jsonb(round(((v_agg->>'total_hours')::numeric + (v_line->>'hours')::numeric), 2)));
    v_tier_hours := (v_line->>'hours')::numeric;
    v_agg := jsonb_set(v_agg, array[(v_line->>'experience_tier') || '_hours'],
      to_jsonb(round(((v_agg->((v_line->>'experience_tier') || '_hours'))::numeric + v_tier_hours), 2)));
    v_role_hours := (v_agg->((v_line->>'salary_role') || '_hours'))::numeric + v_tier_hours;
    v_agg := jsonb_set(v_agg, array[(v_line->>'salary_role') || '_hours'], to_jsonb(round(v_role_hours, 2)));
    v_agg := jsonb_set(v_agg, '{gross_salary}',
      to_jsonb(round(((v_agg->>'gross_salary')::numeric + (v_line->>'gross_amount')::numeric), 2)));
    v_sites := jsonb_set(v_sites, array[v_key], v_agg);
  end loop;

  -- unassigned/unrated hours still appear under "No site" so hours reconcile
  if (calc->>'unassigned_hours')::numeric > 0 or (calc->>'unrated_hours')::numeric > 0 then
    v_agg := v_sites->'__none__';
    if v_agg is null then
      v_agg := jsonb_build_object(
        'site_id', null, 'site_name', 'No site',
        'total_hours', 0, 'below_threshold_hours', 0, 'qualified_hours', 0,
        'standard_hours', 0, 'team_leader_hours', 0, 'supervisor_hours', 0,
        'gross_salary', 0, 'has_missing_rate', false);
    end if;
    v_agg := jsonb_set(v_agg, '{total_hours}', to_jsonb(round(
      (v_agg->>'total_hours')::numeric + (calc->>'unassigned_hours')::numeric + (calc->>'unrated_hours')::numeric, 2)));
    if (calc->>'unrated_hours')::numeric > 0 then
      v_agg := jsonb_set(v_agg, '{has_missing_rate}', 'true');
    end if;
    v_sites := jsonb_set(v_sites, array['__none__'], v_agg);
  end if;

  -- upsert the employee settlement row (adjustments preserved)
  insert into public.payroll_employee (
    payroll_period_id, employee_id,
    opening_lifetime_hours, closing_lifetime_hours,
    total_hours, unrated_hours, unassigned_hours, gross_salary,
    trade_id_snapshot, salary_role_snapshot, net_salary
  ) values (
    p_period.id, p_employee_id,
    (calc->>'opening_lifetime_hours')::numeric, (calc->>'closing_lifetime_hours')::numeric,
    (calc->>'total_hours')::numeric,
    (calc->>'unrated_hours')::numeric, (calc->>'unassigned_hours')::numeric,
    (calc->>'gross_salary')::numeric,
    emp.trade_id, emp.salary_role,
    (calc->>'gross_salary')::numeric
  )
  on conflict (payroll_period_id, employee_id) do update set
    opening_lifetime_hours = excluded.opening_lifetime_hours,
    closing_lifetime_hours = excluded.closing_lifetime_hours,
    total_hours            = excluded.total_hours,
    unrated_hours          = excluded.unrated_hours,
    unassigned_hours       = excluded.unassigned_hours,
    gross_salary           = excluded.gross_salary,
    trade_id_snapshot      = excluded.trade_id_snapshot,
    salary_role_snapshot   = excluded.salary_role_snapshot,
    net_salary             = excluded.gross_salary
                              - public.payroll_employee.advance
                              - public.payroll_employee.deduction,
    updated_at             = now()
  returning * into v_pe;
  v_pe_id := v_pe.id;

  -- refresh the pure-calculation children (site rows + lines)
  delete from public.payroll_employee_site where payroll_employee_id = v_pe_id;
  delete from public.payroll_salary_line  where payroll_employee_id = v_pe_id;

  for v_key in select jsonb_object_keys(v_sites) loop
    v_site_row := v_sites->v_key;
    insert into public.payroll_employee_site (
      payroll_employee_id, site_id, site_name_snapshot,
      total_hours, below_threshold_hours, qualified_hours,
      standard_hours, team_leader_hours, supervisor_hours,
      gross_salary, has_missing_rate, calculation_details
    ) values (
      v_pe_id,
      nullif(v_key, '__none__')::uuid,
      v_site_row->>'site_name',
      (v_site_row->>'total_hours')::numeric,
      (v_site_row->>'below_threshold_hours')::numeric,
      (v_site_row->>'qualified_hours')::numeric,
      (v_site_row->>'standard_hours')::numeric,
      (v_site_row->>'team_leader_hours')::numeric,
      (v_site_row->>'supervisor_hours')::numeric,
      (v_site_row->>'gross_salary')::numeric,
      coalesce((v_site_row->>'has_missing_rate')::boolean, false),
      v_site_row
    );
  end loop;

  for v_line in select * from jsonb_array_elements(calc->'lines') loop
    insert into public.payroll_salary_line (
      payroll_employee_id, site_id, site_name_snapshot, attendance_date,
      trade_id, trade_name_snapshot, salary_role_snapshot, experience_tier,
      hours, hourly_rate, gross_amount
    ) values (
      v_pe_id,
      (v_line->>'site_id')::uuid,
      v_line->>'site_name',
      (v_line->>'date')::date,
      (v_line->>'trade_id')::uuid,
      v_line->>'trade_name',
      v_line->>'salary_role',
      v_line->>'experience_tier',
      (v_line->>'hours')::numeric,
      (v_line->>'hourly_rate')::numeric,
      (v_line->>'gross_amount')::numeric
    );
  end loop;
end; $$;

-- Generate (or refresh) a month's draft payroll.
create or replace function public.generate_payroll_period(p_year int, p_month int)
returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_period public.payroll_period;
  v_month_end date := (make_date(p_year, p_month, 1) + interval '1 month' - interval '1 day')::date;
  v_emp record;
begin
  if not public.has_menu_permission('salary_sheet') then raise exception 'Access denied'; end if;

  insert into public.payroll_period (year, month, created_by)
  values (p_year, p_month, auth.uid())
  on conflict (year, month) do update set year = public.payroll_period.year
  returning * into v_period;

  if v_period.status = 'finalized' then
    raise exception 'Payroll for %/% is finalized — reopen it (with a reason) before regenerating', p_year, p_month;
  end if;

  for v_emp in
    select e.id from public.employee e
    where e.status <> 'deleted'
      and coalesce(e.join_date, e.created_at::date) <= v_month_end
    order by e.created_at
  loop
    perform public.payroll_upsert_employee(v_period, v_emp.id);
  end loop;

  -- drop employees that left the scope (e.g. hard-deleted since last generate)
  delete from public.payroll_employee pe
  where pe.payroll_period_id = v_period.id
    and (pe.employee_id is null or not exists (
      select 1 from public.employee e
      where e.id = pe.employee_id and e.status <> 'deleted'));

  return jsonb_build_object('id', v_period.id, 'year', v_period.year,
    'month', v_period.month, 'status', v_period.status);
end; $$;

-- Finalize: lock the calculation snapshot.
create or replace function public.finalize_payroll_period(p_payroll_period_id uuid)
returns void language plpgsql volatile
security definer set search_path = public
as $$
declare v_period public.payroll_period;
declare v_actor text;
begin
  if not public.has_menu_permission('salary_sheet') or not public.is_super_admin() then
    raise exception 'Access denied';
  end if;
  select * into v_period from public.payroll_period where id = p_payroll_period_id;
  if v_period.id is null then raise exception 'Payroll period not found'; end if;
  if v_period.status = 'finalized' then raise exception 'Payroll is already finalized'; end if;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();
  update public.payroll_period
    set status = 'finalized', finalized_by = auth.uid(), finalized_at = now()
    where id = p_payroll_period_id;
  insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
  values (p_payroll_period_id, 'finalize', auth.uid(), v_actor,
          'Payroll ' || v_period.year || '/' || v_period.month || ' finalized — calculation locked');
end; $$;

-- Reopen: audited (a reason is mandatory; pre-reopen totals are recorded).
create or replace function public.reopen_payroll_period(p_payroll_period_id uuid, p_reason text)
returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_period public.payroll_period;
  v_actor text;
  v_totals text;
begin
  if not public.has_menu_permission('salary_sheet') or not public.is_super_admin() then
    raise exception 'Access denied';
  end if;
  if coalesce(btrim(p_reason), '') = '' then
    raise exception 'A reason is required to reopen a payroll period';
  end if;
  select * into v_period from public.payroll_period where id = p_payroll_period_id;
  if v_period.id is null then raise exception 'Payroll period not found'; end if;
  if v_period.status <> 'finalized' then raise exception 'Payroll is not finalized'; end if;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();
  select 'employees=' || count(*) || ', gross=' || coalesce(sum(gross_salary), 0) ||
         ', advances=' || coalesce(sum(advance), 0) || ', deductions=' || coalesce(sum(deduction), 0) ||
         ', net=' || coalesce(sum(net_salary), 0) || ', paid=' || count(*) filter (where payment_status = 'paid')
    into v_totals
  from public.payroll_employee where payroll_period_id = p_payroll_period_id;

  update public.payroll_period
    set status = 'draft', finalized_by = null, finalized_at = null
    where id = p_payroll_period_id;
  insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
  values (p_payroll_period_id, 'reopen', auth.uid(), v_actor,
          'Reopened: ' || btrim(p_reason) || ' — previous snapshot: ' || v_totals);
end; $$;

-- Edit advance / deduction / notes (allowed while unpaid — draft or finalized).
create or replace function public.update_payroll_adjustment(
  p_payroll_employee_id uuid, p_advance numeric, p_deduction numeric, p_notes text
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare v_pe public.payroll_employee;
begin
  if not public.has_menu_permission('salary_sheet') then raise exception 'Access denied'; end if;
  if p_advance is null or p_advance < 0 then raise exception 'Advance must be 0 or more'; end if;
  if p_deduction is null or p_deduction < 0 then raise exception 'Deduction must be 0 or more'; end if;

  select * into v_pe from public.payroll_employee where id = p_payroll_employee_id;
  if v_pe.id is null then raise exception 'Payroll employee not found'; end if;
  if v_pe.payment_status = 'paid' then
    raise exception 'This employee is already marked paid — reopen the payroll to correct it';
  end if;

  update public.payroll_employee set
    advance = round(p_advance, 2),
    deduction = round(p_deduction, 2),
    notes = nullif(btrim(coalesce(p_notes, '')), ''),
    net_salary = gross_salary - round(p_advance, 2) - round(p_deduction, 2),
    updated_at = now()
  where id = p_payroll_employee_id;
end; $$;

-- Record payment (requires a finalized period).
create or replace function public.mark_employee_salary_paid(
  p_payroll_employee_id uuid, p_advance numeric default null,
  p_deduction numeric default null, p_notes text default null
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_pe public.payroll_employee;
  v_period public.payroll_period;
  v_actor text;
begin
  if not public.has_menu_permission('salary_sheet') then raise exception 'Access denied'; end if;
  select * into v_pe from public.payroll_employee where id = p_payroll_employee_id;
  if v_pe.id is null then raise exception 'Payroll employee not found'; end if;
  if v_pe.payment_status = 'paid' then raise exception 'Already marked paid'; end if;

  select * into v_period from public.payroll_period where id = v_pe.payroll_period_id;
  if v_period.status <> 'finalized' then
    raise exception 'Finalize the payroll before marking salaries paid';
  end if;

  -- optional last-second adjustment values from the payment dialog
  if p_advance is not null or p_deduction is not null or p_notes is not null then
    perform public.update_payroll_adjustment(
      p_payroll_employee_id,
      coalesce(round(p_advance, 2), v_pe.advance),
      coalesce(round(p_deduction, 2), v_pe.deduction),
      coalesce(nullif(btrim(coalesce(p_notes, '')), ''), v_pe.notes));
  end if;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();
  update public.payroll_employee set
    payment_status = 'paid',
    paid_at = now(),
    paid_by = auth.uid(),
    updated_at = now()
  where id = p_payroll_employee_id;
  insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
  values (v_period.id, 'payment', auth.uid(), v_actor,
          'Employee ' || v_pe.employee_id || ' marked paid');
end; $$;

-- ---------------------------------------------------------------------------
-- 8. SALARY SHEET READ (grouped by site, consolidated settlement)
-- ---------------------------------------------------------------------------
create or replace function public.get_salary_sheet(p_year int, p_month int)
returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_period public.payroll_period;
  v_totals jsonb;
  v_sites jsonb := '[]'::jsonb;
  v_employees jsonb;
  v_audit jsonb;
  v_rows jsonb;
  v_group record;
begin
  if not public.has_menu_permission('salary_sheet') then raise exception 'Access denied'; end if;

  select * into v_period from public.payroll_period
  where year = p_year and month = p_month;
  if v_period.id is null then
    return jsonb_build_object('exists', false, 'period', null, 'totals', null,
                              'sites', '[]'::jsonb, 'employees', '[]'::jsonb, 'audit', '[]'::jsonb);
  end if;

  -- drafts stay live: attendance edits recalculate on every view
  if v_period.status = 'draft' then
    perform public.generate_payroll_period(p_year, p_month);
    select * into v_period from public.payroll_period where id = v_period.id;
  end if;

  select jsonb_build_object(
    'employees', count(*),
    'total_hours', round(coalesce(sum(total_hours), 0), 2),
    'gross_salary', round(coalesce(sum(gross_salary), 0), 2),
    'advances', round(coalesce(sum(advance), 0), 2),
    'deductions', round(coalesce(sum(deduction), 0), 2),
    'net_payable', round(coalesce(sum(net_salary), 0), 2),
    'paid_count', count(*) filter (where payment_status = 'paid'),
    'unpaid_count', count(*) filter (where payment_status <> 'paid')
  ) into v_totals
  from public.payroll_employee where payroll_period_id = v_period.id;

  -- site groups (employee × site rows, gross at that site) — keyed by site id,
  -- never by name (two sites may share a name)
  for v_group in
    select s.site_id, s.site_name_snapshot as site_name,
           count(*)::int as employees,
           round(sum(s.total_hours), 2) as total_hours,
           round(sum(s.gross_salary), 2) as gross_salary
    from public.payroll_employee_site s
    join public.payroll_employee pe on pe.id = s.payroll_employee_id
    where pe.payroll_period_id = v_period.id
    group by s.site_id, s.site_name_snapshot
    order by sum(s.gross_salary) desc nulls last
  loop
    select coalesce(jsonb_agg(jsonb_build_object(
      'site_id', r.site_id,
      'site_name', r.site_name_snapshot,
      'total_hours', r.total_hours,
      'below_threshold_hours', r.below_threshold_hours,
      'qualified_hours', r.qualified_hours,
      'standard_hours', r.standard_hours,
      'team_leader_hours', r.team_leader_hours,
      'supervisor_hours', r.supervisor_hours,
      'gross_salary', r.gross_salary,
      'has_missing_rate', r.has_missing_rate,
      'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                  'site_id', l.site_id, 'site_name', l.site_name_snapshot,
                  'date', l.attendance_date, 'trade_id', l.trade_id,
                  'trade_name', l.trade_name_snapshot,
                  'salary_role', l.salary_role_snapshot,
                  'experience_tier', l.experience_tier,
                  'hours', l.hours, 'hourly_rate', l.hourly_rate,
                  'gross_amount', l.gross_amount) order by l.attendance_date), '[]'::jsonb)
                from public.payroll_salary_line l
                where l.payroll_employee_id = pe.id
                  and (l.site_id is not distinct from r.site_id)),
      'employee_id', pe.employee_id,
      'full_name', e.full_name,
      'employee_code', e.employee_code,
      'nationality', e.nationality,
      'photo', e.photo,
      'trade_name', t.name,
      'salary_role', pe.salary_role_snapshot
    ) order by e.full_name), '[]'::jsonb) into v_rows
    from public.payroll_employee_site r
    join public.payroll_employee pe on pe.id = r.payroll_employee_id
    join public.employee e on e.id = pe.employee_id
    left join public.trades t on t.id = pe.trade_id_snapshot
    where pe.payroll_period_id = v_period.id
      and (r.site_id is not distinct from v_group.site_id);

    v_sites := v_sites || jsonb_build_object(
      'site_id', v_group.site_id,
      'site_name', v_group.site_name,
      'employees', v_group.employees,
      'total_hours', v_group.total_hours,
      'gross_salary', v_group.gross_salary,
      'rows', v_rows
    );
  end loop;

  -- consolidated per-employee settlements (advance/deduction/net exactly once)
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', pe.id,
    'payroll_period_id', pe.payroll_period_id,
    'employee_id', pe.employee_id,
    'full_name', e.full_name,
    'employee_code', e.employee_code,
    'nationality', e.nationality,
    'photo', e.photo,
    'status', e.status,
    'trade_id', pe.trade_id_snapshot,
    'trade_name', t.name,
    'salary_role', pe.salary_role_snapshot,
    'total_hours', pe.total_hours,
    'opening_lifetime_hours', pe.opening_lifetime_hours,
    'closing_lifetime_hours', pe.closing_lifetime_hours,
    'below_threshold_hours', (select coalesce(sum(s.below_threshold_hours), 0)
                              from public.payroll_employee_site s
                              where s.payroll_employee_id = pe.id),
    'qualified_hours', (select coalesce(sum(s.qualified_hours), 0)
                        from public.payroll_employee_site s
                        where s.payroll_employee_id = pe.id),
    'unrated_hours', pe.unrated_hours,
    'unassigned_hours', pe.unassigned_hours,
    'gross_salary', pe.gross_salary,
    'advance', pe.advance,
    'deduction', pe.deduction,
    'net_salary', pe.net_salary,
    'payment_status', pe.payment_status,
    'paid_at', pe.paid_at,
    'paid_by', pe.paid_by,
    'paid_by_name', (select coalesce(name, email) from public.profiles where id = pe.paid_by),
    'notes', pe.notes,
    'sites', (select coalesce(jsonb_agg(jsonb_build_object(
                'site_id', s.site_id, 'site_name', s.site_name_snapshot,
                'total_hours', s.total_hours,
                'below_threshold_hours', s.below_threshold_hours,
                'qualified_hours', s.qualified_hours,
                'standard_hours', s.standard_hours,
                'team_leader_hours', s.team_leader_hours,
                'supervisor_hours', s.supervisor_hours,
                'gross_salary', s.gross_salary,
                'has_missing_rate', s.has_missing_rate,
                'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                            'site_id', l.site_id, 'site_name', l.site_name_snapshot,
                            'date', l.attendance_date, 'trade_id', l.trade_id,
                            'trade_name', l.trade_name_snapshot,
                            'salary_role', l.salary_role_snapshot,
                            'experience_tier', l.experience_tier,
                            'hours', l.hours, 'hourly_rate', l.hourly_rate,
                            'gross_amount', l.gross_amount) order by l.attendance_date), '[]'::jsonb)
                          from public.payroll_salary_line l
                          where l.payroll_employee_id = pe.id
                            and (l.site_id is not distinct from s.site_id))
              ) order by s.gross_salary desc), '[]'::jsonb)
              from public.payroll_employee_site s where s.payroll_employee_id = pe.id)
  ) order by e.full_name), '[]'::jsonb) into v_employees
  from public.payroll_employee pe
  join public.employee e on e.id = pe.employee_id
  left join public.trades t on t.id = pe.trade_id_snapshot
  where pe.payroll_period_id = v_period.id;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', a.id, 'action', a.action, 'actor_name', a.actor_name,
    'details', a.details, 'created_at', a.created_at
  ) order by a.created_at desc), '[]'::jsonb) into v_audit
  from public.payroll_audit_log a where a.period_id = v_period.id;

  return jsonb_build_object(
    'exists', true,
    'period', jsonb_build_object(
      'id', v_period.id, 'year', v_period.year, 'month', v_period.month,
      'status', v_period.status, 'created_by', v_period.created_by,
      'finalized_by', v_period.finalized_by, 'finalized_at', v_period.finalized_at,
      'created_at', v_period.created_at),
    'totals', v_totals,
    'sites', v_sites,
    'employees', v_employees,
    'audit', v_audit
  );
end; $$;

-- ---------------------------------------------------------------------------
-- 9. TRADE MANAGEMENT RPCs
-- ---------------------------------------------------------------------------
create or replace function public.list_trades()
returns jsonb language plpgsql stable
security definer set search_path = public
as $$
begin
  -- the employee form's trade dropdown needs this for every staff member
  -- (mirrors the trades_select table policy)
  if not public.is_staff() then raise exception 'Access denied'; end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', t.id, 'name', t.name, 'description', t.description,
      'is_active', t.is_active, 'created_at', t.created_at, 'updated_at', t.updated_at,
      'current_rates', (select coalesce(jsonb_agg(jsonb_build_object(
          'id', r.id, 'trade_id', r.trade_id, 'salary_role', r.salary_role,
          'experience_tier', r.experience_tier, 'hourly_rate', r.hourly_rate,
          'effective_from', r.effective_from, 'effective_to', r.effective_to,
          'created_at', r.created_at) order by r.salary_role, r.experience_tier),
          '[]'::jsonb)
        from public.trade_rate_history r
        where r.trade_id = t.id
          and r.effective_from <= current_date
          and (r.effective_to is null or r.effective_to >= current_date))
    ) order by t.name), '[]'::jsonb)
    from public.trades t
  );
end; $$;

create or replace function public.get_trade_rate_history(p_trade_id uuid)
returns jsonb language plpgsql stable
security definer set search_path = public
as $$
begin
  if not public.has_menu_permission('trade_management')
     and not public.has_menu_permission('salary_sheet') then
    raise exception 'Access denied';
  end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', r.id, 'trade_id', r.trade_id, 'salary_role', r.salary_role,
      'experience_tier', r.experience_tier, 'hourly_rate', r.hourly_rate,
      'effective_from', r.effective_from, 'effective_to', r.effective_to,
      'created_at', r.created_at
    ) order by r.salary_role, r.experience_tier, r.effective_from desc), '[]'::jsonb)
    from public.trade_rate_history r where r.trade_id = p_trade_id
  );
end; $$;

-- p_rates: [{"salary_role":"standard","experience_tier":"below_threshold","hourly_rate":8}, …]
-- p_activate requires ALL six rate cells.
create or replace function public.create_trade(
  p_name text, p_description text default null,
  p_rates jsonb default '[]'::jsonb, p_activate boolean default true
) returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_trade public.trades;
  v_actor text;
  v_rate jsonb;
  v_cells int := 0;
  v_expected text := 'standard:below_threshold,standard:qualified,team_leader:below_threshold,team_leader:qualified,supervisor:below_threshold,supervisor:qualified';
begin
  if not public.has_menu_permission('trade_management') then raise exception 'Access denied'; end if;
  if coalesce(btrim(p_name), '') = '' then raise exception 'Trade name is required'; end if;

  if exists (select 1 from public.trades where lower(trim(name)) = lower(trim(p_name))) then
    raise exception 'A trade named "%" already exists', btrim(p_name);
  end if;

  -- tolerate double-encoded payloads (see create_employee)
  if jsonb_typeof(p_rates) = 'string' then p_rates := (p_rates #>> '{}')::jsonb; end if;
  if p_rates is null or jsonb_typeof(p_rates) <> 'array' then
    raise exception 'Rates must be a JSON array';
  end if;

  select count(distinct (r->>'salary_role') || ':' || (r->>'experience_tier')) into v_cells
  from jsonb_array_elements(p_rates) r
  where (r->>'hourly_rate')::numeric >= 0;
  if p_activate and v_cells < 6 then
    raise exception 'Configure all six rate cells (3 salary roles × 2 experience tiers) before activating the trade';
  end if;

  insert into public.trades (name, description, is_active)
  values (btrim(p_name), nullif(btrim(coalesce(p_description, '')), ''), coalesce(p_activate, false))
  returning * into v_trade;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();
  for v_rate in select * from jsonb_array_elements(p_rates) loop
    if (v_rate->>'salary_role') in ('standard','team_leader','supervisor')
       and (v_rate->>'experience_tier') in ('below_threshold','qualified')
       and (v_rate->>'hourly_rate')::numeric >= 0 then
      insert into public.trade_rate_history (
        trade_id, salary_role, experience_tier, hourly_rate, effective_from, created_by
      ) values (
        v_trade.id, v_rate->>'salary_role', v_rate->>'experience_tier',
        round((v_rate->>'hourly_rate')::numeric, 2), current_date, auth.uid()
      );
    end if;
  end loop;

  insert into public.trade_rate_audit_log (trade_id, action, actor_id, actor_name, details)
  values (v_trade.id, 'create', auth.uid(), v_actor,
          'Trade "' || v_trade.name || '" created with ' || v_cells || ' rate cells');

  return jsonb_build_object('id', v_trade.id, 'name', v_trade.name,
    'is_active', v_trade.is_active);
end; $$;

create or replace function public.update_trade(
  p_trade_id uuid, p_name text, p_description text default null,
  p_is_active boolean default null
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare v_actor text;
begin
  if not public.has_menu_permission('trade_management') then raise exception 'Access denied'; end if;
  if coalesce(btrim(p_name), '') = '' then raise exception 'Trade name is required'; end if;
  if exists (select 1 from public.trades
             where lower(trim(name)) = lower(trim(p_name)) and id <> p_trade_id) then
    raise exception 'A trade named "%" already exists', btrim(p_name);
  end if;
  if not exists (select 1 from public.trades where id = p_trade_id) then
    raise exception 'Trade not found';
  end if;

  update public.trades set
    name = btrim(p_name),
    description = nullif(btrim(coalesce(p_description, '')), ''),
    is_active = coalesce(p_is_active, public.trades.is_active)
  where id = p_trade_id;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();
  insert into public.trade_rate_audit_log (trade_id, action, actor_id, actor_name, details)
  values (p_trade_id, 'update', auth.uid(), v_actor, 'Trade details updated');
end; $$;

-- Close the open period for the provided cells and start a new one.
-- Backdated effective dates (before today) need a super admin.
create or replace function public.update_trade_rates(
  p_trade_id uuid, p_rates jsonb, p_effective_from date default null
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_actor text;
  v_rate jsonb;
  v_eff date := coalesce(p_effective_from, current_date);
  v_cell text;
  v_cap date;
begin
  if not public.has_menu_permission('trade_management') then raise exception 'Access denied'; end if;
  if not exists (select 1 from public.trades where id = p_trade_id) then
    raise exception 'Trade not found';
  end if;
  if v_eff < current_date and not public.is_super_admin() then
    raise exception 'Only super admins can backdate rate changes';
  end if;

  -- tolerate double-encoded payloads (see create_employee)
  if jsonb_typeof(p_rates) = 'string' then p_rates := (p_rates #>> '{}')::jsonb; end if;
  if p_rates is null or jsonb_typeof(p_rates) <> 'array' or jsonb_array_length(p_rates) = 0 then
    raise exception 'Provide at least one rate to change';
  end if;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();

  for v_rate in select * from jsonb_array_elements(p_rates) loop
    if (v_rate->>'salary_role') not in ('standard','team_leader','supervisor')
       or (v_rate->>'experience_tier') not in ('below_threshold','qualified') then
      raise exception 'Invalid rate cell';
    end if;
    if (v_rate->>'hourly_rate')::numeric is null or (v_rate->>'hourly_rate')::numeric < 0 then
      raise exception 'Hourly rate must be 0 or more';
    end if;
    v_cell := (v_rate->>'salary_role') || '/' || (v_rate->>'experience_tier');

    -- a rate scheduled for exactly this date is replaced by the new one
    delete from public.trade_rate_history
      where trade_id = p_trade_id
        and salary_role = (v_rate->>'salary_role')
        and experience_tier = (v_rate->>'experience_tier')
        and effective_from = v_eff;

    -- a strictly future-scheduled rate caps the new period (it wins from its date)
    select min(effective_from) - 1 into v_cap
    from public.trade_rate_history
    where trade_id = p_trade_id
      and salary_role = (v_rate->>'salary_role')
      and experience_tier = (v_rate->>'experience_tier')
      and effective_from > v_eff;

    -- close the currently open period the day before the new effective date
    update public.trade_rate_history
      set effective_to = v_eff - 1
      where trade_id = p_trade_id
        and salary_role = (v_rate->>'salary_role')
        and experience_tier = (v_rate->>'experience_tier')
        and effective_from < v_eff
        and (effective_to is null or effective_to >= v_eff);

    insert into public.trade_rate_history (
      trade_id, salary_role, experience_tier, hourly_rate, effective_from, effective_to, created_by
    ) values (
      p_trade_id, v_rate->>'salary_role', v_rate->>'experience_tier',
      round((v_rate->>'hourly_rate')::numeric, 2), v_eff, v_cap, auth.uid()
    );

    insert into public.trade_rate_audit_log (trade_id, action, actor_id, actor_name, details)
    values (p_trade_id, 'rate_change', auth.uid(), v_actor,
            v_cell || ' = ' || round((v_rate->>'hourly_rate')::numeric, 2) ||
            ' AED/h effective ' || v_eff ||
            case when v_cap is not null then ' (until ' || v_cap || ')' else '' end);
  end loop;
end; $$;

-- Explicit trade/role change with an effective date (also used by the form).
create or replace function public.assign_employee_trade(
  p_employee_id uuid, p_trade_id uuid, p_salary_role text,
  p_effective_date date default null
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_eff date := coalesce(p_effective_date, (now() at time zone 'Asia/Dubai')::date);
begin
  if not public.has_menu_permission('employees') then raise exception 'Access denied'; end if;
  if p_salary_role not in ('standard','team_leader','supervisor') then
    raise exception 'Invalid salary role';
  end if;
  if not exists (select 1 from public.employee where id = p_employee_id) then
    raise exception 'Employee not found';
  end if;

  perform public.apply_employee_assignment(p_employee_id, p_trade_id, p_salary_role, v_eff);

  if p_trade_id is not null then
    update public.employee set trade_id = p_trade_id, salary_role = p_salary_role, updated_at = now()
      where id = p_employee_id;
  else
    update public.employee set trade_id = null, updated_at = now() where id = p_employee_id;
  end if;
end; $$;

-- Internal: replace the assignment effective from p_eff.
--   • an assignment starting exactly on p_eff is replaced (same-day re-assignment)
--   • a strictly future-scheduled assignment caps the new one (it wins from its date)
--   • the currently open assignment is closed the day before p_eff
--   • p_trade_id null → the history just ends (trade removed)
create or replace function public.apply_employee_assignment(
  p_employee_id uuid, p_trade_id uuid, p_salary_role text, p_eff date
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare v_cap date;
begin
  if not public.has_menu_permission('employees') then raise exception 'Access denied'; end if;

  delete from public.employee_salary_assignment
    where employee_id = p_employee_id and effective_from = p_eff;

  select min(effective_from) - 1 into v_cap
  from public.employee_salary_assignment
  where employee_id = p_employee_id and effective_from > p_eff;

  update public.employee_salary_assignment
    set effective_to = p_eff - 1
    where employee_id = p_employee_id
      and effective_from < p_eff
      and (effective_to is null or effective_to >= p_eff);

  if p_trade_id is not null then
    if not exists (select 1 from public.trades where id = p_trade_id) then
      raise exception 'Trade not found';
    end if;
    insert into public.employee_salary_assignment (
      employee_id, trade_id, salary_role, effective_from, effective_to, created_by
    ) values (
      p_employee_id, p_trade_id, p_salary_role, p_eff, v_cap, auth.uid()
    );
  end if;
end; $$;

-- ---------------------------------------------------------------------------
-- 10. WIRE TRADES INTO create_employee / update_employee
--     (first assignment from the join date; changes close the old assignment)
-- ---------------------------------------------------------------------------
-- 2a. create_employee
create or replace function public.create_employee(p_employee jsonb)
returns public.employee language plpgsql
security definer set search_path = public
as $$
declare result public.employee;
-- tolerate double-encoded payloads: an app build that sent JSON.stringify(p_employee)
-- delivers a jsonb STRING — unwrap it once, up front, so every `->>` below works
-- (declare defaults run before the body, so the unwrap must live HERE)
declare v_payload jsonb := case when jsonb_typeof(p_employee) = 'string'
                                 then (p_employee #>> '{}')::jsonb else p_employee end;
declare v_site uuid := nullif(v_payload->>'current_site_id','');
declare v_branch uuid := nullif(v_payload->>'branch_id','');
declare v_camp uuid := nullif(v_payload->>'camp_id','');
declare v_block text := nullif(btrim(coalesce(v_payload->>'camp_block','')), '');
declare v_room  text := nullif(btrim(coalesce(v_payload->>'camp_room','')), '');
declare v_leader_site uuid := nullif(v_payload->>'team_leader_site_id','');
declare v_is_leader boolean := coalesce((v_payload->>'is_team_leader')::boolean, false);
declare v_sup_site uuid := nullif(v_payload->>'supervisor_site_id','');
declare v_is_sup boolean := coalesce((v_payload->>'is_site_supervisor')::boolean, false);
-- historical opening balance: blank / missing / null → 0 (new employees)
declare v_opening numeric := coalesce(nullif(v_payload->>'opening_hours','')::numeric, 0);
-- manual employee ID: use it as-is; blank → auto-generate (PUL-YYYY-NNN)
declare v_code text := nullif(btrim(coalesce(v_payload->>'employee_code','')), '');
declare v_trade uuid := nullif(v_payload->>'trade_id','');
declare v_role text := coalesce(nullif(v_payload->>'salary_role',''), 'standard');
declare conflicting public.employee;
begin
  if not public.has_menu_permission('employees') then raise exception 'Access denied'; end if;

  if v_payload is null or jsonb_typeof(v_payload) <> 'object' then
    raise exception 'Invalid employee payload — expected a JSON object';
  end if;
  if coalesce(btrim(v_payload->>'full_name'), '') = '' then
    raise exception 'Full name is required';
  end if;
  if v_role not in ('standard','team_leader','supervisor') then
    raise exception 'Invalid salary role';
  end if;
  if v_trade is not null and not exists (select 1 from public.trades where id = v_trade and is_active) then
    raise exception 'The selected trade does not exist or is inactive';
  end if;

  if v_code is not null then
    select * into conflicting from public.employee
      where lower(employee_code) = lower(v_code) limit 1;
    if conflicting.id is not null then
      raise exception 'Employee ID "%" is already taken by % — use another ID or leave it blank to auto-generate', v_code, conflicting.full_name;
    end if;
  end if;

  if v_site is not null and not exists (select 1 from public.site where id = v_site and is_active) then
    raise exception 'The selected site does not exist or is inactive';
  end if;
  if v_branch is not null and not exists (select 1 from public.branch where id = v_branch) then
    raise exception 'The selected branch does not exist';
  end if;
  if v_camp is not null and not exists (select 1 from public.camp where id = v_camp and is_active) then
    raise exception 'The selected camp does not exist or is inactive';
  end if;
  if v_camp is null then
    v_block := null;
    v_room := null;
  end if;

  if v_opening < 0 or v_opening <> v_opening then
    raise exception 'Previous working hours cannot be negative';
  end if;
  if v_opening > 9999999999.99 then
    raise exception 'Previous working hours are unrealistically large';
  end if;

  insert into public.employee (
    full_name, employee_code, nationality, date_of_birth, phone, email, address,
    emergency_contact, position, join_date, company_name, passport_number, passport_status,
    id_number, id_status, current_site_id, branch_id, rating, status, photo, is_team_leader, team_leader_site_id,
    is_site_supervisor, supervisor_site_id,
    camp_id, camp_block, camp_room, opening_hours, trade_id, salary_role
  ) values (
    btrim(v_payload->>'full_name'), coalesce(v_code, public.next_employee_code()),
    nullif(v_payload->>'nationality',''), (v_payload->>'date_of_birth')::date,
    nullif(v_payload->>'phone',''), nullif(v_payload->>'email',''), nullif(v_payload->>'address',''),
    nullif(v_payload->>'emergency_contact',''), nullif(v_payload->>'position',''),
    (v_payload->>'join_date')::date, nullif(v_payload->>'company_name',''),
    nullif(v_payload->>'passport_number',''), nullif(v_payload->>'passport_status',''),
    nullif(v_payload->>'id_number',''), nullif(v_payload->>'id_status',''),
    v_site, v_branch, 5.0, 'active', nullif(v_payload->>'photo',''), v_is_leader, v_leader_site,
    v_is_sup, case when v_is_sup then v_sup_site else null end,
    v_camp,
    v_block, v_room, round(v_opening, 2), v_trade, v_role
  ) returning * into result;

  -- first salary assignment runs from the join date (or today when unknown)
  if v_trade is not null then
    insert into public.employee_salary_assignment (employee_id, trade_id, salary_role, effective_from, created_by)
    values (result.id, v_trade, v_role,
            coalesce(result.join_date, (now() at time zone 'Asia/Dubai')::date), auth.uid());
  end if;

  return result;
end; $$;
-- 2b. update_employee (missing supervisor keys keep the stored values)
create or replace function public.update_employee(p_id uuid, p_employee jsonb, p_effective_date date default null)
returns public.employee language plpgsql
security definer set search_path = public
as $$
declare result public.employee;
-- tolerate double-encoded payloads (see create_employee)
declare v_payload jsonb := case when jsonb_typeof(p_employee) = 'string'
                                 then (p_employee #>> '{}')::jsonb else p_employee end;
declare v_site uuid := nullif(v_payload->>'current_site_id','');
declare v_branch uuid := nullif(v_payload->>'branch_id','');
declare v_camp uuid := nullif(v_payload->>'camp_id','');
declare v_block text := nullif(btrim(coalesce(v_payload->>'camp_block','')), '');
declare v_room  text := nullif(btrim(coalesce(v_payload->>'camp_room','')), '');
declare v_leader_site uuid := nullif(v_payload->>'team_leader_site_id','');
declare v_is_leader boolean := coalesce((v_payload->>'is_team_leader')::boolean, false);
declare v_sup_site uuid := nullif(v_payload->>'supervisor_site_id','');
declare v_is_sup boolean := coalesce((v_payload->>'is_site_supervisor')::boolean, false);
declare v_opening numeric := nullif(v_payload->>'opening_hours','')::numeric;
declare v_trade uuid := nullif(v_payload->>'trade_id','');
declare v_role text := coalesce(nullif(v_payload->>'salary_role',''), 'standard');
declare v_prev_site uuid;
declare v_prev_opening numeric;
declare v_prev_trade uuid;
declare v_prev_role text;
declare v_eff date := coalesce(p_effective_date, (now() at time zone 'Asia/Dubai')::date);
declare conflicting public.employee;
begin
  if not public.has_menu_permission('employees') then raise exception 'Access denied'; end if;

  if v_payload is null or jsonb_typeof(v_payload) <> 'object' then
    raise exception 'Invalid employee payload — expected a JSON object';
  end if;
  if v_role not in ('standard','team_leader','supervisor') then
    raise exception 'Invalid salary role';
  end if;
  if v_trade is not null and not exists (select 1 from public.trades where id = v_trade) then
    raise exception 'The selected trade does not exist';
  end if;

  if v_site is not null and not exists (select 1 from public.site where id = v_site and is_active) then
    raise exception 'The selected site does not exist or is inactive';
  end if;
  if v_branch is not null and not exists (select 1 from public.branch where id = v_branch) then
    raise exception 'The selected branch does not exist';
  end if;
  if v_camp is not null and not exists (select 1 from public.camp where id = v_camp and is_active) then
    raise exception 'The selected camp does not exist or is inactive';
  end if;
  if v_camp is null then
    v_block := null;
    v_room := null;
  end if;

  select current_site_id, opening_hours, trade_id, salary_role
    into v_prev_site, v_prev_opening, v_prev_trade, v_prev_role
  from public.employee where id = p_id;

  if v_opening is not null then
    if v_opening < 0 or v_opening <> v_opening then
      raise exception 'Previous working hours cannot be negative';
    end if;
    if v_opening > 9999999999.99 then
      raise exception 'Previous working hours are unrealistically large';
    end if;
    if v_opening <> v_prev_opening and not public.is_super_admin() then
      raise exception 'Only super admins can adjust the historical opening balance';
    end if;
  end if;

  update public.employee set
    full_name         = coalesce(nullif(btrim(coalesce(v_payload->>'full_name','')), ''), public.employee.full_name),
    nationality       = nullif(v_payload->>'nationality',''),
    date_of_birth     = (v_payload->>'date_of_birth')::date,
    phone             = nullif(v_payload->>'phone',''),
    email             = nullif(v_payload->>'email',''),
    address           = nullif(v_payload->>'address',''),
    emergency_contact = nullif(v_payload->>'emergency_contact',''),
    position          = nullif(v_payload->>'position',''),
    join_date         = (v_payload->>'join_date')::date,
    company_name      = nullif(v_payload->>'company_name',''),
    passport_number   = nullif(v_payload->>'passport_number',''),
    passport_status   = nullif(v_payload->>'passport_status',''),
    id_number         = nullif(v_payload->>'id_number',''),
    id_status         = nullif(v_payload->>'id_status',''),
    current_site_id   = v_site,
    branch_id         = case when (v_payload ? 'branch_id')
                             then nullif(v_payload->>'branch_id','')::uuid
                             else public.employee.branch_id end,
    camp_id           = v_camp,
    camp_block        = v_block,
    camp_room         = v_room,
    photo             = nullif(v_payload->>'photo',''),
    is_team_leader    = v_is_leader,
    team_leader_site_id = case when v_is_leader then v_leader_site else null end,
    is_site_supervisor  = case when (v_payload ? 'is_site_supervisor')
                                then coalesce((v_payload->>'is_site_supervisor')::boolean, false)
                                else public.employee.is_site_supervisor end,
    supervisor_site_id  = case when (v_payload ? 'is_site_supervisor')
                                then (case when coalesce((v_payload->>'is_site_supervisor')::boolean, false)
                                           then nullif(v_payload->>'supervisor_site_id','')::uuid
                                           else null end)
                                else public.employee.supervisor_site_id end,
    opening_hours     = coalesce(round(v_opening, 2), public.employee.opening_hours),
    trade_id          = v_trade,
    salary_role       = v_role,
    updated_at        = now()
  where id = p_id returning * into result;

  -- log the site move (site → site, site → idle, idle → site)
  if v_prev_site is distinct from v_site then
    insert into public.site_transfer (employee_id, from_site_id, to_site_id, effective_date)
    values (p_id, v_prev_site, v_site, v_eff);
  end if;

  -- trade / salary-role change → replace the assignment from the effective
  -- date (old work keeps the old classification)
  if v_prev_trade is distinct from v_trade or v_prev_role is distinct from v_role then
    perform public.apply_employee_assignment(p_id, v_trade, v_role, v_eff);
  end if;

  return result;
end; $$;
-- ---------------------------------------------------------------------------
-- 11. DEFAULT PERMISSIONS for the two new menus (trade_management,
--     salary_sheet): admins get NO access until a super admin grants it —
--     they are financial menus. Super admins always pass has_menu_permission.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- 12. REALTIME — publish the new tables so the UI refreshes live
--     (each statement is individually idempotent)
-- ---------------------------------------------------------------------------
do $$ begin
  alter publication supabase_realtime add table public.trades;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.trade_rate_history;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.employee_salary_assignment;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.payroll_period;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.payroll_employee;
exception when duplicate_object then null; end $$;


-- ============================================================================
-- 20261103b — Salary Sheet: rate fix, sitewise breakdown, sheet editing
-- ----------------------------------------------------------------------------
-- 1. RATE FIX ("rate for the trade is not added"):
--    A trade's FIRST rate set now covers ALL HISTORY (effective 1900-01-01)
--    instead of only "from today". Previously every attendance day before
--    the trade's creation date was unrated → the salary sheet showed
--    "missing rate". Existing first periods are repaired by §2c.
-- 2. SITEWISE BREAKDOWN:
--    Unpriced hours (no trade / no effective rate) are attributed to the
--    site where they were WORKED — not to a generic "No site" bucket. An
--    employee who moved mid-month appears at EVERY site they worked at
--    (historical attribution), including moved-out employees.
-- 3. SHEET EDITING (the sheet record has priority):
--    Edit Mode in the Salary Sheet overrides hours, rate, gross, trade,
--    advance and deduction. A manually edited settlement is NEVER
--    overwritten by the automatic recalculation, and a trade picked in the
--    sheet overwrites the employee's stored trade/assignment data.
--    reset_payroll_employee_auto returns an employee to automatic pricing.
--
-- Idempotent — safe to run any number of times.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. manual-edit flags + 'manual' salary-line tier
-- ---------------------------------------------------------------------------
alter table public.payroll_employee      add column if not exists manually_edited boolean not null default false;
alter table public.payroll_employee_site add column if not exists manually_edited boolean not null default false;

-- a hand-edited site row collapses into one "manual" rate line
alter table public.payroll_salary_line drop constraint if exists payroll_salary_line_experience_tier_check;
do $$ begin
  alter table public.payroll_salary_line add constraint payroll_salary_line_experience_tier_check
    check (experience_tier in ('below_threshold', 'qualified', 'manual'));
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------------
-- 2. TRADE RATES — first rate of a cell covers history
-- ---------------------------------------------------------------------------

-- 2a. create_trade: initial rates effective from the beginning of time
--     (the trade did not exist before, so nothing is retroactively re-priced;
--     all past attendance of assigned employees now finds a rate).
create or replace function public.create_trade(
  p_name text, p_description text default null,
  p_rates jsonb default '[]'::jsonb, p_activate boolean default true
) returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_trade public.trades;
  v_actor text;
  v_rate jsonb;
  v_cells int := 0;
  v_expected text := 'standard:below_threshold,standard:qualified,team_leader:below_threshold,team_leader:qualified,supervisor:below_threshold,supervisor:qualified';
begin
  if not public.has_menu_permission('trade_management') then raise exception 'Access denied'; end if;
  if coalesce(btrim(p_name), '') = '' then raise exception 'Trade name is required'; end if;

  if exists (select 1 from public.trades where lower(trim(name)) = lower(trim(p_name))) then
    raise exception 'A trade named "%" already exists', btrim(p_name);
  end if;

  -- tolerate double-encoded payloads (see create_employee)
  if jsonb_typeof(p_rates) = 'string' then p_rates := (p_rates #>> '{}')::jsonb; end if;
  if p_rates is null or jsonb_typeof(p_rates) <> 'array' then
    raise exception 'Rates must be a JSON array';
  end if;

  select count(distinct (r->>'salary_role') || ':' || (r->>'experience_tier')) into v_cells
  from jsonb_array_elements(p_rates) r
  where (r->>'hourly_rate')::numeric >= 0;
  if p_activate and v_cells < 6 then
    raise exception 'Configure all six rate cells (3 salary roles × 2 experience tiers) before activating the trade';
  end if;

  insert into public.trades (name, description, is_active)
  values (btrim(p_name), nullif(btrim(coalesce(p_description, '')), ''), coalesce(p_activate, false))
  returning * into v_trade;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();
  for v_rate in select * from jsonb_array_elements(p_rates) loop
    if (v_rate->>'salary_role') in ('standard','team_leader','supervisor')
       and (v_rate->>'experience_tier') in ('below_threshold','qualified')
       and (v_rate->>'hourly_rate')::numeric >= 0 then
      insert into public.trade_rate_history (
        trade_id, salary_role, experience_tier, hourly_rate, effective_from, created_by
      ) values (
        v_trade.id, v_rate->>'salary_role', v_rate->>'experience_tier',
        round((v_rate->>'hourly_rate')::numeric, 2), date '1900-01-01', auth.uid()
      );
    end if;
  end loop;

  insert into public.trade_rate_audit_log (trade_id, action, actor_id, actor_name, details)
  values (v_trade.id, 'create', auth.uid(), v_actor,
          'Trade "' || v_trade.name || '" created with ' || v_cells || ' rate cells');

  return jsonb_build_object('id', v_trade.id, 'name', v_trade.name,
    'is_active', v_trade.is_active);
end; $$;

-- 2b. update_trade_rates: when a cell had NO earlier rate, the new (first)
--     rate is backdated to 1900-01-01 — "adding the missing rate" fixes past
--     months instead of leaving them unrated. Cells with an earlier period
--     keep the effective-dated behaviour (no retroactive re-pricing).
create or replace function public.update_trade_rates(
  p_trade_id uuid, p_rates jsonb, p_effective_from date default null
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_actor text;
  v_rate jsonb;
  v_eff date := coalesce(p_effective_from, current_date);
  v_eff_cell date;               -- effective date used for this cell
  v_cell text;
  v_cap date;
begin
  if not public.has_menu_permission('trade_management') then raise exception 'Access denied'; end if;
  if not exists (select 1 from public.trades where id = p_trade_id) then
    raise exception 'Trade not found';
  end if;
  if v_eff < current_date and not public.is_super_admin() then
    raise exception 'Only super admins can backdate rate changes';
  end if;

  -- tolerate double-encoded payloads (see create_employee)
  if jsonb_typeof(p_rates) = 'string' then p_rates := (p_rates #>> '{}')::jsonb; end if;
  if p_rates is null or jsonb_typeof(p_rates) <> 'array' or jsonb_array_length(p_rates) = 0 then
    raise exception 'Provide at least one rate to change';
  end if;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();

  for v_rate in select * from jsonb_array_elements(p_rates) loop
    if (v_rate->>'salary_role') not in ('standard','team_leader','supervisor')
       or (v_rate->>'experience_tier') not in ('below_threshold','qualified') then
      raise exception 'Invalid rate cell';
    end if;
    if (v_rate->>'hourly_rate')::numeric is null or (v_rate->>'hourly_rate')::numeric < 0 then
      raise exception 'Hourly rate must be 0 or more';
    end if;
    v_cell := (v_rate->>'salary_role') || '/' || (v_rate->>'experience_tier');

    -- first rate ever for this cell → covers history (1900-01-01)
    if not exists (
      select 1 from public.trade_rate_history h
      where h.trade_id = p_trade_id
        and h.salary_role = (v_rate->>'salary_role')
        and h.experience_tier = (v_rate->>'experience_tier')
        and h.effective_from < v_eff
    ) then
      v_eff_cell := date '1900-01-01';
    else
      v_eff_cell := v_eff;
    end if;

    -- a rate scheduled for exactly this date is replaced by the new one
    delete from public.trade_rate_history
      where trade_id = p_trade_id
        and salary_role = (v_rate->>'salary_role')
        and experience_tier = (v_rate->>'experience_tier')
        and effective_from = v_eff;

    -- a strictly future-scheduled rate caps the new period (it wins from its date)
    select min(effective_from) - 1 into v_cap
    from public.trade_rate_history
    where trade_id = p_trade_id
      and salary_role = (v_rate->>'salary_role')
      and experience_tier = (v_rate->>'experience_tier')
      and effective_from > v_eff;

    -- close the currently open period the day before the new effective date
    update public.trade_rate_history
      set effective_to = v_eff_cell - 1
      where trade_id = p_trade_id
        and salary_role = (v_rate->>'salary_role')
        and experience_tier = (v_rate->>'experience_tier')
        and effective_from < v_eff_cell
        and (effective_to is null or effective_to >= v_eff_cell);

    insert into public.trade_rate_history (
      trade_id, salary_role, experience_tier, hourly_rate, effective_from, effective_to, created_by
    ) values (
      p_trade_id, v_rate->>'salary_role', v_rate->>'experience_tier',
      round((v_rate->>'hourly_rate')::numeric, 2), v_eff_cell, v_cap, auth.uid()
    );

    insert into public.trade_rate_audit_log (trade_id, action, actor_id, actor_name, details)
    values (p_trade_id, 'rate_change', auth.uid(), v_actor,
            v_cell || ' = ' || round((v_rate->>'hourly_rate')::numeric, 2) ||
            ' AED/h effective ' || v_eff_cell ||
            case when v_cap is not null then ' (until ' || v_cap || ')' else '' end);
  end loop;
end; $$;

-- 2c. DATA REPAIR: backdate the earliest period of every rate cell to
--     1900-01-01 (trades created by the previous version started their rates
--     "today", leaving all earlier attendance unrated).
update public.trade_rate_history r
  set effective_from = date '1900-01-01'
  where r.effective_from > date '1900-01-01'
    and not exists (
      select 1 from public.trade_rate_history e
      where e.trade_id = r.trade_id
        and e.salary_role = r.salary_role
        and e.experience_tier = r.experience_tier
        and e.effective_from < r.effective_from);

-- ---------------------------------------------------------------------------
-- 3. CALCULATION ENGINE — unpriced hours attributed to the worked site
-- ---------------------------------------------------------------------------
create or replace function public.calculate_employee_payroll(
  p_employee_id uuid, p_year int, p_month int
) returns jsonb language plpgsql stable
security definer set search_path = public
as $$
declare
  emp record;
  v_month_start date := make_date(p_year, p_month, 1);
  v_month_end   date := (make_date(p_year, p_month, 1) + interval '1 month' - interval '1 day')::date;
  v_six_month date;
  v_cum numeric;              -- lifetime hours BEFORE the current record
  v_opening numeric;
  v_total_hours numeric := 0;
  v_opening_lifetime numeric := 0;
  v_closing_lifetime numeric := 0;
  v_b numeric; v_q numeric;   -- below-threshold / qualified hours of the record
  v_day_qualified boolean;
  v_rate numeric;
  v_assignment jsonb;
  v_trade_id uuid; v_role text; v_trade_name text;
  v_site_id uuid; v_site_name text;
  v_key text;
  r record;
  v_lines jsonb := '[]'::jsonb;
  v_line jsonb;
  v_unrated numeric := 0;
  v_unassigned numeric := 0;
  v_unassigned_sites jsonb := '{}'::jsonb;  -- site key → unassigned hours
  v_unrated_sites jsonb := '{}'::jsonb;     -- site key → unrated hours
  v_gross numeric := 0;
begin
  if not public.has_menu_permission('salary_sheet') then raise exception 'Access denied'; end if;

  select e.* into emp from public.employee e
  where e.id = p_employee_id and e.status <> 'deleted';
  if emp.id is null then raise exception 'Employee not found'; end if;

  v_opening := coalesce(emp.opening_hours, 0);
  v_six_month := (coalesce(emp.join_date, emp.created_at::date) + interval '6 months')::date;
  v_cum := v_opening;

  for r in
    select a.date, a.hours, public.emp_site_on_date(p_employee_id, a.date) as site_id
    from public.attendance a
    where a.employee_id = p_employee_id
      and not a.is_hidden
      and a.hours is not null and a.hours > 0
      and a.date <= v_month_end          -- history after the month cannot affect cumulation
    order by a.date
  loop
    -- resolve trade & role for THAT date (effective-dated, historical)
    v_assignment := public.emp_trade_on_date(p_employee_id, r.date);
    v_trade_id := (v_assignment->>'trade_id')::uuid;
    v_role     := v_assignment->>'salary_role';

    -- tier split at the qualification point
    --   • whole-day qualified on/after the six-month anniversary (start of day)
    --   • mid-record split when the 1,000-hour threshold is crossed
    --   • already >= 1,000 cumulative (incl. opening) → qualified
    v_day_qualified := (r.date >= v_six_month) or (v_cum >= 1000);
    if v_day_qualified then
      v_b := 0; v_q := r.hours;
    elsif v_cum + r.hours >= 1000 then
      v_b := 1000 - v_cum;                -- hours still below the threshold
      v_q := r.hours - v_b;               -- remainder at the qualified rate
    else
      v_b := r.hours; v_q := 0;
    end if;
    v_cum := v_cum + r.hours;

    if r.date < v_month_start then
      v_opening_lifetime := v_cum;        -- lifetime balance entering the month
    else
      v_total_hours := v_total_hours + r.hours;
      v_closing_lifetime := v_cum;

      if v_trade_id is null then
        -- no trade: the hours still belong to the site where they were worked
        v_unassigned := v_unassigned + r.hours;
        v_key := coalesce(r.site_id::text, '__none__');
        v_unassigned_sites := jsonb_set(v_unassigned_sites, array[v_key],
          to_jsonb(round(coalesce((v_unassigned_sites->>v_key)::numeric, 0) + r.hours, 2)));
      else
        select name into v_trade_name from public.trades where id = v_trade_id;
        select coalesce(s.name, 'No site') into v_site_name
        from public.site s where s.id = r.site_id;
        -- below-threshold segment
        if v_b > 0 then
          v_rate := public.trade_rate_on(v_trade_id, v_role, 'below_threshold', r.date);
          if v_rate is null then
            v_unrated := v_unrated + v_b;
            v_key := coalesce(r.site_id::text, '__none__');
            v_unrated_sites := jsonb_set(v_unrated_sites, array[v_key],
              to_jsonb(round(coalesce((v_unrated_sites->>v_key)::numeric, 0) + v_b, 2)));
          else
            v_line := jsonb_build_object(
              'site_id', r.site_id, 'site_name', v_site_name, 'date', r.date,
              'trade_id', v_trade_id, 'trade_name', v_trade_name,
              'salary_role', v_role, 'experience_tier', 'below_threshold',
              'hours', round(v_b, 2), 'hourly_rate', v_rate,
              'gross_amount', round(v_b * v_rate, 2));
            v_lines := v_lines || v_line;
            v_gross := v_gross + (v_line->>'gross_amount')::numeric;
          end if;
        end if;
        -- qualified segment
        if v_q > 0 then
          v_rate := public.trade_rate_on(v_trade_id, v_role, 'qualified', r.date);
          if v_rate is null then
            v_unrated := v_unrated + v_q;
            v_key := coalesce(r.site_id::text, '__none__');
            v_unrated_sites := jsonb_set(v_unrated_sites, array[v_key],
              to_jsonb(round(coalesce((v_unrated_sites->>v_key)::numeric, 0) + v_q, 2)));
          else
            v_line := jsonb_build_object(
              'site_id', r.site_id, 'site_name', v_site_name, 'date', r.date,
              'trade_id', v_trade_id, 'trade_name', v_trade_name,
              'salary_role', v_role, 'experience_tier', 'qualified',
              'hours', round(v_q, 2), 'hourly_rate', v_rate,
              'gross_amount', round(v_q * v_rate, 2));
            v_lines := v_lines || v_line;
            v_gross := v_gross + (v_line->>'gross_amount')::numeric;
          end if;
        end if;
      end if;
    end if;
  end loop;

  if v_opening_lifetime = 0 then v_opening_lifetime := v_opening; end if;
  if v_closing_lifetime = 0 then v_closing_lifetime := v_opening_lifetime; end if;

  return jsonb_build_object(
    'employee_id',              p_employee_id,
    'total_hours',              round(v_total_hours, 2),
    'opening_lifetime_hours',   round(v_opening_lifetime, 2),
    'closing_lifetime_hours',   round(v_closing_lifetime, 2),
    'below_threshold_hours',    0,  -- filled by the aggregates below
    'qualified_hours',          0,
    'unrated_hours',            round(v_unrated, 2),
    'unassigned_hours',         round(v_unassigned, 2),
    'unassigned_sites',         v_unassigned_sites,
    'unrated_sites',            v_unrated_sites,
    'gross_salary',             round(v_gross, 2),
    'lines',                    v_lines
  );
end; $$;

-- ---------------------------------------------------------------------------
-- 4. PAYROLL REFRESH — manual sheet edits win; unpriced hours per site
-- ---------------------------------------------------------------------------
create or replace function public.payroll_upsert_employee(
  p_period public.payroll_period, p_employee_id uuid
) returns void language plpgsql
security definer set search_path = public
as $$
declare
  emp record;
  calc jsonb;
  v_pe public.payroll_employee;
  v_pe_id uuid;
  v_site jsonb;
  v_line jsonb;
  v_role_hours numeric;
  v_tier_hours numeric;
  v_site_row jsonb;
  v_key text;
  v_unpriced numeric;
  v_site_name text;
  v_sites jsonb := '{}'::jsonb;   -- coalesced site key → aggregate object
  v_agg jsonb;
begin
  if not public.has_menu_permission('salary_sheet') then raise exception 'Access denied'; end if;

  -- THE SHEET RECORD HAS PRIORITY: a settlement edited by hand in the Salary
  -- Sheet is never recalculated until reset_payroll_employee_auto is used.
  if exists (select 1 from public.payroll_employee pe
             where pe.payroll_period_id = p_period.id
               and pe.employee_id = p_employee_id
               and pe.manually_edited) then
    return;
  end if;

  select e.*, t.name as trade_name into emp
  from public.employee e left join public.trades t on t.id = e.trade_id
  where e.id = p_employee_id and e.status <> 'deleted';
  if emp.id is null then return; end if;

  calc := public.calculate_employee_payroll(p_employee_id, p_period.year, p_period.month);

  -- aggregate lines into site buckets
  for v_line in select * from jsonb_array_elements(calc->'lines') loop
    v_key := coalesce(v_line->>'site_id', '__none__');
    v_agg := v_sites->v_key;
    if v_agg is null then
      v_agg := jsonb_build_object(
        'site_id', (v_line->'site_id'),
        'site_name', v_line->>'site_name',
        'total_hours', 0, 'below_threshold_hours', 0, 'qualified_hours', 0,
        'standard_hours', 0, 'team_leader_hours', 0, 'supervisor_hours', 0,
        'gross_salary', 0, 'has_missing_rate', false);
    end if;
    v_agg := jsonb_set(v_agg, '{total_hours}',
      to_jsonb(round(((v_agg->>'total_hours')::numeric + (v_line->>'hours')::numeric), 2)));
    v_tier_hours := (v_line->>'hours')::numeric;
    v_agg := jsonb_set(v_agg, array[(v_line->>'experience_tier') || '_hours'],
      to_jsonb(round(((v_agg->((v_line->>'experience_tier') || '_hours'))::numeric + v_tier_hours), 2)));
    v_role_hours := (v_agg->((v_line->>'salary_role') || '_hours'))::numeric + v_tier_hours;
    v_agg := jsonb_set(v_agg, array[(v_line->>'salary_role') || '_hours'], to_jsonb(round(v_role_hours, 2)));
    v_agg := jsonb_set(v_agg, '{gross_salary}',
      to_jsonb(round(((v_agg->>'gross_salary')::numeric + (v_line->>'gross_amount')::numeric), 2)));
    v_sites := jsonb_set(v_sites, array[v_key], v_agg);
  end loop;

  -- unpriced hours (no trade / no effective rate) belong to the site where
  -- they were WORKED; only hours with no site at all land in "No site".
  -- An employee who moved mid-month therefore appears at every site they
  -- worked at, with the hours of that site.
  for v_key in select jsonb_object_keys(calc->'unassigned_sites') loop
    v_unpriced := (calc->'unassigned_sites'->>v_key)::numeric;
    v_agg := v_sites->v_key;
    if v_agg is null then
      if v_key = '__none__' then
        v_agg := jsonb_build_object('site_id', null, 'site_name', 'No site',
          'total_hours', 0, 'below_threshold_hours', 0, 'qualified_hours', 0,
          'standard_hours', 0, 'team_leader_hours', 0, 'supervisor_hours', 0,
          'gross_salary', 0, 'has_missing_rate', false);
      else
        select coalesce(s.name, 'No site') into v_site_name
        from public.site s where s.id = v_key::uuid;
        v_agg := jsonb_build_object('site_id', to_jsonb(v_key::uuid),
          'site_name', coalesce(v_site_name, 'No site'),
          'total_hours', 0, 'below_threshold_hours', 0, 'qualified_hours', 0,
          'standard_hours', 0, 'team_leader_hours', 0, 'supervisor_hours', 0,
          'gross_salary', 0, 'has_missing_rate', false);
      end if;
    end if;
    v_agg := jsonb_set(v_agg, '{total_hours}',
      to_jsonb(round(((v_agg->>'total_hours')::numeric + v_unpriced), 2)));
    v_sites := jsonb_set(v_sites, array[v_key], v_agg);
  end loop;

  for v_key in select jsonb_object_keys(calc->'unrated_sites') loop
    v_unpriced := (calc->'unrated_sites'->>v_key)::numeric;
    v_agg := v_sites->v_key;
    if v_agg is null then
      if v_key = '__none__' then
        v_agg := jsonb_build_object('site_id', null, 'site_name', 'No site',
          'total_hours', 0, 'below_threshold_hours', 0, 'qualified_hours', 0,
          'standard_hours', 0, 'team_leader_hours', 0, 'supervisor_hours', 0,
          'gross_salary', 0, 'has_missing_rate', false);
      else
        select coalesce(s.name, 'No site') into v_site_name
        from public.site s where s.id = v_key::uuid;
        v_agg := jsonb_build_object('site_id', to_jsonb(v_key::uuid),
          'site_name', coalesce(v_site_name, 'No site'),
          'total_hours', 0, 'below_threshold_hours', 0, 'qualified_hours', 0,
          'standard_hours', 0, 'team_leader_hours', 0, 'supervisor_hours', 0,
          'gross_salary', 0, 'has_missing_rate', false);
      end if;
    end if;
    v_agg := jsonb_set(v_agg, '{total_hours}',
      to_jsonb(round(((v_agg->>'total_hours')::numeric + v_unpriced), 2)));
    v_agg := jsonb_set(v_agg, '{has_missing_rate}', 'true');
    v_sites := jsonb_set(v_sites, array[v_key], v_agg);
  end loop;

  -- upsert the employee settlement row (adjustments preserved)
  insert into public.payroll_employee (
    payroll_period_id, employee_id,
    opening_lifetime_hours, closing_lifetime_hours,
    total_hours, unrated_hours, unassigned_hours, gross_salary,
    trade_id_snapshot, salary_role_snapshot, net_salary
  ) values (
    p_period.id, p_employee_id,
    (calc->>'opening_lifetime_hours')::numeric, (calc->>'closing_lifetime_hours')::numeric,
    (calc->>'total_hours')::numeric,
    (calc->>'unrated_hours')::numeric, (calc->>'unassigned_hours')::numeric,
    (calc->>'gross_salary')::numeric,
    emp.trade_id, emp.salary_role,
    (calc->>'gross_salary')::numeric
  )
  on conflict (payroll_period_id, employee_id) do update set
    opening_lifetime_hours = excluded.opening_lifetime_hours,
    closing_lifetime_hours = excluded.closing_lifetime_hours,
    total_hours            = excluded.total_hours,
    unrated_hours          = excluded.unrated_hours,
    unassigned_hours       = excluded.unassigned_hours,
    gross_salary           = excluded.gross_salary,
    trade_id_snapshot      = excluded.trade_id_snapshot,
    salary_role_snapshot   = excluded.salary_role_snapshot,
    net_salary             = excluded.gross_salary
                              - public.payroll_employee.advance
                              - public.payroll_employee.deduction,
    updated_at             = now()
  returning * into v_pe;
  v_pe_id := v_pe.id;

  -- refresh the pure-calculation children (site rows + lines)
  delete from public.payroll_employee_site where payroll_employee_id = v_pe_id;
  delete from public.payroll_salary_line  where payroll_employee_id = v_pe_id;

  for v_key in select jsonb_object_keys(v_sites) loop
    v_site_row := v_sites->v_key;
    insert into public.payroll_employee_site (
      payroll_employee_id, site_id, site_name_snapshot,
      total_hours, below_threshold_hours, qualified_hours,
      standard_hours, team_leader_hours, supervisor_hours,
      gross_salary, has_missing_rate, calculation_details
    ) values (
      v_pe_id,
      nullif(v_key, '__none__')::uuid,
      v_site_row->>'site_name',
      (v_site_row->>'total_hours')::numeric,
      (v_site_row->>'below_threshold_hours')::numeric,
      (v_site_row->>'qualified_hours')::numeric,
      (v_site_row->>'standard_hours')::numeric,
      (v_site_row->>'team_leader_hours')::numeric,
      (v_site_row->>'supervisor_hours')::numeric,
      (v_site_row->>'gross_salary')::numeric,
      coalesce((v_site_row->>'has_missing_rate')::boolean, false),
      v_site_row
    );
  end loop;

  for v_line in select * from jsonb_array_elements(calc->'lines') loop
    insert into public.payroll_salary_line (
      payroll_employee_id, site_id, site_name_snapshot, attendance_date,
      trade_id, trade_name_snapshot, salary_role_snapshot, experience_tier,
      hours, hourly_rate, gross_amount
    ) values (
      v_pe_id,
      (v_line->>'site_id')::uuid,
      v_line->>'site_name',
      (v_line->>'date')::date,
      (v_line->>'trade_id')::uuid,
      v_line->>'trade_name',
      v_line->>'salary_role',
      v_line->>'experience_tier',
      (v_line->>'hours')::numeric,
      (v_line->>'hourly_rate')::numeric,
      (v_line->>'gross_amount')::numeric
    );
  end loop;
end; $$;

-- ---------------------------------------------------------------------------
-- 5. SALARY SHEET READ — expose the manual-edit flags
-- ---------------------------------------------------------------------------
create or replace function public.get_salary_sheet(p_year int, p_month int)
returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_period public.payroll_period;
  v_totals jsonb;
  v_sites jsonb := '[]'::jsonb;
  v_employees jsonb;
  v_audit jsonb;
  v_rows jsonb;
  v_group record;
begin
  if not public.has_menu_permission('salary_sheet') then raise exception 'Access denied'; end if;

  select * into v_period from public.payroll_period
  where year = p_year and month = p_month;
  if v_period.id is null then
    return jsonb_build_object('exists', false, 'period', null, 'totals', null,
                              'sites', '[]'::jsonb, 'employees', '[]'::jsonb, 'audit', '[]'::jsonb);
  end if;

  -- drafts stay live: attendance edits recalculate on every view
  -- (manually edited settlements are skipped inside payroll_upsert_employee)
  if v_period.status = 'draft' then
    perform public.generate_payroll_period(p_year, p_month);
    select * into v_period from public.payroll_period where id = v_period.id;
  end if;

  select jsonb_build_object(
    'employees', count(*),
    'total_hours', round(coalesce(sum(total_hours), 0), 2),
    'gross_salary', round(coalesce(sum(gross_salary), 0), 2),
    'advances', round(coalesce(sum(advance), 0), 2),
    'deductions', round(coalesce(sum(deduction), 0), 2),
    'net_payable', round(coalesce(sum(net_salary), 0), 2),
    'paid_count', count(*) filter (where payment_status = 'paid'),
    'unpaid_count', count(*) filter (where payment_status <> 'paid')
  ) into v_totals
  from public.payroll_employee where payroll_period_id = v_period.id;

  -- site groups (employee × site rows, gross at that site) — keyed by site id,
  -- never by name (two sites may share a name)
  for v_group in
    select s.site_id, s.site_name_snapshot as site_name,
           count(*)::int as employees,
           round(sum(s.total_hours), 2) as total_hours,
           round(sum(s.gross_salary), 2) as gross_salary
    from public.payroll_employee_site s
    join public.payroll_employee pe on pe.id = s.payroll_employee_id
    where pe.payroll_period_id = v_period.id
    group by s.site_id, s.site_name_snapshot
    order by sum(s.gross_salary) desc nulls last
  loop
    select coalesce(jsonb_agg(jsonb_build_object(
      'site_id', r.site_id,
      'site_name', r.site_name_snapshot,
      'total_hours', r.total_hours,
      'below_threshold_hours', r.below_threshold_hours,
      'qualified_hours', r.qualified_hours,
      'standard_hours', r.standard_hours,
      'team_leader_hours', r.team_leader_hours,
      'supervisor_hours', r.supervisor_hours,
      'gross_salary', r.gross_salary,
      'has_missing_rate', r.has_missing_rate,
      'manually_edited', r.manually_edited,
      'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                  'site_id', l.site_id, 'site_name', l.site_name_snapshot,
                  'date', l.attendance_date, 'trade_id', l.trade_id,
                  'trade_name', l.trade_name_snapshot,
                  'salary_role', l.salary_role_snapshot,
                  'experience_tier', l.experience_tier,
                  'hours', l.hours, 'hourly_rate', l.hourly_rate,
                  'gross_amount', l.gross_amount) order by l.attendance_date), '[]'::jsonb)
                from public.payroll_salary_line l
                where l.payroll_employee_id = pe.id
                  and (l.site_id is not distinct from r.site_id)),
      'employee_id', pe.employee_id,
      'full_name', e.full_name,
      'employee_code', e.employee_code,
      'nationality', e.nationality,
      'photo', e.photo,
      'trade_name', t.name,
      'salary_role', pe.salary_role_snapshot
    ) order by e.full_name), '[]'::jsonb) into v_rows
    from public.payroll_employee_site r
    join public.payroll_employee pe on pe.id = r.payroll_employee_id
    join public.employee e on e.id = pe.employee_id
    left join public.trades t on t.id = pe.trade_id_snapshot
    where pe.payroll_period_id = v_period.id
      and (r.site_id is not distinct from v_group.site_id);

    v_sites := v_sites || jsonb_build_object(
      'site_id', v_group.site_id,
      'site_name', v_group.site_name,
      'employees', v_group.employees,
      'total_hours', v_group.total_hours,
      'gross_salary', v_group.gross_salary,
      'rows', v_rows
    );
  end loop;

  -- consolidated per-employee settlements (advance/deduction/net exactly once)
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', pe.id,
    'payroll_period_id', pe.payroll_period_id,
    'employee_id', pe.employee_id,
    'full_name', e.full_name,
    'employee_code', e.employee_code,
    'nationality', e.nationality,
    'photo', e.photo,
    'status', e.status,
    'trade_id', pe.trade_id_snapshot,
    'trade_name', t.name,
    'salary_role', pe.salary_role_snapshot,
    'manually_edited', pe.manually_edited,
    'total_hours', pe.total_hours,
    'opening_lifetime_hours', pe.opening_lifetime_hours,
    'closing_lifetime_hours', pe.closing_lifetime_hours,
    'below_threshold_hours', (select coalesce(sum(s.below_threshold_hours), 0)
                              from public.payroll_employee_site s
                              where s.payroll_employee_id = pe.id),
    'qualified_hours', (select coalesce(sum(s.qualified_hours), 0)
                        from public.payroll_employee_site s
                        where s.payroll_employee_id = pe.id),
    'unrated_hours', pe.unrated_hours,
    'unassigned_hours', pe.unassigned_hours,
    'gross_salary', pe.gross_salary,
    'advance', pe.advance,
    'deduction', pe.deduction,
    'net_salary', pe.net_salary,
    'payment_status', pe.payment_status,
    'paid_at', pe.paid_at,
    'paid_by', pe.paid_by,
    'paid_by_name', (select coalesce(name, email) from public.profiles where id = pe.paid_by),
    'notes', pe.notes,
    'sites', (select coalesce(jsonb_agg(jsonb_build_object(
                'site_id', s.site_id, 'site_name', s.site_name_snapshot,
                'total_hours', s.total_hours,
                'below_threshold_hours', s.below_threshold_hours,
                'qualified_hours', s.qualified_hours,
                'standard_hours', s.standard_hours,
                'team_leader_hours', s.team_leader_hours,
                'supervisor_hours', s.supervisor_hours,
                'gross_salary', s.gross_salary,
                'has_missing_rate', s.has_missing_rate,
                'manually_edited', s.manually_edited,
                'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                            'site_id', l.site_id, 'site_name', l.site_name_snapshot,
                            'date', l.attendance_date, 'trade_id', l.trade_id,
                            'trade_name', l.trade_name_snapshot,
                            'salary_role', l.salary_role_snapshot,
                            'experience_tier', l.experience_tier,
                            'hours', l.hours, 'hourly_rate', l.hourly_rate,
                            'gross_amount', l.gross_amount) order by l.attendance_date), '[]'::jsonb)
                          from public.payroll_salary_line l
                          where l.payroll_employee_id = pe.id
                            and (l.site_id is not distinct from s.site_id))
              ) order by s.gross_salary desc), '[]'::jsonb)
              from public.payroll_employee_site s where s.payroll_employee_id = pe.id)
  ) order by e.full_name), '[]'::jsonb) into v_employees
  from public.payroll_employee pe
  join public.employee e on e.id = pe.employee_id
  left join public.trades t on t.id = pe.trade_id_snapshot
  where pe.payroll_period_id = v_period.id;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', a.id, 'action', a.action, 'actor_name', a.actor_name,
    'details', a.details, 'created_at', a.created_at
  ) order by a.created_at desc), '[]'::jsonb) into v_audit
  from public.payroll_audit_log a where a.period_id = v_period.id;

  return jsonb_build_object(
    'exists', true,
    'period', jsonb_build_object(
      'id', v_period.id, 'year', v_period.year, 'month', v_period.month,
      'status', v_period.status, 'created_by', v_period.created_by,
      'finalized_by', v_period.finalized_by, 'finalized_at', v_period.finalized_at,
      'created_at', v_period.created_at),
    'totals', v_totals,
    'sites', v_sites,
    'employees', v_employees,
    'audit', v_audit
  );
end; $$;

-- ---------------------------------------------------------------------------
-- 6. SALARY SHEET EDITING
--     THE SHEET RECORD HAS PRIORITY over other stored data: values edited
--     here overwrite the stored data and are never touched by the automatic
--     recalculation (until reset_payroll_employee_auto).
-- ---------------------------------------------------------------------------

-- the assignment helper is also used from the Salary Sheet (salary_sheet
-- permission), not only from the employee form (employees permission)
create or replace function public.apply_employee_assignment(
  p_employee_id uuid, p_trade_id uuid, p_salary_role text, p_eff date
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare v_cap date;
begin
  if not public.has_menu_permission('employees')
     and not public.has_menu_permission('salary_sheet') then
    raise exception 'Access denied';
  end if;

  delete from public.employee_salary_assignment
    where employee_id = p_employee_id and effective_from = p_eff;

  select min(effective_from) - 1 into v_cap
  from public.employee_salary_assignment
  where employee_id = p_employee_id and effective_from > p_eff;

  update public.employee_salary_assignment
    set effective_to = p_eff - 1
    where employee_id = p_employee_id
      and effective_from < p_eff
      and (effective_to is null or effective_to >= p_eff);

  if p_trade_id is not null then
    if not exists (select 1 from public.trades where id = p_trade_id) then
      raise exception 'Trade not found';
    end if;
    insert into public.employee_salary_assignment (
      employee_id, trade_id, salary_role, effective_from, effective_to, created_by
    ) values (
      p_employee_id, p_trade_id, p_salary_role, p_eff, v_cap, auth.uid()
    );
  end if;
end; $$;

-- Update one employee's Salary Sheet row.
--   p_payload:
--   {
--     "payroll_employee_id": "<uuid>",          (required)
--     "trade_id": "<uuid>" | null,              (present → overwrite the stored trade)
--     "advance": 500, "deduction": 100,         (optional, >= 0)
--     "notes": "text" | null,                   (optional)
--     "sites": [                                (optional — manual overrides)
--       {"site_id": "<uuid>"|null, "total_hours": 176,
--        "hourly_rate": 8.5, "gross_salary": 1496}
--     ]
--   }
-- Rules:
--   • paid employees are protected (reopen the payroll first);
--   • a trade change overwrites employee.trade_id and the assignment history
--     from the 1st of the payroll month (the whole month prices at the new
--     trade) and re-prices the employee automatically when no manual site
--     values exist;
--   • any manual site override marks the settlement manually_edited — the
--     sheet record then wins over every recalculation.
create or replace function public.update_salary_sheet_row(p_payload jsonb)
returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_payload jsonb := case when jsonb_typeof(p_payload) = 'string'
                          then (p_payload #>> '{}')::jsonb else p_payload end;
  v_pe_id uuid;
  v_pe public.payroll_employee;
  v_period public.payroll_period;
  v_emp public.employee;
  v_emp_name text;
  v_trade_id uuid;
  v_trade_name text;
  v_has_trade_change boolean := false;
  v_was_manual boolean;
  v_month_start date;
  v_sites jsonb;
  v_site jsonb;
  v_site_key text;
  v_row public.payroll_employee_site;
  v_hours numeric;
  v_gross numeric;
  v_rate numeric;
  v_total numeric;
  v_gross_total numeric;
  v_advance numeric;
  v_deduction numeric;
  v_notes text;
  v_actor text;
  v_details text := '';
begin
  if not public.has_menu_permission('salary_sheet') then raise exception 'Access denied'; end if;
  if v_payload is null or jsonb_typeof(v_payload) <> 'object' then
    raise exception 'Invalid payload — expected a JSON object';
  end if;

  v_pe_id := nullif(v_payload->>'payroll_employee_id', '')::uuid;
  if v_pe_id is null then raise exception 'payroll_employee_id is required'; end if;

  select * into v_pe from public.payroll_employee where id = v_pe_id;
  if v_pe.id is null then raise exception 'Payroll employee not found'; end if;
  if v_pe.payment_status = 'paid' then
    raise exception 'This employee is already marked paid — reopen the payroll to correct it';
  end if;

  select * into v_period from public.payroll_period where id = v_pe.payroll_period_id;
  select * into v_emp from public.employee where id = v_pe.employee_id;
  if v_emp.id is null then raise exception 'Employee not found'; end if;
  v_emp_name := v_emp.full_name;
  v_month_start := make_date(v_period.year, v_period.month, 1);
  v_was_manual := v_pe.manually_edited;

  -- 1. trade picked in the sheet → OVERWRITE the stored trade + assignment
  if v_payload ? 'trade_id' then
    v_trade_id := nullif(v_payload->>'trade_id', '')::uuid;
    if v_trade_id is not null then
      select name into v_trade_name from public.trades where id = v_trade_id;
      if v_trade_name is null then raise exception 'Trade not found'; end if;
    end if;
    if v_trade_id is distinct from v_emp.trade_id then
      v_has_trade_change := true;
      -- the new trade applies from the 1st of this payroll month
      perform public.apply_employee_assignment(
        v_emp.id, v_trade_id, coalesce(v_emp.salary_role, 'standard'), v_month_start);
      update public.employee
        set trade_id = v_trade_id, updated_at = now()
        where id = v_emp.id;
      update public.payroll_employee
        set trade_id_snapshot = v_trade_id, updated_at = now()
        where id = v_pe_id;
      -- refresh the employee row so later steps see the NEW trade
      select * into v_emp from public.employee where id = v_pe.employee_id;
      v_details := v_details || 'trade → ' || coalesce(v_trade_name, 'no trade') || '; ';
    end if;
  end if;

  -- 2. manual site overrides — the sheet record wins
  if v_payload ? 'sites' then
    v_sites := v_payload->'sites';
    if jsonb_typeof(v_sites) = 'string' then v_sites := (v_sites #>> '{}')::jsonb; end if;
    if v_sites is null or jsonb_typeof(v_sites) <> 'array' then
      raise exception 'sites must be a JSON array';
    end if;

    for v_site in select * from jsonb_array_elements(v_sites) loop
      v_site_key := coalesce(v_site->>'site_id', '');
      if v_site_key = '' then
        select * into v_row from public.payroll_employee_site
          where payroll_employee_id = v_pe_id and site_id is null;
      else
        select * into v_row from public.payroll_employee_site
          where payroll_employee_id = v_pe_id and site_id = v_site_key::uuid;
      end if;
      -- `not found` (not v_row.id) — a failed select into a row variable keeps
      -- the PREVIOUS loop iteration's value, which would update the wrong site
      if not found then
        raise exception 'Site row "%" not found for this employee', coalesce(nullif(v_site_key, ''), 'No site');
      end if;

      v_hours := round(coalesce(nullif(v_site->>'total_hours', '')::numeric, v_row.total_hours), 2);
      v_gross := round(coalesce(nullif(v_site->>'gross_salary', '')::numeric, v_row.gross_salary), 2);
      v_rate  := nullif(v_site->>'hourly_rate', '')::numeric;
      if v_hours < 0 or v_gross < 0 then
        raise exception 'Hours and gross must be 0 or more';
      end if;

      update public.payroll_employee_site set
        total_hours      = v_hours,
        gross_salary     = v_gross,
        has_missing_rate = false,
        manually_edited = true,
        calculation_details = coalesce(calculation_details, '{}'::jsonb)
                              || jsonb_build_object('manual', true, 'manual_rate', v_rate)
      where id = v_row.id;

      -- the site's rate lines collapse into ONE manual line
      delete from public.payroll_salary_line
        where payroll_employee_id = v_pe_id
          and site_id is not distinct from v_row.site_id;

      if v_hours > 0 then
        if v_rate is null then
          v_rate := round(v_gross / v_hours, 2);
        end if;
        insert into public.payroll_salary_line (
          payroll_employee_id, site_id, site_name_snapshot, attendance_date,
          trade_id, trade_name_snapshot, salary_role_snapshot, experience_tier,
          hours, hourly_rate, gross_amount
        ) values (
          v_pe_id, v_row.site_id, v_row.site_name_snapshot, v_month_start,
          v_emp.trade_id,
          coalesce((select name from public.trades where id = v_emp.trade_id), 'No trade'),
          coalesce(v_emp.salary_role, 'standard'), 'manual',
          v_hours, round(v_rate, 2), v_gross
        );
      end if;
    end loop;

    -- settlement totals = sum over ALL site rows (manual + automatic)
    select coalesce(sum(total_hours), 0), coalesce(sum(gross_salary), 0)
      into v_total, v_gross_total
    from public.payroll_employee_site where payroll_employee_id = v_pe_id;

    update public.payroll_employee set
      total_hours      = round(v_total, 2),
      gross_salary     = round(v_gross_total, 2),
      unrated_hours    = 0,
      unassigned_hours = 0,
      manually_edited  = true,
      updated_at       = now()
    where id = v_pe_id;
    v_details := v_details || 'manual site values; ';
  end if;

  -- 3. trade change without manual values → re-price the month automatically
  if v_has_trade_change and not (v_payload ? 'sites') then
    if not v_was_manual then
      perform public.payroll_upsert_employee(v_period, v_pe.employee_id);
      v_details := v_details || 'recalculated; ';
    else
      -- manual values exist: keep them, only refresh the trade snapshot
      update public.payroll_employee set
        trade_id_snapshot    = v_emp.trade_id,
        salary_role_snapshot = coalesce(v_emp.salary_role, 'standard'),
        updated_at           = now()
      where id = v_pe_id;
    end if;
  end if;

  -- 4. settlement adjustments (advance / deduction / notes)
  if v_payload ? 'advance' or v_payload ? 'deduction' or v_payload ? 'notes' then
    select * into v_pe from public.payroll_employee where id = v_pe_id;
    v_advance   := coalesce(nullif(v_payload->>'advance', '')::numeric, v_pe.advance);
    v_deduction := coalesce(nullif(v_payload->>'deduction', '')::numeric, v_pe.deduction);
    if v_payload ? 'notes' then
      v_notes := nullif(btrim(coalesce(v_payload->>'notes', '')), '');
    else
      v_notes := v_pe.notes;
    end if;
    if v_advance < 0 or v_deduction < 0 then
      raise exception 'Advance and deduction must be 0 or more';
    end if;
    update public.payroll_employee set
      advance    = round(v_advance, 2),
      deduction  = round(v_deduction, 2),
      notes      = v_notes,
      updated_at = now()
    where id = v_pe_id;
    v_details := v_details || 'settlement; ';
  end if;

  -- net is always gross − advance − deduction
  update public.payroll_employee set
    net_salary = round(gross_salary - advance - deduction, 2),
    updated_at = now()
  where id = v_pe_id;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();
  if v_details = '' then v_details := 'no changes'; end if;
  insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
  values (v_period.id, 'manual_edit', auth.uid(), v_actor,
          'Salary sheet row of ' || v_emp_name || ' edited: ' || rtrim(v_details, '; '));

  return jsonb_build_object('ok', true);
end; $$;

-- Return an employee's settlement to automatic calculation (draft periods).
create or replace function public.reset_payroll_employee_auto(p_payroll_employee_id uuid)
returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_pe public.payroll_employee;
  v_period public.payroll_period;
  v_actor text;
begin
  if not public.has_menu_permission('salary_sheet') then raise exception 'Access denied'; end if;
  select * into v_pe from public.payroll_employee where id = p_payroll_employee_id;
  if v_pe.id is null then raise exception 'Payroll employee not found'; end if;

  select * into v_period from public.payroll_period where id = v_pe.payroll_period_id;
  if v_period.status = 'finalized' then
    raise exception 'Reopen the finalized payroll before resetting to automatic calculation';
  end if;

  update public.payroll_employee set manually_edited = false, updated_at = now()
    where id = p_payroll_employee_id;
  perform public.payroll_upsert_employee(v_period, v_pe.employee_id);

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();
  insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
  values (v_period.id, 'reset_auto', auth.uid(), v_actor,
          'Salary sheet row of employee ' || v_pe.employee_id || ' returned to automatic calculation');
end; $$;

-- ---------------------------------------------------------------------------
-- 7. REALTIME — publish the sheet detail tables
-- ---------------------------------------------------------------------------
do $$ begin
  alter publication supabase_realtime add table public.payroll_employee_site;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.payroll_salary_line;
exception when duplicate_object then null; end $$;


-- ============================================================================
-- 20261104 — Payroll page + Idle Employees restructure (latest version of
-- the functions below overrides earlier definitions above)
-- ============================================================================
-- ============================================================================
-- PULSE Workforce OS — 20261104: Payroll page + Idle Employees restructure
-- ----------------------------------------------------------------------------
-- The Salary Sheet stays the single source of truth for salary CALCULATION.
-- A new consolidated Payroll page (menu key: payroll) renders one row per
-- employee from the SAME get_salary_sheet data — no second salary engine.
--
-- This migration:
--   1. get_salary_sheet
--        • permission: salary_sheet OR payroll (the Payroll page reuses it)
--        • normal site groups exclude the "no site" bucket
--        • new "Idle Employees" group, ALWAYS LAST: employees whose current
--          site is empty (synthetic 0/0 rows when they have no unassigned
--          hours) + every employee with unassigned/unrated (no-site) hours.
--          Historical attendance keeps its original site attribution.
--        • per-employee qualification fields for the Payroll hours tooltip:
--          join_date, six_month_date, threshold_date (1,000-hour crossing).
--   2. Permission leniency (salary_sheet OR payroll) for the shared engine:
--        calculate_employee_payroll, payroll_upsert_employee,
--        generate_payroll_period, update_payroll_adjustment,
--        mark_employee_salary_paid.
--   3. NEW unmark_employee_salary_paid — revert a payment. Super admin only,
--      reason mandatory, audited.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. calculate_employee_payroll — permission: salary_sheet OR payroll
--    (body otherwise identical to 20261103)
-- ---------------------------------------------------------------------------
create or replace function public.calculate_employee_payroll(
  p_employee_id uuid, p_year int, p_month int
) returns jsonb language plpgsql stable
security definer set search_path = public
as $$
declare
  emp record;
  v_month_start date := make_date(p_year, p_month, 1);
  v_month_end   date := (make_date(p_year, p_month, 1) + interval '1 month' - interval '1 day')::date;
  v_six_month date;
  v_cum numeric;              -- lifetime hours BEFORE the current record
  v_opening numeric;
  v_total_hours numeric := 0;
  v_opening_lifetime numeric := 0;
  v_closing_lifetime numeric := 0;
  v_b numeric; v_q numeric;   -- below-threshold / qualified hours of the record
  v_day_qualified boolean;
  v_rate numeric;
  v_assignment jsonb;
  v_trade_id uuid; v_role text; v_trade_name text;
  v_site_id uuid; v_site_name text;
  r record;
  v_lines jsonb := '[]'::jsonb;
  v_line jsonb;
  v_unrated numeric := 0;
  v_unassigned numeric := 0;
  v_gross numeric := 0;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;

  select e.* into emp from public.employee e
  where e.id = p_employee_id and e.status <> 'deleted';
  if emp.id is null then raise exception 'Employee not found'; end if;

  v_opening := coalesce(emp.opening_hours, 0);
  v_six_month := (coalesce(emp.join_date, emp.created_at::date) + interval '6 months')::date;
  v_cum := v_opening;

  for r in
    select a.date, a.hours, public.emp_site_on_date(p_employee_id, a.date) as site_id
    from public.attendance a
    where a.employee_id = p_employee_id
      and not a.is_hidden
      and a.hours is not null and a.hours > 0
      and a.date <= v_month_end          -- history after the month cannot affect cumulation
    order by a.date
  loop
    -- resolve trade & role for THAT date (effective-dated, historical)
    v_assignment := public.emp_trade_on_date(p_employee_id, r.date);
    v_trade_id := (v_assignment->>'trade_id')::uuid;
    v_role     := v_assignment->>'salary_role';

    -- tier split at the qualification point
    --   • whole-day qualified on/after the six-month anniversary (start of day)
    --   • mid-record split when the 1,000-hour threshold is crossed
    --   • already >= 1,000 cumulative (incl. opening) → qualified
    v_day_qualified := (r.date >= v_six_month) or (v_cum >= 1000);
    if v_day_qualified then
      v_b := 0; v_q := r.hours;
    elsif v_cum + r.hours >= 1000 then
      v_b := 1000 - v_cum;                -- hours still below the threshold
      v_q := r.hours - v_b;               -- remainder at the qualified rate
    else
      v_b := r.hours; v_q := 0;
    end if;
    v_cum := v_cum + r.hours;

    if r.date < v_month_start then
      v_opening_lifetime := v_cum;        -- lifetime balance entering the month
    else
      v_total_hours := v_total_hours + r.hours;
      v_closing_lifetime := v_cum;

      if v_trade_id is null then
        v_unassigned := v_unassigned + r.hours;
      else
        select name into v_trade_name from public.trades where id = v_trade_id;
        select coalesce(s.name, 'No site') into v_site_name
        from public.site s where s.id = r.site_id;
        -- below-threshold segment
        if v_b > 0 then
          v_rate := public.trade_rate_on(v_trade_id, v_role, 'below_threshold', r.date);
          if v_rate is null then v_unrated := v_unrated + v_b;
          else
            v_line := jsonb_build_object(
              'site_id', r.site_id, 'site_name', v_site_name, 'date', r.date,
              'trade_id', v_trade_id, 'trade_name', v_trade_name,
              'salary_role', v_role, 'experience_tier', 'below_threshold',
              'hours', round(v_b, 2), 'hourly_rate', v_rate,
              'gross_amount', round(v_b * v_rate, 2));
            v_lines := v_lines || v_line;
            v_gross := v_gross + (v_line->>'gross_amount')::numeric;
          end if;
        end if;
        -- qualified segment
        if v_q > 0 then
          v_rate := public.trade_rate_on(v_trade_id, v_role, 'qualified', r.date);
          if v_rate is null then v_unrated := v_unrated + v_q;
          else
            v_line := jsonb_build_object(
              'site_id', r.site_id, 'site_name', v_site_name, 'date', r.date,
              'trade_id', v_trade_id, 'trade_name', v_trade_name,
              'salary_role', v_role, 'experience_tier', 'qualified',
              'hours', round(v_q, 2), 'hourly_rate', v_rate,
              'gross_amount', round(v_q * v_rate, 2));
            v_lines := v_lines || v_line;
            v_gross := v_gross + (v_line->>'gross_amount')::numeric;
          end if;
        end if;
      end if;
    end if;
  end loop;

  if v_opening_lifetime = 0 then v_opening_lifetime := v_opening; end if;
  if v_closing_lifetime = 0 then v_closing_lifetime := v_opening_lifetime; end if;

  return jsonb_build_object(
    'employee_id',              p_employee_id,
    'total_hours',              round(v_total_hours, 2),
    'opening_lifetime_hours',   round(v_opening_lifetime, 2),
    'closing_lifetime_hours',   round(v_closing_lifetime, 2),
    'below_threshold_hours',    0,  -- filled by the aggregates below
    'qualified_hours',          0,
    'unrated_hours',            round(v_unrated, 2),
    'unassigned_hours',         round(v_unassigned, 2),
    'gross_salary',             round(v_gross, 2),
    'lines',                    v_lines
  );
end; $$;

-- ---------------------------------------------------------------------------
-- 2. payroll_upsert_employee — permission: salary_sheet OR payroll
--    (body otherwise identical to 20261103)
-- ---------------------------------------------------------------------------
create or replace function public.payroll_upsert_employee(
  p_period public.payroll_period, p_employee_id uuid
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  emp record;
  calc jsonb;
  v_pe public.payroll_employee;
  v_pe_id uuid;
  v_site jsonb;
  v_line jsonb;
  v_role_hours numeric;
  v_tier_hours numeric;
  v_site_row jsonb;
  v_key text;
  v_sites jsonb := '{}'::jsonb;   -- coalesced site key → aggregate object
  v_agg jsonb;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;

  select e.*, t.name as trade_name into emp
  from public.employee e left join public.trades t on t.id = e.trade_id
  where e.id = p_employee_id and e.status <> 'deleted';
  if emp.id is null then return; end if;

  calc := public.calculate_employee_payroll(p_employee_id, p_period.year, p_period.month);

  -- aggregate lines into site buckets
  for v_line in select * from jsonb_array_elements(calc->'lines') loop
    v_key := coalesce(v_line->>'site_id', '__none__');
    v_agg := v_sites->v_key;
    if v_agg is null then
      v_agg := jsonb_build_object(
        'site_id', (v_line->'site_id'),
        'site_name', v_line->>'site_name',
        'total_hours', 0, 'below_threshold_hours', 0, 'qualified_hours', 0,
        'standard_hours', 0, 'team_leader_hours', 0, 'supervisor_hours', 0,
        'gross_salary', 0, 'has_missing_rate', false);
    end if;
    v_agg := jsonb_set(v_agg, '{total_hours}',
      to_jsonb(round(((v_agg->>'total_hours')::numeric + (v_line->>'hours')::numeric), 2)));
    v_tier_hours := (v_line->>'hours')::numeric;
    v_agg := jsonb_set(v_agg, array[(v_line->>'experience_tier') || '_hours'],
      to_jsonb(round(((v_agg->((v_line->>'experience_tier') || '_hours'))::numeric + v_tier_hours), 2)));
    v_role_hours := (v_agg->((v_line->>'salary_role') || '_hours'))::numeric + v_tier_hours;
    v_agg := jsonb_set(v_agg, array[(v_line->>'salary_role') || '_hours'], to_jsonb(round(v_role_hours, 2)));
    v_agg := jsonb_set(v_agg, '{gross_salary}',
      to_jsonb(round(((v_agg->>'gross_salary')::numeric + (v_line->>'gross_amount')::numeric), 2)));
    v_sites := jsonb_set(v_sites, array[v_key], v_agg);
  end loop;

  -- unassigned/unrated hours still appear under "No site" so hours reconcile
  if (calc->>'unassigned_hours')::numeric > 0 or (calc->>'unrated_hours')::numeric > 0 then
    v_agg := v_sites->'__none__';
    if v_agg is null then
      v_agg := jsonb_build_object(
        'site_id', null, 'site_name', 'No site',
        'total_hours', 0, 'below_threshold_hours', 0, 'qualified_hours', 0,
        'standard_hours', 0, 'team_leader_hours', 0, 'supervisor_hours', 0,
        'gross_salary', 0, 'has_missing_rate', false);
    end if;
    v_agg := jsonb_set(v_agg, '{total_hours}', to_jsonb(round(
      (v_agg->>'total_hours')::numeric + (calc->>'unassigned_hours')::numeric + (calc->>'unrated_hours')::numeric, 2)));
    if (calc->>'unrated_hours')::numeric > 0 then
      v_agg := jsonb_set(v_agg, '{has_missing_rate}', 'true');
    end if;
    v_sites := jsonb_set(v_sites, array['__none__'], v_agg);
  end if;

  -- upsert the employee settlement row (adjustments preserved)
  insert into public.payroll_employee (
    payroll_period_id, employee_id,
    opening_lifetime_hours, closing_lifetime_hours,
    total_hours, unrated_hours, unassigned_hours, gross_salary,
    trade_id_snapshot, salary_role_snapshot, net_salary
  ) values (
    p_period.id, p_employee_id,
    (calc->>'opening_lifetime_hours')::numeric, (calc->>'closing_lifetime_hours')::numeric,
    (calc->>'total_hours')::numeric,
    (calc->>'unrated_hours')::numeric, (calc->>'unassigned_hours')::numeric,
    (calc->>'gross_salary')::numeric,
    emp.trade_id, emp.salary_role,
    (calc->>'gross_salary')::numeric
  )
  on conflict (payroll_period_id, employee_id) do update set
    opening_lifetime_hours = excluded.opening_lifetime_hours,
    closing_lifetime_hours = excluded.closing_lifetime_hours,
    total_hours            = excluded.total_hours,
    unrated_hours          = excluded.unrated_hours,
    unassigned_hours       = excluded.unassigned_hours,
    gross_salary           = excluded.gross_salary,
    trade_id_snapshot      = excluded.trade_id_snapshot,
    salary_role_snapshot   = excluded.salary_role_snapshot,
    net_salary             = excluded.gross_salary
                              - public.payroll_employee.advance
                              - public.payroll_employee.deduction,
    updated_at             = now()
  returning * into v_pe;
  v_pe_id := v_pe.id;

  -- refresh the pure-calculation children (site rows + lines)
  delete from public.payroll_employee_site where payroll_employee_id = v_pe_id;
  delete from public.payroll_salary_line  where payroll_employee_id = v_pe_id;

  for v_key in select jsonb_object_keys(v_sites) loop
    v_site_row := v_sites->v_key;
    insert into public.payroll_employee_site (
      payroll_employee_id, site_id, site_name_snapshot,
      total_hours, below_threshold_hours, qualified_hours,
      standard_hours, team_leader_hours, supervisor_hours,
      gross_salary, has_missing_rate, calculation_details
    ) values (
      v_pe_id,
      nullif(v_key, '__none__')::uuid,
      v_site_row->>'site_name',
      (v_site_row->>'total_hours')::numeric,
      (v_site_row->>'below_threshold_hours')::numeric,
      (v_site_row->>'qualified_hours')::numeric,
      (v_site_row->>'standard_hours')::numeric,
      (v_site_row->>'team_leader_hours')::numeric,
      (v_site_row->>'supervisor_hours')::numeric,
      (v_site_row->>'gross_salary')::numeric,
      coalesce((v_site_row->>'has_missing_rate')::boolean, false),
      v_site_row
    );
  end loop;

  for v_line in select * from jsonb_array_elements(calc->'lines') loop
    insert into public.payroll_salary_line (
      payroll_employee_id, site_id, site_name_snapshot, attendance_date,
      trade_id, trade_name_snapshot, salary_role_snapshot, experience_tier,
      hours, hourly_rate, gross_amount
    ) values (
      v_pe_id,
      (v_line->>'site_id')::uuid,
      v_line->>'site_name',
      (v_line->>'date')::date,
      (v_line->>'trade_id')::uuid,
      v_line->>'trade_name',
      v_line->>'salary_role',
      v_line->>'experience_tier',
      (v_line->>'hours')::numeric,
      (v_line->>'hourly_rate')::numeric,
      (v_line->>'gross_amount')::numeric
    );
  end loop;
end; $$;

-- ---------------------------------------------------------------------------
-- 3. generate_payroll_period — permission: salary_sheet OR payroll
-- ---------------------------------------------------------------------------
create or replace function public.generate_payroll_period(p_year int, p_month int)
returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_period public.payroll_period;
  v_month_end date := (make_date(p_year, p_month, 1) + interval '1 month' - interval '1 day')::date;
  v_emp record;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;

  insert into public.payroll_period (year, month, created_by)
  values (p_year, p_month, auth.uid())
  on conflict (year, month) do update set year = public.payroll_period.year
  returning * into v_period;

  if v_period.status = 'finalized' then
    raise exception 'Payroll for %/% is finalized — reopen it (with a reason) before regenerating', p_year, p_month;
  end if;

  for v_emp in
    select e.id from public.employee e
    where e.status <> 'deleted'
      and coalesce(e.join_date, e.created_at::date) <= v_month_end
    order by e.created_at
  loop
    perform public.payroll_upsert_employee(v_period, v_emp.id);
  end loop;

  -- drop employees that left the scope (e.g. hard-deleted since last generate)
  delete from public.payroll_employee pe
  where pe.payroll_period_id = v_period.id
    and (pe.employee_id is null or not exists (
      select 1 from public.employee e
      where e.id = pe.employee_id and e.status <> 'deleted'));

  return jsonb_build_object('id', v_period.id, 'year', v_period.year,
    'month', v_period.month, 'status', v_period.status);
end; $$;

-- ---------------------------------------------------------------------------
-- 4. update_payroll_adjustment — permission: salary_sheet OR payroll
--    (advances/deductions are now administered on the Payroll page)
-- ---------------------------------------------------------------------------
create or replace function public.update_payroll_adjustment(
  p_payroll_employee_id uuid, p_advance numeric, p_deduction numeric, p_notes text
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare v_pe public.payroll_employee;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;
  if p_advance is null or p_advance < 0 then raise exception 'Advance must be 0 or more'; end if;
  if p_deduction is null or p_deduction < 0 then raise exception 'Deduction must be 0 or more'; end if;

  select * into v_pe from public.payroll_employee where id = p_payroll_employee_id;
  if v_pe.id is null then raise exception 'Payroll employee not found'; end if;
  if v_pe.payment_status = 'paid' then
    raise exception 'This employee is already marked paid — reopen the payroll to correct it';
  end if;

  update public.payroll_employee set
    advance = round(p_advance, 2),
    deduction = round(p_deduction, 2),
    notes = nullif(btrim(coalesce(p_notes, '')), ''),
    net_salary = gross_salary - round(p_advance, 2) - round(p_deduction, 2),
    updated_at = now()
  where id = p_payroll_employee_id;
end; $$;

-- ---------------------------------------------------------------------------
-- 5. mark_employee_salary_paid — permission: salary_sheet OR payroll
--    (payment administration moves to the Payroll page)
-- ---------------------------------------------------------------------------
create or replace function public.mark_employee_salary_paid(
  p_payroll_employee_id uuid, p_advance numeric default null,
  p_deduction numeric default null, p_notes text default null
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_pe public.payroll_employee;
  v_period public.payroll_period;
  v_actor text;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;
  select * into v_pe from public.payroll_employee where id = p_payroll_employee_id;
  if v_pe.id is null then raise exception 'Payroll employee not found'; end if;
  if v_pe.payment_status = 'paid' then raise exception 'Already marked paid'; end if;

  select * into v_period from public.payroll_period where id = v_pe.payroll_period_id;
  if v_period.status <> 'finalized' then
    raise exception 'Finalize the payroll before marking salaries paid';
  end if;

  -- optional last-second adjustment values from the payment dialog
  if p_advance is not null or p_deduction is not null or p_notes is not null then
    perform public.update_payroll_adjustment(
      p_payroll_employee_id,
      coalesce(round(p_advance, 2), v_pe.advance),
      coalesce(round(p_deduction, 2), v_pe.deduction),
      coalesce(nullif(btrim(coalesce(p_notes, '')), ''), v_pe.notes));
  end if;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();
  update public.payroll_employee set
    payment_status = 'paid',
    paid_at = now(),
    paid_by = auth.uid(),
    updated_at = now()
  where id = p_payroll_employee_id;
  insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
  values (v_period.id, 'payment', auth.uid(), v_actor,
          'Employee ' || v_pe.employee_id || ' marked paid');
end; $$;

-- ---------------------------------------------------------------------------
-- 6. NEW unmark_employee_salary_paid — revert a payment (super admin only,
--    reason mandatory, audited). The Paid toggle in Payroll uses this.
-- ---------------------------------------------------------------------------
create or replace function public.unmark_employee_salary_paid(
  p_payroll_employee_id uuid, p_reason text
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_pe public.payroll_employee;
  v_period public.payroll_period;
  v_actor text;
begin
  if not public.is_super_admin() then
    raise exception 'Only a super admin can revert a paid salary';
  end if;
  if coalesce(btrim(p_reason), '') = '' then
    raise exception 'A reason is required to revert a paid salary';
  end if;

  select * into v_pe from public.payroll_employee where id = p_payroll_employee_id;
  if v_pe.id is null then raise exception 'Payroll employee not found'; end if;
  if v_pe.payment_status <> 'paid' then
    raise exception 'This salary is not marked paid';
  end if;
  select * into v_period from public.payroll_period where id = v_pe.payroll_period_id;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();
  update public.payroll_employee set
    payment_status = 'unpaid',
    paid_at = null,
    paid_by = null,
    updated_at = now()
  where id = p_payroll_employee_id;
  insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
  values (v_period.id, 'unpayment', auth.uid(), v_actor,
          'Employee ' || v_pe.employee_id || ' reverted to unpaid — reason: ' || btrim(p_reason));
end; $$;

-- ---------------------------------------------------------------------------
-- 7. get_salary_sheet — THE shared read model for Salary Sheet AND Payroll
-- ---------------------------------------------------------------------------
create or replace function public.get_salary_sheet(p_year int, p_month int)
returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_period public.payroll_period;
  v_totals jsonb;
  v_sites jsonb := '[]'::jsonb;
  v_idle_rows jsonb := '[]'::jsonb;
  v_employees jsonb;
  v_audit jsonb;
  v_rows jsonb;
  v_group record;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;

  select * into v_period from public.payroll_period
  where year = p_year and month = p_month;
  if v_period.id is null then
    return jsonb_build_object('exists', false, 'period', null, 'totals', null,
                              'sites', '[]'::jsonb, 'employees', '[]'::jsonb, 'audit', '[]'::jsonb);
  end if;

  -- drafts stay live: attendance edits recalculate on every view
  -- (manually edited settlements are skipped inside payroll_upsert_employee)
  if v_period.status = 'draft' then
    perform public.generate_payroll_period(p_year, p_month);
    select * into v_period from public.payroll_period where id = v_period.id;
  end if;

  select jsonb_build_object(
    'employees', count(*),
    'total_hours', round(coalesce(sum(total_hours), 0), 2),
    'gross_salary', round(coalesce(sum(gross_salary), 0), 2),
    'advances', round(coalesce(sum(advance), 0), 2),
    'deductions', round(coalesce(sum(deduction), 0), 2),
    'net_payable', round(coalesce(sum(net_salary), 0), 2),
    'paid_count', count(*) filter (where payment_status = 'paid'),
    'unpaid_count', count(*) filter (where payment_status <> 'paid')
  ) into v_totals
  from public.payroll_employee where payroll_period_id = v_period.id;

  -- normal site groups (employee × site rows, gross at that site) — keyed by
  -- site id, never by name. The "no site" bucket is NOT a site group: it is
  -- part of Idle Employees below.
  for v_group in
    select s.site_id, s.site_name_snapshot as site_name,
           count(*)::int as employees,
           round(sum(s.total_hours), 2) as total_hours,
           round(sum(s.gross_salary), 2) as gross_salary
    from public.payroll_employee_site s
    join public.payroll_employee pe on pe.id = s.payroll_employee_id
    where pe.payroll_period_id = v_period.id
      and s.site_id is not null
    group by s.site_id, s.site_name_snapshot
    order by sum(s.gross_salary) desc nulls last
  loop
    select coalesce(jsonb_agg(jsonb_build_object(
      'site_id', r.site_id,
      'site_name', r.site_name_snapshot,
      'total_hours', r.total_hours,
      'below_threshold_hours', r.below_threshold_hours,
      'qualified_hours', r.qualified_hours,
      'standard_hours', r.standard_hours,
      'team_leader_hours', r.team_leader_hours,
      'supervisor_hours', r.supervisor_hours,
      'gross_salary', r.gross_salary,
      'has_missing_rate', r.has_missing_rate,
      'manually_edited', r.manually_edited,
      'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                  'site_id', l.site_id, 'site_name', l.site_name_snapshot,
                  'date', l.attendance_date, 'trade_id', l.trade_id,
                  'trade_name', l.trade_name_snapshot,
                  'salary_role', l.salary_role_snapshot,
                  'experience_tier', l.experience_tier,
                  'hours', l.hours, 'hourly_rate', l.hourly_rate,
                  'gross_amount', l.gross_amount) order by l.attendance_date), '[]'::jsonb)
                from public.payroll_salary_line l
                where l.payroll_employee_id = pe.id
                  and (l.site_id is not distinct from r.site_id)),
      'employee_id', pe.employee_id,
      'full_name', e.full_name,
      'employee_code', e.employee_code,
      'nationality', e.nationality,
      'photo', e.photo,
      'trade_name', t.name,
      'salary_role', pe.salary_role_snapshot,
      'synthetic', false
    ) order by e.full_name), '[]'::jsonb) into v_rows
    from public.payroll_employee_site r
    join public.payroll_employee pe on pe.id = r.payroll_employee_id
    join public.employee e on e.id = pe.employee_id
    left join public.trades t on t.id = pe.trade_id_snapshot
    where pe.payroll_period_id = v_period.id
      and (r.site_id is not distinct from v_group.site_id);

    v_sites := v_sites || jsonb_build_object(
      'site_id', v_group.site_id,
      'site_name', v_group.site_name,
      'employees', v_group.employees,
      'total_hours', v_group.total_hours,
      'gross_salary', v_group.gross_salary,
      'rows', v_rows,
      'idle', false
    );
  end loop;

  -- IDLE EMPLOYEES (always the LAST group):
  --   (a) employees with unassigned / unrated (no-site) hours — the hours are
  --       shown as idle hours, never attributed to an invented site;
  --   (b) employees whose CURRENT site is empty and who have no no-site row
  --       (synthetic zero rows — includes site-less employees with no
  --       attendance at all). Historical attendance of these employees keeps
  --       its original site attribution and stays in the site groups above.
  select coalesce(jsonb_agg(payload order by full_name), '[]'::jsonb) into v_idle_rows
  from (
    select jsonb_build_object(
        'site_id', null,
        'site_name', 'Idle Employees',
        'total_hours', r.total_hours,
        'below_threshold_hours', r.below_threshold_hours,
        'qualified_hours', r.qualified_hours,
        'standard_hours', r.standard_hours,
        'team_leader_hours', r.team_leader_hours,
        'supervisor_hours', r.supervisor_hours,
        'gross_salary', r.gross_salary,
        'has_missing_rate', r.has_missing_rate,
        'manually_edited', r.manually_edited,
        'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                    'site_id', l.site_id, 'site_name', l.site_name_snapshot,
                    'date', l.attendance_date, 'trade_id', l.trade_id,
                    'trade_name', l.trade_name_snapshot,
                    'salary_role', l.salary_role_snapshot,
                    'experience_tier', l.experience_tier,
                    'hours', l.hours, 'hourly_rate', l.hourly_rate,
                    'gross_amount', l.gross_amount) order by l.attendance_date), '[]'::jsonb)
                  from public.payroll_salary_line l
                  where l.payroll_employee_id = pe.id
                    and l.site_id is null),
        'employee_id', pe.employee_id,
        'full_name', e.full_name,
        'employee_code', e.employee_code,
        'nationality', e.nationality,
        'photo', e.photo,
        'trade_name', t.name,
        'salary_role', pe.salary_role_snapshot,
        'synthetic', false
      ) as payload, e.full_name
    from public.payroll_employee_site r
    join public.payroll_employee pe on pe.id = r.payroll_employee_id
    join public.employee e on e.id = pe.employee_id
    left join public.trades t on t.id = pe.trade_id_snapshot
    where pe.payroll_period_id = v_period.id
      and r.site_id is null

    union all

    select jsonb_build_object(
        'site_id', null,
        'site_name', 'Idle Employees',
        'total_hours', 0,
        'below_threshold_hours', 0,
        'qualified_hours', 0,
        'standard_hours', 0,
        'team_leader_hours', 0,
        'supervisor_hours', 0,
        'gross_salary', 0,
        'has_missing_rate', false,
        'manually_edited', false,
        'lines', '[]'::jsonb,
        'employee_id', pe.employee_id,
        'full_name', e.full_name,
        'employee_code', e.employee_code,
        'nationality', e.nationality,
        'photo', e.photo,
        'trade_name', t.name,
        'salary_role', pe.salary_role_snapshot,
        'synthetic', true
      ) as payload, e.full_name
    from public.payroll_employee pe
    join public.employee e on e.id = pe.employee_id
    left join public.trades t on t.id = pe.trade_id_snapshot
    where pe.payroll_period_id = v_period.id
      and e.current_site_id is null
      and not exists (
        select 1 from public.payroll_employee_site s
        where s.payroll_employee_id = pe.id and s.site_id is null)
  ) idle;

  if v_idle_rows is not null and jsonb_array_length(v_idle_rows) > 0 then
    v_sites := v_sites || jsonb_build_object(
      'site_id', null,
      'site_name', 'Idle Employees',
      'employees', jsonb_array_length(v_idle_rows),
      'total_hours', (select coalesce(round(sum((x->>'total_hours')::numeric), 2), 0)
                      from jsonb_array_elements(v_idle_rows) x),
      'gross_salary', (select coalesce(round(sum((x->>'gross_salary')::numeric), 2), 0)
                       from jsonb_array_elements(v_idle_rows) x),
      'rows', v_idle_rows,
      'idle', true
    );
  end if;

  -- consolidated per-employee rows — ONE row per employee for the Payroll
  -- page; includes the qualification fields used by the hours tooltip.
  -- threshold_date = first date the lifetime cumulative (opening + all
  -- tracked attendance) reaches 1,000 h — computed chronologically.
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', pe.id,
    'payroll_period_id', pe.payroll_period_id,
    'employee_id', pe.employee_id,
    'full_name', e.full_name,
    'employee_code', e.employee_code,
    'nationality', e.nationality,
    'photo', e.photo,
    'status', e.status,
    'camp_id', e.camp_id,
    'camp_name', c.name,
    'trade_id', pe.trade_id_snapshot,
    'trade_name', t.name,
    'salary_role', pe.salary_role_snapshot,
    'manually_edited', pe.manually_edited,
    'total_hours', pe.total_hours,
    'opening_lifetime_hours', pe.opening_lifetime_hours,
    'closing_lifetime_hours', pe.closing_lifetime_hours,
    'below_threshold_hours', (select coalesce(sum(s.below_threshold_hours), 0)
                              from public.payroll_employee_site s
                              where s.payroll_employee_id = pe.id),
    'qualified_hours', (select coalesce(sum(s.qualified_hours), 0)
                        from public.payroll_employee_site s
                        where s.payroll_employee_id = pe.id),
    'unrated_hours', pe.unrated_hours,
    'unassigned_hours', pe.unassigned_hours,
    'gross_salary', pe.gross_salary,
    'advance', pe.advance,
    'deduction', pe.deduction,
    'net_salary', pe.net_salary,
    'payment_status', pe.payment_status,
    'paid_at', pe.paid_at,
    'paid_by', pe.paid_by,
    'paid_by_name', (select coalesce(name, email) from public.profiles where id = pe.paid_by),
    'notes', pe.notes,
    'join_date', e.join_date,
    'six_month_date', (coalesce(e.join_date, e.created_at::date) + interval '6 months')::date,
    'threshold_date', (select min(t.d) from (
        select a.date as d,
               coalesce(e.opening_hours, 0)
                 + sum(a.hours) over (order by a.date
                                      rows between unbounded preceding and current row) as cum
        from public.attendance a
        where a.employee_id = pe.employee_id
          and not a.is_hidden
          and a.hours is not null and a.hours > 0
      ) t where t.cum >= 1000),
    'sites', (select coalesce(jsonb_agg(jsonb_build_object(
                'site_id', s.site_id, 'site_name', s.site_name_snapshot,
                'total_hours', s.total_hours,
                'below_threshold_hours', s.below_threshold_hours,
                'qualified_hours', s.qualified_hours,
                'standard_hours', s.standard_hours,
                'team_leader_hours', s.team_leader_hours,
                'supervisor_hours', s.supervisor_hours,
                'gross_salary', s.gross_salary,
                'has_missing_rate', s.has_missing_rate,
                'manually_edited', s.manually_edited,
                'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                            'site_id', l.site_id, 'site_name', l.site_name_snapshot,
                            'date', l.attendance_date, 'trade_id', l.trade_id,
                            'trade_name', l.trade_name_snapshot,
                            'salary_role', l.salary_role_snapshot,
                            'experience_tier', l.experience_tier,
                            'hours', l.hours, 'hourly_rate', l.hourly_rate,
                            'gross_amount', l.gross_amount) order by l.attendance_date), '[]'::jsonb)
                          from public.payroll_salary_line l
                          where l.payroll_employee_id = pe.id
                            and (l.site_id is not distinct from s.site_id))
              ) order by s.gross_salary desc), '[]'::jsonb)
              from public.payroll_employee_site s where s.payroll_employee_id = pe.id)
  ) order by e.full_name), '[]'::jsonb) into v_employees
  from public.payroll_employee pe
  join public.employee e on e.id = pe.employee_id
  left join public.trades t on t.id = pe.trade_id_snapshot
  left join public.camp c on c.id = e.camp_id
  where pe.payroll_period_id = v_period.id;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', a.id, 'action', a.action, 'actor_name', a.actor_name,
    'details', a.details, 'created_at', a.created_at
  ) order by a.created_at desc), '[]'::jsonb) into v_audit
  from public.payroll_audit_log a where a.period_id = v_period.id;

  return jsonb_build_object(
    'exists', true,
    'period', jsonb_build_object(
      'id', v_period.id, 'year', v_period.year, 'month', v_period.month,
      'status', v_period.status, 'created_by', v_period.created_by,
      'finalized_by', v_period.finalized_by, 'finalized_at', v_period.finalized_at,
      'created_at', v_period.created_at),
    'totals', v_totals,
    'sites', v_sites,
    'employees', v_employees,
    'audit', v_audit
  );
end; $$;
-- ============================================================================
-- PULSE Workforce OS — 20261105: Payroll inline editing
-- ----------------------------------------------------------------------------
-- The Payroll page becomes a full payment workspace (like the Salary Sheet):
--
--   1. mark_employee_salary_paid — NO LONGER requires a finalized period.
--      "Mark Paid" is active whenever the employee HAS a salary this month
--      (gross_salary > 0). Paid records keep their protection + audit trail.
--   2. update_salary_sheet_row — permission leniency: salary_sheet OR payroll,
--      so a trade picked on the Payroll page (edit mode dropdown) can be saved
--      exactly like on the Salary Sheet. The trade change overwrites the
--      stored trade + assignment history from the 1st of the payroll month
--      and re-prices the month — Employee Details, Attendance page, the
--      Attendance PDF and every trade-linked page read the same rows, so they
--      all update together.
--
-- Both functions are idempotent (create or replace) and safe to re-run.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. mark_employee_salary_paid — pay whenever the employee has a salary
--    (was: "Finalize the payroll before marking salaries paid")
-- ---------------------------------------------------------------------------
create or replace function public.mark_employee_salary_paid(
  p_payroll_employee_id uuid, p_advance numeric default null,
  p_deduction numeric default null, p_notes text default null
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_pe public.payroll_employee;
  v_period public.payroll_period;
  v_actor text;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;
  select * into v_pe from public.payroll_employee where id = p_payroll_employee_id;
  if v_pe.id is null then raise exception 'Payroll employee not found'; end if;
  if v_pe.payment_status = 'paid' then raise exception 'Already marked paid'; end if;

  -- the ONLY requirement: the employee must actually have a salary this month
  if coalesce(v_pe.gross_salary, 0) <= 0 then
    raise exception 'No salary calculated for this employee this month';
  end if;

  select * into v_period from public.payroll_period where id = v_pe.payroll_period_id;

  -- optional last-second adjustment values from the payment dialog
  if p_advance is not null or p_deduction is not null or p_notes is not null then
    perform public.update_payroll_adjustment(
      p_payroll_employee_id,
      coalesce(round(p_advance, 2), v_pe.advance),
      coalesce(round(p_deduction, 2), v_pe.deduction),
      coalesce(nullif(btrim(coalesce(p_notes, '')), ''), v_pe.notes));
  end if;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();
  update public.payroll_employee set
    payment_status = 'paid',
    paid_at = now(),
    paid_by = auth.uid(),
    updated_at = now()
  where id = p_payroll_employee_id;
  insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
  values (v_period.id, 'payment', auth.uid(), v_actor,
          'Employee ' || v_pe.employee_id || ' marked paid');
end; $$;

-- ---------------------------------------------------------------------------
-- 2. update_salary_sheet_row — permission: salary_sheet OR payroll
--    (trade dropdown on the Payroll page reuses this exact RPC; paid
--    employees remain protected, everything else is unchanged)
-- ---------------------------------------------------------------------------
create or replace function public.update_salary_sheet_row(p_payload jsonb)
returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_payload jsonb := case when jsonb_typeof(p_payload) = 'string'
                          then (p_payload #>> '{}')::jsonb else p_payload end;
  v_pe_id uuid;
  v_pe public.payroll_employee;
  v_period public.payroll_period;
  v_emp public.employee;
  v_emp_name text;
  v_trade_id uuid;
  v_trade_name text;
  v_has_trade_change boolean := false;
  v_was_manual boolean;
  v_month_start date;
  v_sites jsonb;
  v_site jsonb;
  v_site_key text;
  v_row public.payroll_employee_site;
  v_hours numeric;
  v_gross numeric;
  v_rate numeric;
  v_total numeric;
  v_gross_total numeric;
  v_advance numeric;
  v_deduction numeric;
  v_notes text;
  v_actor text;
  v_details text := '';
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;
  if v_payload is null or jsonb_typeof(v_payload) <> 'object' then
    raise exception 'Invalid payload — expected a JSON object';
  end if;

  v_pe_id := nullif(v_payload->>'payroll_employee_id', '')::uuid;
  if v_pe_id is null then raise exception 'payroll_employee_id is required'; end if;

  select * into v_pe from public.payroll_employee where id = v_pe_id;
  if v_pe.id is null then raise exception 'Payroll employee not found'; end if;
  if v_pe.payment_status = 'paid' then
    raise exception 'This employee is already marked paid — reopen the payroll to correct it';
  end if;

  select * into v_period from public.payroll_period where id = v_pe.payroll_period_id;
  select * into v_emp from public.employee where id = v_pe.employee_id;
  if v_emp.id is null then raise exception 'Employee not found'; end if;
  v_emp_name := v_emp.full_name;
  v_month_start := make_date(v_period.year, v_period.month, 1);
  v_was_manual := v_pe.manually_edited;

  -- 1. trade picked in the sheet / payroll → OVERWRITE the stored trade + assignment
  if v_payload ? 'trade_id' then
    v_trade_id := nullif(v_payload->>'trade_id', '')::uuid;
    if v_trade_id is not null then
      select name into v_trade_name from public.trades where id = v_trade_id;
      if v_trade_name is null then raise exception 'Trade not found'; end if;
    end if;
    if v_trade_id is distinct from v_emp.trade_id then
      v_has_trade_change := true;
      -- the new trade applies from the 1st of this payroll month
      perform public.apply_employee_assignment(
        v_emp.id, v_trade_id, coalesce(v_emp.salary_role, 'standard'), v_month_start);
      update public.employee
        set trade_id = v_trade_id, updated_at = now()
        where id = v_emp.id;
      update public.payroll_employee
        set trade_id_snapshot = v_trade_id, updated_at = now()
        where id = v_pe_id;
      -- refresh the employee row so later steps see the NEW trade
      select * into v_emp from public.employee where id = v_pe.employee_id;
      v_details := v_details || 'trade → ' || coalesce(v_trade_name, 'no trade') || '; ';
    end if;
  end if;

  -- 2. manual site overrides — the sheet record wins
  if v_payload ? 'sites' then
    v_sites := v_payload->'sites';
    if jsonb_typeof(v_sites) = 'string' then v_sites := (v_sites #>> '{}')::jsonb; end if;
    if v_sites is null or jsonb_typeof(v_sites) <> 'array' then
      raise exception 'sites must be a JSON array';
    end if;

    for v_site in select * from jsonb_array_elements(v_sites) loop
      v_site_key := coalesce(v_site->>'site_id', '');
      if v_site_key = '' then
        select * into v_row from public.payroll_employee_site
          where payroll_employee_id = v_pe_id and site_id is null;
      else
        select * into v_row from public.payroll_employee_site
          where payroll_employee_id = v_pe_id and site_id = v_site_key::uuid;
      end if;
      -- `not found` (not v_row.id) — a failed select into a row variable keeps
      -- the PREVIOUS loop iteration's value, which would update the wrong site
      if not found then
        raise exception 'Site row "%" not found for this employee', coalesce(nullif(v_site_key, ''), 'No site');
      end if;

      v_hours := round(coalesce(nullif(v_site->>'total_hours', '')::numeric, v_row.total_hours), 2);
      v_gross := round(coalesce(nullif(v_site->>'gross_salary', '')::numeric, v_row.gross_salary), 2);
      v_rate  := nullif(v_site->>'hourly_rate', '')::numeric;
      if v_hours < 0 or v_gross < 0 then
        raise exception 'Hours and gross must be 0 or more';
      end if;

      update public.payroll_employee_site set
        total_hours      = v_hours,
        gross_salary     = v_gross,
        has_missing_rate = false,
        manually_edited = true,
        calculation_details = coalesce(calculation_details, '{}'::jsonb)
                              || jsonb_build_object('manual', true, 'manual_rate', v_rate)
      where id = v_row.id;

      -- the site's rate lines collapse into ONE manual line
      delete from public.payroll_salary_line
        where payroll_employee_id = v_pe_id
          and site_id is not distinct from v_row.site_id;

      if v_hours > 0 then
        if v_rate is null then
          v_rate := round(v_gross / v_hours, 2);
        end if;
        insert into public.payroll_salary_line (
          payroll_employee_id, site_id, site_name_snapshot, attendance_date,
          trade_id, trade_name_snapshot, salary_role_snapshot, experience_tier,
          hours, hourly_rate, gross_amount
        ) values (
          v_pe_id, v_row.site_id, v_row.site_name_snapshot, v_month_start,
          v_emp.trade_id,
          coalesce((select name from public.trades where id = v_emp.trade_id), 'No trade'),
          coalesce(v_emp.salary_role, 'standard'), 'manual',
          v_hours, round(v_rate, 2), v_gross
        );
      end if;
    end loop;

    -- settlement totals = sum over ALL site rows (manual + automatic)
    select coalesce(sum(total_hours), 0), coalesce(sum(gross_salary), 0)
      into v_total, v_gross_total
    from public.payroll_employee_site where payroll_employee_id = v_pe_id;

    update public.payroll_employee set
      total_hours      = round(v_total, 2),
      gross_salary     = round(v_gross_total, 2),
      unrated_hours    = 0,
      unassigned_hours = 0,
      manually_edited  = true,
      updated_at       = now()
    where id = v_pe_id;
    v_details := v_details || 'manual site values; ';
  end if;

  -- 3. trade change without manual values → re-price the month automatically
  if v_has_trade_change and not (v_payload ? 'sites') then
    if not v_was_manual then
      perform public.payroll_upsert_employee(v_period, v_pe.employee_id);
      v_details := v_details || 'recalculated; ';
    else
      -- manual values exist: keep them, only refresh the trade snapshot
      update public.payroll_employee set
        trade_id_snapshot    = v_emp.trade_id,
        salary_role_snapshot = coalesce(v_emp.salary_role, 'standard'),
        updated_at           = now()
      where id = v_pe_id;
    end if;
  end if;

  -- 4. settlement adjustments (advance / deduction / notes)
  if v_payload ? 'advance' or v_payload ? 'deduction' or v_payload ? 'notes' then
    select * into v_pe from public.payroll_employee where id = v_pe_id;
    v_advance   := coalesce(nullif(v_payload->>'advance', '')::numeric, v_pe.advance);
    v_deduction := coalesce(nullif(v_payload->>'deduction', '')::numeric, v_pe.deduction);
    if v_payload ? 'notes' then
      v_notes := nullif(btrim(coalesce(v_payload->>'notes', '')), '');
    else
      v_notes := v_pe.notes;
    end if;
    if v_advance < 0 or v_deduction < 0 then
      raise exception 'Advance and deduction must be 0 or more';
    end if;
    update public.payroll_employee set
      advance    = round(v_advance, 2),
      deduction  = round(v_deduction, 2),
      notes      = v_notes,
      updated_at = now()
    where id = v_pe_id;
    v_details := v_details || 'settlement; ';
  end if;

  -- net is always gross − advance − deduction
  update public.payroll_employee set
    net_salary = round(gross_salary - advance - deduction, 2),
    updated_at = now()
  where id = v_pe_id;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();
  if v_details = '' then v_details := 'no changes'; end if;
  insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
  values (v_period.id, 'manual_edit', auth.uid(), v_actor,
          'Salary sheet row of ' || v_emp_name || ' edited: ' || rtrim(v_details, '; '));

  return jsonb_build_object('ok', true);
end; $$;

-- ---------------------------------------------------------------------------
-- 3. apply_employee_assignment — permission: employees OR salary_sheet OR
--    payroll. The trade change flows through update_salary_sheet_row →
--    apply_employee_assignment, so a payroll-only admin needs this too
--    (body otherwise identical to 20261103b).
-- ---------------------------------------------------------------------------
create or replace function public.apply_employee_assignment(
  p_employee_id uuid, p_trade_id uuid, p_salary_role text, p_eff date
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare v_cap date;
begin
  if not public.has_menu_permission('employees')
     and not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;

  delete from public.employee_salary_assignment
   where employee_id = p_employee_id and effective_from = p_eff;

  -- a strictly future-scheduled assignment caps the new one (it wins from its date)
  select min(effective_from) - 1 into v_cap
    from public.employee_salary_assignment
   where employee_id = p_employee_id and effective_from > p_eff;

  -- close the currently open assignment the day before
  update public.employee_salary_assignment
     set effective_to = p_eff - 1
   where employee_id = p_employee_id
     and effective_from < p_eff
     and (effective_to is null or effective_to >= p_eff);

  if p_trade_id is not null then
    if not exists (select 1 from public.trades where id = p_trade_id) then
      raise exception 'Trade not found';
    end if;
    insert into public.employee_salary_assignment (
      employee_id, trade_id, salary_role, effective_from, effective_to, created_by
    ) values (
      p_employee_id, p_trade_id, p_salary_role, p_eff, v_cap, auth.uid()
    );
  end if;
end; $$;

-- ============================================================================
-- PULSE Workforce OS — 20261105b: Audit trail readability (employee identity)
-- ----------------------------------------------------------------------------
-- The payroll audit trail used the raw employee database UUID in its details
-- text ("Employee 3f2b6c1e-… marked paid"). Audits must be human-readable:
-- they now use the employee NAME and CODE ("Rajesh Kumar (PUL-2026-001)
-- marked paid").
--
--   1. BACKFILL — existing payroll_audit_log rows: every bare employee UUID
--      inside `details` is replaced with "Full Name (EMPLOYEE_CODE)".
--   2. mark_employee_salary_paid / unmark_employee_salary_paid /
--      reset_payroll_employee_auto — recreated so NEW audit rows are written
--      with the employee name + code instead of the database id.
--
-- All statements are idempotent and safe to re-run.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. BACKFILL — rewrite the raw employee UUIDs inside existing audit details
--    (covers "Employee <uuid> marked paid", "Employee <uuid> reverted to
--    unpaid — …" and "Salary sheet row of employee <uuid> returned to
--    automatic calculation" — every variant embeds the bare uuid)
-- ---------------------------------------------------------------------------
update public.payroll_audit_log a
set details = replace(a.details, e.id::text, e.full_name || ' (' || e.employee_code || ')')
from public.employee e
where a.details like '%' || e.id::text || '%';

-- ---------------------------------------------------------------------------
-- 2. mark_employee_salary_paid — audit with employee name + code
--    (payment rules unchanged from 20261105: no finalized-period requirement)
-- ---------------------------------------------------------------------------
create or replace function public.mark_employee_salary_paid(
  p_payroll_employee_id uuid, p_advance numeric default null,
  p_deduction numeric default null, p_notes text default null
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_pe public.payroll_employee;
  v_period public.payroll_period;
  v_emp public.employee;
  v_actor text;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;
  select * into v_pe from public.payroll_employee where id = p_payroll_employee_id;
  if v_pe.id is null then raise exception 'Payroll employee not found'; end if;
  if v_pe.payment_status = 'paid' then raise exception 'Already marked paid'; end if;

  -- the ONLY requirement: the employee must actually have a salary this month
  if coalesce(v_pe.gross_salary, 0) <= 0 then
    raise exception 'No salary calculated for this employee this month';
  end if;

  select * into v_period from public.payroll_period where id = v_pe.payroll_period_id;
  select * into v_emp from public.employee where id = v_pe.employee_id;

  -- optional last-second adjustment values from the payment dialog
  if p_advance is not null or p_deduction is not null or p_notes is not null then
    perform public.update_payroll_adjustment(
      p_payroll_employee_id,
      coalesce(round(p_advance, 2), v_pe.advance),
      coalesce(round(p_deduction, 2), v_pe.deduction),
      coalesce(nullif(btrim(coalesce(p_notes, '')), ''), v_pe.notes));
  end if;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();
  update public.payroll_employee set
    payment_status = 'paid',
    paid_at = now(),
    paid_by = auth.uid(),
    updated_at = now()
  where id = p_payroll_employee_id;
  insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
  values (v_period.id, 'payment', auth.uid(), v_actor,
          coalesce(v_emp.full_name, 'Unknown employee') || ' (' ||
          coalesce(v_emp.employee_code, '—') || ') marked paid');
end; $$;

-- ---------------------------------------------------------------------------
-- 3. unmark_employee_salary_paid — audit with employee name + code
--    (super admin only, reason mandatory — rules unchanged from 20261104)
-- ---------------------------------------------------------------------------
create or replace function public.unmark_employee_salary_paid(
  p_payroll_employee_id uuid, p_reason text
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_pe public.payroll_employee;
  v_period public.payroll_period;
  v_emp public.employee;
  v_actor text;
begin
  if not public.is_super_admin() then
    raise exception 'Only a super admin can revert a paid salary';
  end if;
  if coalesce(btrim(p_reason), '') = '' then
    raise exception 'A reason is required to revert a paid salary';
  end if;

  select * into v_pe from public.payroll_employee where id = p_payroll_employee_id;
  if v_pe.id is null then raise exception 'Payroll employee not found'; end if;
  if v_pe.payment_status <> 'paid' then
    raise exception 'This salary is not marked paid';
  end if;
  select * into v_period from public.payroll_period where id = v_pe.payroll_period_id;
  select * into v_emp from public.employee where id = v_pe.employee_id;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();
  update public.payroll_employee set
    payment_status = 'unpaid',
    paid_at = null,
    paid_by = null,
    updated_at = now()
  where id = p_payroll_employee_id;
  insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
  values (v_period.id, 'unpayment', auth.uid(), v_actor,
          coalesce(v_emp.full_name, 'Unknown employee') || ' (' ||
          coalesce(v_emp.employee_code, '—') || ') reverted to unpaid — reason: ' || btrim(p_reason));
end; $$;

-- ---------------------------------------------------------------------------
-- 4. reset_payroll_employee_auto — audit with employee name + code
--    (rules unchanged from 20261103b)
-- ---------------------------------------------------------------------------
create or replace function public.reset_payroll_employee_auto(p_payroll_employee_id uuid)
returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_pe public.payroll_employee;
  v_period public.payroll_period;
  v_emp public.employee;
  v_actor text;
begin
  if not public.has_menu_permission('salary_sheet') then raise exception 'Access denied'; end if;
  select * into v_pe from public.payroll_employee where id = p_payroll_employee_id;
  if v_pe.id is null then raise exception 'Payroll employee not found'; end if;

  select * into v_period from public.payroll_period where id = v_pe.payroll_period_id;
  if v_period.status = 'finalized' then
    raise exception 'Reopen the finalized payroll before resetting to automatic calculation';
  end if;

  update public.payroll_employee set manually_edited = false, updated_at = now()
    where id = p_payroll_employee_id;
  perform public.payroll_upsert_employee(v_period, v_pe.employee_id);

  select * into v_emp from public.employee where id = v_pe.employee_id;
  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();
  insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
  values (v_period.id, 'reset_auto', auth.uid(), v_actor,
          'Salary sheet row of ' || coalesce(v_emp.full_name, 'Unknown employee') || ' (' ||
          coalesce(v_emp.employee_code, '—') || ') returned to automatic calculation');
end; $$;
-- ============================================================================
-- PULSE Workforce OS — 20261105c: Manpower companies (own table)
-- ----------------------------------------------------------------------------
-- The Add / Edit Employee form's "Company Name" becomes a dropdown fed by a
-- dedicated `company` table (with an inline "+ Add New Company…" option in the
-- UI). Employees keep storing the company NAME in employee.company_name —
-- no employee-table migration is needed; the table is the dropdown source.
--
--   1. company table (id, name, created_at) + unique name
--   2. RLS: every staff member can read; employee editors can create
--   3. create_company RPC (permission-checked, duplicate-safe)
--   4. seed from the distinct company names already on employees
--   5. realtime publication
-- ============================================================================

create table if not exists public.company (
  id          uuid primary key default gen_random_uuid(),
  name        text not null unique,
  created_at  timestamptz not null default now()
);

alter table public.company enable row level security;

drop policy if exists company_select on public.company;
create policy company_select on public.company for select using (public.is_staff());

drop policy if exists company_insert on public.company;
create policy company_insert on public.company for insert with check (public.has_menu_permission('employees'));

-- ---------------------------------------------------------------------------
-- create_company — used by the "+ Add New Company…" flow in the employee form
-- ---------------------------------------------------------------------------
create or replace function public.create_company(p_name text)
returns public.company language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_company public.company;
begin
  if not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;
  if coalesce(btrim(p_name), '') = '' then
    raise exception 'Company name is required';
  end if;
  if exists (select 1 from public.company where lower(trim(name)) = lower(trim(p_name))) then
    raise exception 'A company named "%" already exists', btrim(p_name);
  end if;

  insert into public.company (name)
  values (btrim(p_name))
  returning * into v_company;

  return v_company;
end; $$;

-- ---------------------------------------------------------------------------
-- Seed — every distinct company already used by an employee becomes a row
-- ---------------------------------------------------------------------------
insert into public.company (name)
select distinct company_name
from public.employee
where coalesce(btrim(company_name), '') <> ''
on conflict (name) do nothing;

-- ---------------------------------------------------------------------------
-- Realtime — publish so open forms refresh when a company is added
-- ---------------------------------------------------------------------------
do $$ begin
  alter publication supabase_realtime add table public.company;
exception when duplicate_object then null; end $$;

-- ============================================================================
-- PULSE Workforce OS — 20261105e: payment method + employee sticky notes
-- ----------------------------------------------------------------------------
-- Two features requested for the Payroll / Employees screens:
--
-- 1. PAYMENT METHOD (cash or a payroll card)
--      employee.payment_type   'cash' | 'card' | null  (set from the Employee
--                              Details → Document Details card)
--      employee.card_type_id   → card_type(id)         (required when 'card')
--      card_type table         Lulu Card, C3 Card, …   (grows via "+ Add New")
--      get_salary_sheet now also returns payment_type + card_type per
--      employee row so the Payroll page shows a Payment Method column and a
--      payment filter (All / Cash / each card type / Not set).
--
-- 2. EMPLOYEE NOTES (sticky-note style quick comments)
--      employee_note table — employee-level comments written from the notes
--      icon next to each employee name in the Payroll page. Not tied to a
--      payroll period: quick future reference about the person.
--
-- Everything is idempotent (create or replace / if not exists) — safe to re-run.
-- Demo mode mirrors the same shapes in src/lib/data/demo-store.ts + demo-api.ts.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. card_type table (Lulu Card, C3 Card, …)
-- ---------------------------------------------------------------------------
create table if not exists public.card_type (
  id          uuid primary key default gen_random_uuid(),
  name        text not null unique,
  created_at  timestamptz not null default now()
);

alter table public.card_type enable row level security;

drop policy if exists card_type_select on public.card_type;
create policy card_type_select on public.card_type for select using (public.is_staff());

drop policy if exists card_type_insert on public.card_type;
create policy card_type_insert on public.card_type for insert with check (public.has_menu_permission('employees'));

insert into public.card_type (name)
values ('Lulu Card'), ('C3 Card')
on conflict (name) do nothing;

-- ---------------------------------------------------------------------------
-- 2. employee columns (payment method)
-- ---------------------------------------------------------------------------
alter table public.employee
  add column if not exists payment_type text null check (payment_type in ('cash', 'card'));

alter table public.employee
  add column if not exists card_type_id uuid null;

alter table public.employee drop constraint if exists employee_card_type_fk;
alter table public.employee
  add constraint employee_card_type_fk
  foreign key (card_type_id) references public.card_type(id);

-- ---------------------------------------------------------------------------
-- 3. create_card_type — the "+ Add New Card Type…" flow (details page)
-- ---------------------------------------------------------------------------
create or replace function public.create_card_type(p_name text)
returns public.card_type language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_card public.card_type;
begin
  if not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;
  if coalesce(btrim(p_name), '') = '' then
    raise exception 'Card type name is required';
  end if;
  if exists (select 1 from public.card_type where lower(trim(name)) = lower(trim(p_name))) then
    raise exception 'A card type named "%" already exists', btrim(p_name);
  end if;

  insert into public.card_type (name)
  values (btrim(p_name))
  returning * into v_card;

  return v_card;
end; $$;

-- ---------------------------------------------------------------------------
-- 4. set_employee_payment_method — Employee Details → Document Details
--    p_payment_type: 'cash' | 'card' | null (null clears the method).
--    'card' requires an existing card type; 'cash'/null drop the card type.
-- ---------------------------------------------------------------------------
create or replace function public.set_employee_payment_method(
  p_employee_id uuid,
  p_payment_type text,
  p_card_type_id uuid default null
)
returns public.employee language plpgsql volatile
security definer set search_path = public
as $$
declare result public.employee;
begin
  if not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;
  if p_payment_type is not null and p_payment_type not in ('cash', 'card') then
    raise exception 'Payment type must be cash or card';
  end if;

  if p_payment_type = 'card' then
    if p_card_type_id is null then
      raise exception 'Select the card type first';
    end if;
    if not exists (select 1 from public.card_type where id = p_card_type_id) then
      raise exception 'The selected card type does not exist';
    end if;
  end if;

  update public.employee set
    payment_type = p_payment_type,
    card_type_id = case when p_payment_type = 'card' then p_card_type_id else null end,
    updated_at   = now()
  where id = p_employee_id
  returning * into result;

  if result.id is null then
    raise exception 'Employee not found';
  end if;
  return result;
end; $$;

-- ---------------------------------------------------------------------------
-- 5. employee_note table (Payroll sticky notes)
-- ---------------------------------------------------------------------------
create table if not exists public.employee_note (
  id          uuid primary key default gen_random_uuid(),
  employee_id uuid not null references public.employee(id) on delete cascade,
  note        text not null,
  created_by  uuid references public.profiles(id),
  created_at  timestamptz not null default now()
);

create index if not exists employee_note_employee_idx on public.employee_note (employee_id, created_at desc);

alter table public.employee_note enable row level security;

drop policy if exists employee_note_select on public.employee_note;
create policy employee_note_select on public.employee_note for select using (public.is_staff());

-- writes go through the permission-checked RPCs below (employees OR payroll
-- menu — the notes icon lives on the Payroll page)

-- ---------------------------------------------------------------------------
-- 6. Employee-note RPCs (list / add / delete)
-- ---------------------------------------------------------------------------
create or replace function public.list_employee_notes()
returns jsonb language sql stable
security definer set search_path = public
as $$
  select coalesce(jsonb_agg(payload order by (payload->>'created_at') desc), '[]'::jsonb)
  from (
    select jsonb_build_object(
             'id', n.id,
             'employee_id', n.employee_id,
             'note', n.note,
             'author_name', (select coalesce(name, email) from public.profiles where id = n.created_by),
             'created_at', n.created_at
           ) as payload
    from public.employee_note n
  ) notes;
$$;

create or replace function public.add_employee_note(p_employee_id uuid, p_note text)
returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_note public.employee_note;
begin
  if not public.has_menu_permission('employees')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;
  if coalesce(btrim(p_note), '') = '' then
    raise exception 'Note text is required';
  end if;
  if not exists (select 1 from public.employee where id = p_employee_id) then
    raise exception 'Employee not found';
  end if;

  insert into public.employee_note (employee_id, note, created_by)
  values (p_employee_id, btrim(p_note), auth.uid())
  returning * into v_note;

  return jsonb_build_object(
    'id', v_note.id,
    'employee_id', v_note.employee_id,
    'note', v_note.note,
    'author_name', (select coalesce(name, email) from public.profiles where id = v_note.created_by),
    'created_at', v_note.created_at
  );
end; $$;

create or replace function public.delete_employee_note(p_id uuid)
returns void language plpgsql volatile
security definer set search_path = public
as $$
begin
  if not public.has_menu_permission('employees')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;
  delete from public.employee_note where id = p_id;
end; $$;

-- ---------------------------------------------------------------------------
-- 7. get_salary_sheet — same function, now also returning payment_type +
--    card_type on every consolidated employee row (Payroll column + filter)
-- ---------------------------------------------------------------------------
create or replace function public.get_salary_sheet(p_year int, p_month int)
returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_period public.payroll_period;
  v_totals jsonb;
  v_sites jsonb := '[]'::jsonb;
  v_idle_rows jsonb := '[]'::jsonb;
  v_employees jsonb;
  v_audit jsonb;
  v_rows jsonb;
  v_group record;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;

  select * into v_period from public.payroll_period
  where year = p_year and month = p_month;
  if v_period.id is null then
    return jsonb_build_object('exists', false, 'period', null, 'totals', null,
                              'sites', '[]'::jsonb, 'employees', '[]'::jsonb, 'audit', '[]'::jsonb);
  end if;

  -- drafts stay live: attendance edits recalculate on every view
  -- (manually edited settlements are skipped inside payroll_upsert_employee)
  if v_period.status = 'draft' then
    perform public.generate_payroll_period(p_year, p_month);
    select * into v_period from public.payroll_period where id = v_period.id;
  end if;

  select jsonb_build_object(
    'employees', count(*),
    'total_hours', round(coalesce(sum(total_hours), 0), 2),
    'gross_salary', round(coalesce(sum(gross_salary), 0), 2),
    'advances', round(coalesce(sum(advance), 0), 2),
    'deductions', round(coalesce(sum(deduction), 0), 2),
    'net_payable', round(coalesce(sum(net_salary), 0), 2),
    'paid_count', count(*) filter (where payment_status = 'paid'),
    'unpaid_count', count(*) filter (where payment_status <> 'paid')
  ) into v_totals
  from public.payroll_employee where payroll_period_id = v_period.id;

  -- normal site groups (employee × site rows, gross at that site) — keyed by
  -- site id, never by name. The "no site" bucket is NOT a site group: it is
  -- part of Idle Employees below.
  for v_group in
    select s.site_id, s.site_name_snapshot as site_name,
           count(*)::int as employees,
           round(sum(s.total_hours), 2) as total_hours,
           round(sum(s.gross_salary), 2) as gross_salary
    from public.payroll_employee_site s
    join public.payroll_employee pe on pe.id = s.payroll_employee_id
    where pe.payroll_period_id = v_period.id
      and s.site_id is not null
    group by s.site_id, s.site_name_snapshot
    order by sum(s.gross_salary) desc nulls last
  loop
    select coalesce(jsonb_agg(jsonb_build_object(
      'site_id', r.site_id,
      'site_name', r.site_name_snapshot,
      'total_hours', r.total_hours,
      'below_threshold_hours', r.below_threshold_hours,
      'qualified_hours', r.qualified_hours,
      'standard_hours', r.standard_hours,
      'team_leader_hours', r.team_leader_hours,
      'supervisor_hours', r.supervisor_hours,
      'gross_salary', r.gross_salary,
      'has_missing_rate', r.has_missing_rate,
      'manually_edited', r.manually_edited,
      'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                  'site_id', l.site_id, 'site_name', l.site_name_snapshot,
                  'date', l.attendance_date, 'trade_id', l.trade_id,
                  'trade_name', l.trade_name_snapshot,
                  'salary_role', l.salary_role_snapshot,
                  'experience_tier', l.experience_tier,
                  'hours', l.hours, 'hourly_rate', l.hourly_rate,
                  'gross_amount', l.gross_amount) order by l.attendance_date), '[]'::jsonb)
                from public.payroll_salary_line l
                where l.payroll_employee_id = pe.id
                  and (l.site_id is not distinct from r.site_id)),
      'employee_id', pe.employee_id,
      'full_name', e.full_name,
      'employee_code', e.employee_code,
      'nationality', e.nationality,
      'photo', e.photo,
      'trade_name', t.name,
      'salary_role', pe.salary_role_snapshot,
      'synthetic', false
    ) order by e.full_name), '[]'::jsonb) into v_rows
    from public.payroll_employee_site r
    join public.payroll_employee pe on pe.id = r.payroll_employee_id
    join public.employee e on e.id = pe.employee_id
    left join public.trades t on t.id = pe.trade_id_snapshot
    where pe.payroll_period_id = v_period.id
      and (r.site_id is not distinct from v_group.site_id);

    v_sites := v_sites || jsonb_build_object(
      'site_id', v_group.site_id,
      'site_name', v_group.site_name,
      'employees', v_group.employees,
      'total_hours', v_group.total_hours,
      'gross_salary', v_group.gross_salary,
      'rows', v_rows,
      'idle', false
    );
  end loop;

  -- IDLE EMPLOYEES (always the LAST group):
  --   (a) employees with unassigned / unrated (no-site) hours — the hours are
  --       shown as idle hours, never attributed to an invented site;
  --   (b) employees whose CURRENT site is empty and who have no no-site row
  --       (synthetic zero rows — includes site-less employees with no
  --       attendance at all). Historical attendance of these employees keeps
  --       its original site attribution and stays in the site groups above.
  select coalesce(jsonb_agg(payload order by full_name), '[]'::jsonb) into v_idle_rows
  from (
    select jsonb_build_object(
        'site_id', null,
        'site_name', 'Idle Employees',
        'total_hours', r.total_hours,
        'below_threshold_hours', r.below_threshold_hours,
        'qualified_hours', r.qualified_hours,
        'standard_hours', r.standard_hours,
        'team_leader_hours', r.team_leader_hours,
        'supervisor_hours', r.supervisor_hours,
        'gross_salary', r.gross_salary,
        'has_missing_rate', r.has_missing_rate,
        'manually_edited', r.manually_edited,
        'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                    'site_id', l.site_id, 'site_name', l.site_name_snapshot,
                    'date', l.attendance_date, 'trade_id', l.trade_id,
                    'trade_name', l.trade_name_snapshot,
                    'salary_role', l.salary_role_snapshot,
                    'experience_tier', l.experience_tier,
                    'hours', l.hours, 'hourly_rate', l.hourly_rate,
                    'gross_amount', l.gross_amount) order by l.attendance_date), '[]'::jsonb)
                  from public.payroll_salary_line l
                  where l.payroll_employee_id = pe.id
                    and l.site_id is null),
        'employee_id', pe.employee_id,
        'full_name', e.full_name,
        'employee_code', e.employee_code,
        'nationality', e.nationality,
        'photo', e.photo,
        'trade_name', t.name,
        'salary_role', pe.salary_role_snapshot,
        'synthetic', false
      ) as payload, e.full_name
    from public.payroll_employee_site r
    join public.payroll_employee pe on pe.id = r.payroll_employee_id
    join public.employee e on e.id = pe.employee_id
    left join public.trades t on t.id = pe.trade_id_snapshot
    where pe.payroll_period_id = v_period.id
      and r.site_id is null

    union all

    select jsonb_build_object(
        'site_id', null,
        'site_name', 'Idle Employees',
        'total_hours', 0,
        'below_threshold_hours', 0,
        'qualified_hours', 0,
        'standard_hours', 0,
        'team_leader_hours', 0,
        'supervisor_hours', 0,
        'gross_salary', 0,
        'has_missing_rate', false,
        'manually_edited', false,
        'lines', '[]'::jsonb,
        'employee_id', pe.employee_id,
        'full_name', e.full_name,
        'employee_code', e.employee_code,
        'nationality', e.nationality,
        'photo', e.photo,
        'trade_name', t.name,
        'salary_role', pe.salary_role_snapshot,
        'synthetic', true
      ) as payload, e.full_name
    from public.payroll_employee pe
    join public.employee e on e.id = pe.employee_id
    left join public.trades t on t.id = pe.trade_id_snapshot
    where pe.payroll_period_id = v_period.id
      and e.current_site_id is null
      and not exists (
        select 1 from public.payroll_employee_site s
        where s.payroll_employee_id = pe.id and s.site_id is null)
  ) idle;

  if v_idle_rows is not null and jsonb_array_length(v_idle_rows) > 0 then
    v_sites := v_sites || jsonb_build_object(
      'site_id', null,
      'site_name', 'Idle Employees',
      'employees', jsonb_array_length(v_idle_rows),
      'total_hours', (select coalesce(round(sum((x->>'total_hours')::numeric), 2), 0)
                      from jsonb_array_elements(v_idle_rows) x),
      'gross_salary', (select coalesce(round(sum((x->>'gross_salary')::numeric), 2), 0)
                       from jsonb_array_elements(v_idle_rows) x),
      'rows', v_idle_rows,
      'idle', true
    );
  end if;

  -- consolidated per-employee rows — ONE row per employee for the Payroll
  -- page; includes the qualification fields used by the hours tooltip and the
  -- payment method (payment_type + card_type) for the new column / filter.
  -- threshold_date = first date the lifetime cumulative (opening + all
  -- tracked attendance) reaches 1,000 h — computed chronologically.
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', pe.id,
    'payroll_period_id', pe.payroll_period_id,
    'employee_id', pe.employee_id,
    'full_name', e.full_name,
    'employee_code', e.employee_code,
    'nationality', e.nationality,
    'photo', e.photo,
    'status', e.status,
    'camp_id', e.camp_id,
    'camp_name', c.name,
    'trade_id', pe.trade_id_snapshot,
    'trade_name', t.name,
    'payment_type', e.payment_type,
    'card_type', ct.name,
    'salary_role', pe.salary_role_snapshot,
    'manually_edited', pe.manually_edited,
    'total_hours', pe.total_hours,
    'opening_lifetime_hours', pe.opening_lifetime_hours,
    'closing_lifetime_hours', pe.closing_lifetime_hours,
    'below_threshold_hours', (select coalesce(sum(s.below_threshold_hours), 0)
                              from public.payroll_employee_site s
                              where s.payroll_employee_id = pe.id),
    'qualified_hours', (select coalesce(sum(s.qualified_hours), 0)
                        from public.payroll_employee_site s
                        where s.payroll_employee_id = pe.id),
    'unrated_hours', pe.unrated_hours,
    'unassigned_hours', pe.unassigned_hours,
    'gross_salary', pe.gross_salary,
    'advance', pe.advance,
    'deduction', pe.deduction,
    'net_salary', pe.net_salary,
    'payment_status', pe.payment_status,
    'paid_at', pe.paid_at,
    'paid_by', pe.paid_by,
    'paid_by_name', (select coalesce(name, email) from public.profiles where id = pe.paid_by),
    'notes', pe.notes,
    'join_date', e.join_date,
    'six_month_date', (coalesce(e.join_date, e.created_at::date) + interval '6 months')::date,
    'threshold_date', (select min(t.d) from (
        select a.date as d,
               coalesce(e.opening_hours, 0)
                 + sum(a.hours) over (order by a.date
                                      rows between unbounded preceding and current row) as cum
        from public.attendance a
        where a.employee_id = pe.employee_id
          and not a.is_hidden
          and a.hours is not null and a.hours > 0
      ) t where t.cum >= 1000),
    'sites', (select coalesce(jsonb_agg(jsonb_build_object(
                'site_id', s.site_id, 'site_name', s.site_name_snapshot,
                'total_hours', s.total_hours,
                'below_threshold_hours', s.below_threshold_hours,
                'qualified_hours', s.qualified_hours,
                'standard_hours', s.standard_hours,
                'team_leader_hours', s.team_leader_hours,
                'supervisor_hours', s.supervisor_hours,
                'gross_salary', s.gross_salary,
                'has_missing_rate', s.has_missing_rate,
                'manually_edited', s.manually_edited,
                'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                            'site_id', l.site_id, 'site_name', l.site_name_snapshot,
                            'date', l.attendance_date, 'trade_id', l.trade_id,
                            'trade_name', l.trade_name_snapshot,
                            'salary_role', l.salary_role_snapshot,
                            'experience_tier', l.experience_tier,
                            'hours', l.hours, 'hourly_rate', l.hourly_rate,
                            'gross_amount', l.gross_amount) order by l.attendance_date), '[]'::jsonb)
                          from public.payroll_salary_line l
                          where l.payroll_employee_id = pe.id
                            and (l.site_id is not distinct from s.site_id))
              ) order by s.gross_salary desc), '[]'::jsonb)
              from public.payroll_employee_site s where s.payroll_employee_id = pe.id)
  ) order by e.full_name), '[]'::jsonb) into v_employees
  from public.payroll_employee pe
  join public.employee e on e.id = pe.employee_id
  left join public.trades t on t.id = pe.trade_id_snapshot
  left join public.camp c on c.id = e.camp_id
  left join public.card_type ct on ct.id = e.card_type_id
  where pe.payroll_period_id = v_period.id;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', a.id, 'action', a.action, 'actor_name', a.actor_name,
    'details', a.details, 'created_at', a.created_at
  ) order by a.created_at desc), '[]'::jsonb) into v_audit
  from public.payroll_audit_log a where a.period_id = v_period.id;

  return jsonb_build_object(
    'exists', true,
    'period', jsonb_build_object(
      'id', v_period.id, 'year', v_period.year, 'month', v_period.month,
      'status', v_period.status, 'created_by', v_period.created_by,
      'finalized_by', v_period.finalized_by, 'finalized_at', v_period.finalized_at,
      'created_at', v_period.created_at),
    'totals', v_totals,
    'sites', v_sites,
    'employees', v_employees,
    'audit', v_audit
  );
end; $$;

-- ---------------------------------------------------------------------------
-- 8. Realtime — publish so open pages refresh when card types / notes change
-- ---------------------------------------------------------------------------
do $$ begin
  alter publication supabase_realtime add table public.card_type;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.employee_note;
exception when duplicate_object then null; end $$;


-- ============================================================================
-- 20261108 — ATTENDANCE SHARE LINKS (digital per-site sheet over WhatsApp)
-- ----------------------------------------------------------------------------
-- User request:
--   • a "Send Link" button on every site in the Attendance sheet generates a
--     shareable link (carrying the site name) for that site + viewed month
--   • a WhatsApp send option shares the link with the site supervisor
--   • opening the link shows a DIGITAL attendance sheet — hours, A (the ONLY
--     absent marker) or any short free text — with NO login required
--   • ONE-TIME USE: once the sheet is submitted the link locks (re-opening
--     shows the SAVED sheet + the date/time it was saved); any admin can
--     re-grant edit access to the same link when changes are needed
--   • all links are stored date-wise in a right sidebar on the attendance page
--
-- What changes:
--   1. attendance_share_link — new table (token-gated capability rows). RLS:
--      staff only (normal admins see/act on their assigned sites' links).
--   2. mark_attendance_core — the marking engine (parse → upsert → rating →
--      3-consecutive-absences warning) extracted out of mark_attendance so the
--      public submit path can reuse the EXACT same behaviour without a user
--      session. mark_attendance keeps its permission + date-effective
--      site-assignment checks and simply delegates. Execute on the core is
--      revoked from PUBLIC/anon — only the definer-owned wrappers reach it.
--   3. create_attendance_share_link / list_attendance_share_links /
--      grant_attendance_share_edit — admin-side lifecycle (permission checks
--      mirror mark_attendance: super admin = all sites, admin = assigned).
--   4. get_shared_attendance_sheet — PUBLIC (anon) read by token: live crew +
--      current marks while the link is editable, the saved snapshot once
--      submitted. Markable days follow the SAME date-effective engine
--      (emp_site_on_date) as the marking sheet.
--   5. submit_shared_attendance_sheet — PUBLIC (anon) one-time submit by
--      token: applies every changed cell through mark_attendance_core, stores
--      a full snapshot + submitted_at, then flips the link to read-only.
-- ============================================================================

-- 1. table -------------------------------------------------------------------
create table if not exists public.attendance_share_link (
  id uuid primary key default gen_random_uuid(),
  token text not null unique,
  site_id uuid references public.site(id) on delete set null,
  site_name text not null default '',
  month_key text not null,                       -- 'YYYY-MM'
  created_by uuid,
  created_at timestamptz not null default now(),
  status text not null default 'active' check (status in ('active', 'submitted')),
  submitted_at timestamptz,                      -- date + time the sheet got saved
  submitted_by text,
  submit_count int not null default 0,
  edit_granted_at timestamptz,                   -- last time an admin re-opened editing
  edit_granted_by uuid,
  sheet_data jsonb                               -- saved snapshot (what the link shows once locked)
);

create index if not exists idx_share_link_created on public.attendance_share_link(created_at desc);
create index if not exists idx_share_link_site on public.attendance_share_link(site_id);

comment on table public.attendance_share_link is
  'One-time shareable digital attendance sheet per site + month — token in the URL is the capability; once submitted the link is read-only until an admin grants edit access again';

alter table public.attendance_share_link enable row level security;

drop policy if exists share_link_select on public.attendance_share_link;
create policy share_link_select on public.attendance_share_link
  for select using (
    public.is_staff() and (
      public.is_super_admin()
      or site_id is null
      or public.site_access_allowed(site_id)
    )
  );

drop policy if exists share_link_insert on public.attendance_share_link;
create policy share_link_insert on public.attendance_share_link
  for insert with check (public.is_staff());

drop policy if exists share_link_update on public.attendance_share_link;
create policy share_link_update on public.attendance_share_link
  for update using (public.is_staff());

-- 2. marking engine extracted (no permission checks inside) -------------------
create or replace function public.mark_attendance_core(
  p_employee_id uuid, p_date date, p_value text default null, p_by uuid default null
)
returns public.attendance language plpgsql
security definer set search_path = public
as $$
declare
  result public.attendance;
  prev public.attendance;
  v_hours numeric := null;
  v_status text;
  v_note text := null;
  ot_delta numeric := 0;
  walk date;
  absent_dates date[] := array[p_date];
  v_trimmed text;
begin
  -- parse the cell value
  v_trimmed := btrim(coalesce(p_value, ''));
  if v_trimmed = '' then
    -- cleared cell: remove the record entirely
    delete from public.attendance where employee_id = p_employee_id and date = p_date;
    return prev;
  elsif lower(v_trimmed) = 'a' then
    -- ONLY "A" marks a day absent — any other free text never does
    v_status := 'absent';
  else
    -- numeric → hours; anything else → free-text marker (present, no hours)
    begin
      v_hours := v_trimmed::numeric;
    exception when others then
      v_hours := null;
    end;
    if v_hours is not null then
      if v_hours < 0 or v_hours > 24 then
        raise exception 'Hours must be between 0 and 24';
      end if;
      v_status := 'present';
    else
      if length(v_trimmed) > 40 then
        raise exception 'Free-text markers are limited to 40 characters — only A counts as absent';
      end if;
      v_status := 'present';
      v_note := v_trimmed;
    end if;
  end if;

  select * into prev from public.attendance
    where employee_id = p_employee_id and date = p_date;
  if prev.id is not null then
    ot_delta := greatest(0, coalesce(v_hours,0) - 8) - greatest(0, coalesce(prev.hours,0) - 8);
  else
    ot_delta := greatest(0, coalesce(v_hours,0) - 8);
  end if;

  insert into public.attendance (employee_id, date, status, hours, note)
  values (p_employee_id, p_date, v_status,
          case when v_status = 'present' then v_hours else null end,
          v_note)
  on conflict (employee_id, date) do update set
    status = excluded.status,
    hours = excluded.hours,
    note = excluded.note
  returning * into result;

  -- rating: +/- 0.2 stars per overtime-hour delta (hours above 8/day)
  if ot_delta <> 0 then
    update public.employee set rating = public.clamp_rating(rating + 0.2 * ot_delta) where id = p_employee_id;
  end if;

  -- auto-warning: 3 consecutive absences (walking back, skipping Fridays).
  -- Only status = 'absent' counts — free-text markers never trigger it.
  if v_status = 'absent' then
    walk := p_date - 1;
    while walk >= p_date - 7 loop
      if extract(isodow from walk) = 5 then walk := walk - 1; continue; end if;
      exit when not exists (
        select 1 from public.attendance
        where employee_id = p_employee_id and date = walk and status = 'absent' and not is_hidden
      );
      absent_dates := walk || absent_dates;
      walk := walk - 1;
    end loop;

    if array_length(absent_dates, 1) >= 3 then
      insert into public.warning (employee_id, reason, is_auto_generated, absent_dates, created_by)
      values (p_employee_id,
              'Auto-generated: ' || array_length(absent_dates,1) || ' consecutive absences detected (' ||
              (select string_agg(to_char(d,'YYYY-MM-DD'), ', ') from unnest(absent_dates) d) || ')',
              true, to_jsonb(absent_dates), p_by);
      update public.employee set rating = public.clamp_rating(rating - 0.5) where id = p_employee_id;
      -- fan out to super admins inline (notify_super_admins checks is_staff(),
      -- which a token-driven submit has no session for)
      insert into public.notification (profile_id, title, message, type, read, is_hidden)
      select p.id, 'Auto-Generated Warning',
             (select full_name || ' (' || employee_code || ') was absent 3+ consecutive days'
              from public.employee where id = p_employee_id),
             'warning', false, false
      from public.profiles p where p.role = 'super_admin';
    end if;
  end if;

  return result;
end; $$;

comment on function public.mark_attendance_core(uuid, date, text, uuid) is
  'Marking engine shared by mark_attendance (admin, permission-checked) and submit_shared_attendance_sheet (public, token-gated). NOT executable directly — execute revoked from PUBLIC/anon.';

-- only the definer-owned wrappers may reach the core
revoke execute on function public.mark_attendance_core(uuid, date, text, uuid) from public;
revoke execute on function public.mark_attendance_core(uuid, date, text, uuid) from anon;

-- mark_attendance = permission + date-effective site checks + the shared core
create or replace function public.mark_attendance(
  p_employee_id uuid, p_date date, p_value text default null
)
returns public.attendance language plpgsql
security definer set search_path = public
as $$
declare
  v_emp_site uuid;
begin
  if not public.has_menu_permission('attendance') and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;

  -- site-scoped marking is DATE-EFFECTIVE: normal admins may only mark days
  -- the employee belonged to one of their GRANTED sites on (branch sites +
  -- direct assignments; an employee moved mid-month stays markable at the old
  -- site for the days before the move and at the new site afterwards).
  -- Idle days remain super-admin only.
  select public.emp_site_on_date(p_employee_id, p_date) into v_emp_site;
  if not public.is_super_admin() then
    if v_emp_site is null then
      raise exception 'This employee has no site on this date — only super admins can mark idle employees';
    end if;
    if not public.site_access_allowed(v_emp_site) then
      raise exception 'Access denied — you can only mark attendance for your granted branches and assigned sites';
    end if;
  end if;

  return public.mark_attendance_core(p_employee_id, p_date, p_value, auth.uid());
end; $$;

-- 3. admin-side lifecycle ------------------------------------------------------
-- create a link for a site + month (the "Send Link" button) — ONE per
-- site + month per day: today's existing link is handed back (reused = true)
-- so clicking Send Link again just opens the links sidebar, never a duplicate
create or replace function public.create_attendance_share_link(
  p_site_id uuid, p_month text
)
returns jsonb language plpgsql
security definer set search_path = public
as $$
declare
  v_site public.site%rowtype;
  v_link public.attendance_share_link%rowtype;
  v_reused boolean := false;
begin
  if not public.has_menu_permission('attendance') and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;

  select * into v_site from public.site where id = p_site_id and is_active;
  if v_site.id is null then
    raise exception 'Site not found';
  end if;

  -- normal admins may only share links for their granted sites
  -- (branch sites + direct assignments)
  if not public.site_access_allowed(p_site_id) then
    raise exception 'Access denied — you can only share links for your granted branches and assigned sites';
  end if;

  if p_month !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' then
    raise exception 'Invalid month — expected YYYY-MM';
  end if;

  -- ONE LINK PER SITE + DAY: today's link for this site + month already
  -- exists → hand it back instead of creating another (newest wins when
  -- legacy same-day duplicates are present)
  select * into v_link
  from public.attendance_share_link
  where site_id = p_site_id
    and month_key = p_month
    and created_at::date = current_date
  order by created_at desc
  limit 1;

  if v_link.id is not null then
    v_reused := true;
  else
    insert into public.attendance_share_link
      (token, site_id, site_name, month_key, created_by)
    values (
      substr(md5(gen_random_uuid()::text || clock_timestamp()::text || random()::text), 1, 20),
      v_site.id, v_site.name, p_month, auth.uid()
    )
    returning * into v_link;
  end if;

  return jsonb_build_object(
    'id', v_link.id, 'token', v_link.token,
    'site_id', v_link.site_id, 'site_name', v_link.site_name,
    'month_key', v_link.month_key,
    'created_by', v_link.created_by,
    'created_by_name', (select name from public.profiles where id = v_link.created_by),
    'created_at', v_link.created_at,
    'status', v_link.status, 'submitted_at', v_link.submitted_at,
    'submitted_by', v_link.submitted_by, 'submit_count', v_link.submit_count,
    'edit_granted_at', v_link.edit_granted_at, 'edit_granted_by', v_link.edit_granted_by,
    'reused', v_reused);
end; $$;

-- every link the caller may see, newest first (the right sidebar)
create or replace function public.list_attendance_share_links()
returns jsonb language plpgsql
security definer set search_path = public
as $$
declare
  v_rows jsonb;
begin
  if not public.is_staff() then
    raise exception 'Access denied';
  end if;

  select coalesce(jsonb_agg(row order by (row->>'created_at') desc), '[]'::jsonb)
  into v_rows
  from (
    select jsonb_build_object(
      'id', l.id, 'token', l.token, 'site_id', l.site_id, 'site_name', l.site_name,
      'month_key', l.month_key, 'created_by', l.created_by,
      'created_by_name', (select name from public.profiles where id = l.created_by),
      'created_at', l.created_at, 'status', l.status, 'submitted_at', l.submitted_at,
      'submitted_by', l.submitted_by, 'submit_count', l.submit_count,
      'edit_granted_at', l.edit_granted_at, 'edit_granted_by', l.edit_granted_by) as row
    from public.attendance_share_link l
    where public.is_super_admin()
       or l.site_id is null
       or public.site_access_allowed(l.site_id)
  ) t;

  return v_rows;
end; $$;

-- re-open editing on a submitted link (any admin responsible for the site)
create or replace function public.grant_attendance_share_edit(
  p_token text
)
returns void language plpgsql
security definer set search_path = public
as $$
declare
  v_link public.attendance_share_link%rowtype;
begin
  if not public.has_menu_permission('attendance') and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;

  select * into v_link from public.attendance_share_link where token = p_token;
  if v_link.id is null then
    raise exception 'Link not found';
  end if;

  if not public.is_super_admin() then
    if v_link.site_id is null or not public.site_access_allowed(v_link.site_id) then
      raise exception 'Access denied — you can only manage links for your granted branches and assigned sites';
    end if;
  end if;

  update public.attendance_share_link
    set status = 'active',
        edit_granted_at = now(),
        edit_granted_by = auth.uid()
    where id = v_link.id;
end; $$;

revoke execute on function public.create_attendance_share_link(uuid, text) from anon;
revoke execute on function public.list_attendance_share_links() from anon;
revoke execute on function public.grant_attendance_share_edit(text) from anon;

-- 4. snapshot builder (shared by submit + the locked read view) ---------------
-- One row per employee who spent at least one day of the link's month at the
-- site (date-effective), with their CURRENT cell texts, row totals and the
-- crew grand totals. This is what gets frozen into sheet_data on submit.
create or replace function public.build_shared_sheet_snapshot(
  p_link_id uuid
)
returns jsonb language plpgsql
security definer set search_path = public
as $$
declare
  p_link public.attendance_share_link%rowtype;
  v_year int;
  v_month int;
  v_days int;
  v_first date;
  v_last date;
  v_employees jsonb := '[]'::jsonb;
  v_total_hours numeric := 0;
  v_total_absents int := 0;
begin
  select * into p_link from public.attendance_share_link where id = p_link_id;
  if p_link.id is null then
    raise exception 'Link not found';
  end if;

  v_year := (split_part(p_link.month_key, '-', 1))::int;
  v_month := (split_part(p_link.month_key, '-', 2))::int;
  v_days := extract(day from (make_date(v_year, v_month, 1) + interval '1 month - 1 day'))::int;
  v_first := make_date(v_year, v_month, 1);
  v_last := make_date(v_year, v_month, v_days);

  select coalesce(jsonb_agg(jsonb_build_object(
      'id', e.id, 'name', e.full_name, 'code', e.employee_code, 'trade', e.trade,
      'cells', e.cells, 'markable', e.markable,
      'total_hours', e.total_hours, 'absents', e.absents)
    order by e.full_name), '[]'::jsonb)
  into v_employees
  from (
    select emp.id, emp.full_name,
      coalesce((select t.name from public.trades t where t.id = emp.trade_id), emp.position) as trade,
      emp.employee_code,
      (select coalesce(jsonb_object_agg(to_char(a.date, 'YYYY-MM-DD'),
          case
            when a.status = 'absent' then 'A'
            when a.status = 'present' and a.hours is not null then a.hours::text
            when a.note is not null then a.note
            else ''
          end), '{}'::jsonb)
       from public.attendance a
       where a.employee_id = emp.id
         and a.date >= v_first and a.date <= v_last
         and not a.is_hidden) as cells,
      (select coalesce(jsonb_agg(to_char(d, 'YYYY-MM-DD') order by d), '[]'::jsonb)
       from generate_series(v_first, v_last, interval '1 day') d
       where public.emp_site_on_date(emp.id, d::date) = p_link.site_id) as markable,
      (select coalesce(sum(a.hours), 0) from public.attendance a
       where a.employee_id = emp.id and a.date >= v_first and a.date <= v_last
         and not a.is_hidden and a.hours is not null) as total_hours,
      (select count(*) from public.attendance a
       where a.employee_id = emp.id and a.date >= v_first and a.date <= v_last
         and not a.is_hidden and a.status = 'absent') as absents
    from public.employee emp
    where emp.status <> 'deleted'
      and exists (
        select 1 from generate_series(v_first, v_last, interval '1 day') d
        where public.emp_site_on_date(emp.id, d::date) = p_link.site_id
      )
  ) e;

  select coalesce(sum((emp->>'total_hours')::numeric), 0),
         coalesce(sum((emp->>'absents')::int), 0)
  into v_total_hours, v_total_absents
  from jsonb_array_elements(v_employees) emp;

  return jsonb_build_object(
    'saved_at', now(),
    'site_name', p_link.site_name,
    'month_key', p_link.month_key,
    'year', v_year, 'month', v_month, 'days', v_days,
    'employees', v_employees,
    'totals', jsonb_build_object('hours', round(v_total_hours, 2), 'absents', v_total_absents));
end; $$;

revoke execute on function public.build_shared_sheet_snapshot(uuid) from public;
revoke execute on function public.build_shared_sheet_snapshot(uuid) from anon;
revoke execute on function public.build_shared_sheet_snapshot(uuid) from authenticated;

-- 5. PUBLIC read by token (no login — the token IS the capability) ------------
create or replace function public.get_shared_attendance_sheet(
  p_token text
)
returns jsonb language plpgsql
security definer set search_path = public
as $$
declare
  v_link public.attendance_share_link%rowtype;
  v_snap jsonb;
begin
  select * into v_link from public.attendance_share_link where token = p_token;
  if v_link.id is null then
    return jsonb_build_object('exists', false);
  end if;

  -- submitted link → the SAVED sheet (read-only view) + save date/time
  if v_link.status = 'submitted' and v_link.sheet_data is not null then
    return jsonb_build_object(
      'exists', true, 'token', v_link.token,
      'site_id', v_link.site_id, 'site_name', v_link.site_name,
      'month_key', v_link.month_key,
      'status', v_link.status,
      'submitted_at', v_link.submitted_at,
      'submitted_by', v_link.submitted_by,
      'submit_count', v_link.submit_count,
      'edit_granted_at', v_link.edit_granted_at,
      'created_at', v_link.created_at,
      'today', to_char(current_date, 'YYYY-MM-DD'),
      'employees', '[]'::jsonb,
      'snapshot', v_link.sheet_data);
  end if;

  -- active link → live crew + current marks, editable until submitted
  v_snap := public.build_shared_sheet_snapshot(v_link.id);
  return jsonb_build_object(
    'exists', true, 'token', v_link.token,
    'site_id', v_link.site_id, 'site_name', v_link.site_name,
    'month_key', v_link.month_key,
    'year', (v_snap->>'year')::int, 'month', (v_snap->>'month')::int, 'days', (v_snap->>'days')::int,
    'status', v_link.status,
    'submitted_at', v_link.submitted_at,
    'submitted_by', v_link.submitted_by,
    'submit_count', v_link.submit_count,
    'edit_granted_at', v_link.edit_granted_at,
    'created_at', v_link.created_at,
    'today', to_char(current_date, 'YYYY-MM-DD'),
    'employees', v_snap->'employees',
    'snapshot', null);
end; $$;

grant execute on function public.get_shared_attendance_sheet(text) to anon, authenticated;

-- 6. PUBLIC one-time submit by token ------------------------------------------
-- p_entries: [{"employee_id":"…","date":"YYYY-MM-DD","value":"8|A|OT|"}] —
-- only CHANGED cells. Applies them through the shared marking engine, freezes
-- the snapshot, stamps submitted_at and locks the link.
create or replace function public.submit_shared_attendance_sheet(
  p_token text, p_entries jsonb default '[]'::jsonb, p_submitted_by text default null
)
returns jsonb language plpgsql
security definer set search_path = public
as $$
declare
  v_link public.attendance_share_link%rowtype;
  v_entry jsonb;
  v_emp public.employee%rowtype;
  v_date date;
  v_bad boolean;
  v_first date;
  v_last date;
  v_applied int := 0;
  v_skipped int := 0;
  v_snap jsonb;
begin
  select * into v_link from public.attendance_share_link where token = p_token;
  if v_link.id is null then
    raise exception 'Link not found';
  end if;

  -- ONE-TIME USE: once submitted the same link can never edit again until an
  -- admin grants edit access back
  if v_link.status <> 'active' then
    raise exception 'This sheet was already submitted and is locked — ask an admin to grant edit access to the link';
  end if;

  v_first := make_date((split_part(v_link.month_key, '-', 1))::int,
                       (split_part(v_link.month_key, '-', 2))::int, 1);
  v_last := (v_first + interval '1 month - 1 day')::date;

  for v_entry in select * from jsonb_array_elements(coalesce(p_entries, '[]'::jsonb))
  loop
    select * into v_emp from public.employee
      where id = coalesce((v_entry->>'employee_id')::uuid, '00000000-0000-0000-0000-000000000000'::uuid);
    if v_emp.id is null or v_emp.status = 'deleted' then
      v_skipped := v_skipped + 1;
      continue;
    end if;
    begin
      v_date := (v_entry->>'date')::date;
      v_bad := false;
    exception when others then
      v_bad := true;
    end;
    if v_bad then
      v_skipped := v_skipped + 1;
      continue;
    end if;

    -- only PAST days of the link's month, marked at THIS site (the same
    -- date-effective rule the marking sheet enforces)
    if v_date < v_first or v_date > v_last or v_date > current_date
       or public.emp_site_on_date(v_emp.id, v_date) is distinct from v_link.site_id then
      v_skipped := v_skipped + 1;
      continue;
    end if;

    begin
      perform public.mark_attendance_core(v_emp.id, v_date, coalesce(v_entry->>'value', ''), v_link.created_by);
    exception when others then
      raise exception '% — %', v_emp.full_name, sqlerrm;
    end;
    v_applied := v_applied + 1;
  end loop;

  -- freeze the saved sheet + stamp the date/time it got saved
  v_snap := public.build_shared_sheet_snapshot(v_link.id);
  update public.attendance_share_link
    set status = 'submitted',
        submitted_at = now(),
        submitted_by = nullif(btrim(coalesce(p_submitted_by, '')), ''),
        submit_count = submit_count + 1,
        sheet_data = v_snap
    where id = v_link.id
    returning submitted_at into v_link.submitted_at;

  return jsonb_build_object(
    'ok', true, 'applied', v_applied, 'skipped', v_skipped,
    'saved_at', v_link.submitted_at);
end; $$;

grant execute on function public.submit_shared_attendance_sheet(text, jsonb, text) to anon, authenticated;

-- 7. realtime — the admin sidebar refreshes when a sheet is submitted ---------
do $$ begin
  alter publication supabase_realtime add table public.attendance_share_link;
exception when duplicate_object then null; end $$;

-- ============================================================================
-- 20261108b — PAPER-STYLED shared sheet (the site DAILY ATTENDANCE form)
-- ----------------------------------------------------------------------------
-- User request:
--   • the shared link must open the site attendance PDF-STYLED PAPER (the A4
--     "DAILY ATTENDANCE" form used on the Sites page) — NOT the Excel-style
--     month marking grid
--   • the SIGNATURE column carries the clickable / editable options: each
--     employee row is marked Present (hours, default 10), Absent ("A") or a
--     short custom marker — exactly the marking-sheet cell grammar
--   • submitting writes through the SAME marking engine into the SAME
--     public.attendance table, so the in-app Excel marking sheet updates too
--
-- What changes:
--   1. build_shared_sheet_snapshot — per-employee is_team_leader / is_supervisor
--      flags (the paper's TL / SUPERVISOR row tints + trade suffixes) and the
--      paper header names: client_name + project_name from the site row.
--   2. submit_shared_attendance_sheet — new optional p_paper_date + p_extras
--      params: the date shown on the submitted paper and its EXTRA EMPLOYEES
--      rows are frozen into the snapshot. The TOTAL PRESENT / TOTAL ABSENT
--      boxes are computed SERVER-SIDE from the final marks of that date
--      (crew records + extra rows) — never trusted from the client. Signature
--      marks still flow through mark_attendance_core → public.attendance
--      (same table as the admin marking sheet → the Excel updates too).
--      The old 3-arg signature is dropped (no callers besides the updated
--      share page) so Postgres does not keep a stale overload.
--   3. get_shared_attendance_sheet — the live (active) view now carries
--      client_name / project_name; the submitted view back-fills paper_date
--      for LEGACY snapshots (saved by the previous month-grid version) with
--      the date the sheet was saved, so the paper always renders.
-- ============================================================================

-- 1. enriched snapshot builder -----------------------------------------------
create or replace function public.build_shared_sheet_snapshot(
  p_link_id uuid
)
returns jsonb language plpgsql
security definer set search_path = public
as $$
declare
  p_link public.attendance_share_link%rowtype;
  v_year int;
  v_month int;
  v_days int;
  v_first date;
  v_last date;
  v_employees jsonb := '[]'::jsonb;
  v_total_hours numeric := 0;
  v_total_absents int := 0;
begin
  select * into p_link from public.attendance_share_link where id = p_link_id;
  if p_link.id is null then
    raise exception 'Link not found';
  end if;

  v_year := (split_part(p_link.month_key, '-', 1))::int;
  v_month := (split_part(p_link.month_key, '-', 2))::int;
  v_days := extract(day from (make_date(v_year, v_month, 1) + interval '1 month - 1 day'))::int;
  v_first := make_date(v_year, v_month, 1);
  v_last := make_date(v_year, v_month, v_days);

  select coalesce(jsonb_agg(jsonb_build_object(
      'id', e.id, 'name', e.full_name, 'code', e.employee_code, 'trade', e.trade,
      'is_team_leader', e.is_team_leader, 'is_supervisor', e.is_supervisor,
      'cells', e.cells, 'markable', e.markable,
      'total_hours', e.total_hours, 'absents', e.absents)
    order by e.full_name), '[]'::jsonb)
  into v_employees
  from (
    select emp.id, emp.full_name,
      coalesce((select t.name from public.trades t where t.id = emp.trade_id), emp.position) as trade,
      emp.employee_code,
      (emp.is_team_leader and emp.team_leader_site_id = p_link.site_id) as is_team_leader,
      ( (emp.is_site_supervisor and emp.supervisor_site_id = p_link.site_id)
        or coalesce(coalesce((select t.name from public.trades t where t.id = emp.trade_id), emp.position), '') ilike '%supervisor%' )
        as is_supervisor,
      (select coalesce(jsonb_object_agg(to_char(a.date, 'YYYY-MM-DD'),
          case
            when a.status = 'absent' then 'A'
            when a.status = 'present' and a.hours is not null then a.hours::text
            when a.note is not null then a.note
            else ''
          end), '{}'::jsonb)
       from public.attendance a
       where a.employee_id = emp.id
         and a.date >= v_first and a.date <= v_last
         and not a.is_hidden) as cells,
      (select coalesce(jsonb_agg(to_char(d, 'YYYY-MM-DD') order by d), '[]'::jsonb)
       from generate_series(v_first, v_last, interval '1 day') d
       where public.emp_site_on_date(emp.id, d::date) = p_link.site_id) as markable,
      (select coalesce(sum(a.hours), 0) from public.attendance a
       where a.employee_id = emp.id and a.date >= v_first and a.date <= v_last
         and not a.is_hidden and a.hours is not null) as total_hours,
      (select count(*) from public.attendance a
       where a.employee_id = emp.id and a.date >= v_first and a.date <= v_last
         and not a.is_hidden and a.status = 'absent') as absents
    from public.employee emp
    where emp.status <> 'deleted'
      and exists (
        select 1 from generate_series(v_first, v_last, interval '1 day') d
        where public.emp_site_on_date(emp.id, d::date) = p_link.site_id
      )
  ) e;

  select coalesce(sum((emp->>'total_hours')::numeric), 0),
         coalesce(sum((emp->>'absents')::int), 0)
  into v_total_hours, v_total_absents
  from jsonb_array_elements(v_employees) emp;

  return jsonb_build_object(
    'saved_at', now(),
    'site_name', p_link.site_name,
    'client_name', (select s.client_name from public.site s where s.id = p_link.site_id),
    'project_name', coalesce(nullif((select s.project_name from public.site s where s.id = p_link.site_id), ''), p_link.site_name),
    'month_key', p_link.month_key,
    'year', v_year, 'month', v_month, 'days', v_days,
    'employees', v_employees,
    'totals', jsonb_build_object('hours', round(v_total_hours, 2), 'absents', v_total_absents));
end; $$;
revoke execute on function public.build_shared_sheet_snapshot(uuid) from public;
revoke execute on function public.build_shared_sheet_snapshot(uuid) from anon;
revoke execute on function public.build_shared_sheet_snapshot(uuid) from authenticated;

-- 2. one-time submit with the paper form's date + extra employees -------------
drop function if exists public.submit_shared_attendance_sheet(text, jsonb, text);

create or replace function public.submit_shared_attendance_sheet(
  p_token text, p_entries jsonb default '[]'::jsonb, p_submitted_by text default null,
  p_paper_date date default null, p_extras jsonb default '[]'::jsonb
)
returns jsonb language plpgsql
security definer set search_path = public
as $$
declare
  v_link public.attendance_share_link%rowtype;
  v_entry jsonb;
  v_emp public.employee%rowtype;
  v_date date;
  v_bad boolean;
  v_first date;
  v_last date;
  v_applied int := 0;
  v_skipped int := 0;
  v_snap jsonb;
  v_paper_date date;
  v_paper_extras jsonb := '[]'::jsonb;
  v_total_present int := 0;
  v_total_absent int := 0;
  v_extra jsonb;
begin
  select * into v_link from public.attendance_share_link where token = p_token;
  if v_link.id is null then
    raise exception 'Link not found';
  end if;

  -- ONE-TIME USE: once submitted the same link can never edit again until an
  -- admin grants edit access back
  if v_link.status <> 'active' then
    raise exception 'This sheet was already submitted and is locked — ask an admin to grant edit access to the link';
  end if;

  v_first := make_date((split_part(v_link.month_key, '-', 1))::int,
                       (split_part(v_link.month_key, '-', 2))::int, 1);
  v_last := (v_first + interval '1 month - 1 day')::date;

  -- the date the paper was showing (clamped into the month, never the future)
  v_paper_date := least(greatest(coalesce(p_paper_date, current_date), v_first), least(v_last, current_date));

  for v_entry in select * from jsonb_array_elements(coalesce(p_entries, '[]'::jsonb))
  loop
    select * into v_emp from public.employee
      where id = coalesce((v_entry->>'employee_id')::uuid, '00000000-0000-0000-0000-000000000000'::uuid);
    if v_emp.id is null or v_emp.status = 'deleted' then
      v_skipped := v_skipped + 1;
      continue;
    end if;
    begin
      v_date := (v_entry->>'date')::date;
      v_bad := false;
    exception when others then
      v_bad := true;
    end;
    if v_bad then
      v_skipped := v_skipped + 1;
      continue;
    end if;

    -- only PAST days of the link's month, marked at THIS site (the same
    -- date-effective rule the marking sheet enforces)
    if v_date < v_first or v_date > v_last or v_date > current_date
       or public.emp_site_on_date(v_emp.id, v_date) is distinct from v_link.site_id then
      v_skipped := v_skipped + 1;
      continue;
    end if;

    begin
      perform public.mark_attendance_core(v_emp.id, v_date, coalesce(v_entry->>'value', ''), v_link.created_by);
    exception when others then
      raise exception '% — %', v_emp.full_name, sqlerrm;
    end;
    v_applied := v_applied + 1;
  end loop;

  -- sanitised EXTRA EMPLOYEES rows (max 10, trimmed, length-capped)
  if jsonb_typeof(p_extras) = 'array' then
    select coalesce(jsonb_agg(jsonb_build_object(
        'name', left(btrim(coalesce(x->>'name', '')), 80),
        'code', left(btrim(coalesce(x->>'code', '')), 40),
        'trade', left(btrim(coalesce(x->>'trade', '')), 60),
        'mark', left(btrim(coalesce(x->>'mark', '')), 40))
      order by ord), '[]'::jsonb)
    into v_paper_extras
    from (
      select x, ord
      from jsonb_array_elements(p_extras) with ordinality as t(x, ord)
      limit 10
    ) s;
  end if;

  -- TOTAL PRESENT / TOTAL ABSENT boxes — computed from the FINAL marks of the
  -- paper's date: crew attendance rows (present = any mark that is not "A") +
  -- extra rows (mark not empty; "A" counts absent, anything else present)
  select
    count(*) filter (where a.status = 'present')
    + (select count(*) from jsonb_array_elements(v_paper_extras) e
       where btrim(coalesce(e->>'mark', '')) <> '' and upper(btrim(e->>'mark')) <> 'A'),
    count(*) filter (where a.status = 'absent')
    + (select count(*) from jsonb_array_elements(v_paper_extras) e
       where upper(btrim(e->>'mark')) = 'A')
  into v_total_present, v_total_absent
  from public.attendance a
  where a.date = v_paper_date
    and not a.is_hidden
    and public.emp_site_on_date(a.employee_id, a.date) = v_link.site_id;

  -- freeze the saved paper + stamp the date/time it got saved
  v_snap := public.build_shared_sheet_snapshot(v_link.id)
    || jsonb_build_object(
      'paper_date', to_char(v_paper_date, 'YYYY-MM-DD'),
      'extras', v_paper_extras,
      'total_present', v_total_present,
      'total_absent', v_total_absent);

  update public.attendance_share_link
    set status = 'submitted',
        submitted_at = now(),
        submitted_by = nullif(btrim(coalesce(p_submitted_by, '')), ''),
        submit_count = submit_count + 1,
        sheet_data = v_snap
    where id = v_link.id
    returning submitted_at into v_link.submitted_at;

  return jsonb_build_object(
    'ok', true, 'applied', v_applied, 'skipped', v_skipped,
    'saved_at', v_link.submitted_at,
    'paper_date', to_char(v_paper_date, 'YYYY-MM-DD'),
    'total_present', v_total_present, 'total_absent', v_total_absent);
end; $$;

grant execute on function public.submit_shared_attendance_sheet(text, jsonb, text, date, jsonb) to anon, authenticated;

-- 3. public read by token -----------------------------------------------------
create or replace function public.get_shared_attendance_sheet(
  p_token text
)
returns jsonb language plpgsql
security definer set search_path = public
as $$
declare
  v_link public.attendance_share_link%rowtype;
  v_snap jsonb;
begin
  select * into v_link from public.attendance_share_link where token = p_token;
  if v_link.id is null then
    return jsonb_build_object('exists', false);
  end if;

  -- submitted link → the SAVED paper (read-only view) + save date/time;
  -- legacy snapshots (saved by the month-grid version) get their paper_date
  -- back-filled with the date the sheet was saved
  if v_link.status = 'submitted' and v_link.sheet_data is not null then
    return jsonb_build_object(
      'exists', true, 'token', v_link.token,
      'site_id', v_link.site_id, 'site_name', v_link.site_name,
      'month_key', v_link.month_key,
      'status', v_link.status,
      'submitted_at', v_link.submitted_at,
      'submitted_by', v_link.submitted_by,
      'submit_count', v_link.submit_count,
      'edit_granted_at', v_link.edit_granted_at,
      'created_at', v_link.created_at,
      'today', to_char(current_date, 'YYYY-MM-DD'),
      'employees', '[]'::jsonb,
      'snapshot',
        case when v_link.sheet_data ? 'paper_date' then v_link.sheet_data
             else v_link.sheet_data
                  || jsonb_build_object('paper_date', to_char(v_link.submitted_at, 'YYYY-MM-DD'))
        end);
  end if;

  -- active link → live crew + current marks, editable until submitted
  v_snap := public.build_shared_sheet_snapshot(v_link.id);
  return jsonb_build_object(
    'exists', true, 'token', v_link.token,
    'site_id', v_link.site_id, 'site_name', v_link.site_name,
    'month_key', v_link.month_key,
    'year', (v_snap->>'year')::int, 'month', (v_snap->>'month')::int, 'days', (v_snap->>'days')::int,
    'client_name', v_snap->'client_name',
    'project_name', v_snap->'project_name',
    'status', v_link.status,
    'submitted_at', v_link.submitted_at,
    'submitted_by', v_link.submitted_by,
    'submit_count', v_link.submit_count,
    'edit_granted_at', v_link.edit_granted_at,
    'created_at', v_link.created_at,
    'today', to_char(current_date, 'YYYY-MM-DD'),
    'employees', v_snap->'employees',
    'snapshot', null);
end; $$;

grant execute on function public.get_shared_attendance_sheet(text) to anon, authenticated;

-- ============================================================================
-- 20261111 — PAYROLL SITE-NAME NULL CRASH (add trade from Payroll page)
-- ----------------------------------------------------------------------------
-- User report:
--   Adding a trade to an employee from the Payroll page (trade dropdown in
--   edit mode) failed with:
--     null value in column "site_name_snapshot" of relation
--     "payroll_employee_site" violates not-null constraint
--
-- Root cause:
--   calculate_employee_payroll resolved the site name with
--       select coalesce(s.name, 'No site') into v_site_name
--       from public.site s where s.id = r.site_id;
--   In PL/pgSQL, "SELECT INTO" with NO matching row silently sets the target
--   variable to NULL — the coalesce() inside the select list never executes.
--   So any attendance record with positive hours on a day the employee had
--   NO site (idle days / unresolvable or since-deleted site) produced a
--   salary line with site_name = NULL.
--
--   An employee WITHOUT a trade never reached the insert (their hours went
--   to "unassigned", which uses the literal 'No site' label). The moment a
--   trade was added from the Payroll page, update_salary_sheet_row →
--   payroll_upsert_employee re-priced the month, those hours became salary
--   lines, and the payroll_employee_site insert hit the NOT NULL constraint.
--
-- What changes:
--   1. calculate_employee_payroll: trade + site names are resolved with
--      SCALAR SUBQUERIES wrapped in coalesce(...) — no matching row now
--      yields 'No trade' / 'No site' instead of NULL.
--   2. payroll_upsert_employee: the site/line inserts additionally coalesce
--      the snapshot columns, so no future NULL can reach the tables
--      (defence in depth; the demo JS engine already behaved this way).
--
--   Behaviour is otherwise identical to the 20261104 bodies. No data needs
--   repairing — the constraint prevented any NULL row from being written.
-- ============================================================================

create or replace function public.calculate_employee_payroll(
  p_employee_id uuid, p_year int, p_month int
) returns jsonb language plpgsql stable
security definer set search_path = public
as $$
declare
  -- configurable qualification rule (site_settings → Salary Qualification)
  v_qual_hours int := public.salary_qual_hours();
  v_qual_months int := public.salary_qual_months();
  emp record;
  v_month_start date := make_date(p_year, p_month, 1);
  v_month_end   date := (make_date(p_year, p_month, 1) + interval '1 month' - interval '1 day')::date;
  v_six_month date;
  v_cum numeric;              -- lifetime hours BEFORE the current record
  v_opening numeric;
  v_total_hours numeric := 0;
  v_opening_lifetime numeric := 0;
  v_closing_lifetime numeric := 0;
  v_b numeric; v_q numeric;   -- below-threshold / qualified hours of the record
  v_day_qualified boolean;
  v_rate numeric;
  v_custom numeric;           -- per-employee custom rate in force that day
  v_assignment jsonb;
  v_trade_id uuid; v_role text; v_trade_name text;
  v_site_id uuid; v_site_name text;
  r record;
  v_lines jsonb := '[]'::jsonb;
  v_line jsonb;
  v_unrated numeric := 0;
  v_unassigned numeric := 0;
  v_gross numeric := 0;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;

  select e.* into emp from public.employee e
  where e.id = p_employee_id and e.status <> 'deleted';
  if emp.id is null then raise exception 'Employee not found'; end if;

  v_opening := coalesce(emp.opening_hours, 0);
  v_six_month := (coalesce(emp.join_date, emp.created_at::date) + make_interval(months => v_qual_months))::date;
  v_cum := v_opening;

  for r in
    select a.date, a.hours, public.emp_site_on_date(p_employee_id, a.date) as site_id
    from public.attendance a
    where a.employee_id = p_employee_id
      and not a.is_hidden
      and a.hours is not null and a.hours > 0
      and a.date <= v_month_end          -- history after the month cannot affect cumulation
    order by a.date
  loop
    -- resolve trade & role for THAT date (effective-dated, historical)
    v_assignment := public.emp_trade_on_date(p_employee_id, r.date);
    v_trade_id := (v_assignment->>'trade_id')::uuid;
    v_role     := v_assignment->>'salary_role';

    -- tier split at the qualification point
    --   • whole-day qualified on/after the months anniversary (start of day)
    --   • mid-record split when the hours threshold is crossed
    --   • already >= threshold cumulative (incl. opening) → qualified
    v_day_qualified := (r.date >= v_six_month) or (v_cum >= v_qual_hours);
    if v_day_qualified then
      v_b := 0; v_q := r.hours;
    elsif v_cum + r.hours >= v_qual_hours then
      v_b := v_qual_hours - v_cum;        -- hours still below the threshold
      v_q := r.hours - v_b;               -- remainder at the qualified rate
    else
      v_b := r.hours; v_q := 0;
    end if;
    v_cum := v_cum + r.hours;

    if r.date < v_month_start then
      v_opening_lifetime := v_cum;        -- lifetime balance entering the month
    else
      v_total_hours := v_total_hours + r.hours;
      v_closing_lifetime := v_cum;

      if v_trade_id is null then
        v_unassigned := v_unassigned + r.hours;
      else
        -- NULL-safe lookups via SCALAR SUBQUERIES. The old
        -- "select … into" left the target NULL when no row matched (idle
        -- days with no site, or a since-deleted site/trade row) — the
        -- coalesce inside the select list never ran, and
        -- payroll_upsert_employee then crashed on the NOT NULL
        -- site_name_snapshot the moment such an employee got a trade.
        v_trade_name := coalesce((select t.name from public.trades t where t.id = v_trade_id), 'No trade');
        v_site_name  := coalesce((select s.name from public.site s where s.id = r.site_id), 'No site');

        -- CUSTOM RATE in force for this employee × trade on this date?
        -- It overrides the whole role × tier grid: ONE line for all the
        -- day's hours (the tier label reflects the day's qualification).
        v_custom := public.employee_rate_on(p_employee_id, v_trade_id, r.date);
        if v_custom is not null then
          v_line := jsonb_build_object(
            'site_id', r.site_id, 'site_name', v_site_name, 'date', r.date,
            'trade_id', v_trade_id, 'trade_name', v_trade_name,
            'salary_role', v_role,
            'experience_tier', case when v_day_qualified then 'qualified' else 'below_threshold' end,
            'hours', round(r.hours, 2), 'hourly_rate', v_custom,
            'gross_amount', round(r.hours * v_custom, 2),
            'is_custom_rate', true);
          v_lines := v_lines || v_line;
          v_gross := v_gross + (v_line->>'gross_amount')::numeric;
        else
          -- below-threshold segment
          if v_b > 0 then
            v_rate := public.trade_rate_on(v_trade_id, v_role, 'below_threshold', r.date);
            if v_rate is null then v_unrated := v_unrated + v_b;
            else
              v_line := jsonb_build_object(
                'site_id', r.site_id, 'site_name', v_site_name, 'date', r.date,
                'trade_id', v_trade_id, 'trade_name', v_trade_name,
                'salary_role', v_role, 'experience_tier', 'below_threshold',
                'hours', round(v_b, 2), 'hourly_rate', v_rate,
                'gross_amount', round(v_b * v_rate, 2),
                'is_custom_rate', false);
              v_lines := v_lines || v_line;
              v_gross := v_gross + (v_line->>'gross_amount')::numeric;
            end if;
          end if;
          -- qualified segment
          if v_q > 0 then
            v_rate := public.trade_rate_on(v_trade_id, v_role, 'qualified', r.date);
            if v_rate is null then v_unrated := v_unrated + v_q;
            else
              v_line := jsonb_build_object(
                'site_id', r.site_id, 'site_name', v_site_name, 'date', r.date,
                'trade_id', v_trade_id, 'trade_name', v_trade_name,
                'salary_role', v_role, 'experience_tier', 'qualified',
                'hours', round(v_q, 2), 'hourly_rate', v_rate,
                'gross_amount', round(v_q * v_rate, 2),
                'is_custom_rate', false);
              v_lines := v_lines || v_line;
              v_gross := v_gross + (v_line->>'gross_amount')::numeric;
            end if;
          end if;
        end if;
      end if;
    end if;
  end loop;

  if v_opening_lifetime = 0 then v_opening_lifetime := v_opening; end if;
  if v_closing_lifetime = 0 then v_closing_lifetime := v_opening_lifetime; end if;

  return jsonb_build_object(
    'employee_id',              p_employee_id,
    'total_hours',              round(v_total_hours, 2),
    'opening_lifetime_hours',   round(v_opening_lifetime, 2),
    'closing_lifetime_hours',   round(v_closing_lifetime, 2),
    'below_threshold_hours',    0,  -- filled by the aggregates below
    'qualified_hours',          0,
    'unrated_hours',            round(v_unrated, 2),
    'unassigned_hours',         round(v_unassigned, 2),
    'gross_salary',             round(v_gross, 2),
    'lines',                    v_lines
  );
end; $$;-- ---------------------------------------------------------------------------
-- 2. payroll_upsert_employee — same body as 20261104, with the snapshot
--    columns coalesced so a NULL name can never reach the NOT NULL tables
--    (defence in depth on top of the fixed calculation above).
-- ---------------------------------------------------------------------------
create or replace function public.payroll_upsert_employee(
  p_period public.payroll_period, p_employee_id uuid
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  emp record;
  calc jsonb;
  v_pe public.payroll_employee;
  v_pe_id uuid;
  v_site jsonb;
  v_line jsonb;
  v_role_hours numeric;
  v_tier_hours numeric;
  v_site_row jsonb;
  v_key text;
  v_sites jsonb := '{}'::jsonb;   -- coalesced site key → aggregate object
  v_agg jsonb;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;

  select e.*, t.name as trade_name into emp
  from public.employee e left join public.trades t on t.id = e.trade_id
  where e.id = p_employee_id and e.status <> 'deleted';
  if emp.id is null then return; end if;

  calc := public.calculate_employee_payroll(p_employee_id, p_period.year, p_period.month);

  -- aggregate lines into site buckets
  for v_line in select * from jsonb_array_elements(calc->'lines') loop
    v_key := coalesce(v_line->>'site_id', '__none__');
    v_agg := v_sites->v_key;
    if v_agg is null then
      v_agg := jsonb_build_object(
        'site_id', (v_line->'site_id'),
        'site_name', coalesce(v_line->>'site_name', 'No site'),
        'total_hours', 0, 'below_threshold_hours', 0, 'qualified_hours', 0,
        'standard_hours', 0, 'team_leader_hours', 0, 'supervisor_hours', 0,
        'gross_salary', 0, 'has_missing_rate', false);
    end if;
    v_agg := jsonb_set(v_agg, '{total_hours}',
      to_jsonb(round(((v_agg->>'total_hours')::numeric + (v_line->>'hours')::numeric), 2)));
    v_tier_hours := (v_line->>'hours')::numeric;
    v_agg := jsonb_set(v_agg, array[(v_line->>'experience_tier') || '_hours'],
      to_jsonb(round(((v_agg->((v_line->>'experience_tier') || '_hours'))::numeric + v_tier_hours), 2)));
    v_role_hours := (v_agg->((v_line->>'salary_role') || '_hours'))::numeric + v_tier_hours;
    v_agg := jsonb_set(v_agg, array[(v_line->>'salary_role') || '_hours'], to_jsonb(round(v_role_hours, 2)));
    v_agg := jsonb_set(v_agg, '{gross_salary}',
      to_jsonb(round(((v_agg->>'gross_salary')::numeric + (v_line->>'gross_amount')::numeric), 2)));
    v_sites := jsonb_set(v_sites, array[v_key], v_agg);
  end loop;

  -- unassigned/unrated hours still appear under "No site" so hours reconcile
  if (calc->>'unassigned_hours')::numeric > 0 or (calc->>'unrated_hours')::numeric > 0 then
    v_agg := v_sites->'__none__';
    if v_agg is null then
      v_agg := jsonb_build_object(
        'site_id', null, 'site_name', 'No site',
        'total_hours', 0, 'below_threshold_hours', 0, 'qualified_hours', 0,
        'standard_hours', 0, 'team_leader_hours', 0, 'supervisor_hours', 0,
        'gross_salary', 0, 'has_missing_rate', false);
    end if;
    v_agg := jsonb_set(v_agg, '{total_hours}', to_jsonb(round(
      (v_agg->>'total_hours')::numeric + (calc->>'unassigned_hours')::numeric + (calc->>'unrated_hours')::numeric, 2)));
    if (calc->>'unrated_hours')::numeric > 0 then
      v_agg := jsonb_set(v_agg, '{has_missing_rate}', 'true');
    end if;
    v_sites := jsonb_set(v_sites, array['__none__'], v_agg);
  end if;

  -- upsert the employee settlement row (adjustments preserved)
  insert into public.payroll_employee (
    payroll_period_id, employee_id,
    opening_lifetime_hours, closing_lifetime_hours,
    total_hours, unrated_hours, unassigned_hours, gross_salary,
    trade_id_snapshot, salary_role_snapshot, net_salary
  ) values (
    p_period.id, p_employee_id,
    (calc->>'opening_lifetime_hours')::numeric, (calc->>'closing_lifetime_hours')::numeric,
    (calc->>'total_hours')::numeric,
    (calc->>'unrated_hours')::numeric, (calc->>'unassigned_hours')::numeric,
    (calc->>'gross_salary')::numeric,
    emp.trade_id, emp.salary_role,
    (calc->>'gross_salary')::numeric
  )
  on conflict (payroll_period_id, employee_id) do update set
    opening_lifetime_hours = excluded.opening_lifetime_hours,
    closing_lifetime_hours = excluded.closing_lifetime_hours,
    total_hours            = excluded.total_hours,
    unrated_hours          = excluded.unrated_hours,
    unassigned_hours       = excluded.unassigned_hours,
    gross_salary           = excluded.gross_salary,
    trade_id_snapshot      = excluded.trade_id_snapshot,
    salary_role_snapshot   = excluded.salary_role_snapshot,
    net_salary             = excluded.gross_salary
                              - public.payroll_employee.advance
                              - public.payroll_employee.deduction,
    updated_at             = now()
  returning * into v_pe;
  v_pe_id := v_pe.id;

  -- refresh the pure-calculation children (site rows + lines)
  delete from public.payroll_employee_site where payroll_employee_id = v_pe_id;
  delete from public.payroll_salary_line  where payroll_employee_id = v_pe_id;

  for v_key in select jsonb_object_keys(v_sites) loop
    v_site_row := v_sites->v_key;
    insert into public.payroll_employee_site (
      payroll_employee_id, site_id, site_name_snapshot,
      total_hours, below_threshold_hours, qualified_hours,
      standard_hours, team_leader_hours, supervisor_hours,
      gross_salary, has_missing_rate, calculation_details
    ) values (
      v_pe_id,
      nullif(v_key, '__none__')::uuid,
      coalesce(v_site_row->>'site_name', 'No site'),
      (v_site_row->>'total_hours')::numeric,
      (v_site_row->>'below_threshold_hours')::numeric,
      (v_site_row->>'qualified_hours')::numeric,
      (v_site_row->>'standard_hours')::numeric,
      (v_site_row->>'team_leader_hours')::numeric,
      (v_site_row->>'supervisor_hours')::numeric,
      (v_site_row->>'gross_salary')::numeric,
      coalesce((v_site_row->>'has_missing_rate')::boolean, false),
      v_site_row
    );
  end loop;

  for v_line in select * from jsonb_array_elements(calc->'lines') loop
    insert into public.payroll_salary_line (
      payroll_employee_id, site_id, site_name_snapshot, attendance_date,
      trade_id, trade_name_snapshot, salary_role_snapshot, experience_tier,
      hours, hourly_rate, gross_amount
    ) values (
      v_pe_id,
      (v_line->>'site_id')::uuid,
      coalesce(v_line->>'site_name', 'No site'),
      (v_line->>'date')::date,
      (v_line->>'trade_id')::uuid,
      coalesce(v_line->>'trade_name', 'No trade'),
      coalesce(v_line->>'salary_role', 'standard'),
      v_line->>'experience_tier',
      (v_line->>'hours')::numeric,
      (v_line->>'hourly_rate')::numeric,
      (v_line->>'gross_amount')::numeric
    );
  end loop;
end; $$;


-- ============================================================================
-- 20261111b — ABSENT DEDUCTION (attendance-driven, computed at generation)
-- ----------------------------------------------------------------------------
-- User request:
--   If an employee has MORE THAN 2 absent days in a payroll month, an amount
--   of AED 25 is imposed as a deduction for EACH absent day from the 3rd
--   onwards. The payroll includes it as "ABSENT DEDUCTION" (separate from the
--   manually administered deduction), and the Payroll page opens a per-site
--   attendance calendar for the employee when the deduction amount is clicked.
--
-- Rule (mirrored exactly by the demo engine — src/lib/data/demo-salary.ts):
--   absent_count   = # attendance rows of the month with status 'absent'
--                    (not hidden) — 'A' is the ONLY absent marker
--   absent_deduct. = greatest(absent_count - absent_free_days, 0)
--                    * absent_deduction_amount
--                    (CONFIGURABLE — deduction_settings table, 20261111c;
--                     defaults 2 free days / AED 25 per absence after those)
--   net_salary     = gross_salary - advance - deduction - absent_deduction
--
-- What changes:
--   1. payroll_employee.absent_deduction — new column (default 0).
--   2. payroll_upsert_employee — counts the month's absences, stores the
--      deduction and includes it in net_salary (insert + conflict update).
--      Also RESTORES the manually_edited guard documented since 20261103b
--      ("a hand-edited settlement is never recalculated") which the
--      20261104/20261111 bodies accidentally dropped — the demo engine and
--      update_salary_sheet_row always kept it.
--   3. update_payroll_adjustment / update_salary_sheet_row — net_salary now
--      subtracts absent_deduction too (the automatic part is never edited).
--   4. get_salary_sheet — exposes absent_deduction per employee and includes
--      it in the totals' deductions sum.
--
-- Data: no backfill needed. DRAFT periods recalculate on their next view
-- (get_salary_sheet regenerates drafts) and pick the rule up automatically;
-- FINALIZED periods stay locked exactly as they were paid.
-- ============================================================================

alter table public.payroll_employee
  add column if not exists absent_deduction numeric(12,2) not null default 0;

-- ---------------------------------------------------------------------------
-- 1. payroll_upsert_employee — 20261111 body + manually_edited guard restored
--    + absent deduction computed from the month's attendance
-- ---------------------------------------------------------------------------
create or replace function public.payroll_upsert_employee(
  p_period public.payroll_period, p_employee_id uuid
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  emp record;
  calc jsonb;
  v_pe public.payroll_employee;
  v_pe_id uuid;
  v_site jsonb;
  v_line jsonb;
  v_role_hours numeric;
  v_tier_hours numeric;
  v_site_row jsonb;
  v_key text;
  v_sites jsonb := '{}'::jsonb;   -- coalesced site key → aggregate object
  v_agg jsonb;
  v_month_start date;
  v_month_end date;
  v_absent_count int := 0;
  v_absent_deduction numeric := 0;
  v_free_days int := 2;
  v_ded_amount numeric := 25;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;

  -- THE SHEET RECORD HAS PRIORITY: a settlement edited by hand in the Salary
  -- Sheet is never recalculated until reset_payroll_employee_auto is used.
  if exists (select 1 from public.payroll_employee pe
             where pe.payroll_period_id = p_period.id
               and pe.employee_id = p_employee_id
               and pe.manually_edited) then
    return;
  end if;

  select e.*, t.name as trade_name into emp
  from public.employee e left join public.trades t on t.id = e.trade_id
  where e.id = p_employee_id and e.status <> 'deleted';
  if emp.id is null then return; end if;

  -- ABSENT DEDUCTION — 'A' attendance rows of this payroll month; the first
  -- absent_free_days absences are free (Deduction Management — 20261111c),
  -- every absence after those costs absent_deduction_amount. No settings
  -- row → the defaults 2 / AED 25.
  select s.absent_free_days, s.absent_deduction_amount
  into v_free_days, v_ded_amount
  from public.deduction_settings s where s.id = 1;
  if v_free_days is null then
    v_free_days := 2; v_ded_amount := 25;
  end if;
  v_month_start := make_date(p_period.year, p_period.month, 1);
  v_month_end   := (v_month_start + interval '1 month' - interval '1 day')::date;
  select count(*) into v_absent_count
  from public.attendance a
  where a.employee_id = p_employee_id
    and not a.is_hidden
    and a.status = 'absent'
    and a.date >= v_month_start and a.date <= v_month_end;
  v_absent_deduction := greatest(v_absent_count - v_free_days, 0) * v_ded_amount;

  calc := public.calculate_employee_payroll(p_employee_id, p_period.year, p_period.month);

  -- aggregate lines into site buckets
  for v_line in select * from jsonb_array_elements(calc->'lines') loop
    v_key := coalesce(v_line->>'site_id', '__none__');
    v_agg := v_sites->v_key;
    if v_agg is null then
      v_agg := jsonb_build_object(
        'site_id', (v_line->'site_id'),
        'site_name', coalesce(v_line->>'site_name', 'No site'),
        'total_hours', 0, 'below_threshold_hours', 0, 'qualified_hours', 0,
        'standard_hours', 0, 'team_leader_hours', 0, 'supervisor_hours', 0,
        'gross_salary', 0, 'has_missing_rate', false);
    end if;
    v_agg := jsonb_set(v_agg, '{total_hours}',
      to_jsonb(round(((v_agg->>'total_hours')::numeric + (v_line->>'hours')::numeric), 2)));
    v_tier_hours := (v_line->>'hours')::numeric;
    v_agg := jsonb_set(v_agg, array[(v_line->>'experience_tier') || '_hours'],
      to_jsonb(round(((v_agg->((v_line->>'experience_tier') || '_hours'))::numeric + v_tier_hours), 2)));
    v_role_hours := (v_agg->((v_line->>'salary_role') || '_hours'))::numeric + v_tier_hours;
    v_agg := jsonb_set(v_agg, array[(v_line->>'salary_role') || '_hours'], to_jsonb(round(v_role_hours, 2)));
    v_agg := jsonb_set(v_agg, '{gross_salary}',
      to_jsonb(round(((v_agg->>'gross_salary')::numeric + (v_line->>'gross_amount')::numeric), 2)));
    v_sites := jsonb_set(v_sites, array[v_key], v_agg);
  end loop;

  -- unassigned/unrated hours still appear under "No site" so hours reconcile
  if (calc->>'unassigned_hours')::numeric > 0 or (calc->>'unrated_hours')::numeric > 0 then
    v_agg := v_sites->'__none__';
    if v_agg is null then
      v_agg := jsonb_build_object(
        'site_id', null, 'site_name', 'No site',
        'total_hours', 0, 'below_threshold_hours', 0, 'qualified_hours', 0,
        'standard_hours', 0, 'team_leader_hours', 0, 'supervisor_hours', 0,
        'gross_salary', 0, 'has_missing_rate', false);
    end if;
    v_agg := jsonb_set(v_agg, '{total_hours}', to_jsonb(round(
      (v_agg->>'total_hours')::numeric + (calc->>'unassigned_hours')::numeric + (calc->>'unrated_hours')::numeric, 2)));
    if (calc->>'unrated_hours')::numeric > 0 then
      v_agg := jsonb_set(v_agg, '{has_missing_rate}', 'true');
    end if;
    v_sites := jsonb_set(v_sites, array['__none__'], v_agg);
  end if;

  -- upsert the employee settlement row (adjustments preserved)
  insert into public.payroll_employee (
    payroll_period_id, employee_id,
    opening_lifetime_hours, closing_lifetime_hours,
    total_hours, unrated_hours, unassigned_hours, gross_salary,
    trade_id_snapshot, salary_role_snapshot, absent_deduction, net_salary
  ) values (
    p_period.id, p_employee_id,
    (calc->>'opening_lifetime_hours')::numeric, (calc->>'closing_lifetime_hours')::numeric,
    (calc->>'total_hours')::numeric,
    (calc->>'unrated_hours')::numeric, (calc->>'unassigned_hours')::numeric,
    (calc->>'gross_salary')::numeric,
    emp.trade_id, emp.salary_role,
    v_absent_deduction,
    round((calc->>'gross_salary')::numeric - v_absent_deduction, 2)
  )
  on conflict (payroll_period_id, employee_id) do update set
    opening_lifetime_hours = excluded.opening_lifetime_hours,
    closing_lifetime_hours = excluded.closing_lifetime_hours,
    total_hours            = excluded.total_hours,
    unrated_hours          = excluded.unrated_hours,
    unassigned_hours       = excluded.unassigned_hours,
    gross_salary           = excluded.gross_salary,
    trade_id_snapshot      = excluded.trade_id_snapshot,
    salary_role_snapshot   = excluded.salary_role_snapshot,
    absent_deduction       = excluded.absent_deduction,
    net_salary             = excluded.gross_salary
                              - public.payroll_employee.advance
                              - public.payroll_employee.deduction
                              - excluded.absent_deduction,
    updated_at             = now()
  returning * into v_pe;
  v_pe_id := v_pe.id;

  -- refresh the pure-calculation children (site rows + lines)
  delete from public.payroll_employee_site where payroll_employee_id = v_pe_id;
  delete from public.payroll_salary_line  where payroll_employee_id = v_pe_id;

  for v_key in select jsonb_object_keys(v_sites) loop
    v_site_row := v_sites->v_key;
    insert into public.payroll_employee_site (
      payroll_employee_id, site_id, site_name_snapshot,
      total_hours, below_threshold_hours, qualified_hours,
      standard_hours, team_leader_hours, supervisor_hours,
      gross_salary, has_missing_rate, calculation_details
    ) values (
      v_pe_id,
      nullif(v_key, '__none__')::uuid,
      coalesce(v_site_row->>'site_name', 'No site'),
      (v_site_row->>'total_hours')::numeric,
      (v_site_row->>'below_threshold_hours')::numeric,
      (v_site_row->>'qualified_hours')::numeric,
      (v_site_row->>'standard_hours')::numeric,
      (v_site_row->>'team_leader_hours')::numeric,
      (v_site_row->>'supervisor_hours')::numeric,
      (v_site_row->>'gross_salary')::numeric,
      coalesce((v_site_row->>'has_missing_rate')::boolean, false),
      v_site_row
    );
  end loop;

  for v_line in select * from jsonb_array_elements(calc->'lines') loop
    insert into public.payroll_salary_line (
      payroll_employee_id, site_id, site_name_snapshot, attendance_date,
      trade_id, trade_name_snapshot, salary_role_snapshot, experience_tier,
      hours, hourly_rate, gross_amount
    ) values (
      v_pe_id,
      (v_line->>'site_id')::uuid,
      coalesce(v_line->>'site_name', 'No site'),
      (v_line->>'date')::date,
      (v_line->>'trade_id')::uuid,
      coalesce(v_line->>'trade_name', 'No trade'),
      coalesce(v_line->>'salary_role', 'standard'),
      v_line->>'experience_tier',
      (v_line->>'hours')::numeric,
      (v_line->>'hourly_rate')::numeric,
      (v_line->>'gross_amount')::numeric
    );
  end loop;
end; $$;

-- ---------------------------------------------------------------------------
-- 20261111c — Deduction Management RPCs (Trade Management → Deductions tab)
-- ---------------------------------------------------------------------------
create or replace function public.get_deduction_settings()
returns jsonb language plpgsql stable
security definer set search_path = public
as $$
declare
  s public.deduction_settings;
  v_actor text;
begin
  if not public.is_staff() then raise exception 'Access denied'; end if;

  select * into s from public.deduction_settings where id = 1;
  if s.id is null then
    -- no row yet (should not happen — seeded by the migration): ship defaults
    return jsonb_build_object(
      'absent_free_days', 2,
      'absent_deduction_amount', 25,
      'updated_at', null,
      'updated_by_name', null);
  end if;

  select coalesce(name, email) into v_actor from public.profiles where id = s.updated_by;
  return jsonb_build_object(
    'absent_free_days', s.absent_free_days,
    'absent_deduction_amount', s.absent_deduction_amount,
    'updated_at', s.updated_at,
    'updated_by_name', v_actor);
end; $$;

create or replace function public.update_deduction_settings(
  p_free_days int, p_amount numeric
) returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_before public.deduction_settings;
  v_actor text;
begin
  if not public.has_menu_permission('trade_management') then
    raise exception 'Access denied';
  end if;
  if p_free_days is null or p_free_days < 0 or p_free_days > 31 then
    raise exception 'Free absent days must be a whole number between 0 and 31';
  end if;
  if p_amount is null or p_amount < 0 then
    raise exception 'Deduction per absent day must be 0 or more';
  end if;

  select * into v_before from public.deduction_settings where id = 1;
  -- the on-conflict insert below guarantees the row exists even on a DB
  -- where the default insert was skipped

  insert into public.deduction_settings (id, absent_free_days, absent_deduction_amount,
                                         updated_at, updated_by)
  values (1, p_free_days, round(p_amount, 2), now(), auth.uid())
  on conflict (id) do update set
    absent_free_days        = excluded.absent_free_days,
    absent_deduction_amount = excluded.absent_deduction_amount,
    updated_at              = excluded.updated_at,
    updated_by              = excluded.updated_by;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();
  insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
  values (null, 'deduction_settings', auth.uid(), v_actor,
          'Absent deduction rule: first ' || p_free_days
          || ' absence' || case when p_free_days = 1 then '' else 's' end
          || ' free, AED ' || round(p_amount, 2) || ' per absence after that (was '
          || coalesce(v_before.absent_free_days, 2) || ' free / AED '
          || coalesce(v_before.absent_deduction_amount, 25) || ')');

  return jsonb_build_object(
    'absent_free_days', p_free_days,
    'absent_deduction_amount', round(p_amount, 2),
    'updated_at', now(),
    'updated_by_name', v_actor);
end; $$;

-- ---------------------------------------------------------------------------
-- 2. update_payroll_adjustment — net now includes the automatic absent
--    deduction (only advance / deduction / notes are editable by hand)
-- ---------------------------------------------------------------------------
create or replace function public.update_payroll_adjustment(
  p_payroll_employee_id uuid, p_advance numeric, p_deduction numeric, p_notes text
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare v_pe public.payroll_employee;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;
  if p_advance is null or p_advance < 0 then raise exception 'Advance must be 0 or more'; end if;
  if p_deduction is null or p_deduction < 0 then raise exception 'Deduction must be 0 or more'; end if;

  select * into v_pe from public.payroll_employee where id = p_payroll_employee_id;
  if v_pe.id is null then raise exception 'Payroll employee not found'; end if;
  if v_pe.payment_status = 'paid' then
    raise exception 'This employee is already marked paid — reopen the payroll to correct it';
  end if;

  update public.payroll_employee set
    advance = round(p_advance, 2),
    deduction = round(p_deduction, 2),
    notes = nullif(btrim(coalesce(p_notes, '')), ''),
    net_salary = gross_salary - round(p_advance, 2) - round(p_deduction, 2) - absent_deduction,
    updated_at = now()
  where id = p_payroll_employee_id;
end; $$;

-- ---------------------------------------------------------------------------
-- 3. update_salary_sheet_row — identical to the 20261105b body except the
--    final net recomputation subtracts absent_deduction as well
-- ---------------------------------------------------------------------------
create or replace function public.update_salary_sheet_row(p_payload jsonb)
returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_payload jsonb := case when jsonb_typeof(p_payload) = 'string'
                          then (p_payload #>> '{}')::jsonb else p_payload end;
  v_pe_id uuid;
  v_pe public.payroll_employee;
  v_period public.payroll_period;
  v_emp public.employee;
  v_emp_name text;
  v_trade_id uuid;
  v_trade_name text;
  v_has_trade_change boolean := false;
  v_was_manual boolean;
  v_month_start date;
  v_sites jsonb;
  v_site jsonb;
  v_site_key text;
  v_row public.payroll_employee_site;
  v_hours numeric;
  v_gross numeric;
  v_rate numeric;
  v_total numeric;
  v_gross_total numeric;
  v_advance numeric;
  v_deduction numeric;
  v_notes text;
  v_actor text;
  v_details text := '';
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;
  if v_payload is null or jsonb_typeof(v_payload) <> 'object' then
    raise exception 'Invalid payload — expected a JSON object';
  end if;

  v_pe_id := nullif(v_payload->>'payroll_employee_id', '')::uuid;
  if v_pe_id is null then raise exception 'payroll_employee_id is required'; end if;

  select * into v_pe from public.payroll_employee where id = v_pe_id;
  if v_pe.id is null then raise exception 'Payroll employee not found'; end if;
  if v_pe.payment_status = 'paid' then
    raise exception 'This employee is already marked paid — reopen the payroll to correct it';
  end if;

  select * into v_period from public.payroll_period where id = v_pe.payroll_period_id;
  select * into v_emp from public.employee where id = v_pe.employee_id;
  if v_emp.id is null then raise exception 'Employee not found'; end if;
  v_emp_name := v_emp.full_name;
  v_month_start := make_date(v_period.year, v_period.month, 1);
  v_was_manual := v_pe.manually_edited;

  -- 1. trade picked in the sheet / payroll → OVERWRITE the stored trade + assignment
  if v_payload ? 'trade_id' then
    v_trade_id := nullif(v_payload->>'trade_id', '')::uuid;
    if v_trade_id is not null then
      select name into v_trade_name from public.trades where id = v_trade_id;
      if v_trade_name is null then raise exception 'Trade not found'; end if;
    end if;
    if v_trade_id is distinct from v_emp.trade_id then
      v_has_trade_change := true;
      -- the new trade applies from the 1st of this payroll month
      perform public.apply_employee_assignment(
        v_emp.id, v_trade_id, coalesce(v_emp.salary_role, 'standard'), v_month_start);
      update public.employee
        set trade_id = v_trade_id, updated_at = now()
        where id = v_emp.id;
      update public.payroll_employee
        set trade_id_snapshot = v_trade_id, updated_at = now()
        where id = v_pe_id;
      -- refresh the employee row so later steps see the NEW trade
      select * into v_emp from public.employee where id = v_pe.employee_id;
      v_details := v_details || 'trade → ' || coalesce(v_trade_name, 'no trade') || '; ';
    end if;
  end if;

  -- 2. manual site overrides — the sheet record wins
  if v_payload ? 'sites' then
    v_sites := v_payload->'sites';
    if jsonb_typeof(v_sites) = 'string' then v_sites := (v_sites #>> '{}')::jsonb; end if;
    if v_sites is null or jsonb_typeof(v_sites) <> 'array' then
      raise exception 'sites must be a JSON array';
    end if;

    for v_site in select * from jsonb_array_elements(v_sites) loop
      v_site_key := coalesce(v_site->>'site_id', '');
      if v_site_key = '' then
        select * into v_row from public.payroll_employee_site
          where payroll_employee_id = v_pe_id and site_id is null;
      else
        select * into v_row from public.payroll_employee_site
          where payroll_employee_id = v_pe_id and site_id = v_site_key::uuid;
      end if;
      -- `not found` (not v_row.id) — a failed select into a row variable keeps
      -- the PREVIOUS loop iteration's value, which would update the wrong site
      if not found then
        raise exception 'Site row "%" not found for this employee', coalesce(nullif(v_site_key, ''), 'No site');
      end if;

      v_hours := round(coalesce(nullif(v_site->>'total_hours', '')::numeric, v_row.total_hours), 2);
      v_gross := round(coalesce(nullif(v_site->>'gross_salary', '')::numeric, v_row.gross_salary), 2);
      v_rate  := nullif(v_site->>'hourly_rate', '')::numeric;
      if v_hours < 0 or v_gross < 0 then
        raise exception 'Hours and gross must be 0 or more';
      end if;

      update public.payroll_employee_site set
        total_hours      = v_hours,
        gross_salary     = v_gross,
        has_missing_rate = false,
        manually_edited = true,
        calculation_details = coalesce(calculation_details, '{}'::jsonb)
                              || jsonb_build_object('manual', true, 'manual_rate', v_rate)
      where id = v_row.id;

      -- the site's rate lines collapse into ONE manual line
      delete from public.payroll_salary_line
        where payroll_employee_id = v_pe_id
          and site_id is not distinct from v_row.site_id;

      if v_hours > 0 then
        if v_rate is null then
          v_rate := round(v_gross / v_hours, 2);
        end if;
        insert into public.payroll_salary_line (
          payroll_employee_id, site_id, site_name_snapshot, attendance_date,
          trade_id, trade_name_snapshot, salary_role_snapshot, experience_tier,
          hours, hourly_rate, gross_amount
        ) values (
          v_pe_id, v_row.site_id, v_row.site_name_snapshot, v_month_start,
          v_emp.trade_id,
          coalesce((select name from public.trades where id = v_emp.trade_id), 'No trade'),
          coalesce(v_emp.salary_role, 'standard'), 'manual',
          v_hours, round(v_rate, 2), v_gross
        );
      end if;
    end loop;

    -- settlement totals = sum over ALL site rows (manual + automatic)
    select coalesce(sum(total_hours), 0), coalesce(sum(gross_salary), 0)
      into v_total, v_gross_total
    from public.payroll_employee_site where payroll_employee_id = v_pe_id;

    update public.payroll_employee set
      total_hours      = round(v_total, 2),
      gross_salary     = round(v_gross_total, 2),
      unrated_hours    = 0,
      unassigned_hours = 0,
      manually_edited  = true,
      updated_at       = now()
    where id = v_pe_id;
    v_details := v_details || 'manual site values; ';
  end if;

  -- 3. trade change without manual values → re-price the month automatically
  if v_has_trade_change and not (v_payload ? 'sites') then
    if not v_was_manual then
      perform public.payroll_upsert_employee(v_period, v_pe.employee_id);
      v_details := v_details || 'recalculated; ';
    else
      -- manual values exist: keep them, only refresh the trade snapshot
      update public.payroll_employee set
        trade_id_snapshot    = v_emp.trade_id,
        salary_role_snapshot = coalesce(v_emp.salary_role, 'standard'),
        updated_at           = now()
      where id = v_pe_id;
    end if;
  end if;

  -- 4. settlement adjustments (advance / deduction / notes)
  if v_payload ? 'advance' or v_payload ? 'deduction' or v_payload ? 'notes' then
    select * into v_pe from public.payroll_employee where id = v_pe_id;
    v_advance   := coalesce(nullif(v_payload->>'advance', '')::numeric, v_pe.advance);
    v_deduction := coalesce(nullif(v_payload->>'deduction', '')::numeric, v_pe.deduction);
    if v_payload ? 'notes' then
      v_notes := nullif(btrim(coalesce(v_payload->>'notes', '')), '');
    else
      v_notes := v_pe.notes;
    end if;
    if v_advance < 0 or v_deduction < 0 then
      raise exception 'Advance and deduction must be 0 or more';
    end if;
    update public.payroll_employee set
      advance    = round(v_advance, 2),
      deduction  = round(v_deduction, 2),
      notes      = v_notes,
      updated_at = now()
    where id = v_pe_id;
    v_details := v_details || 'settlement; ';
  end if;

  -- net is always gross − advance − deduction − absent deduction (the absent
  -- part is automatic and never touched by hand edits)
  update public.payroll_employee set
    net_salary = round(gross_salary - advance - deduction - absent_deduction, 2),
    updated_at = now()
  where id = v_pe_id;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();
  if v_details = '' then v_details := 'no changes'; end if;
  insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
  values (v_period.id, 'manual_edit', auth.uid(), v_actor,
          'Salary sheet row of ' || v_emp_name || ' edited: ' || rtrim(v_details, '; '));

  return jsonb_build_object('ok', true);
end; $$;

-- ---------------------------------------------------------------------------
-- 4. get_salary_sheet — exposes absent_deduction per employee; the totals'
--    deductions sum now includes it (net = gross − adv − ded − absent)
-- ---------------------------------------------------------------------------
create or replace function public.get_salary_sheet(p_year int, p_month int)
returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_period public.payroll_period;
  v_totals jsonb;
  v_sites jsonb := '[]'::jsonb;
  v_idle_rows jsonb := '[]'::jsonb;
  v_employees jsonb;
  v_audit jsonb;
  v_rows jsonb;
  v_group record;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;

  select * into v_period from public.payroll_period
  where year = p_year and month = p_month;
  if v_period.id is null then
    return jsonb_build_object('exists', false, 'period', null, 'totals', null,
                              'sites', '[]'::jsonb, 'employees', '[]'::jsonb, 'audit', '[]'::jsonb);
  end if;

  -- drafts stay live: attendance edits recalculate on every view
  -- (manually edited settlements are skipped inside payroll_upsert_employee)
  if v_period.status = 'draft' then
    perform public.generate_payroll_period(p_year, p_month);
    select * into v_period from public.payroll_period where id = v_period.id;
  end if;

  select jsonb_build_object(
    'employees', count(*),
    'total_hours', round(coalesce(sum(total_hours), 0), 2),
    'gross_salary', round(coalesce(sum(gross_salary), 0), 2),
    'advances', round(coalesce(sum(advance), 0), 2),
    'deductions', round(coalesce(sum(deduction + absent_deduction), 0), 2),
    'net_payable', round(coalesce(sum(net_salary), 0), 2),
    'paid_count', count(*) filter (where payment_status = 'paid'),
    'unpaid_count', count(*) filter (where payment_status <> 'paid')
  ) into v_totals
  from public.payroll_employee where payroll_period_id = v_period.id;

  -- normal site groups (employee × site rows, gross at that site) — keyed by
  -- site id, never by name. The "no site" bucket is NOT a site group: it is
  -- part of Idle Employees below.
  for v_group in
    select s.site_id, s.site_name_snapshot as site_name,
           count(*)::int as employees,
           round(sum(s.total_hours), 2) as total_hours,
           round(sum(s.gross_salary), 2) as gross_salary
    from public.payroll_employee_site s
    join public.payroll_employee pe on pe.id = s.payroll_employee_id
    where pe.payroll_period_id = v_period.id
      and s.site_id is not null
    group by s.site_id, s.site_name_snapshot
    order by sum(s.gross_salary) desc nulls last
  loop
    select coalesce(jsonb_agg(jsonb_build_object(
      'site_id', r.site_id,
      'site_name', r.site_name_snapshot,
      'total_hours', r.total_hours,
      'below_threshold_hours', r.below_threshold_hours,
      'qualified_hours', r.qualified_hours,
      'standard_hours', r.standard_hours,
      'team_leader_hours', r.team_leader_hours,
      'supervisor_hours', r.supervisor_hours,
      'gross_salary', r.gross_salary,
      'has_missing_rate', r.has_missing_rate,
      'manually_edited', r.manually_edited,
      'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                  'site_id', l.site_id, 'site_name', l.site_name_snapshot,
                  'date', l.attendance_date, 'trade_id', l.trade_id,
                  'trade_name', l.trade_name_snapshot,
                  'salary_role', l.salary_role_snapshot,
                  'experience_tier', l.experience_tier,
                  'hours', l.hours, 'hourly_rate', l.hourly_rate,
                  'gross_amount', l.gross_amount) order by l.attendance_date), '[]'::jsonb)
                from public.payroll_salary_line l
                where l.payroll_employee_id = pe.id
                  and (l.site_id is not distinct from r.site_id)),
      'employee_id', pe.employee_id,
      'full_name', e.full_name,
      'employee_code', e.employee_code,
      'nationality', e.nationality,
      'photo', e.photo,
      'trade_name', t.name,
      'salary_role', pe.salary_role_snapshot,
      'synthetic', false
    ) order by e.full_name), '[]'::jsonb) into v_rows
    from public.payroll_employee_site r
    join public.payroll_employee pe on pe.id = r.payroll_employee_id
    join public.employee e on e.id = pe.employee_id
    left join public.trades t on t.id = pe.trade_id_snapshot
    where pe.payroll_period_id = v_period.id
      and (r.site_id is not distinct from v_group.site_id);

    v_sites := v_sites || jsonb_build_object(
      'site_id', v_group.site_id,
      'site_name', v_group.site_name,
      'employees', v_group.employees,
      'total_hours', v_group.total_hours,
      'gross_salary', v_group.gross_salary,
      'rows', v_rows,
      'idle', false
    );
  end loop;

  -- IDLE EMPLOYEES (always the LAST group):
  --   (a) employees with unassigned / unrated (no-site) hours — the hours are
  --       shown as idle hours, never attributed to an invented site;
  --   (b) employees whose CURRENT site is empty and who have no no-site row
  --       (synthetic zero rows — includes site-less employees with no
  --       attendance at all). Historical attendance of these employees keeps
  --       its original site attribution and stays in the site groups above.
  select coalesce(jsonb_agg(payload order by full_name), '[]'::jsonb) into v_idle_rows
  from (
    select jsonb_build_object(
        'site_id', null,
        'site_name', 'Idle Employees',
        'total_hours', r.total_hours,
        'below_threshold_hours', r.below_threshold_hours,
        'qualified_hours', r.qualified_hours,
        'standard_hours', r.standard_hours,
        'team_leader_hours', r.team_leader_hours,
        'supervisor_hours', r.supervisor_hours,
        'gross_salary', r.gross_salary,
        'has_missing_rate', r.has_missing_rate,
        'manually_edited', r.manually_edited,
        'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                    'site_id', l.site_id, 'site_name', l.site_name_snapshot,
                    'date', l.attendance_date, 'trade_id', l.trade_id,
                    'trade_name', l.trade_name_snapshot,
                    'salary_role', l.salary_role_snapshot,
                    'experience_tier', l.experience_tier,
                    'hours', l.hours, 'hourly_rate', l.hourly_rate,
                    'gross_amount', l.gross_amount) order by l.attendance_date), '[]'::jsonb)
                  from public.payroll_salary_line l
                  where l.payroll_employee_id = pe.id
                    and l.site_id is null),
        'employee_id', pe.employee_id,
        'full_name', e.full_name,
        'employee_code', e.employee_code,
        'nationality', e.nationality,
        'photo', e.photo,
        'trade_name', t.name,
        'salary_role', pe.salary_role_snapshot,
        'synthetic', false
      ) as payload, e.full_name
    from public.payroll_employee_site r
    join public.payroll_employee pe on pe.id = r.payroll_employee_id
    join public.employee e on e.id = pe.employee_id
    left join public.trades t on t.id = pe.trade_id_snapshot
    where pe.payroll_period_id = v_period.id
      and r.site_id is null

    union all

    select jsonb_build_object(
        'site_id', null,
        'site_name', 'Idle Employees',
        'total_hours', 0,
        'below_threshold_hours', 0,
        'qualified_hours', 0,
        'standard_hours', 0,
        'team_leader_hours', 0,
        'supervisor_hours', 0,
        'gross_salary', 0,
        'has_missing_rate', false,
        'manually_edited', false,
        'lines', '[]'::jsonb,
        'employee_id', pe.employee_id,
        'full_name', e.full_name,
        'employee_code', e.employee_code,
        'nationality', e.nationality,
        'photo', e.photo,
        'trade_name', t.name,
        'salary_role', pe.salary_role_snapshot,
        'synthetic', true
      ) as payload, e.full_name
    from public.payroll_employee pe
    join public.employee e on e.id = pe.employee_id
    left join public.trades t on t.id = pe.trade_id_snapshot
    where pe.payroll_period_id = v_period.id
      and e.current_site_id is null
      and not exists (
        select 1 from public.payroll_employee_site s
        where s.payroll_employee_id = pe.id and s.site_id is null)
  ) idle;

  if v_idle_rows is not null and jsonb_array_length(v_idle_rows) > 0 then
    v_sites := v_sites || jsonb_build_object(
      'site_id', null,
      'site_name', 'Idle Employees',
      'employees', jsonb_array_length(v_idle_rows),
      'total_hours', (select coalesce(round(sum((x->>'total_hours')::numeric), 2), 0)
                      from jsonb_array_elements(v_idle_rows) x),
      'gross_salary', (select coalesce(round(sum((x->>'gross_salary')::numeric), 2), 0)
                       from jsonb_array_elements(v_idle_rows) x),
      'rows', v_idle_rows,
      'idle', true
    );
  end if;

  -- consolidated per-employee rows — ONE row per employee for the Payroll
  -- page; includes the qualification fields used by the hours tooltip and the
  -- payment method (payment_type + card_type) for the new column / filter.
  -- threshold_date = first date the lifetime cumulative (opening + all
  -- tracked attendance) reaches 1,000 h — computed chronologically.
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', pe.id,
    'payroll_period_id', pe.payroll_period_id,
    'employee_id', pe.employee_id,
    'full_name', e.full_name,
    'employee_code', e.employee_code,
    'nationality', e.nationality,
    'photo', e.photo,
    'status', e.status,
    'camp_id', e.camp_id,
    'camp_name', c.name,
    'trade_id', pe.trade_id_snapshot,
    'trade_name', t.name,
    'payment_type', e.payment_type,
    'card_type', ct.name,
    'salary_role', pe.salary_role_snapshot,
    'manually_edited', pe.manually_edited,
    'total_hours', pe.total_hours,
    'opening_lifetime_hours', pe.opening_lifetime_hours,
    'closing_lifetime_hours', pe.closing_lifetime_hours,
    'below_threshold_hours', (select coalesce(sum(s.below_threshold_hours), 0)
                              from public.payroll_employee_site s
                              where s.payroll_employee_id = pe.id),
    'qualified_hours', (select coalesce(sum(s.qualified_hours), 0)
                        from public.payroll_employee_site s
                        where s.payroll_employee_id = pe.id),
    'unrated_hours', pe.unrated_hours,
    'unassigned_hours', pe.unassigned_hours,
    'gross_salary', pe.gross_salary,
    'advance', pe.advance,
    'deduction', pe.deduction,
    'absent_deduction', pe.absent_deduction,
    'net_salary', pe.net_salary,
    'payment_status', pe.payment_status,
    'paid_at', pe.paid_at,
    'paid_by', pe.paid_by,
    'paid_by_name', (select coalesce(name, email) from public.profiles where id = pe.paid_by),
    'notes', pe.notes,
    'join_date', e.join_date,
    'six_month_date', (coalesce(e.join_date, e.created_at::date) + interval '6 months')::date,
    'threshold_date', (select min(t.d) from (
        select a.date as d,
               coalesce(e.opening_hours, 0)
                 + sum(a.hours) over (order by a.date
                                      rows between unbounded preceding and current row) as cum
        from public.attendance a
        where a.employee_id = pe.employee_id
          and not a.is_hidden
          and a.hours is not null and a.hours > 0
      ) t where t.cum >= 1000),
    'sites', (select coalesce(jsonb_agg(jsonb_build_object(
                'site_id', s.site_id, 'site_name', s.site_name_snapshot,
                'total_hours', s.total_hours,
                'below_threshold_hours', s.below_threshold_hours,
                'qualified_hours', s.qualified_hours,
                'standard_hours', s.standard_hours,
                'team_leader_hours', s.team_leader_hours,
                'supervisor_hours', s.supervisor_hours,
                'gross_salary', s.gross_salary,
                'has_missing_rate', s.has_missing_rate,
                'manually_edited', s.manually_edited,
                'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                            'site_id', l.site_id, 'site_name', l.site_name_snapshot,
                            'date', l.attendance_date, 'trade_id', l.trade_id,
                            'trade_name', l.trade_name_snapshot,
                            'salary_role', l.salary_role_snapshot,
                            'experience_tier', l.experience_tier,
                            'hours', l.hours, 'hourly_rate', l.hourly_rate,
                            'gross_amount', l.gross_amount) order by l.attendance_date), '[]'::jsonb)
                          from public.payroll_salary_line l
                          where l.payroll_employee_id = pe.id
                            and (l.site_id is not distinct from s.site_id))
              ) order by s.gross_salary desc), '[]'::jsonb)
              from public.payroll_employee_site s where s.payroll_employee_id = pe.id)
  ) order by e.full_name), '[]'::jsonb) into v_employees
  from public.payroll_employee pe
  join public.employee e on e.id = pe.employee_id
  left join public.trades t on t.id = pe.trade_id_snapshot
  left join public.camp c on c.id = e.camp_id
  left join public.card_type ct on ct.id = e.card_type_id
  where pe.payroll_period_id = v_period.id;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', a.id, 'action', a.action, 'actor_name', a.actor_name,
    'details', a.details, 'created_at', a.created_at
  ) order by a.created_at desc), '[]'::jsonb) into v_audit
  from public.payroll_audit_log a where a.period_id = v_period.id;

  return jsonb_build_object(
    'exists', true,
    'period', jsonb_build_object(
      'id', v_period.id, 'year', v_period.year, 'month', v_period.month,
      'status', v_period.status, 'created_by', v_period.created_by,
      'finalized_by', v_period.finalized_by, 'finalized_at', v_period.finalized_at,
      'created_at', v_period.created_at),
    'totals', v_totals,
    'sites', v_sites,
    'employees', v_employees,
    'audit', v_audit
  );
end; $$;

-- ============================================================================
-- 20261111d — EDITABLE ABSENT DEDUCTION (Payroll page value has PRIORITY)
-- ----------------------------------------------------------------------------
-- User request:
--   In the Payroll page the absent deduction should be editable like a normal
--   deduction value. The value entered on the Payroll page has PRIORITY over
--   the rule: the ACTUAL (edited) deduction is stored on the attendance
--   record's settlement ONLY when it gets edited there, and the same deduction
--   rule applies to the Salary Sheet as well.
--
-- Rule:
--   • not edited  → absent_deduction is recomputed from the configured rule
--     (Deduction Management) on every generation, exactly as before.
--   • edited      → payroll_employee.absent_deduction holds the ACTUAL amount
--     and absent_deduction_edited = true. payroll_upsert_employee (every
--     regeneration / draft refresh) then KEEPS the stored amount instead of
--     overwriting it — the Payroll page data wins.
--   • reset       → update_payroll_adjustment with p_absent_auto = true (or
--     reset_payroll_employee_auto) recomputes the rule value and clears the
--     flag.
--   • net_salary  = gross_salary − advance − deduction − absent_deduction
--     (always, with the effective — possibly edited — absent amount).
--
-- What changes:
--   1. payroll_employee.absent_deduction_edited — new column (default false).
--   2. absent_deduction_for() — tiny helper: the rule amount for one employee
--      × month (settings + attendance count), reused by every writer.
--   3. update_payroll_adjustment — two new optional params: p_absent_deduction
--      (store the actual amount, flag it) and p_absent_auto (back to the
--      rule). Old 4-arg callers behave exactly as before.
--   4. payroll_upsert_employee — a flagged (edited) absent deduction survives
--      every recalculation; unflagged rows keep picking the rule up.
--   5. update_salary_sheet_row — the SAME rule via the sheet payload
--      (absent_deduction / absent_auto keys).
--   6. reset_payroll_employee_auto — clears the flag too (full reset).
--   7. get_salary_sheet — exposes absent_deduction_edited per employee.
--
-- Data: no backfill — existing rows default to false (rule-computed, the
-- current behaviour). The Salary Sheet / Payroll pages, the attendance record
-- calendar and the Excel export all read the stored amount, so an edited
-- value flows everywhere automatically.
-- ============================================================================

alter table public.payroll_employee
  add column if not exists absent_deduction_edited boolean not null default false;

-- ---------------------------------------------------------------------------
-- 1. absent_deduction_for — the configured-rule amount for one employee-month
--    (absences beyond the free days × the amount; defaults 2 / AED 25)
-- ---------------------------------------------------------------------------
create or replace function public.absent_deduction_for(
  p_employee_id uuid, p_year int, p_month int
) returns numeric language plpgsql stable
security definer set search_path = public
as $$
declare
  v_free int := 2;
  v_amount numeric := 25;
  v_count int := 0;
begin
  if not public.is_staff() then raise exception 'Access denied'; end if;

  select s.absent_free_days, s.absent_deduction_amount
    into v_free, v_amount
  from public.deduction_settings s where s.id = 1;
  if v_free is null then
    v_free := 2; v_amount := 25;
  end if;

  select count(*) into v_count
  from public.attendance a
  where a.employee_id = p_employee_id
    and not a.is_hidden
    and a.status = 'absent'
    and a.date >= make_date(p_year, p_month, 1)
    and a.date < (make_date(p_year, p_month, 1) + interval '1 month');

  return greatest(v_count - v_free, 0) * v_amount;
end; $$;

-- ---------------------------------------------------------------------------
-- 2. update_payroll_adjustment — the absent deduction becomes editable:
--    p_absent_deduction (value → store the ACTUAL amount, flagged) and
--    p_absent_auto (true → recompute from the configured rule). Both optional
--    and null/false by default, so every existing caller is unchanged.
-- ---------------------------------------------------------------------------
create or replace function public.update_payroll_adjustment(
  p_payroll_employee_id uuid, p_advance numeric, p_deduction numeric, p_notes text,
  p_absent_deduction numeric default null, p_absent_auto boolean default false
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_pe public.payroll_employee;
  v_period public.payroll_period;
  v_absent numeric;
  v_absent_edited boolean;
  v_emp public.employee;
  v_actor text;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;
  if p_advance is null or p_advance < 0 then raise exception 'Advance must be 0 or more'; end if;
  if p_deduction is null or p_deduction < 0 then raise exception 'Deduction must be 0 or more'; end if;
  if p_absent_deduction is not null and p_absent_deduction < 0 then
    raise exception 'Absent deduction must be 0 or more';
  end if;

  select * into v_pe from public.payroll_employee where id = p_payroll_employee_id;
  if v_pe.id is null then raise exception 'Payroll employee not found'; end if;
  if v_pe.payment_status = 'paid' then
    raise exception 'This employee is already marked paid — reopen the payroll to correct it';
  end if;

  -- THE PAYROLL PAGE VALUE HAS PRIORITY: a hand-entered absent deduction is
  -- stored as the ACTUAL amount and survives every recalculation until it is
  -- explicitly returned to the rule.
  v_absent := v_pe.absent_deduction;
  v_absent_edited := v_pe.absent_deduction_edited;
  if p_absent_auto then
    select * into v_period from public.payroll_period where id = v_pe.payroll_period_id;
    v_absent := public.absent_deduction_for(v_pe.employee_id, v_period.year, v_period.month);
    v_absent_edited := false;
  elsif p_absent_deduction is not null then
    v_absent := round(p_absent_deduction, 2);
    v_absent_edited := true;
  end if;

  update public.payroll_employee set
    advance = round(p_advance, 2),
    deduction = round(p_deduction, 2),
    notes = nullif(btrim(coalesce(p_notes, '')), ''),
    absent_deduction = v_absent,
    absent_deduction_edited = v_absent_edited,
    net_salary = gross_salary - round(p_advance, 2) - round(p_deduction, 2) - v_absent,
    updated_at = now()
  where id = p_payroll_employee_id;

  -- audit the absent-deduction override / reset
  if p_absent_deduction is not null or p_absent_auto then
    select * into v_emp from public.employee where id = v_pe.employee_id;
    select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();
    insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
    values (v_pe.payroll_period_id, 'manual_edit', auth.uid(), v_actor,
            'Absent deduction of ' || coalesce(v_emp.full_name, 'Unknown employee')
            || ' (' || coalesce(v_emp.employee_code, '—') || ') '
            || case when p_absent_auto
                    then 'returned to the configured rule (AED ' || round(v_absent, 2) || ')'
                    else 'set manually to AED ' || round(p_absent_deduction, 2)
                         || ' — overrides the rule until reset' end);
  end if;
end; $$;

-- ---------------------------------------------------------------------------
-- 3. payroll_upsert_employee — 20261111c body, now with the edit guard:
--    an EDITED (flagged) absent deduction is PRESERVED on every regeneration;
--    unflagged rows keep recalculating from the configured rule.
-- ---------------------------------------------------------------------------
create or replace function public.payroll_upsert_employee(
  p_period public.payroll_period, p_employee_id uuid
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  emp record;
  calc jsonb;
  v_pe public.payroll_employee;
  v_pe_id uuid;
  v_site jsonb;
  v_line jsonb;
  v_role_hours numeric;
  v_tier_hours numeric;
  v_site_row jsonb;
  v_key text;
  v_sites jsonb := '{}'::jsonb;   -- coalesced site key → aggregate object
  v_agg jsonb;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;

  select e.*, t.name as trade_name into emp
  from public.employee e left join public.trades t on t.id = e.trade_id
  where e.id = p_employee_id and e.status <> 'deleted';
  if emp.id is null then return; end if;

  calc := public.calculate_employee_payroll(p_employee_id, p_period.year, p_period.month);

  -- aggregate lines into site buckets
  for v_line in select * from jsonb_array_elements(calc->'lines') loop
    v_key := coalesce(v_line->>'site_id', '__none__');
    v_agg := v_sites->v_key;
    if v_agg is null then
      v_agg := jsonb_build_object(
        'site_id', (v_line->'site_id'),
        'site_name', coalesce(v_line->>'site_name', 'No site'),
        'total_hours', 0, 'below_threshold_hours', 0, 'qualified_hours', 0,
        'standard_hours', 0, 'team_leader_hours', 0, 'supervisor_hours', 0,
        'gross_salary', 0, 'has_missing_rate', false);
    end if;
    v_agg := jsonb_set(v_agg, '{total_hours}',
      to_jsonb(round(((v_agg->>'total_hours')::numeric + (v_line->>'hours')::numeric), 2)));
    v_tier_hours := (v_line->>'hours')::numeric;
    v_agg := jsonb_set(v_agg, array[(v_line->>'experience_tier') || '_hours'],
      to_jsonb(round(((v_agg->((v_line->>'experience_tier') || '_hours'))::numeric + v_tier_hours), 2)));
    v_role_hours := (v_agg->((v_line->>'salary_role') || '_hours'))::numeric + v_tier_hours;
    v_agg := jsonb_set(v_agg, array[(v_line->>'salary_role') || '_hours'], to_jsonb(round(v_role_hours, 2)));
    v_agg := jsonb_set(v_agg, '{gross_salary}',
      to_jsonb(round(((v_agg->>'gross_salary')::numeric + (v_line->>'gross_amount')::numeric), 2)));
    v_sites := jsonb_set(v_sites, array[v_key], v_agg);
  end loop;

  -- unassigned/unrated hours still appear under "No site" so hours reconcile
  if (calc->>'unassigned_hours')::numeric > 0 or (calc->>'unrated_hours')::numeric > 0 then
    v_agg := v_sites->'__none__';
    if v_agg is null then
      v_agg := jsonb_build_object(
        'site_id', null, 'site_name', 'No site',
        'total_hours', 0, 'below_threshold_hours', 0, 'qualified_hours', 0,
        'standard_hours', 0, 'team_leader_hours', 0, 'supervisor_hours', 0,
        'gross_salary', 0, 'has_missing_rate', false);
    end if;
    v_agg := jsonb_set(v_agg, '{total_hours}', to_jsonb(round(
      (v_agg->>'total_hours')::numeric + (calc->>'unassigned_hours')::numeric + (calc->>'unrated_hours')::numeric, 2)));
    if (calc->>'unrated_hours')::numeric > 0 then
      v_agg := jsonb_set(v_agg, '{has_missing_rate}', 'true');
    end if;
    v_sites := jsonb_set(v_sites, array['__none__'], v_agg);
  end if;

  -- upsert the employee settlement row (adjustments preserved)
  insert into public.payroll_employee (
    payroll_period_id, employee_id,
    opening_lifetime_hours, closing_lifetime_hours,
    total_hours, unrated_hours, unassigned_hours, gross_salary,
    trade_id_snapshot, salary_role_snapshot, net_salary
  ) values (
    p_period.id, p_employee_id,
    (calc->>'opening_lifetime_hours')::numeric, (calc->>'closing_lifetime_hours')::numeric,
    (calc->>'total_hours')::numeric,
    (calc->>'unrated_hours')::numeric, (calc->>'unassigned_hours')::numeric,
    (calc->>'gross_salary')::numeric,
    emp.trade_id, emp.salary_role,
    (calc->>'gross_salary')::numeric
  )
  on conflict (payroll_period_id, employee_id) do update set
    opening_lifetime_hours = excluded.opening_lifetime_hours,
    closing_lifetime_hours = excluded.closing_lifetime_hours,
    total_hours            = excluded.total_hours,
    unrated_hours          = excluded.unrated_hours,
    unassigned_hours       = excluded.unassigned_hours,
    gross_salary           = excluded.gross_salary,
    trade_id_snapshot      = excluded.trade_id_snapshot,
    salary_role_snapshot   = excluded.salary_role_snapshot,
    net_salary             = excluded.gross_salary
                              - public.payroll_employee.advance
                              - public.payroll_employee.deduction,
    updated_at             = now()
  returning * into v_pe;
  v_pe_id := v_pe.id;

  -- refresh the pure-calculation children (site rows + lines)
  delete from public.payroll_employee_site where payroll_employee_id = v_pe_id;
  delete from public.payroll_salary_line  where payroll_employee_id = v_pe_id;

  for v_key in select jsonb_object_keys(v_sites) loop
    v_site_row := v_sites->v_key;
    insert into public.payroll_employee_site (
      payroll_employee_id, site_id, site_name_snapshot,
      total_hours, below_threshold_hours, qualified_hours,
      standard_hours, team_leader_hours, supervisor_hours,
      gross_salary, has_missing_rate, calculation_details
    ) values (
      v_pe_id,
      nullif(v_key, '__none__')::uuid,
      coalesce(v_site_row->>'site_name', 'No site'),
      (v_site_row->>'total_hours')::numeric,
      (v_site_row->>'below_threshold_hours')::numeric,
      (v_site_row->>'qualified_hours')::numeric,
      (v_site_row->>'standard_hours')::numeric,
      (v_site_row->>'team_leader_hours')::numeric,
      (v_site_row->>'supervisor_hours')::numeric,
      (v_site_row->>'gross_salary')::numeric,
      coalesce((v_site_row->>'has_missing_rate')::boolean, false),
      v_site_row
    );
  end loop;

  for v_line in select * from jsonb_array_elements(calc->'lines') loop
    insert into public.payroll_salary_line (
      payroll_employee_id, site_id, site_name_snapshot, attendance_date,
      trade_id, trade_name_snapshot, salary_role_snapshot, experience_tier,
      hours, hourly_rate, gross_amount, is_custom_rate
    ) values (
      v_pe_id,
      (v_line->>'site_id')::uuid,
      coalesce(v_line->>'site_name', 'No site'),
      (v_line->>'date')::date,
      (v_line->>'trade_id')::uuid,
      coalesce(v_line->>'trade_name', 'No trade'),
      coalesce(v_line->>'salary_role', 'standard'),
      v_line->>'experience_tier',
      (v_line->>'hours')::numeric,
      (v_line->>'hourly_rate')::numeric,
      (v_line->>'gross_amount')::numeric,
      coalesce((v_line->>'is_custom_rate')::boolean, false)
    );
  end loop;
end; $$;
-- ---------------------------------------------------------------------------
-- 4. update_salary_sheet_row — 20261111b body + the SAME absent-deduction
--    rule in the settlement step: payload key 'absent_deduction' stores the
--    actual amount (flagged), 'absent_auto' returns it to the rule.
-- ---------------------------------------------------------------------------
create or replace function public.update_salary_sheet_row(p_payload jsonb)
returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_payload jsonb := case when jsonb_typeof(p_payload) = 'string'
                          then (p_payload #>> '{}')::jsonb else p_payload end;
  v_pe_id uuid;
  v_pe public.payroll_employee;
  v_period public.payroll_period;
  v_emp public.employee;
  v_emp_name text;
  v_trade_id uuid;
  v_trade_name text;
  v_has_trade_change boolean := false;
  v_was_manual boolean;
  v_month_start date;
  v_sites jsonb;
  v_site jsonb;
  v_site_key text;
  v_row public.payroll_employee_site;
  v_hours numeric;
  v_gross numeric;
  v_rate numeric;
  v_total numeric;
  v_gross_total numeric;
  v_advance numeric;
  v_deduction numeric;
  v_absent numeric;
  v_notes text;
  v_actor text;
  v_details text := '';
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;
  if v_payload is null or jsonb_typeof(v_payload) <> 'object' then
    raise exception 'Invalid payload — expected a JSON object';
  end if;

  v_pe_id := nullif(v_payload->>'payroll_employee_id', '')::uuid;
  if v_pe_id is null then raise exception 'payroll_employee_id is required'; end if;

  select * into v_pe from public.payroll_employee where id = v_pe_id;
  if v_pe.id is null then raise exception 'Payroll employee not found'; end if;
  if v_pe.payment_status = 'paid' then
    raise exception 'This employee is already marked paid — reopen the payroll to correct it';
  end if;

  select * into v_period from public.payroll_period where id = v_pe.payroll_period_id;
  select * into v_emp from public.employee where id = v_pe.employee_id;
  if v_emp.id is null then raise exception 'Employee not found'; end if;
  v_emp_name := v_emp.full_name;
  v_month_start := make_date(v_period.year, v_period.month, 1);
  v_was_manual := v_pe.manually_edited;

  -- 1. trade picked in the sheet / payroll → OVERWRITE the stored trade + assignment
  if v_payload ? 'trade_id' then
    v_trade_id := nullif(v_payload->>'trade_id', '')::uuid;
    if v_trade_id is not null then
      select name into v_trade_name from public.trades where id = v_trade_id;
      if v_trade_name is null then raise exception 'Trade not found'; end if;
    end if;
    if v_trade_id is distinct from v_emp.trade_id then
      v_has_trade_change := true;
      -- the new trade applies from the 1st of this payroll month
      perform public.apply_employee_assignment(
        v_emp.id, v_trade_id, coalesce(v_emp.salary_role, 'standard'), v_month_start);
      update public.employee
        set trade_id = v_trade_id, updated_at = now()
        where id = v_emp.id;
      update public.payroll_employee
        set trade_id_snapshot = v_trade_id, updated_at = now()
        where id = v_pe_id;
      -- refresh the employee row so later steps see the NEW trade
      select * into v_emp from public.employee where id = v_pe.employee_id;
      v_details := v_details || 'trade → ' || coalesce(v_trade_name, 'no trade') || '; ';
    end if;
  end if;

  -- 2. manual site overrides — the sheet record wins
  if v_payload ? 'sites' then
    v_sites := v_payload->'sites';
    if jsonb_typeof(v_sites) = 'string' then v_sites := (v_sites #>> '{}')::jsonb; end if;
    if v_sites is null or jsonb_typeof(v_sites) <> 'array' then
      raise exception 'sites must be a JSON array';
    end if;

    for v_site in select * from jsonb_array_elements(v_sites) loop
      v_site_key := coalesce(v_site->>'site_id', '');
      if v_site_key = '' then
        select * into v_row from public.payroll_employee_site
          where payroll_employee_id = v_pe_id and site_id is null;
      else
        select * into v_row from public.payroll_employee_site
          where payroll_employee_id = v_pe_id and site_id = v_site_key::uuid;
      end if;
      -- `not found` (not v_row.id) — a failed select into a row variable keeps
      -- the PREVIOUS loop iteration's value, which would update the wrong site
      if not found then
        raise exception 'Site row "%" not found for this employee', coalesce(nullif(v_site_key, ''), 'No site');
      end if;

      v_hours := round(coalesce(nullif(v_site->>'total_hours', '')::numeric, v_row.total_hours), 2);
      v_gross := round(coalesce(nullif(v_site->>'gross_salary', '')::numeric, v_row.gross_salary), 2);
      v_rate  := nullif(v_site->>'hourly_rate', '')::numeric;
      if v_hours < 0 or v_gross < 0 then
        raise exception 'Hours and gross must be 0 or more';
      end if;

      update public.payroll_employee_site set
        total_hours      = v_hours,
        gross_salary     = v_gross,
        has_missing_rate = false,
        manually_edited = true,
        calculation_details = coalesce(calculation_details, '{}'::jsonb)
                              || jsonb_build_object('manual', true, 'manual_rate', v_rate)
      where id = v_row.id;

      -- the site's rate lines collapse into ONE manual line
      delete from public.payroll_salary_line
        where payroll_employee_id = v_pe_id
          and site_id is not distinct from v_row.site_id;

      if v_hours > 0 then
        if v_rate is null then
          v_rate := round(v_gross / v_hours, 2);
        end if;
        insert into public.payroll_salary_line (
          payroll_employee_id, site_id, site_name_snapshot, attendance_date,
          trade_id, trade_name_snapshot, salary_role_snapshot, experience_tier,
          hours, hourly_rate, gross_amount
        ) values (
          v_pe_id, v_row.site_id, v_row.site_name_snapshot, v_month_start,
          v_emp.trade_id,
          coalesce((select name from public.trades where id = v_emp.trade_id), 'No trade'),
          coalesce(v_emp.salary_role, 'standard'), 'manual',
          v_hours, round(v_rate, 2), v_gross
        );
      end if;
    end loop;

    -- settlement totals = sum over ALL site rows (manual + automatic)
    select coalesce(sum(total_hours), 0), coalesce(sum(gross_salary), 0)
      into v_total, v_gross_total
    from public.payroll_employee_site where payroll_employee_id = v_pe_id;

    update public.payroll_employee set
      total_hours      = round(v_total, 2),
      gross_salary     = round(v_gross_total, 2),
      unrated_hours    = 0,
      unassigned_hours = 0,
      manually_edited  = true,
      updated_at       = now()
    where id = v_pe_id;
    v_details := v_details || 'manual site values; ';
  end if;

  -- 3. trade change without manual values → re-price the month automatically
  if v_has_trade_change and not (v_payload ? 'sites') then
    if not v_was_manual then
      perform public.payroll_upsert_employee(v_period, v_pe.employee_id);
      v_details := v_details || 'recalculated; ';
    else
      -- manual values exist: keep them, only refresh the trade snapshot
      update public.payroll_employee set
        trade_id_snapshot    = v_emp.trade_id,
        salary_role_snapshot = coalesce(v_emp.salary_role, 'standard'),
        updated_at           = now()
      where id = v_pe_id;
    end if;
  end if;

  -- 4. settlement adjustments (advance / deduction / ABSENT deduction / notes)
  if v_payload ? 'advance' or v_payload ? 'deduction' or v_payload ? 'notes'
     or v_payload ? 'absent_deduction' or v_payload ? 'absent_auto' then
    select * into v_pe from public.payroll_employee where id = v_pe_id;
    v_advance   := coalesce(nullif(v_payload->>'advance', '')::numeric, v_pe.advance);
    v_deduction := coalesce(nullif(v_payload->>'deduction', '')::numeric, v_pe.deduction);
    if v_payload ? 'notes' then
      v_notes := nullif(btrim(coalesce(v_payload->>'notes', '')), '');
    else
      v_notes := v_pe.notes;
    end if;
    if v_advance < 0 or v_deduction < 0 then
      raise exception 'Advance and deduction must be 0 or more';
    end if;
    update public.payroll_employee set
      advance    = round(v_advance, 2),
      deduction  = round(v_deduction, 2),
      notes      = v_notes,
      updated_at = now()
    where id = v_pe_id;

    -- the SAME absent-deduction rule as the Payroll page: a value present in
    -- the payload is stored as the ACTUAL deduction (flagged — it survives
    -- every recalculation); absent_auto returns it to the configured rule
    if coalesce((v_payload->>'absent_auto')::boolean, false) then
      update public.payroll_employee set
        absent_deduction        = public.absent_deduction_for(v_pe.employee_id, v_period.year, v_period.month),
        absent_deduction_edited = false,
        updated_at              = now()
      where id = v_pe_id;
      v_details := v_details || 'absent deduction → rule; ';
    elsif v_payload ? 'absent_deduction'
            and nullif(v_payload->>'absent_deduction', '') is not null then
      v_absent := (v_payload->>'absent_deduction')::numeric;
      if v_absent < 0 then raise exception 'Absent deduction must be 0 or more'; end if;
      update public.payroll_employee set
        absent_deduction        = round(v_absent, 2),
        absent_deduction_edited = true,
        updated_at              = now()
      where id = v_pe_id;
      v_details := v_details || 'absent deduction → AED ' || round(v_absent, 2) || '; ';
    end if;
    v_details := v_details || 'settlement; ';
  end if;

  -- net is always gross − advance − deduction − absent deduction (the absent
  -- part is the EFFECTIVE amount: rule-computed, or the value edited on the
  -- Payroll page — which has priority)
  update public.payroll_employee set
    net_salary = round(gross_salary - advance - deduction - absent_deduction, 2),
    updated_at = now()
  where id = v_pe_id;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();
  if v_details = '' then v_details := 'no changes'; end if;
  insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
  values (v_period.id, 'manual_edit', auth.uid(), v_actor,
          'Salary sheet row of ' || v_emp_name || ' edited: ' || rtrim(v_details, '; '));

  return jsonb_build_object('ok', true);
end; $$;

-- ---------------------------------------------------------------------------
-- 5. reset_payroll_employee_auto — also clears the absent-deduction edit
--    flag, so the FULL settlement (including the absent part) returns to the
--    configured rule
-- ---------------------------------------------------------------------------
create or replace function public.reset_payroll_employee_auto(p_payroll_employee_id uuid)
returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_pe public.payroll_employee;
  v_period public.payroll_period;
  v_emp public.employee;
  v_actor text;
begin
  if not public.has_menu_permission('salary_sheet') then raise exception 'Access denied'; end if;
  select * into v_pe from public.payroll_employee where id = p_payroll_employee_id;
  if v_pe.id is null then raise exception 'Payroll employee not found'; end if;

  select * into v_period from public.payroll_period where id = v_pe.payroll_period_id;
  if v_period.status = 'finalized' then
    raise exception 'Reopen the finalized payroll before resetting to automatic calculation';
  end if;

  update public.payroll_employee
    set manually_edited = false,
        absent_deduction_edited = false,
        updated_at = now()
    where id = p_payroll_employee_id;
  perform public.payroll_upsert_employee(v_period, v_pe.employee_id);

  select * into v_emp from public.employee where id = v_pe.employee_id;
  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();
  insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
  values (v_period.id, 'reset_auto', auth.uid(), v_actor,
          'Salary sheet row of ' || coalesce(v_emp.full_name, 'Unknown employee') || ' (' ||
          coalesce(v_emp.employee_code, '—') || ') returned to automatic calculation');
end; $$;

-- ---------------------------------------------------------------------------
-- 6. get_salary_sheet — exposes absent_deduction_edited per employee (the
--    Payroll page, the Salary Sheet and the attendance record calendar show
--    whether the stored amount was hand-edited)
-- ---------------------------------------------------------------------------
create or replace function public.get_salary_sheet(p_year int, p_month int)
returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_period public.payroll_period;
  v_totals jsonb;
  v_sites jsonb := '[]'::jsonb;
  v_idle_rows jsonb := '[]'::jsonb;
  v_employees jsonb;
  v_audit jsonb;
  v_rows jsonb;
  v_group record;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;

  select * into v_period from public.payroll_period
  where year = p_year and month = p_month;
  if v_period.id is null then
    return jsonb_build_object('exists', false, 'period', null, 'totals', null,
                              'sites', '[]'::jsonb, 'employees', '[]'::jsonb, 'audit', '[]'::jsonb);
  end if;

  -- drafts stay live: attendance edits recalculate on every view
  -- (manually edited settlements are skipped inside payroll_upsert_employee)
  if v_period.status = 'draft' then
    perform public.generate_payroll_period(p_year, p_month);
    select * into v_period from public.payroll_period where id = v_period.id;
  end if;

  select jsonb_build_object(
    'employees', count(*),
    'total_hours', round(coalesce(sum(total_hours), 0), 2),
    'gross_salary', round(coalesce(sum(gross_salary), 0), 2),
    'advances', round(coalesce(sum(advance), 0), 2),
    'deductions', round(coalesce(sum(deduction + absent_deduction), 0), 2),
    'net_payable', round(coalesce(sum(net_salary), 0), 2),
    'paid_count', count(*) filter (where payment_status = 'paid'),
    'unpaid_count', count(*) filter (where payment_status <> 'paid')
  ) into v_totals
  from public.payroll_employee where payroll_period_id = v_period.id;

  -- normal site groups (employee × site rows, gross at that site) — keyed by
  -- site id, never by name. The "no site" bucket is NOT a site group: it is
  -- part of Idle Employees below.
  for v_group in
    select s.site_id, s.site_name_snapshot as site_name,
           count(*)::int as employees,
           round(sum(s.total_hours), 2) as total_hours,
           round(sum(s.gross_salary), 2) as gross_salary
    from public.payroll_employee_site s
    join public.payroll_employee pe on pe.id = s.payroll_employee_id
    where pe.payroll_period_id = v_period.id
      and s.site_id is not null
    group by s.site_id, s.site_name_snapshot
    order by sum(s.gross_salary) desc nulls last
  loop
    select coalesce(jsonb_agg(jsonb_build_object(
      'site_id', r.site_id,
      'site_name', r.site_name_snapshot,
      'total_hours', r.total_hours,
      'below_threshold_hours', r.below_threshold_hours,
      'qualified_hours', r.qualified_hours,
      'standard_hours', r.standard_hours,
      'team_leader_hours', r.team_leader_hours,
      'supervisor_hours', r.supervisor_hours,
      'gross_salary', r.gross_salary,
      'has_missing_rate', r.has_missing_rate,
      'manually_edited', r.manually_edited,
      'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                  'site_id', l.site_id, 'site_name', l.site_name_snapshot,
                  'date', l.attendance_date, 'trade_id', l.trade_id,
                  'trade_name', l.trade_name_snapshot,
                  'salary_role', l.salary_role_snapshot,
                  'experience_tier', l.experience_tier,
                  'hours', l.hours, 'hourly_rate', l.hourly_rate,
                  'gross_amount', l.gross_amount) order by l.attendance_date), '[]'::jsonb)
                from public.payroll_salary_line l
                where l.payroll_employee_id = pe.id
                  and (l.site_id is not distinct from r.site_id)),
      'employee_id', pe.employee_id,
      'full_name', e.full_name,
      'employee_code', e.employee_code,
      'nationality', e.nationality,
      'photo', e.photo,
      'trade_name', t.name,
      'salary_role', pe.salary_role_snapshot,
      'synthetic', false
    ) order by e.full_name), '[]'::jsonb) into v_rows
    from public.payroll_employee_site r
    join public.payroll_employee pe on pe.id = r.payroll_employee_id
    join public.employee e on e.id = pe.employee_id
    left join public.trades t on t.id = pe.trade_id_snapshot
    where pe.payroll_period_id = v_period.id
      and (r.site_id is not distinct from v_group.site_id);

    v_sites := v_sites || jsonb_build_object(
      'site_id', v_group.site_id,
      'site_name', v_group.site_name,
      'employees', v_group.employees,
      'total_hours', v_group.total_hours,
      'gross_salary', v_group.gross_salary,
      'rows', v_rows,
      'idle', false
    );
  end loop;

  -- IDLE EMPLOYEES (always the LAST group):
  --   (a) employees with unassigned / unrated (no-site) hours — the hours are
  --       shown as idle hours, never attributed to an invented site;
  --   (b) employees whose CURRENT site is empty and who have no no-site row
  --       (synthetic zero rows — includes site-less employees with no
  --       attendance at all). Historical attendance of these employees keeps
  --       its original site attribution and stays in the site groups above.
  select coalesce(jsonb_agg(payload order by full_name), '[]'::jsonb) into v_idle_rows
  from (
    select jsonb_build_object(
        'site_id', null,
        'site_name', 'Idle Employees',
        'total_hours', r.total_hours,
        'below_threshold_hours', r.below_threshold_hours,
        'qualified_hours', r.qualified_hours,
        'standard_hours', r.standard_hours,
        'team_leader_hours', r.team_leader_hours,
        'supervisor_hours', r.supervisor_hours,
        'gross_salary', r.gross_salary,
        'has_missing_rate', r.has_missing_rate,
        'manually_edited', r.manually_edited,
        'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                    'site_id', l.site_id, 'site_name', l.site_name_snapshot,
                    'date', l.attendance_date, 'trade_id', l.trade_id,
                    'trade_name', l.trade_name_snapshot,
                    'salary_role', l.salary_role_snapshot,
                    'experience_tier', l.experience_tier,
                    'hours', l.hours, 'hourly_rate', l.hourly_rate,
                    'gross_amount', l.gross_amount) order by l.attendance_date), '[]'::jsonb)
                  from public.payroll_salary_line l
                  where l.payroll_employee_id = pe.id
                    and l.site_id is null),
        'employee_id', pe.employee_id,
        'full_name', e.full_name,
        'employee_code', e.employee_code,
        'nationality', e.nationality,
        'photo', e.photo,
        'trade_name', t.name,
        'salary_role', pe.salary_role_snapshot,
        'synthetic', false
      ) as payload, e.full_name
    from public.payroll_employee_site r
    join public.payroll_employee pe on pe.id = r.payroll_employee_id
    join public.employee e on e.id = pe.employee_id
    left join public.trades t on t.id = pe.trade_id_snapshot
    where pe.payroll_period_id = v_period.id
      and r.site_id is null

    union all

    select jsonb_build_object(
        'site_id', null,
        'site_name', 'Idle Employees',
        'total_hours', 0,
        'below_threshold_hours', 0,
        'qualified_hours', 0,
        'standard_hours', 0,
        'team_leader_hours', 0,
        'supervisor_hours', 0,
        'gross_salary', 0,
        'has_missing_rate', false,
        'manually_edited', false,
        'lines', '[]'::jsonb,
        'employee_id', pe.employee_id,
        'full_name', e.full_name,
        'employee_code', e.employee_code,
        'nationality', e.nationality,
        'photo', e.photo,
        'trade_name', t.name,
        'salary_role', pe.salary_role_snapshot,
        'synthetic', true
      ) as payload, e.full_name
    from public.payroll_employee pe
    join public.employee e on e.id = pe.employee_id
    left join public.trades t on t.id = pe.trade_id_snapshot
    where pe.payroll_period_id = v_period.id
      and e.current_site_id is null
      and not exists (
        select 1 from public.payroll_employee_site s
        where s.payroll_employee_id = pe.id and s.site_id is null)
  ) idle;

  if v_idle_rows is not null and jsonb_array_length(v_idle_rows) > 0 then
    v_sites := v_sites || jsonb_build_object(
      'site_id', null,
      'site_name', 'Idle Employees',
      'employees', jsonb_array_length(v_idle_rows),
      'total_hours', (select coalesce(round(sum((x->>'total_hours')::numeric), 2), 0)
                      from jsonb_array_elements(v_idle_rows) x),
      'gross_salary', (select coalesce(round(sum((x->>'gross_salary')::numeric), 2), 0)
                       from jsonb_array_elements(v_idle_rows) x),
      'rows', v_idle_rows,
      'idle', true
    );
  end if;

  -- consolidated per-employee rows — ONE row per employee for the Payroll
  -- page; includes the qualification fields used by the hours tooltip and the
  -- payment method (payment_type + card_type) for the new column / filter.
  -- threshold_date = first date the lifetime cumulative (opening + all
  -- tracked attendance) reaches 1,000 h — computed chronologically.
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', pe.id,
    'payroll_period_id', pe.payroll_period_id,
    'employee_id', pe.employee_id,
    'full_name', e.full_name,
    'employee_code', e.employee_code,
    'nationality', e.nationality,
    'photo', e.photo,
    'status', e.status,
    'camp_id', e.camp_id,
    'camp_name', c.name,
    'trade_id', pe.trade_id_snapshot,
    'trade_name', t.name,
    'payment_type', e.payment_type,
    'card_type', ct.name,
    'salary_role', pe.salary_role_snapshot,
    'manually_edited', pe.manually_edited,
    'total_hours', pe.total_hours,
    'opening_lifetime_hours', pe.opening_lifetime_hours,
    'closing_lifetime_hours', pe.closing_lifetime_hours,
    'below_threshold_hours', (select coalesce(sum(s.below_threshold_hours), 0)
                              from public.payroll_employee_site s
                              where s.payroll_employee_id = pe.id),
    'qualified_hours', (select coalesce(sum(s.qualified_hours), 0)
                        from public.payroll_employee_site s
                        where s.payroll_employee_id = pe.id),
    'unrated_hours', pe.unrated_hours,
    'unassigned_hours', pe.unassigned_hours,
    'gross_salary', pe.gross_salary,
    'advance', pe.advance,
    'deduction', pe.deduction,
    'absent_deduction', pe.absent_deduction,
    'absent_deduction_edited', pe.absent_deduction_edited,
    'net_salary', pe.net_salary,
    'payment_status', pe.payment_status,
    'paid_at', pe.paid_at,
    'paid_by', pe.paid_by,
    'paid_by_name', (select coalesce(name, email) from public.profiles where id = pe.paid_by),
    'notes', pe.notes,
    'join_date', e.join_date,
    'six_month_date', (coalesce(e.join_date, e.created_at::date) + interval '6 months')::date,
    'threshold_date', (select min(t.d) from (
        select a.date as d,
               coalesce(e.opening_hours, 0)
                 + sum(a.hours) over (order by a.date
                                      rows between unbounded preceding and current row) as cum
        from public.attendance a
        where a.employee_id = pe.employee_id
          and not a.is_hidden
          and a.hours is not null and a.hours > 0
      ) t where t.cum >= 1000),
    'sites', (select coalesce(jsonb_agg(jsonb_build_object(
                'site_id', s.site_id, 'site_name', s.site_name_snapshot,
                'total_hours', s.total_hours,
                'below_threshold_hours', s.below_threshold_hours,
                'qualified_hours', s.qualified_hours,
                'standard_hours', s.standard_hours,
                'team_leader_hours', s.team_leader_hours,
                'supervisor_hours', s.supervisor_hours,
                'gross_salary', s.gross_salary,
                'has_missing_rate', s.has_missing_rate,
                'manually_edited', s.manually_edited,
                'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                            'site_id', l.site_id, 'site_name', l.site_name_snapshot,
                            'date', l.attendance_date, 'trade_id', l.trade_id,
                            'trade_name', l.trade_name_snapshot,
                            'salary_role', l.salary_role_snapshot,
                            'experience_tier', l.experience_tier,
                            'hours', l.hours, 'hourly_rate', l.hourly_rate,
                            'gross_amount', l.gross_amount) order by l.attendance_date), '[]'::jsonb)
                          from public.payroll_salary_line l
                          where l.payroll_employee_id = pe.id
                            and (l.site_id is not distinct from s.site_id))
              ) order by s.gross_salary desc), '[]'::jsonb)
              from public.payroll_employee_site s where s.payroll_employee_id = pe.id)
  ) order by e.full_name), '[]'::jsonb) into v_employees
  from public.payroll_employee pe
  join public.employee e on e.id = pe.employee_id
  left join public.trades t on t.id = pe.trade_id_snapshot
  left join public.camp c on c.id = e.camp_id
  left join public.card_type ct on ct.id = e.card_type_id
  where pe.payroll_period_id = v_period.id;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', a.id, 'action', a.action, 'actor_name', a.actor_name,
    'details', a.details, 'created_at', a.created_at
  ) order by a.created_at desc), '[]'::jsonb) into v_audit
  from public.payroll_audit_log a where a.period_id = v_period.id;

  return jsonb_build_object(
    'exists', true,
    'period', to_jsonb(v_period),
    'totals', v_totals,
    'sites', v_sites,
    'employees', v_employees,
    'audit', v_audit
  );
end; $$;


-- ============================================================================
-- 20261113e — ADVANCE BOOK (advance ledger: due / cleared + cut-month scheduling)
-- ============================================================================
-- The advance was only a number typed into one month's Payroll row. This
-- migration adds a proper LEDGER:
--
--   advance_record     one row per advance handed to an employee:
--                      amount, given date, CUT month (the salary month that
--                      will recover it), note.
--
--   status is DERIVED, never stored:
--     cleared  → the employee's payroll row of the CUT month is PAID
--                (marked cleared the moment that salary is paid; unmarking
--                the payment flips it back to due — always in sync)
--     due      → everything else
--     overdue  → due AND the cut month has already passed (chip in the UI)
--
--   advance_book_sync_period(y, m)
--                      folds the DUE records scheduled for month (y, m) into
--                      that month's payroll rows:
--                        advance = (advance − advance_book_applied) + Σ records
--                      advance_book_applied tracks how much of the stored
--                      advance came from the book, so manual edits and the
--                      time-card carryover (which touch `advance` directly)
--                      are never double-counted. PAID rows are skipped — a
--                      record scheduled for an already-paid month stays due
--                      (overdue) until it is rescheduled.
--
--   get_advance_book()              the whole ledger + totals (permission:
--                                   salary_sheet OR payroll OR advance_book)
--   save_advance_record(payload)    add / edit (reschedule) a DUE record
--   delete_advance_record(id)       remove a DUE record
--
--   generate_payroll_period         now ends with advance_book_sync_period, so
--                                   records scheduled for a month that did not
--                                   exist yet are folded in when it is created
--
--   get_salary_sheet v5             employees[] gains advance_book_applied +
--                                   advance_book_due[] (the Payroll Advance
--                                   popover lists & manages them inline)
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. The ledger table
-- ---------------------------------------------------------------------------
create table if not exists public.advance_record (
  id          uuid primary key default gen_random_uuid(),
  employee_id uuid not null references public.employee(id) on delete cascade,
  amount      numeric(12,2) not null check (amount > 0),
  given_date  date not null default current_date,
  cut_year    int  not null check (cut_year between 2000 and 2100),
  cut_month   int  not null check (cut_month between 1 and 12),
  note        text,
  -- how much of THIS record is currently inside the cut month's Advance
  -- column (0 → not folded in: no payroll row yet, or the salary was already
  -- paid when the record was added). Powers the honest cleared status:
  --   cleared = the cut month's salary is PAID *and* this record was part of
  --   it (applied_amount > 0) — a record added after the payment stays DUE.
  applied_amount numeric(12,2) not null default 0,
  created_by  uuid,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists idx_advance_record_employee on public.advance_record(employee_id);
create index if not exists idx_advance_record_cut on public.advance_record(cut_year, cut_month);

alter table public.advance_record enable row level security;
do $$ begin
  alter publication supabase_realtime add table public.advance_record;
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------------
-- 2. payroll_employee.advance_book_applied — how much of the stored advance
--    was contributed by due advance records scheduled for THIS period
-- ---------------------------------------------------------------------------
alter table public.payroll_employee
  add column if not exists advance_book_applied numeric(12,2) not null default 0;

-- ---------------------------------------------------------------------------
-- 3. advance_book_sync_period — recompute the book part of one month's rows
-- ---------------------------------------------------------------------------
create or replace function public.advance_book_sync_period(p_year int, p_month int)
returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_period public.payroll_period;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll')
     and not public.has_menu_permission('advance_book') then
    raise exception 'Access denied';
  end if;

  select * into v_period from public.payroll_period
  where year = p_year and month = p_month;
  if v_period.id is null then return; end if;

  -- (a) rows whose records were deleted / rescheduled AWAY: drop the old book
  --     part (clamped at 0 so the advance >= 0 constraint can never fire)
  update public.payroll_employee pe set
    advance = greatest(0, round(pe.advance - pe.advance_book_applied, 2)),
    advance_book_applied = 0,
    net_salary = pe.gross_salary
                   - greatest(0, round(pe.advance - pe.advance_book_applied, 2))
                   - pe.deduction - pe.absent_deduction,
    updated_at = now()
  where pe.payroll_period_id = v_period.id
    and pe.payment_status <> 'paid'
    and pe.advance_book_applied <> 0
    and not exists (
      select 1 from public.advance_record r
      where r.employee_id = pe.employee_id
        and r.cut_year = p_year and r.cut_month = p_month);

  -- (b) rows with scheduled records: set / refresh the book part (idempotent)
  update public.payroll_employee pe set
    advance = greatest(0, round(pe.advance - pe.advance_book_applied + v_book.book_sum, 2)),
    advance_book_applied = v_book.book_sum,
    net_salary = pe.gross_salary
                   - greatest(0, round(pe.advance - pe.advance_book_applied + v_book.book_sum, 2))
                   - pe.deduction - pe.absent_deduction,
    updated_at = now()
  from (
    select r.employee_id, round(sum(r.amount), 2) as book_sum
    from public.advance_record r
    where r.cut_year = p_year and r.cut_month = p_month
    group by r.employee_id
  ) v_book
  where pe.payroll_period_id = v_period.id
    and pe.employee_id = v_book.employee_id
    and pe.payment_status <> 'paid'
    and pe.advance_book_applied is distinct from v_book.book_sum;

  -- (b2) per-record markers: every record scheduled for this month whose row
  --      exists and is UNPAID counts as folded in (full amount inside the
  --      Advance column). Records of PAID rows keep their frozen marker —
  --      that is exactly what distinguishes "recovered by the paid salary"
  --      from "added after the payment" (the latter stays 0 → stays DUE).
  update public.advance_record r set
    applied_amount = round(r.amount, 2),
    updated_at = now()
  where r.cut_year = p_year and r.cut_month = p_month
    and exists (
      select 1 from public.payroll_employee pe
      where pe.payroll_period_id = v_period.id
        and pe.employee_id = r.employee_id
        and pe.payment_status <> 'paid')
    and r.applied_amount is distinct from round(r.amount, 2);

  -- (b3) markers of records whose payroll row DISAPPEARED (regeneration
  --      dropped the employee) drop back to 0 → the record is due again.
  --      PAID rows never land here — their markers stay frozen as the
  --      "recovered by that salary" evidence (the cleared status).
  update public.advance_record r set
    applied_amount = 0,
    updated_at = now()
  where r.applied_amount <> 0
    and r.cut_year = p_year and r.cut_month = p_month
    and not exists (
      select 1 from public.payroll_employee pe
      where pe.payroll_period_id = v_period.id
        and pe.employee_id = r.employee_id);
end; $$;

-- ---------------------------------------------------------------------------
-- 4. generate_payroll_period — same body, plus the advance-book sync at the
--    end (records scheduled for a month that had no payroll yet fold in here)
-- ---------------------------------------------------------------------------
create or replace function public.generate_payroll_period(p_year int, p_month int)
returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_period public.payroll_period;
  v_month_end date := (make_date(p_year, p_month, 1) + interval '1 month' - interval '1 day')::date;
  v_emp record;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;

  insert into public.payroll_period (year, month, created_by)
  values (p_year, p_month, auth.uid())
  on conflict (year, month) do update set year = public.payroll_period.year
  returning * into v_period;

  if v_period.status = 'finalized' then
    raise exception 'Payroll for %/% is finalized — reopen it (with a reason) before regenerating', p_year, p_month;
  end if;

  for v_emp in
    select e.id from public.employee e
    where e.status <> 'deleted'
      and coalesce(e.join_date, e.created_at::date) <= v_month_end
    order by e.created_at
  loop
    perform public.payroll_upsert_employee(v_period, v_emp.id);
  end loop;

  -- drop employees that left the scope (e.g. hard-deleted since last generate)
  delete from public.payroll_employee pe
  where pe.payroll_period_id = v_period.id
    and (pe.employee_id is null or not exists (
      select 1 from public.employee e
      where e.id = pe.employee_id and e.status <> 'deleted'));

  -- fold due advance records scheduled for this month into the Advance column
  perform public.advance_book_sync_period(p_year, p_month);

  return jsonb_build_object('id', v_period.id, 'year', v_period.year,
    'month', v_period.month, 'status', v_period.status);
end; $$;

-- ---------------------------------------------------------------------------
-- 5. get_advance_book — the whole ledger with DERIVED status + totals
-- ---------------------------------------------------------------------------
create or replace function public.get_advance_book()
returns jsonb language plpgsql stable
security definer set search_path = public
as $$
declare
  v_result jsonb;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll')
     and not public.has_menu_permission('advance_book') then
    raise exception 'Access denied';
  end if;

  with recs as (
    select r.id, r.employee_id, r.amount, r.given_date,
           r.cut_year, r.cut_month, r.note, r.created_by, r.created_at,
           e.full_name, e.employee_code, e.photo,
           -- DERIVED status — can never drift from the payroll data:
           -- cleared = the cut month's salary is PAID *and* this record was
           -- folded into it (applied_amount > 0). A record added AFTER the
           -- salary was paid never folded in → stays DUE for rescheduling.
           (coalesce(pe.payment_status, '') = 'paid' and r.applied_amount > 0) as cleared,
           pe.paid_at as cleared_at,
           (r.applied_amount > 0) as applied,
           (not (coalesce(pe.payment_status, '') = 'paid' and r.applied_amount > 0)
             and (r.cut_year, r.cut_month)
                 < (extract(year from now())::int, extract(month from now())::int)) as overdue
    from public.advance_record r
    join public.employee e on e.id = r.employee_id
    left join public.payroll_period p on p.year = r.cut_year and p.month = r.cut_month
    left join public.payroll_employee pe
           on pe.payroll_period_id = p.id and pe.employee_id = r.employee_id
  )
  select jsonb_build_object(
    'records', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', rec.id, 'employee_id', rec.employee_id,
        'full_name', rec.full_name, 'employee_code', rec.employee_code,
        'photo', rec.photo,
        'amount', rec.amount, 'given_date', rec.given_date,
        'cut_year', rec.cut_year, 'cut_month', rec.cut_month, 'note', rec.note,
        'cleared', rec.cleared,
        'cleared_at', rec.cleared_at,
        'applied', rec.applied,
        'overdue', rec.overdue,
        'created_by_name', (select coalesce(name, email) from public.profiles where id = rec.created_by),
        'created_at', rec.created_at
      ) order by rec.given_date desc, rec.created_at desc)
      from recs rec
    ), '[]'::jsonb),
    'totals', jsonb_build_object(
      'due_count', count(*) filter (where not cleared),
      'due_amount', round(coalesce(sum(amount) filter (where not cleared), 0), 2),
      'overdue_count', count(*) filter (where not cleared and overdue),
      'overdue_amount', round(coalesce(sum(amount) filter (where not cleared and overdue), 0), 2),
      'cleared_count', count(*) filter (where cleared),
      'cleared_amount', round(coalesce(sum(amount) filter (where cleared), 0), 2)
    )
  )
  into v_result
  from recs;

  return v_result;
end; $$;

-- ---------------------------------------------------------------------------
-- 6. save_advance_record — add a record, or edit / reschedule a DUE one
--    payload: { id?, employee_id, amount, given_date?, cut_year, cut_month, note? }
-- ---------------------------------------------------------------------------
create or replace function public.save_advance_record(p_payload jsonb)
returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_id uuid := nullif(p_payload->>'id', '')::uuid;
  v_employee_id uuid := (p_payload->>'employee_id')::uuid;
  v_amount numeric := (p_payload->>'amount')::numeric;
  v_given_date date := coalesce(nullif(p_payload->>'given_date', '')::date, current_date);
  v_cut_year int := (p_payload->>'cut_year')::int;
  v_cut_month int := (p_payload->>'cut_month')::int;
  v_note text := nullif(btrim(coalesce(p_payload->>'note', '')), '');
  v_old public.advance_record;
  v_emp public.employee;
  v_actor text;
  v_period_id uuid;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll')
     and not public.has_menu_permission('advance_book') then
    raise exception 'Access denied';
  end if;

  select * into v_emp from public.employee
  where id = v_employee_id and status <> 'deleted';
  if v_emp.id is null then raise exception 'Employee not found'; end if;
  if v_amount is null or v_amount <= 0 then
    raise exception 'Advance amount must be greater than 0';
  end if;
  if v_cut_year is null or v_cut_month is null
     or v_cut_year not between 2000 and 2100
     or v_cut_month not between 1 and 12 then
    raise exception 'A valid cut month is required';
  end if;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();
  select id into v_period_id from public.payroll_period
  where year = v_cut_year and month = v_cut_month;

  if v_id is not null then
    select * into v_old from public.advance_record where id = v_id;
    if v_old.id is null then raise exception 'Advance record not found'; end if;
    if v_old.employee_id <> v_employee_id then
      raise exception 'An advance record cannot move to another employee — delete it and add a new one';
    end if;
    -- only DUE records can be edited: cleared = the record was folded into
    -- the cut month's advance AND that salary was paid
    if exists (
      select 1 from public.payroll_period p
      join public.payroll_employee pe
        on pe.payroll_period_id = p.id and pe.employee_id = v_old.employee_id
      where p.year = v_old.cut_year and p.month = v_old.cut_month
        and pe.payment_status = 'paid'
        and v_old.applied_amount > 0) then
      raise exception 'This advance is already cleared — the % salary was paid. Add a new record instead.',
        to_char(make_date(v_old.cut_year, v_old.cut_month, 1), 'TMMonth YYYY');
    end if;

    update public.advance_record set
      amount = round(v_amount, 2),
      given_date = v_given_date,
      cut_year = v_cut_year,
      cut_month = v_cut_month,
      note = v_note,
      -- the record moves: the new cut month's sync re-marks it if it folds in
      applied_amount = 0,
      updated_at = now()
    where id = v_id;

    -- refresh BOTH the old and the new cut month (the record may have moved)
    perform public.advance_book_sync_period(v_old.cut_year, v_old.cut_month);
    perform public.advance_book_sync_period(v_cut_year, v_cut_month);

    insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
    values (v_period_id, 'advance_edit', auth.uid(), v_actor,
            'Advance book: record of ' || coalesce(v_emp.full_name, 'Unknown employee')
            || ' (' || coalesce(v_emp.employee_code, '—') || ') updated — '
            || round(v_old.amount, 2) || ' (' || to_char(make_date(v_old.cut_year, v_old.cut_month, 1), 'TMMon YYYY')
            || ') → ' || round(v_amount, 2) || ' (' || to_char(make_date(v_cut_year, v_cut_month, 1), 'TMMon YYYY') || ')');
  else
    insert into public.advance_record
      (employee_id, amount, given_date, cut_year, cut_month, note, created_by)
    values
      (v_employee_id, round(v_amount, 2), v_given_date, v_cut_year, v_cut_month, v_note, auth.uid());

    perform public.advance_book_sync_period(v_cut_year, v_cut_month);

    insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
    values (v_period_id, 'advance_add', auth.uid(), v_actor,
            'Advance book: ' || round(v_amount, 2) || ' given to '
            || coalesce(v_emp.full_name, 'Unknown employee')
            || ' (' || coalesce(v_emp.employee_code, '—') || ') — cutting from '
            || to_char(make_date(v_cut_year, v_cut_month, 1), 'TMMonth YYYY'));
  end if;
end; $$;

-- ---------------------------------------------------------------------------
-- 7. delete_advance_record — remove a DUE record (cleared ones are history)
-- ---------------------------------------------------------------------------
create or replace function public.delete_advance_record(p_id uuid)
returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_old public.advance_record;
  v_emp public.employee;
  v_actor text;
  v_period_id uuid;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll')
     and not public.has_menu_permission('advance_book') then
    raise exception 'Access denied';
  end if;

  select * into v_old from public.advance_record where id = p_id;
  if v_old.id is null then raise exception 'Advance record not found'; end if;

  if exists (
    select 1 from public.payroll_period p
    join public.payroll_employee pe
      on pe.payroll_period_id = p.id and pe.employee_id = v_old.employee_id
    where p.year = v_old.cut_year and p.month = v_old.cut_month
      and pe.payment_status = 'paid'
      and v_old.applied_amount > 0) then
    raise exception 'This advance is already cleared — the % salary was paid. Cleared records are kept as history.',
      to_char(make_date(v_old.cut_year, v_old.cut_month, 1), 'TMMonth YYYY');
  end if;

  select * into v_emp from public.employee where id = v_old.employee_id;
  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();
  select id into v_period_id from public.payroll_period
  where year = v_old.cut_year and month = v_old.cut_month;

  delete from public.advance_record where id = p_id;
  perform public.advance_book_sync_period(v_old.cut_year, v_old.cut_month);

  insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
  values (v_period_id, 'advance_delete', auth.uid(), v_actor,
          'Advance book: record of ' || coalesce(v_emp.full_name, 'Unknown employee')
          || ' (' || coalesce(v_emp.employee_code, '—') || ') deleted — '
          || round(v_old.amount, 2) || ' (' || to_char(make_date(v_old.cut_year, v_old.cut_month, 1), 'TMMon YYYY') || ')');
end; $$;

-- ---------------------------------------------------------------------------
-- 8. get_salary_sheet v5 — employees[] gains the advance-book fields
--    (advance_book_applied = the book part inside the stored advance;
--     advance_book_due = the employee's DUE records, any cut month — the
--     Payroll Advance popover lists them and can reschedule them to this month)
-- ---------------------------------------------------------------------------
create or replace function public.get_salary_sheet(p_year int, p_month int)
returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_period public.payroll_period;
  v_totals jsonb;
  v_sites jsonb := '[]'::jsonb;
  v_idle_rows jsonb := '[]'::jsonb;
  v_employees jsonb;
  v_audit jsonb;
  v_rows jsonb;
  v_group record;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;

  select * into v_period from public.payroll_period
  where year = p_year and month = p_month;
  if v_period.id is null then
    return jsonb_build_object('exists', false, 'period', null, 'totals', null,
                              'sites', '[]'::jsonb, 'employees', '[]'::jsonb, 'audit', '[]'::jsonb);
  end if;

  -- drafts stay live: attendance edits recalculate on every view
  -- (manually edited settlements are skipped inside payroll_upsert_employee)
  if v_period.status = 'draft' then
    perform public.generate_payroll_period(p_year, p_month);
    select * into v_period from public.payroll_period where id = v_period.id;
  end if;

  select jsonb_build_object(
    'employees', count(*),
    'total_hours', round(coalesce(sum(total_hours), 0), 2),
    'gross_salary', round(coalesce(sum(gross_salary), 0), 2),
    'advances', round(coalesce(sum(advance), 0), 2),
    'deductions', round(coalesce(sum(deduction + absent_deduction), 0), 2),
    'net_payable', round(coalesce(sum(net_salary), 0), 2),
    'paid_count', count(*) filter (where payment_status = 'paid'),
    'unpaid_count', count(*) filter (where payment_status <> 'paid')
  ) into v_totals
  from public.payroll_employee where payroll_period_id = v_period.id;

  -- normal site groups (employee × site rows, gross at that site) — keyed by
  -- site id, never by name. The "no site" bucket is NOT a site group: it is
  -- part of Idle Employees below.
  for v_group in
    select s.site_id, s.site_name_snapshot as site_name,
           count(*)::int as employees,
           round(sum(s.total_hours), 2) as total_hours,
           round(sum(s.gross_salary), 2) as gross_salary
    from public.payroll_employee_site s
    join public.payroll_employee pe on pe.id = s.payroll_employee_id
    where pe.payroll_period_id = v_period.id
      and s.site_id is not null
    group by s.site_id, s.site_name_snapshot
    order by sum(s.gross_salary) desc nulls last
  loop
    select coalesce(jsonb_agg(jsonb_build_object(
      'site_id', r.site_id,
      'site_name', r.site_name_snapshot,
      'total_hours', r.total_hours,
      'below_threshold_hours', r.below_threshold_hours,
      'qualified_hours', r.qualified_hours,
      'standard_hours', r.standard_hours,
      'team_leader_hours', r.team_leader_hours,
      'supervisor_hours', r.supervisor_hours,
      'gross_salary', r.gross_salary,
      'has_missing_rate', r.has_missing_rate,
      'manually_edited', r.manually_edited,
      'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                  'site_id', l.site_id, 'site_name', l.site_name_snapshot,
                  'date', l.attendance_date, 'trade_id', l.trade_id,
                  'trade_name', l.trade_name_snapshot,
                  'salary_role', l.salary_role_snapshot,
                  'experience_tier', l.experience_tier,
                  'hours', l.hours, 'hourly_rate', l.hourly_rate,
                  'gross_amount', l.gross_amount) order by l.attendance_date), '[]'::jsonb)
                from public.payroll_salary_line l
                where l.payroll_employee_id = pe.id
                  and (l.site_id is not distinct from r.site_id)),
      'employee_id', pe.employee_id,
      'full_name', e.full_name,
      'employee_code', e.employee_code,
      'nationality', e.nationality,
      'photo', e.photo,
      'trade_name', t.name,
      'salary_role', pe.salary_role_snapshot,
      'synthetic', false
    ) order by e.full_name), '[]'::jsonb) into v_rows
    from public.payroll_employee_site r
    join public.payroll_employee pe on pe.id = r.payroll_employee_id
    join public.employee e on e.id = pe.employee_id
    left join public.trades t on t.id = pe.trade_id_snapshot
    where pe.payroll_period_id = v_period.id
      and (r.site_id is not distinct from v_group.site_id);

    v_sites := v_sites || jsonb_build_object(
      'site_id', v_group.site_id,
      'site_name', v_group.site_name,
      'employees', v_group.employees,
      'total_hours', v_group.total_hours,
      'gross_salary', v_group.gross_salary,
      'rows', v_rows,
      'idle', false
    );
  end loop;

  -- IDLE EMPLOYEES (always the LAST group):
  --   (a) employees with unassigned / unrated (no-site) hours — the hours are
  --       shown as idle hours, never attributed to an invented site;
  --   (b) employees whose CURRENT site is empty and who have no no-site row
  --       (synthetic zero rows — includes site-less employees with no
  --       attendance at all)
  select coalesce(jsonb_agg(payload order by full_name), '[]'::jsonb) into v_idle_rows
  from (
    select jsonb_build_object(
        'site_id', null,
        'site_name', 'Idle Employees',
        'total_hours', 0,
        'below_threshold_hours', 0,
        'qualified_hours', 0,
        'standard_hours', 0,
        'team_leader_hours', 0,
        'supervisor_hours', 0,
        'gross_salary', 0,
        'has_missing_rate', false,
        'manually_edited', false,
        'lines', '[]'::jsonb,
        'employee_id', pe.employee_id,
        'full_name', e.full_name,
        'employee_code', e.employee_code,
        'nationality', e.nationality,
        'photo', e.photo,
        'trade_name', t.name,
        'salary_role', pe.salary_role_snapshot,
        'synthetic', true
      ) as payload, e.full_name
    from public.payroll_employee pe
    join public.employee e on e.id = pe.employee_id
    left join public.trades t on t.id = pe.trade_id_snapshot
    where pe.payroll_period_id = v_period.id
      and e.current_site_id is null
      and not exists (
        select 1 from public.payroll_employee_site s
        where s.payroll_employee_id = pe.id and s.site_id is null)
  ) idle;

  if v_idle_rows is not null and jsonb_array_length(v_idle_rows) > 0 then
    v_sites := v_sites || jsonb_build_object(
      'site_id', null,
      'site_name', 'Idle Employees',
      'employees', jsonb_array_length(v_idle_rows),
      'total_hours', (select coalesce(round(sum((x->>'total_hours')::numeric), 2), 0)
                      from jsonb_array_elements(v_idle_rows) x),
      'gross_salary', (select coalesce(round(sum((x->>'gross_salary')::numeric), 2), 0)
                       from jsonb_array_elements(v_idle_rows) x),
      'rows', v_idle_rows,
      'idle', true
    );
  end if;

  -- consolidated per-employee rows — ONE row per employee for the Payroll
  -- page; includes the qualification fields used by the hours tooltip and the
  -- payment method (payment_type + card_type) for the new column / filter.
  -- threshold_date = first date the lifetime cumulative (opening + all
  -- tracked attendance) reaches 1,000 h — computed chronologically.
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', pe.id,
    'payroll_period_id', pe.payroll_period_id,
    'employee_id', pe.employee_id,
    'full_name', e.full_name,
    'employee_code', e.employee_code,
    'nationality', e.nationality,
    'photo', e.photo,
    'status', e.status,
    'camp_id', e.camp_id,
    'camp_name', c.name,
    'trade_id', pe.trade_id_snapshot,
    'trade_name', t.name,
    'payment_type', e.payment_type,
    'card_type', ct.name,
    'salary_role', pe.salary_role_snapshot,
    'manually_edited', pe.manually_edited,
    'total_hours', pe.total_hours,
    'opening_lifetime_hours', pe.opening_lifetime_hours,
    'closing_lifetime_hours', pe.closing_lifetime_hours,
    'below_threshold_hours', (select coalesce(sum(s.below_threshold_hours), 0)
                              from public.payroll_employee_site s
                              where s.payroll_employee_id = pe.id),
    'qualified_hours', (select coalesce(sum(s.qualified_hours), 0)
                        from public.payroll_employee_site s
                        where s.payroll_employee_id = pe.id),
    'unrated_hours', pe.unrated_hours,
    'unassigned_hours', pe.unassigned_hours,
    'gross_salary', pe.gross_salary,
    'advance', pe.advance,
    'advance_book_applied', pe.advance_book_applied,
    'advance_book_due', (select coalesce(jsonb_agg(jsonb_build_object(
        'id', r.id, 'amount', r.amount, 'given_date', r.given_date,
        'cut_year', r.cut_year, 'cut_month', r.cut_month, 'note', r.note)
        order by r.cut_year, r.cut_month, r.created_at), '[]'::jsonb)
      from public.advance_record r
      where r.employee_id = pe.employee_id
        and not exists (
          select 1 from public.payroll_period p2
          join public.payroll_employee pe2
            on pe2.payroll_period_id = p2.id and pe2.employee_id = r.employee_id
          where p2.year = r.cut_year and p2.month = r.cut_month
            and pe2.payment_status = 'paid'
            and r.applied_amount > 0)),
    'deduction', pe.deduction,
    'absent_deduction', pe.absent_deduction,
    'absent_deduction_edited', pe.absent_deduction_edited,
    'net_salary', pe.net_salary,
    'payment_status', pe.payment_status,
    'paid_at', pe.paid_at,
    'paid_by', pe.paid_by,
    'paid_by_name', (select coalesce(name, email) from public.profiles where id = pe.paid_by),
    'notes', pe.notes,
    'join_date', e.join_date,
    'six_month_date', (coalesce(e.join_date, e.created_at::date) + interval '6 months')::date,
    'threshold_date', (select min(t.d) from (
        select a.date as d,
               coalesce(e.opening_hours, 0)
                 + sum(a.hours) over (order by a.date
                                      rows between unbounded preceding and current row) as cum
        from public.attendance a
        where a.employee_id = pe.employee_id
          and not a.is_hidden
          and a.hours is not null and a.hours > 0
      ) t where t.cum >= 1000),
    'sites', (select coalesce(jsonb_agg(jsonb_build_object(
                'site_id', s.site_id, 'site_name', s.site_name_snapshot,
                'total_hours', s.total_hours,
                'below_threshold_hours', s.below_threshold_hours,
                'qualified_hours', s.qualified_hours,
                'standard_hours', s.standard_hours,
                'team_leader_hours', s.team_leader_hours,
                'supervisor_hours', s.supervisor_hours,
                'gross_salary', s.gross_salary,
                'has_missing_rate', s.has_missing_rate,
                'manually_edited', s.manually_edited,
                'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                            'site_id', l.site_id, 'site_name', l.site_name_snapshot,
                            'date', l.attendance_date, 'trade_id', l.trade_id,
                            'trade_name', l.trade_name_snapshot,
                            'salary_role', l.salary_role_snapshot,
                            'experience_tier', l.experience_tier,
                            'hours', l.hours, 'hourly_rate', l.hourly_rate,
                            'gross_amount', l.gross_amount) order by l.attendance_date), '[]'::jsonb)
                          from public.payroll_salary_line l
                          where l.payroll_employee_id = pe.id
                            and (l.site_id is not distinct from s.site_id))
              ) order by s.gross_salary desc), '[]'::jsonb)
              from public.payroll_employee_site s where s.payroll_employee_id = pe.id)
  ) order by e.full_name), '[]'::jsonb) into v_employees
  from public.payroll_employee pe
  join public.employee e on e.id = pe.employee_id
  left join public.trades t on t.id = pe.trade_id_snapshot
  left join public.camp c on c.id = e.camp_id
  left join public.card_type ct on ct.id = e.card_type_id
  where pe.payroll_period_id = v_period.id;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', a.id, 'action', a.action, 'actor_name', a.actor_name,
    'details', a.details, 'created_at', a.created_at
  ) order by a.created_at desc), '[]'::jsonb) into v_audit
  from public.payroll_audit_log a where a.period_id = v_period.id;

  return jsonb_build_object(
    'exists', true,
    'period', to_jsonb(v_period),
    'totals', v_totals,
    'sites', v_sites,
    'employees', v_employees,
    'audit', v_audit
  );
end; $$;

-- ---------------------------------------------------------------------------
-- 9. grants (same blanket pattern as the base schema)
-- ---------------------------------------------------------------------------
revoke execute on all functions in schema public from anon;
grant execute on all functions in schema public to authenticated;

-- ============================================================================
-- 20261113f — TIME-CARD CARRYOVER → ADVANCE BOOK RECORD
-- ============================================================================
-- The time-card carryover (a NEGATIVE difference: the attendance salary
-- exceeded the approved time card) used to write directly into the NEXT
-- month's payroll advance with a note. Now it is stored as a NORMAL ADVANCE
-- RECORD in the Advance Book:
--
--   • one advance_record per (source period, employee) — tracked by the new
--     advance_record.source_period_id column (unique where not null), so
--     re-saving the time card UPDATES the record instead of duplicating it
--   • the record carries the note (time card vs attendance hours) and the
--     DEFAULT CUT MONTH = the very next month after the source period
--   • advance_book_sync_period folds it into that month's Advance column
--     (advance = manual part + Σ book records) — a manual reschedule of the
--     record to a later month is PRESERVED on re-save; only the amount and
--     the note follow the time card
--   • v_needed = 0 (the time card now matches) deletes the record again
--   • cleared records (the cut month's salary was already paid) are history:
--     re-saving raises instead of rewriting paid salaries
--
--   get_advance_book           gains from_time_card (UI badge)
--   get_salary_sheet v6        REPAIR of a 20261113e regression — its v5 was
--                              built from a pre-20261113d body and dropped the
--                              time card fields (per employee + per site) and
--                              the Idle Employees no-site hours rows; v6
--                              restores them and keeps the advance-book fields
--
--   DATA MIGRATION             legacy carryovers (payroll_time_card.
--                              carryover_applied > 0, written directly into
--                              the next month's advance) become book records
--                              too, and advance_book_applied is raised so the
--                              sync never double-counts them
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. advance_record.source_period_id — links a record to the payroll period
--    whose time card produced it (null → a normal, manually added record)
-- ---------------------------------------------------------------------------
alter table public.advance_record
  add column if not exists source_period_id uuid
  references public.payroll_period(id) on delete cascade;

create unique index if not exists uq_advance_record_source
  on public.advance_record(source_period_id, employee_id)
  where source_period_id is not null;

-- ---------------------------------------------------------------------------
-- 2. save_site_time_card_hours v3 — the carryover becomes a normal advance
--    book record (cut = the very next month) folded in by the book sync
-- ---------------------------------------------------------------------------
create or replace function public.save_site_time_card_hours(
  p_period_id uuid, p_site_id uuid, p_entries jsonb
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_entry jsonb;
  v_employee_id uuid;
  v_hours numeric;
  v_pe public.payroll_employee;
  v_emp record;
  v_site_name text;
  v_actor text;
  v_saved int := 0;
  v_cleared int := 0;
  -- carryover
  v_src public.payroll_period;
  v_next_year int;
  v_next_month int;
  v_next_period public.payroll_period;
  v_extra numeric;
  v_tc_hours numeric;
  v_att_hours numeric;
  v_needed numeric;
  v_rec public.advance_record;
  v_note text;
  v_month_name text;
  v_next_month_name text;
  v_cut_year int;
  v_cut_month int;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;

  select name into v_site_name from public.site where id = p_site_id;
  if v_site_name is null then
    raise exception 'Site not found';
  end if;
  select * into v_src from public.payroll_period where id = p_period_id;
  if v_src.id is null then
    raise exception 'Payroll period not found';
  end if;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();

  for v_entry in select * from jsonb_array_elements(coalesce(p_entries, '[]'::jsonb)) loop
    v_employee_id := nullif(btrim(coalesce(v_entry->>'employee_id', '')), '')::uuid;
    if v_employee_id is null then
      raise exception 'An entry is missing its employee id';
    end if;

    -- hours: null / '' / absent → remove the entry; otherwise validate
    v_hours := nullif(btrim(coalesce(v_entry->>'hours', '')), '');
    if v_hours is not null then
      v_hours := round(v_hours::numeric, 2);
      if v_hours < 0 then
        raise exception 'Time card hours must be 0 or more';
      end if;
    end if;

    -- the employee must be part of this payroll period
    select * into v_pe from public.payroll_employee
    where payroll_period_id = p_period_id and employee_id = v_employee_id;
    if v_pe.id is null then
      raise exception 'Employee % is not part of this payroll period', v_employee_id::text;
    end if;

    if v_hours is null then
      delete from public.payroll_time_card
      where payroll_period_id = p_period_id
        and site_id = p_site_id
        and employee_id = v_employee_id;
      v_cleared := v_cleared + 1;
    else
      insert into public.payroll_time_card (
        payroll_period_id, site_id, employee_id, time_card_hours, updated_by
      ) values (p_period_id, p_site_id, v_employee_id, v_hours, auth.uid())
      on conflict (payroll_period_id, site_id, employee_id) do update set
        time_card_hours = excluded.time_card_hours,
        updated_at = now(),
        updated_by = excluded.updated_by;
      v_saved := v_saved + 1;
    end if;
  end loop;

  if v_saved > 0 or v_cleared > 0 then
    insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
    values (p_period_id, 'time_card', auth.uid(), v_actor,
            'Time card hours for ' || v_site_name || ' — '
            || v_saved || ' saved, ' || v_cleared || ' cleared');
  end if;

  -- -------------------------------------------------------------------------
  -- CARRYOVER — a NEGATIVE total difference is recovered from the NEXT
  -- month's salary. It is stored as a NORMAL ADVANCE BOOK RECORD (source =
  -- this period, cut = the very next month, note = the calculation) and
  -- advance_book_sync_period folds it into that month's Advance column.
  -- Idempotent: the record is matched by (source period, employee), so
  -- re-saving the time card only updates amount + note.
  -- -------------------------------------------------------------------------
  v_next_year := v_src.year + case when v_src.month = 12 then 1 else 0 end;
  v_next_month := case when v_src.month = 12 then 1 else v_src.month + 1 end;
  v_month_name := (array['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'])[v_src.month]
                  || ' ' || v_src.year::text;
  v_next_month_name := (array['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'])[v_next_month]
                       || ' ' || v_next_year::text;

  for v_emp in
    select distinct e.id as employee_id, e.full_name, e.employee_code
    from jsonb_array_elements(coalesce(p_entries, '[]'::jsonb)) en
    join public.employee e
      on e.id = nullif(btrim(coalesce(en->>'employee_id', '')), '')::uuid
  loop
    -- total time-card difference across ALL of the employee's entries this
    -- period (Σ per-site (time card − attendance hours) × rate)
    select coalesce(sum(
             (tc.time_card_hours - coalesce(s.total_hours, 0)) *
             (case when coalesce(s.total_hours, 0) > 0 then s.gross_salary / s.total_hours
                   when pe.total_hours > 0 then pe.gross_salary / pe.total_hours
                   else 0 end)
           ), 0),
           coalesce(sum(tc.time_card_hours), 0)
    into v_extra, v_tc_hours
    from public.payroll_time_card tc
    join public.payroll_employee pe
      on pe.payroll_period_id = tc.payroll_period_id and pe.employee_id = tc.employee_id
    left join public.payroll_employee_site s
      on s.payroll_employee_id = pe.id and s.site_id = tc.site_id
    where tc.payroll_period_id = p_period_id
      and tc.employee_id = v_emp.employee_id;

    v_extra := round(coalesce(v_extra, 0), 2);
    v_needed := case when v_extra < 0 then -v_extra else 0 end;

    -- attendance hours of this employee in the SOURCE period (note details)
    select coalesce(pe.total_hours, 0) into v_att_hours
    from public.payroll_employee pe
    where pe.payroll_period_id = p_period_id
      and pe.employee_id = v_emp.employee_id;

    -- the carryover record of THIS source period + employee (if any)
    select * into v_rec from public.advance_record
    where source_period_id = p_period_id and employee_id = v_emp.employee_id;

    -- nothing to carry over and no record → done
    if v_needed = 0 and v_rec.id is null then
      continue;
    end if;

    -- idempotent no-op: the record already says exactly this
    if v_rec.id is not null
       and v_rec.amount = v_needed
       and v_rec.cut_year = v_next_year and v_rec.cut_month = v_next_month then
      continue;
    end if;

    -- a CLEARED record (its cut month's salary was paid with it folded in)
    -- is history — the time card cannot rewrite a paid salary
    if v_rec.id is not null and v_rec.applied_amount > 0 and exists (
      select 1 from public.payroll_period p
      join public.payroll_employee pe
        on pe.payroll_period_id = p.id and pe.employee_id = v_rec.employee_id
      where p.year = v_rec.cut_year and p.month = v_rec.cut_month
        and pe.payment_status = 'paid') then
      raise exception 'The % carryover advance was already cleared — the % salary was paid. Add a new advance record instead.',
        v_emp.full_name, to_char(make_date(v_rec.cut_year, v_rec.cut_month, 1), 'TMMonth YYYY');
    end if;

    if v_needed = 0 then
      -- the time card now matches the attendance → remove the record
      delete from public.advance_record where id = v_rec.id;

      perform public.advance_book_sync_period(v_rec.cut_year, v_rec.cut_month);

      insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
      values (p_period_id, 'time_card_carryover', auth.uid(), v_actor,
              coalesce(v_emp.full_name, 'Unknown employee') || ' (' ||
              coalesce(v_emp.employee_code, '—') || ') — time card ' ||
              v_tc_hours::text || ' h vs attendance ' ||
              coalesce(v_att_hours, 0)::text || ' h → matches, carryover record of ' ||
              round(v_rec.amount, 2) || ' removed from the advance book');
    else
      -- the FINAL cut month: the DEFAULT is the very next month; a record
      -- the user RESCHEDULED to a later month keeps its cut (only the
      -- amount + the note follow the time card)
      if v_rec.id is not null
         and (v_rec.cut_year <> v_next_year or v_rec.cut_month <> v_next_month) then
        v_cut_year := v_rec.cut_year;
        v_cut_month := v_rec.cut_month;
      else
        v_cut_year := v_next_year;
        v_cut_month := v_next_month;

        -- ensure NEXT month's payroll period exists (draft) so the record
        -- and the advance become visible the moment that month is opened
        insert into public.payroll_period (year, month, created_by)
        values (v_next_year, v_next_month, auth.uid())
        on conflict (year, month) do update set year = public.payroll_period.year
        returning * into v_next_period;

        if v_next_period.status = 'finalized' then
          raise exception 'The % payroll is already finalized — reopen it before changing time card carryovers',
            v_next_month_name;
        end if;
      end if;

      v_note := '[Time card ' || v_month_name || '] time card ' || v_tc_hours::text
              || ' h vs attendance ' || coalesce(v_att_hours, 0)::text
              || ' h → ' || v_needed::text || ' cutting from '
              || to_char(make_date(v_cut_year, v_cut_month, 1), 'TMMon YYYY');

      if v_rec.id is null then
        insert into public.advance_record
          (employee_id, amount, given_date, cut_year, cut_month, note,
           created_by, source_period_id)
        values
          (v_emp.employee_id, v_needed, current_date, v_cut_year, v_cut_month,
           v_note, auth.uid(), p_period_id);
      else
        update public.advance_record set
          amount = v_needed,
          note = v_note,
          applied_amount = 0,
          updated_at = now()
        where id = v_rec.id;
      end if;

      -- fold the (updated) record into its cut month's Advance column
      perform public.advance_book_sync_period(v_cut_year, v_cut_month);

      insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
      values (p_period_id, 'time_card_carryover', auth.uid(), v_actor,
              coalesce(v_emp.full_name, 'Unknown employee') || ' (' ||
              coalesce(v_emp.employee_code, '—') || ') — time card ' ||
              v_tc_hours::text || ' h vs attendance ' ||
              coalesce(v_att_hours, 0)::text || ' h → ' || v_needed::text ||
              ' advance book record cutting from ' ||
              to_char(make_date(v_cut_year, v_cut_month, 1), 'TMMon YYYY'));
    end if;

    -- rebalance the internal tracking so Σ carryover_applied = the scheduled
    -- carryover (kept for the entries table only — the record is the truth)
    update public.payroll_time_card set carryover_applied = 0
    where payroll_period_id = p_period_id and employee_id = v_emp.employee_id;
    if v_needed <> 0 then
      update public.payroll_time_card set carryover_applied = v_needed
      where id = (
        select id from public.payroll_time_card
        where payroll_period_id = p_period_id and employee_id = v_emp.employee_id
        order by created_at, id
        limit 1
      );
    end if;
  end loop;
end; $$;

-- ---------------------------------------------------------------------------
-- 3. get_advance_book — adds from_time_card (records born from a time-card
--    carryover; the UI badges them)
-- ---------------------------------------------------------------------------
create or replace function public.get_advance_book()
returns jsonb language plpgsql stable
security definer set search_path = public
as $$
declare
  v_result jsonb;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll')
     and not public.has_menu_permission('advance_book') then
    raise exception 'Access denied';
  end if;

  with recs as (
    select r.id, r.employee_id, r.amount, r.given_date,
           r.cut_year, r.cut_month, r.note, r.created_by, r.created_at,
           (r.source_period_id is not null) as from_time_card,
           e.full_name, e.employee_code, e.photo,
           -- DERIVED status — can never drift from the payroll data:
           -- cleared = the cut month's salary is PAID *and* this record was
           -- folded into it (applied_amount > 0). A record added AFTER the
           -- salary was paid never folded in → stays DUE for rescheduling.
           (coalesce(pe.payment_status, '') = 'paid' and r.applied_amount > 0) as cleared,
           pe.paid_at as cleared_at,
           (r.applied_amount > 0) as applied,
           (not (coalesce(pe.payment_status, '') = 'paid' and r.applied_amount > 0)
             and (r.cut_year, r.cut_month)
                 < (extract(year from now())::int, extract(month from now())::int)) as overdue
    from public.advance_record r
    join public.employee e on e.id = r.employee_id
    left join public.payroll_period p on p.year = r.cut_year and p.month = r.cut_month
    left join public.payroll_employee pe
      on pe.payroll_period_id = p.id and pe.employee_id = r.employee_id
  )
  select jsonb_build_object(
    'records', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', rec.id, 'employee_id', rec.employee_id,
        'full_name', rec.full_name, 'employee_code', rec.employee_code,
        'photo', rec.photo,
        'amount', rec.amount, 'given_date', rec.given_date,
        'cut_year', rec.cut_year, 'cut_month', rec.cut_month, 'note', rec.note,
        'from_time_card', rec.from_time_card,
        'cleared', rec.cleared,
        'cleared_at', rec.cleared_at,
        'applied', rec.applied,
        'overdue', rec.overdue,
        'created_by_name', (select coalesce(name, email) from public.profiles where id = rec.created_by),
        'created_at', rec.created_at
      ) order by rec.given_date desc, rec.created_at desc)
      from recs rec
    ), '[]'::jsonb),
    'totals', jsonb_build_object(
      'due_count', count(*) filter (where not cleared),
      'due_amount', round(coalesce(sum(amount) filter (where not cleared), 0), 2),
      'overdue_count', count(*) filter (where not cleared and overdue),
      'overdue_amount', round(coalesce(sum(amount) filter (where not cleared and overdue), 0), 2),
      'cleared_count', count(*) filter (where cleared),
      'cleared_amount', round(coalesce(sum(amount) filter (where cleared), 0), 2)
    )
  )
  into v_result
  from recs;

  return v_result;
end; $$;

-- ---------------------------------------------------------------------------
-- 3b. get_salary_sheet v6 — REPAIRS a regression of 20261113e: its v5 was
--     built from a pre-20261113d body and silently DROPPED
--       • the per-employee time_card_hours / time_card_amount fields and the
--         per-site time_card_total / time_card_amount_total (20261113d)
--       • the Idle Employees no-site HOURS rows (the (a) part of the group)
--     v6 restores them and KEEPS the advance-book fields of v5
--     (advance_book_applied / advance_book_due). Body = v4 + book fields.
-- ---------------------------------------------------------------------------
create or replace function public.get_salary_sheet(p_year int, p_month int)
returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  -- configurable qualification rule (site_settings → Salary Qualification)
  v_qual_hours int := public.salary_qual_hours();
  v_qual_months int := public.salary_qual_months();
  v_period public.payroll_period;
  v_totals jsonb;
  v_sites jsonb := '[]'::jsonb;
  v_idle_rows jsonb := '[]'::jsonb;
  v_employees jsonb;
  v_audit jsonb;
  v_rows jsonb;
  v_group record;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;

  select * into v_period from public.payroll_period
  where year = p_year and month = p_month;
  if v_period.id is null then
    return jsonb_build_object('exists', false, 'period', null, 'totals', null,
                              'sites', '[]'::jsonb, 'employees', '[]'::jsonb, 'audit', '[]'::jsonb);
  end if;

  -- drafts stay live: attendance edits recalculate on every view
  -- (manually edited settlements are skipped inside payroll_upsert_employee)
  if v_period.status = 'draft' then
    perform public.generate_payroll_period(p_year, p_month);
    select * into v_period from public.payroll_period where id = v_period.id;
  end if;

  select jsonb_build_object(
    'employees', count(*),
    'total_hours', round(coalesce(sum(total_hours), 0), 2),
    'gross_salary', round(coalesce(sum(gross_salary), 0), 2),
    'advances', round(coalesce(sum(advance), 0), 2),
    'deductions', round(coalesce(sum(deduction + absent_deduction), 0), 2),
    'net_payable', round(coalesce(sum(net_salary), 0), 2),
    'paid_count', count(*) filter (where payment_status = 'paid'),
    'unpaid_count', count(*) filter (where payment_status <> 'paid')
  ) into v_totals
  from public.payroll_employee where payroll_period_id = v_period.id;

  -- normal site groups (employee × site rows, gross at that site) — keyed by
  -- site id, never by name. The "no site" bucket is NOT a site group: it is
  -- part of Idle Employees below.
  for v_group in
    select s.site_id, s.site_name_snapshot as site_name,
           count(*)::int as employees,
           round(sum(s.total_hours), 2) as total_hours,
           round(sum(s.gross_salary), 2) as gross_salary,
           (select round(coalesce(sum(tc.time_card_hours), 0), 2)
            from public.payroll_time_card tc
            where tc.payroll_period_id = v_period.id
              and tc.site_id = s.site_id) as time_card_total,
           (select round(coalesce(sum(
                     (tc.time_card_hours - coalesce(ps.total_hours, 0)) *
                     (case when coalesce(ps.total_hours, 0) > 0 then ps.gross_salary / ps.total_hours
                           when pe.total_hours > 0 then pe.gross_salary / pe.total_hours
                           else 0 end)), 0), 2)
            from public.payroll_time_card tc
            join public.payroll_employee pe
              on pe.payroll_period_id = v_period.id and pe.employee_id = tc.employee_id
            left join public.payroll_employee_site ps
              on ps.payroll_employee_id = pe.id and ps.site_id = s.site_id
            where tc.payroll_period_id = v_period.id
              and tc.site_id = s.site_id) as time_card_amount_total
    from public.payroll_employee_site s
    join public.payroll_employee pe on pe.id = s.payroll_employee_id
    where pe.payroll_period_id = v_period.id
      and s.site_id is not null
    group by s.site_id, s.site_name_snapshot
    order by sum(s.gross_salary) desc nulls last
  loop
    select coalesce(jsonb_agg(jsonb_build_object(
      'site_id', r.site_id,
      'site_name', r.site_name_snapshot,
      'total_hours', r.total_hours,
      'below_threshold_hours', r.below_threshold_hours,
      'qualified_hours', r.qualified_hours,
      'standard_hours', r.standard_hours,
      'team_leader_hours', r.team_leader_hours,
      'supervisor_hours', r.supervisor_hours,
      'gross_salary', r.gross_salary,
      'has_missing_rate', r.has_missing_rate,
      'manually_edited', r.manually_edited,
      'time_card_hours', (select tc.time_card_hours
                          from public.payroll_time_card tc
                          where tc.payroll_period_id = v_period.id
                            and tc.site_id = r.site_id
                            and tc.employee_id = pe.employee_id),
      'time_card_amount', (select round((tc.time_card_hours - coalesce(r.total_hours, 0)) *
                          (case when r.total_hours > 0 then r.gross_salary / r.total_hours
                                when pe.total_hours > 0 then pe.gross_salary / pe.total_hours
                                else 0 end), 2)
                          from public.payroll_time_card tc
                          where tc.payroll_period_id = v_period.id
                            and tc.site_id = r.site_id
                            and tc.employee_id = pe.employee_id),
      'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                  'site_id', l.site_id, 'site_name', l.site_name_snapshot,
                  'date', l.attendance_date, 'trade_id', l.trade_id,
                  'trade_name', l.trade_name_snapshot,
                  'salary_role', l.salary_role_snapshot,
                  'experience_tier', l.experience_tier,
                  'hours', l.hours, 'hourly_rate', l.hourly_rate,
                  'gross_amount', l.gross_amount,
                  'is_custom_rate', l.is_custom_rate) order by l.attendance_date), '[]'::jsonb)
                from public.payroll_salary_line l
                where l.payroll_employee_id = pe.id
                  and (l.site_id is not distinct from r.site_id)),
      'employee_id', pe.employee_id,
      'full_name', e.full_name,
      'employee_code', e.employee_code,
      'nationality', e.nationality,
      'photo', e.photo,
      'trade_name', t.name,
      'salary_role', pe.salary_role_snapshot,
      'synthetic', false
    ) order by e.full_name), '[]'::jsonb) into v_rows
    from public.payroll_employee_site r
    join public.payroll_employee pe on pe.id = r.payroll_employee_id
    join public.employee e on e.id = pe.employee_id
    left join public.trades t on t.id = pe.trade_id_snapshot
    where pe.payroll_period_id = v_period.id
      and (r.site_id is not distinct from v_group.site_id);

    v_sites := v_sites || jsonb_build_object(
      'site_id', v_group.site_id,
      'site_name', v_group.site_name,
      'employees', v_group.employees,
      'total_hours', v_group.total_hours,
      'gross_salary', v_group.gross_salary,
      'time_card_total', v_group.time_card_total,
      'time_card_amount_total', v_group.time_card_amount_total,
      'rows', v_rows,
      'idle', false
    );
  end loop;

  -- IDLE EMPLOYEES (always the LAST group):
  --   (a) employees with unassigned / unrated (no-site) hours — the hours are
  --       shown as idle hours, never attributed to an invented site;
  --   (b) employees whose CURRENT site is empty and who have no no-site row
  --       (synthetic zero rows — includes site-less employees with no
  --       attendance at all). Historical attendance of these employees keeps
  --       its original site attribution and stays in the site groups above.
  select coalesce(jsonb_agg(payload order by full_name), '[]'::jsonb) into v_idle_rows
  from (
    select jsonb_build_object(
        'site_id', null,
        'site_name', 'Idle Employees',
        'total_hours', r.total_hours,
        'below_threshold_hours', r.below_threshold_hours,
        'qualified_hours', r.qualified_hours,
        'standard_hours', r.standard_hours,
        'team_leader_hours', r.team_leader_hours,
        'supervisor_hours', r.supervisor_hours,
        'gross_salary', r.gross_salary,
        'has_missing_rate', r.has_missing_rate,
        'manually_edited', r.manually_edited,
        'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                    'site_id', l.site_id, 'site_name', l.site_name_snapshot,
                    'date', l.attendance_date, 'trade_id', l.trade_id,
                    'trade_name', l.trade_name_snapshot,
                    'salary_role', l.salary_role_snapshot,
                    'experience_tier', l.experience_tier,
                    'hours', l.hours, 'hourly_rate', l.hourly_rate,
                    'gross_amount', l.gross_amount,
                    'is_custom_rate', l.is_custom_rate) order by l.attendance_date), '[]'::jsonb)
                  from public.payroll_salary_line l
                  where l.payroll_employee_id = pe.id
                    and l.site_id is null),
        'employee_id', pe.employee_id,
        'full_name', e.full_name,
        'employee_code', e.employee_code,
        'nationality', e.nationality,
        'photo', e.photo,
        'trade_name', t.name,
        'salary_role', pe.salary_role_snapshot,
        'synthetic', false
      ) as payload, e.full_name
    from public.payroll_employee_site r
    join public.payroll_employee pe on pe.id = r.payroll_employee_id
    join public.employee e on e.id = pe.employee_id
    left join public.trades t on t.id = pe.trade_id_snapshot
    where pe.payroll_period_id = v_period.id
      and r.site_id is null

    union all

    select jsonb_build_object(
        'site_id', null,
        'site_name', 'Idle Employees',
        'total_hours', 0,
        'below_threshold_hours', 0,
        'qualified_hours', 0,
        'standard_hours', 0,
        'team_leader_hours', 0,
        'supervisor_hours', 0,
        'gross_salary', 0,
        'has_missing_rate', false,
        'manually_edited', false,
        'lines', '[]'::jsonb,
        'employee_id', pe.employee_id,
        'full_name', e.full_name,
        'employee_code', e.employee_code,
        'nationality', e.nationality,
        'photo', e.photo,
        'trade_name', t.name,
        'salary_role', pe.salary_role_snapshot,
        'synthetic', true
      ) as payload, e.full_name
    from public.payroll_employee pe
    join public.employee e on e.id = pe.employee_id
    left join public.trades t on t.id = pe.trade_id_snapshot
    where pe.payroll_period_id = v_period.id
      and e.current_site_id is null
      and not exists (
        select 1 from public.payroll_employee_site s
        where s.payroll_employee_id = pe.id and s.site_id is null)
  ) idle;

  if v_idle_rows is not null and jsonb_array_length(v_idle_rows) > 0 then
    v_sites := v_sites || jsonb_build_object(
      'site_id', null,
      'site_name', 'Idle Employees',
      'employees', jsonb_array_length(v_idle_rows),
      'total_hours', (select coalesce(round(sum((x->>'total_hours')::numeric), 2), 0)
                      from jsonb_array_elements(v_idle_rows) x),
      'gross_salary', (select coalesce(round(sum((x->>'gross_salary')::numeric), 2), 0)
                       from jsonb_array_elements(v_idle_rows) x),
      'rows', v_idle_rows,
      'idle', true
    );
  end if;

  -- consolidated per-employee rows — ONE row per employee for the Payroll
  -- page; includes the qualification fields used by the hours tooltip and the
  -- payment method (payment_type + card_type) for the new column / filter.
  -- threshold_date = first date the lifetime cumulative (opening + all
  -- tracked attendance) reaches the configured hours threshold — computed
  -- chronologically.
  -- time_card_hours = Σ approved time card hours of the month (null → none
  -- entered); time_card_amount = Σ per-site (time card − attendance hours) ×
  -- rate — the difference added to the Payroll's net payable (positive) or
  -- carried to next month's advance (negative).
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', pe.id,
    'payroll_period_id', pe.payroll_period_id,
    'employee_id', pe.employee_id,
    'full_name', e.full_name,
    'employee_code', e.employee_code,
    'nationality', e.nationality,
    'photo', e.photo,
    'status', e.status,
    'camp_id', e.camp_id,
    'camp_name', c.name,
    'trade_id', pe.trade_id_snapshot,
    'trade_name', t.name,
    'payment_type', e.payment_type,
    'card_type', ct.name,
    'salary_role', pe.salary_role_snapshot,
    'manually_edited', pe.manually_edited,
    'total_hours', pe.total_hours,
    'opening_lifetime_hours', pe.opening_lifetime_hours,
    'closing_lifetime_hours', pe.closing_lifetime_hours,
    'below_threshold_hours', (select coalesce(sum(s.below_threshold_hours), 0)
                              from public.payroll_employee_site s
                              where s.payroll_employee_id = pe.id),
    'qualified_hours', (select coalesce(sum(s.qualified_hours), 0)
                        from public.payroll_employee_site s
                        where s.payroll_employee_id = pe.id),
    'unrated_hours', pe.unrated_hours,
    'unassigned_hours', pe.unassigned_hours,
    'gross_salary', pe.gross_salary,
    'advance', pe.advance,
    'advance_book_applied', pe.advance_book_applied,
    'advance_book_due', (select coalesce(jsonb_agg(jsonb_build_object(
        'id', r.id, 'amount', r.amount, 'given_date', r.given_date,
        'cut_year', r.cut_year, 'cut_month', r.cut_month, 'note', r.note)
        order by r.cut_year, r.cut_month, r.created_at), '[]'::jsonb)
      from public.advance_record r
      where r.employee_id = pe.employee_id
        and not exists (
          select 1 from public.payroll_period p2
          join public.payroll_employee pe2
            on pe2.payroll_period_id = p2.id and pe2.employee_id = r.employee_id
          where p2.year = r.cut_year and p2.month = r.cut_month
            and pe2.payment_status = 'paid'
            and r.applied_amount > 0)),
    'deduction', pe.deduction,
    'absent_deduction', pe.absent_deduction,
    'absent_deduction_edited', pe.absent_deduction_edited,
    'net_salary', pe.net_salary,
    'payment_status', pe.payment_status,
    'paid_at', pe.paid_at,
    'paid_by', pe.paid_by,
    'paid_by_name', (select coalesce(name, email) from public.profiles where id = pe.paid_by),
    'notes', pe.notes,
    'join_date', e.join_date,
    'six_month_date', (coalesce(e.join_date, e.created_at::date) + make_interval(months => v_qual_months))::date,
    'time_card_hours', (select round(sum(tc.time_card_hours), 2)
                        from public.payroll_time_card tc
                        where tc.payroll_period_id = v_period.id
                          and tc.employee_id = pe.employee_id),
    'time_card_amount', (select round(sum(
                          (tc.time_card_hours - coalesce(s.total_hours, 0)) *
                          (case when coalesce(s.total_hours, 0) > 0 then s.gross_salary / s.total_hours
                                when pe.total_hours > 0 then pe.gross_salary / pe.total_hours
                                else 0 end)), 2)
                        from public.payroll_time_card tc
                        left join public.payroll_employee_site s
                          on s.payroll_employee_id = pe.id and s.site_id = tc.site_id
                        where tc.payroll_period_id = v_period.id
                          and tc.employee_id = pe.employee_id),
    'threshold_date', (select min(t.d) from (
        select a.date as d,
               coalesce(e.opening_hours, 0)
                 + sum(a.hours) over (order by a.date
                                      rows between unbounded preceding and current row) as cum
        from public.attendance a
        where a.employee_id = pe.employee_id
          and not a.is_hidden
          and a.hours is not null and a.hours > 0
      ) t where t.cum >= v_qual_hours),
    'sites', (select coalesce(jsonb_agg(jsonb_build_object(
                'site_id', s.site_id, 'site_name', s.site_name_snapshot,
                'total_hours', s.total_hours,
                'below_threshold_hours', s.below_threshold_hours,
                'qualified_hours', s.qualified_hours,
                'standard_hours', s.standard_hours,
                'team_leader_hours', s.team_leader_hours,
                'supervisor_hours', s.supervisor_hours,
                'gross_salary', s.gross_salary,
                'has_missing_rate', s.has_missing_rate,
                'manually_edited', s.manually_edited,
                'time_card_hours', (select tc.time_card_hours
                                    from public.payroll_time_card tc
                                    where tc.payroll_period_id = v_period.id
                                      and tc.site_id = s.site_id
                                      and tc.employee_id = pe.employee_id),
                'time_card_amount', (select round((tc.time_card_hours - coalesce(s.total_hours, 0)) *
                                    (case when s.total_hours > 0 then s.gross_salary / s.total_hours
                                          when pe.total_hours > 0 then pe.gross_salary / pe.total_hours
                                          else 0 end), 2)
                                    from public.payroll_time_card tc
                                    where tc.payroll_period_id = v_period.id
                                      and tc.site_id = s.site_id
                                      and tc.employee_id = pe.employee_id),
                'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                            'site_id', l.site_id, 'site_name', l.site_name_snapshot,
                            'date', l.attendance_date, 'trade_id', l.trade_id,
                            'trade_name', l.trade_name_snapshot,
                            'salary_role', l.salary_role_snapshot,
                            'experience_tier', l.experience_tier,
                            'hours', l.hours, 'hourly_rate', l.hourly_rate,
                            'gross_amount', l.gross_amount,
                            'is_custom_rate', l.is_custom_rate) order by l.attendance_date), '[]'::jsonb)
                          from public.payroll_salary_line l
                          where l.payroll_employee_id = pe.id
                            and (l.site_id is not distinct from s.site_id))
              ) order by s.gross_salary desc), '[]'::jsonb)
              from public.payroll_employee_site s where s.payroll_employee_id = pe.id)
  ) order by e.full_name), '[]'::jsonb) into v_employees
  from public.payroll_employee pe
  join public.employee e on e.id = pe.employee_id
  left join public.trades t on t.id = pe.trade_id_snapshot
  left join public.camp c on c.id = e.camp_id
  left join public.card_type ct on ct.id = e.card_type_id
  where pe.payroll_period_id = v_period.id;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', a.id, 'action', a.action, 'actor_name', a.actor_name,
    'details', a.details, 'created_at', a.created_at
  ) order by a.created_at desc), '[]'::jsonb) into v_audit
  from public.payroll_audit_log a where a.period_id = v_period.id;

  return jsonb_build_object(
    'exists', true,
    'period', to_jsonb(v_period),
    'totals', v_totals,
    'sites', v_sites,
    'employees', v_employees,
    'audit', v_audit
  );
end; $$;-- ---------------------------------------------------------------------------
-- 4. DATA MIGRATION — legacy carryovers become advance book records.
--    Before this migration the carryover wrote STRAIGHT into the next
--    month's payroll_employee.advance (+ note). Those amounts are converted
--    into book records with the same cut month, and advance_book_applied is
--    raised by the same amount so advance_book_sync_period never
--    double-counts them (the advance VALUE is untouched).
--    Records whose cut month's salary was already paid are inserted as
--    cleared (applied_amount = amount) — honest history.
--    (No sync call here: the markers are set directly, and the sync's
--    permission check does not apply in a migration context.)
-- ---------------------------------------------------------------------------
do $$
declare
  v_rec record;
  v_period public.payroll_period;
  v_pe public.payroll_employee;
  v_note text;
  v_month_name text;
  v_next_month_name text;
  v_tc_hours numeric;
  v_att_hours numeric;
  v_next_year int;
  v_next_month int;
  v_next_paid boolean;
begin
  -- nothing to convert when the time-card feature is not installed yet
  -- (fresh base-schema load — the migration chain applies this file again
  -- after 20261113c/d, with the table present)
  if to_regclass('public.payroll_time_card') is null then
    return;
  end if;

  for v_rec in
    select tc.payroll_period_id, tc.employee_id,
           round(sum(tc.carryover_applied), 2) as amount
    from public.payroll_time_card tc
    group by tc.payroll_period_id, tc.employee_id
    having sum(tc.carryover_applied) > 0
  loop
    -- already converted (a book record exists for this source period)?
    if exists (select 1 from public.advance_record r
               where r.source_period_id = v_rec.payroll_period_id
                 and r.employee_id = v_rec.employee_id) then
      continue;
    end if;

    select * into v_period from public.payroll_period
    where id = v_rec.payroll_period_id;
    if v_period.id is null then continue; end if;

    v_next_year := v_period.year + case when v_period.month = 12 then 1 else 0 end;
    v_next_month := case when v_period.month = 12 then 1 else v_period.month + 1 end;
    v_month_name := (array['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'])[v_period.month]
                    || ' ' || v_period.year::text;
    v_next_month_name := (array['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'])[v_next_month]
                         || ' ' || v_next_year::text;

    select coalesce(sum(time_card_hours), 0) into v_tc_hours
    from public.payroll_time_card
    where payroll_period_id = v_rec.payroll_period_id
      and employee_id = v_rec.employee_id;

    -- attendance hours of the SOURCE period (note details)
    select coalesce(pe.total_hours, 0) into v_att_hours
    from public.payroll_employee pe
    where pe.payroll_period_id = v_rec.payroll_period_id
      and pe.employee_id = v_rec.employee_id;

    -- was the NEXT month's salary already paid with the carryover inside?
    -- (then the record is inserted as CLEARED history)
    select coalesce(pe.payment_status, '') = 'paid' into v_next_paid
    from public.payroll_period p
    join public.payroll_employee pe
      on pe.payroll_period_id = p.id and pe.employee_id = v_rec.employee_id
    where p.year = v_next_year and p.month = v_next_month;

    v_note := '[Time card ' || v_month_name || '] time card ' || v_tc_hours::text
            || ' h vs attendance ' || coalesce(v_att_hours, 0)::text
            || ' h → ' || v_rec.amount::text || ' cutting from ' || v_next_month_name;

    insert into public.advance_record
      (employee_id, amount, given_date, cut_year, cut_month, note,
       created_by, source_period_id, applied_amount)
    values
      (v_rec.employee_id, v_rec.amount, current_date,
       v_next_year, v_next_month, v_note, null, v_rec.payroll_period_id,
       case when coalesce(v_next_paid, false) then v_rec.amount else 0 end);

    -- UNPAID cut-month row: register the book part so the sync keeps the
    -- advance value as-is (it already contains the carryover)
    update public.payroll_employee pe set
      advance_book_applied = round(pe.advance_book_applied + v_rec.amount, 2),
      updated_at = now()
    where pe.payroll_period_id = (
        select id from public.payroll_period
        where year = v_next_year and month = v_next_month)
      and pe.employee_id = v_rec.employee_id
      and pe.payment_status <> 'paid';
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- 5. grants (same blanket pattern as the base schema)
-- ---------------------------------------------------------------------------
revoke all on function public.save_site_time_card_hours(uuid, uuid, jsonb) from public, anon;
revoke all on function public.get_advance_book() from public, anon;
grant execute on function public.save_site_time_card_hours(uuid, uuid, jsonb) to authenticated;
grant execute on function public.get_advance_book() to authenticated;

-- ============================================================================
-- ============================================================================
-- 20261117 — TERMINATION LETTERS (Notifications Hub → Letters tab)
-- ----------------------------------------------------------------------------
-- Formal letters & notices issued from the Notifications Hub:
--   • WARNING LETTERS and FINE NOTICES are generated from the existing
--     warning / fine records (no new tables)
--   • TERMINATION LETTERS get their own record type so every issued letter
--     is kept, re-downloadable and attributable
--   • create_termination_letter(...) RPC — permission-checked insert +
--     notification for every super admin (mirrors issue_warning)
--   • public.notification.type now also allows 'termination'
-- ============================================================================

create table if not exists public.termination_letter (
  id             uuid primary key default gen_random_uuid(),
  employee_id    uuid not null references public.employee(id) on delete cascade,
  reason         text not null,
  effective_date date not null,
  notice_basis   text not null default 'with_notice'
                 check (notice_basis in ('immediate','with_notice','payment_in_lieu')),
  custom_body    text,              -- free-text letter body; null = standard format
  created_by     uuid references public.profiles(id) on delete set null,
  is_hidden      boolean not null default false,
  created_at     timestamptz not null default now()
);

drop policy if exists termination_letter_select on public.termination_letter;
create policy termination_letter_select on public.termination_letter
  for select using (public.is_staff());

create or replace function public.create_termination_letter(
  p_employee_id    uuid,
  p_reason         text,
  p_effective_date date,
  p_notice_basis   text default 'with_notice',
  p_custom_body    text default null
)
returns public.termination_letter language plpgsql
security definer set search_path = public
as $$
declare result public.termination_letter;
declare emp public.employee;
begin
  if not public.has_menu_permission('notifications') and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;
  if p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'Reason is required';
  end if;
  if p_effective_date is null then
    raise exception 'Effective date is required';
  end if;
  if p_notice_basis not in ('immediate','with_notice','payment_in_lieu') then
    p_notice_basis := 'with_notice';
  end if;

  select * into emp from public.employee where id = p_employee_id;
  if emp.id is null then raise exception 'Employee not found'; end if;

  insert into public.termination_letter
    (employee_id, reason, effective_date, notice_basis, custom_body, created_by)
  values
    (p_employee_id, p_reason, p_effective_date, p_notice_basis, nullif(trim(coalesce(p_custom_body, '')), ''), auth.uid())
  returning * into result;

  perform public.notify_super_admins('New Termination Letter',
    emp.full_name || ' (' || emp.employee_code || ') — termination letter issued (effective '
    || to_char(p_effective_date, 'YYYY-MM-DD') || '): ' || p_reason, 'termination');
  return result;
end; $$;

alter table public.notification drop constraint if exists notification_type_check;
alter table public.notification
  add constraint notification_type_check
  check (type in ('request','warning','fine','termination'));

revoke all on function public.create_termination_letter(uuid, text, date, text, text) from public, anon;
grant execute on function public.create_termination_letter(uuid, text, date, text, text) to authenticated;


-- ============================================================================
-- 20261118 — BRANCH-OWNED TRADE BOOKS + BRANCH-SCOPED LEDGERS
-- ----------------------------------------------------------------------------
-- Each branch now owns its OWN trades and rate books: the SAME trade name
-- (e.g. "Electrician") can carry DIFFERENT hourly rates in different branches
-- and can never mix —
--   • trades.branch_id pins a trade (and its whole trade_rate_history grid)
--     to one branch; branch_id NULL = the shared "All Branches" book
--     (super admins only)
--   • the trade NAME is unique per book (shared book or branch), so the same
--     name may exist in many branches, each with its own rates
--   • normal admins only ever SEE the shared book + the trades of their
--     granted branches (list_trades), and can only create / edit / re-price
--     trades inside their granted branches (create_trade, update_trade,
--     update_trade_rates) — the shared book stays super-admin only
--   • a BRANCH-SPECIFIC trade may only be assigned to employees working at
--     a site of the SAME branch (constraint trigger; the shared book fits
--     everyone). A stored trade is never invalidated by a later site move.
--
-- Also: get_advance_book is now BRANCH-SCOPED for normal admins — they only
-- see the advance records of employees working at their granted sites
-- (branch sites + direct admin_site assignments), mirroring the attendance
-- grant model of 20261112b.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. The column + the per-book unique name
-- ---------------------------------------------------------------------------
alter table public.trades
  add column if not exists branch_id uuid references public.branch(id) on delete set null;

create index if not exists trades_branch_idx on public.trades (branch_id);

-- the name is now unique PER BOOK (shared book or one branch): coalesce maps
-- the shared book (NULL) onto a sentinel uuid so two shared trades with the
-- same name still clash (plain NULLs would never collide in a unique index)
drop index if exists trades_name_unique_idx;
create unique index if not exists trades_name_branch_unique_idx
  on public.trades (
    lower(trim(name)),
    coalesce(branch_id, '00000000-0000-0000-0000-000000000000'::uuid)
  );

comment on column public.trades.branch_id is
  'Owning branch — the trade and its rate book belong to this branch only. NULL = the shared All-Branches book (super admins only).';

-- ---------------------------------------------------------------------------
-- 2. Shared guard — may the caller manage this trade's book?
-- ---------------------------------------------------------------------------
create or replace function public.trade_manage_allowed(p_trade_id uuid)
returns boolean language plpgsql
stable security definer set search_path = public
as $$
declare v_branch uuid;
begin
  if not public.is_staff() then return false; end if;
  if public.is_super_admin() then return true; end if;

  select branch_id into v_branch from public.trades where id = p_trade_id;
  if v_branch is null then
    return false; -- the shared All-Branches book is super-admin only
  end if;

  return exists (
    select 1 from public.admin_branch ab
    where ab.profile_id = auth.uid() and ab.branch_id = v_branch
  );
end; $$;

comment on function public.trade_manage_allowed(uuid) is
  'True when the caller may edit / re-price the trade: super admin, or a normal admin holding the trade''s owning branch (admin_branch). The shared All-Branches book is super-admin only.';

revoke execute on function public.trade_manage_allowed(uuid) from public;
revoke execute on function public.trade_manage_allowed(uuid) from anon;
grant execute on function public.trade_manage_allowed(uuid) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 3. list_trades — branch_id in the payload + grant-scoped rows
-- ---------------------------------------------------------------------------
create or replace function public.list_trades()
returns jsonb language plpgsql stable
security definer set search_path = public
as $$
begin
  -- the employee form's trade dropdown needs this for every staff member
  -- (mirrors the trades_select table policy)
  if not public.is_staff() then raise exception 'Access denied'; end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', t.id, 'name', t.name, 'branch_id', t.branch_id,
      'description', t.description,
      'is_active', t.is_active, 'created_at', t.created_at, 'updated_at', t.updated_at,
      'current_rates', (select coalesce(jsonb_agg(jsonb_build_object(
          'id', r.id, 'trade_id', r.trade_id, 'salary_role', r.salary_role,
          'experience_tier', r.experience_tier, 'hourly_rate', r.hourly_rate,
          'effective_from', r.effective_from, 'effective_to', r.effective_to,
          'created_at', r.created_at) order by r.salary_role, r.experience_tier),
          '[]'::jsonb)
        from public.trade_rate_history r
        where r.trade_id = t.id
          and r.effective_from <= current_date
          and (r.effective_to is null or r.effective_to >= current_date))
    ) order by t.name), '[]'::jsonb)
    from public.trades t
    -- BRANCH-OWNED BOOKS: normal admins get the shared All-Branches book plus
    -- the trades of their granted branches — another branch's book (and its
    -- rates) never leaks into their selection
    where public.is_super_admin()
       or t.branch_id is null
       or exists (
         select 1 from public.admin_branch ab
         where ab.profile_id = auth.uid() and ab.branch_id = t.branch_id
       )
  );
end; $$;

-- ---------------------------------------------------------------------------
-- 4. create_trade — p_branch_id + per-book uniqueness + grant check
--    (body = the 20261103 v2 with the 1900-01-01 first-rate backfill)
-- ---------------------------------------------------------------------------
create or replace function public.create_trade(
  p_name text, p_description text default null,
  p_rates jsonb default '[]'::jsonb, p_activate boolean default true,
  p_branch_id uuid default null
) returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_trade public.trades;
  v_actor text;
  v_rate jsonb;
  v_cells int := 0;
begin
  if not public.has_menu_permission('trade_management') then raise exception 'Access denied'; end if;
  if coalesce(btrim(p_name), '') = '' then raise exception 'Trade name is required'; end if;

  -- branch ownership: super admins may create the shared book or any branch's
  -- trade; normal admins only inside their granted branches
  if public.is_super_admin() then
    if p_branch_id is not null
       and not exists (select 1 from public.branch where id = p_branch_id) then
      raise exception 'Branch not found';
    end if;
  else
    if p_branch_id is null or not exists (
      select 1 from public.admin_branch ab
      where ab.profile_id = auth.uid() and ab.branch_id = p_branch_id
    ) then
      raise exception 'Pick one of your granted branches for this trade';
    end if;
  end if;

  -- the SAME trade name may exist in DIFFERENT branches (each with its own
  -- rate book) — but never twice within the same book
  if exists (
    select 1 from public.trades
    where lower(trim(name)) = lower(trim(p_name))
      and coalesce(branch_id, '00000000-0000-0000-0000-000000000000'::uuid)
        = coalesce(p_branch_id, '00000000-0000-0000-0000-000000000000'::uuid)
  ) then
    raise exception 'A trade named "%" already exists %',
      btrim(p_name),
      case when p_branch_id is null then 'in the shared All-Branches book'
           else 'in this branch' end;
  end if;

  -- tolerate double-encoded payloads (see create_employee)
  if jsonb_typeof(p_rates) = 'string' then p_rates := (p_rates #>> '{}')::jsonb; end if;
  if p_rates is null or jsonb_typeof(p_rates) <> 'array' then
    raise exception 'Rates must be a JSON array';
  end if;

  select count(distinct (r->>'salary_role') || ':' || (r->>'experience_tier')) into v_cells
  from jsonb_array_elements(p_rates) r
  where (r->>'hourly_rate')::numeric >= 0;
  if p_activate and v_cells < 6 then
    raise exception 'Configure all six rate cells (3 salary roles × 2 experience tiers) before activating the trade';
  end if;

  insert into public.trades (name, description, is_active, branch_id)
  values (btrim(p_name), nullif(btrim(coalesce(p_description, '')), ''), coalesce(p_activate, false), p_branch_id)
  returning * into v_trade;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();
  for v_rate in select * from jsonb_array_elements(p_rates) loop
    if (v_rate->>'salary_role') in ('standard','team_leader','supervisor')
       and (v_rate->>'experience_tier') in ('below_threshold','qualified')
       and (v_rate->>'hourly_rate')::numeric >= 0 then
      insert into public.trade_rate_history (
        trade_id, salary_role, experience_tier, hourly_rate, effective_from, created_by
      ) values (
        v_trade.id, v_rate->>'salary_role', v_rate->>'experience_tier',
        round((v_rate->>'hourly_rate')::numeric, 2), date '1900-01-01', auth.uid()
      );
    end if;
  end loop;

  insert into public.trade_rate_audit_log (trade_id, action, actor_id, actor_name, details)
  values (v_trade.id, 'create', auth.uid(), v_actor,
          'Trade "' || v_trade.name || '" created with ' || v_cells || ' rate cells'
          || case when v_trade.branch_id is null then ' (All Branches)'
                  else ' (branch: ' || coalesce((select name from public.branch where id = v_trade.branch_id), '?') || ')' end);

  return jsonb_build_object('id', v_trade.id, 'name', v_trade.name,
    'branch_id', v_trade.branch_id, 'is_active', v_trade.is_active);
end; $$;

-- ---------------------------------------------------------------------------
-- 5. update_trade — branch grant + per-book uniqueness + optional branch move
-- ---------------------------------------------------------------------------
create or replace function public.update_trade(
  p_trade_id uuid, p_name text, p_description text default null,
  p_is_active boolean default null,
  p_branch_id uuid default null, p_keep_branch boolean default false
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_actor text;
  v_branch uuid;
begin
  if not public.has_menu_permission('trade_management') then raise exception 'Access denied'; end if;
  if coalesce(btrim(p_name), '') = '' then raise exception 'Trade name is required'; end if;

  select branch_id into v_branch from public.trades where id = p_trade_id;
  if v_branch is null and not exists (select 1 from public.trades where id = p_trade_id) then
    raise exception 'Trade not found';
  end if;

  -- branch-scoped editing: normal admins only touch their granted branches'
  -- trades — never the shared All-Branches book, never another branch's book
  if not public.trade_manage_allowed(p_trade_id) then
    raise exception 'You can only edit trades of your granted branches';
  end if;

  -- branch move (super admin only; p_keep_branch keeps the current book)
  if not coalesce(p_keep_branch, false) and not public.is_super_admin() then
    raise exception 'Only super admins can move a trade between books';
  end if;
  if not coalesce(p_keep_branch, false) then
    if p_branch_id is not null
       and not exists (select 1 from public.branch where id = p_branch_id) then
      raise exception 'Branch not found';
    end if;
    v_branch := p_branch_id;
  end if;

  -- per-book uniqueness (shared book or one branch)
  if exists (
    select 1 from public.trades
    where lower(trim(name)) = lower(trim(p_name))
      and id <> p_trade_id
      and coalesce(branch_id, '00000000-0000-0000-0000-000000000000'::uuid)
        = coalesce(v_branch, '00000000-0000-0000-0000-000000000000'::uuid)
  ) then
    raise exception 'A trade named "%" already exists %',
      btrim(p_name),
      case when v_branch is null then 'in the shared All-Branches book'
           else 'in this branch' end;
  end if;

  update public.trades set
    name = btrim(p_name),
    description = nullif(btrim(coalesce(p_description, '')), ''),
    is_active = coalesce(p_is_active, public.trades.is_active),
    branch_id = v_branch
  where id = p_trade_id;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();
  insert into public.trade_rate_audit_log (trade_id, action, actor_id, actor_name, details)
  values (p_trade_id, 'update', auth.uid(), v_actor, 'Trade details updated');
end; $$;

-- ---------------------------------------------------------------------------
-- 6. update_trade_rates — same branch-grant gate (body = 20261103 v2)
-- ---------------------------------------------------------------------------
create or replace function public.update_trade_rates(
  p_trade_id uuid, p_rates jsonb, p_effective_from date default null
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_actor text;
  v_rate jsonb;
  v_eff date := coalesce(p_effective_from, current_date);
  v_eff_cell date;               -- effective date used for this cell
  v_cell text;
  v_cap date;
begin
  if not public.has_menu_permission('trade_management') then raise exception 'Access denied'; end if;
  if not exists (select 1 from public.trades where id = p_trade_id) then
    raise exception 'Trade not found';
  end if;
  -- rate books are branch-owned: a normal admin may only re-price the trades
  -- of their granted branches (the shared All-Branches book = super admin only)
  if not public.trade_manage_allowed(p_trade_id) then
    raise exception 'You can only change rates of trades in your granted branches';
  end if;
  if v_eff < current_date and not public.is_super_admin() then
    raise exception 'Only super admins can backdate rate changes';
  end if;

  -- tolerate double-encoded payloads (see create_employee)
  if jsonb_typeof(p_rates) = 'string' then p_rates := (p_rates #>> '{}')::jsonb; end if;
  if p_rates is null or jsonb_typeof(p_rates) <> 'array' or jsonb_array_length(p_rates) = 0 then
    raise exception 'Provide at least one rate to change';
  end if;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();

  for v_rate in select * from jsonb_array_elements(p_rates) loop
    if (v_rate->>'salary_role') not in ('standard','team_leader','supervisor')
       or (v_rate->>'experience_tier') not in ('below_threshold','qualified') then
      raise exception 'Invalid rate cell';
    end if;
    if (v_rate->>'hourly_rate')::numeric is null or (v_rate->>'hourly_rate')::numeric < 0 then
      raise exception 'Hourly rate must be 0 or more';
    end if;
    v_cell := (v_rate->>'salary_role') || '/' || (v_rate->>'experience_tier');

    -- first rate ever for this cell → covers history (1900-01-01)
    if not exists (
      select 1 from public.trade_rate_history h
      where h.trade_id = p_trade_id
        and h.salary_role = (v_rate->>'salary_role')
        and h.experience_tier = (v_rate->>'experience_tier')
        and h.effective_from < v_eff
    ) then
      v_eff_cell := date '1900-01-01';
    else
      v_eff_cell := v_eff;
    end if;

    -- a rate scheduled for exactly this date is replaced by the new one
    delete from public.trade_rate_history
      where trade_id = p_trade_id
        and salary_role = (v_rate->>'salary_role')
        and experience_tier = (v_rate->>'experience_tier')
        and effective_from = v_eff;

    -- a strictly future-scheduled rate caps the new period (it wins from its date)
    select min(effective_from) - 1 into v_cap
    from public.trade_rate_history
    where trade_id = p_trade_id
      and salary_role = (v_rate->>'salary_role')
      and experience_tier = (v_rate->>'experience_tier')
      and effective_from > v_eff;

    -- close the currently open period the day before the new effective date
    update public.trade_rate_history
      set effective_to = v_eff_cell - 1
      where trade_id = p_trade_id
        and salary_role = (v_rate->>'salary_role')
        and experience_tier = (v_rate->>'experience_tier')
        and effective_from < v_eff_cell
        and (effective_to is null or effective_to >= v_eff_cell);

    insert into public.trade_rate_history (
      trade_id, salary_role, experience_tier, hourly_rate, effective_from, effective_to, created_by
    ) values (
      p_trade_id, v_rate->>'salary_role', v_rate->>'experience_tier',
      round((v_rate->>'hourly_rate')::numeric, 2), v_eff_cell, v_cap, auth.uid()
    );

    insert into public.trade_rate_audit_log (trade_id, action, actor_id, actor_name, details)
    values (p_trade_id, 'rate_change', auth.uid(), v_actor,
            v_cell || ' = ' || round((v_rate->>'hourly_rate')::numeric, 2) ||
            ' AED/h effective ' || v_eff_cell ||
            case when v_cap is not null then ' (until ' || v_cap || ')' else '' end);
  end loop;
end; $$;

-- ---------------------------------------------------------------------------
-- 7. Branch-owned employee trades — a branch-specific trade may only sit on
--    an employee whose site belongs to the SAME branch (checked when the
--    trade is ASSIGNED; a later site move never invalidates a stored trade)
-- ---------------------------------------------------------------------------
create or replace function public.employee_trade_branch_check()
returns trigger language plpgsql
security definer set search_path = public
as $$
declare
  v_branch uuid;
begin
  if new.trade_id is null then return new; end if;

  -- only when the trade is being (re)assigned — untouched trades survive
  -- every other employee edit (site moves included)
  if tg_op = 'UPDATE' and new.trade_id is not distinct from old.trade_id then
    return new;
  end if;

  select branch_id into v_branch from public.trades where id = new.trade_id;
  if v_branch is null then
    return new; -- the shared All-Branches book fits every employee
  end if;

  if new.current_site_id is null
     or not exists (
       select 1 from public.site s
       where s.id = new.current_site_id and s.branch_id = v_branch
     ) then
    raise exception 'The selected trade belongs to another branch — pick a trade of this employee''s branch (or the shared All-Branches book)';
  end if;

  return new;
end; $$;

drop trigger if exists trg_employee_trade_branch on public.employee;
create constraint trigger trg_employee_trade_branch
  after insert or update of trade_id, current_site_id on public.employee
  for each row execute function public.employee_trade_branch_check();

-- ---------------------------------------------------------------------------
-- 8. get_advance_book — branch-scoped for normal admins (site grants)
-- ---------------------------------------------------------------------------
create or replace function public.get_advance_book()
returns jsonb language plpgsql stable
security definer set search_path = public
as $$
declare
  v_result jsonb;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll')
     and not public.has_menu_permission('advance_book') then
    raise exception 'Access denied';
  end if;

  with recs as (
    select r.id, r.employee_id, r.amount, r.given_date,
           r.cut_year, r.cut_month, r.note, r.created_by, r.created_at,
           (r.source_period_id is not null) as from_time_card,
           e.full_name, e.employee_code, e.photo,
           -- DERIVED status — can never drift from the payroll data:
           -- cleared = the cut month's salary is PAID *and* this record was
           -- folded into it (applied_amount > 0). A record added AFTER the
           -- salary was paid never folded in → stays DUE for rescheduling.
           (coalesce(pe.payment_status, '') = 'paid' and r.applied_amount > 0) as cleared,
           pe.paid_at as cleared_at,
           (r.applied_amount > 0) as applied,
           (not (coalesce(pe.payment_status, '') = 'paid' and r.applied_amount > 0)
             and (r.cut_year, r.cut_month)
                 < (extract(year from now())::int, extract(month from now())::int)) as overdue
    from public.advance_record r
    join public.employee e on e.id = r.employee_id
    left join public.payroll_period p on p.year = r.cut_year and p.month = r.cut_month
    left join public.payroll_employee pe
      on pe.payroll_period_id = p.id and pe.employee_id = r.employee_id
    where public.is_super_admin()
       or (
         e.current_site_id is not null
         and public.site_access_allowed(e.current_site_id)
       )
  )
  select jsonb_build_object(
    'records', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', rec.id, 'employee_id', rec.employee_id,
        'full_name', rec.full_name, 'employee_code', rec.employee_code,
        'photo', rec.photo,
        'amount', rec.amount, 'given_date', rec.given_date,
        'cut_year', rec.cut_year, 'cut_month', rec.cut_month, 'note', rec.note,
        'from_time_card', rec.from_time_card,
        'cleared', rec.cleared,
        'cleared_at', rec.cleared_at,
        'applied', rec.applied,
        'overdue', rec.overdue,
        'created_by_name', (select coalesce(name, email) from public.profiles where id = rec.created_by),
        'created_at', rec.created_at
      ) order by rec.given_date desc, rec.created_at desc)
      from recs rec
    ), '[]'::jsonb),
    'totals', jsonb_build_object(
      'due_count', count(*) filter (where not cleared),
      'due_amount', round(coalesce(sum(amount) filter (where not cleared), 0), 2),
      'overdue_count', count(*) filter (where not cleared and overdue),
      'overdue_amount', round(coalesce(sum(amount) filter (where not cleared and overdue), 0), 2),
      'cleared_count', count(*) filter (where cleared),
      'cleared_amount', round(coalesce(sum(amount) filter (where cleared), 0), 2)
    )
  )
  into v_result
  from recs;

  return v_result;
end; $$;

revoke execute on function public.create_trade(text, text, jsonb, boolean, uuid) from anon;
revoke execute on function public.update_trade(uuid, text, text, boolean, uuid, boolean) from anon;


-- ============================================================================
-- 20261126 — MEDICINE REGISTRY (new sidebar menu, controlled access)
-- ----------------------------------------------------------------------------
-- Basic medicines handed to employees:
--   • public.medicine        — the stock list (name, rate per tablet, quantity
--                              available, active switch)
--   • public.medicine_record — every dispense: employee, DATE + TIME taken,
--                              item lines (snapshots), total amount, paid flag
--
-- PAYMENT / DEDUCTION RULE:
--   • paid at the counter  → paid = true, paid_at set — payroll is never
--                            touched (no deduction at all)
--   • not paid             → the total deducts from the employee's COMING
--                            salary: the dispense month's settlement while it
--                            is still unpaid, otherwise next month's. The
--                            amount is folded into that month's payroll
--                            DEDUCTION column by medicine_deduction_sync_
--                            period (payroll_employee.medicine_deduction_
--                            applied tracks the folded part — the same pattern
--                            the Advance Book uses for the Advance column).
--                            The Payroll page shows it with a MED tag;
--                            clicking the tag opens the medicine record.
--   • Derived status (can never drift): cleared = the cut month's salary was
--     PAID with the record folded in (applied_amount > 0). Cleared records are
--     history — they cannot be marked paid or deleted afterwards.
--
-- Access: has_menu_permission('medicine_registry') — a new super-admin
-- toggle, default OFF (controlled access, like every financial menu).
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Tables
-- ---------------------------------------------------------------------------
create table if not exists public.medicine (
  id                 uuid primary key default gen_random_uuid(),
  name               text not null,
  rate_per_tablet    numeric(12,2) not null check (rate_per_tablet >= 0),
  quantity_available int not null default 0 check (quantity_available >= 0),
  is_active          boolean not null default true,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create index if not exists idx_medicine_name on public.medicine(name);

create table if not exists public.medicine_record (
  id             uuid primary key default gen_random_uuid(),
  employee_id    uuid not null references public.employee(id) on delete cascade,
  -- date AND time the employee took the medicines
  dispensed_at   timestamptz not null default now(),
  -- snapshot lines: [{medicine_id, medicine_name, rate_per_tablet, quantity, amount}]
  items          jsonb not null,
  total_amount   numeric(12,2) not null check (total_amount >= 0),
  paid           boolean not null default false,
  paid_at        timestamptz,
  -- salary month an UNPAID record deducts from (null when paid)
  cut_year       int check (cut_year is null or cut_year between 2000 and 2100),
  cut_month      int check (cut_month is null or cut_month between 1 and 12),
  -- how much of this record currently sits inside the cut month's Deduction
  applied_amount numeric(12,2) not null default 0,
  created_by     uuid references public.profiles(id) on delete set null,
  created_at     timestamptz not null default now()
);
create index if not exists idx_medicine_record_employee on public.medicine_record(employee_id);
create index if not exists idx_medicine_record_cut on public.medicine_record(cut_year, cut_month);

alter table public.medicine         enable row level security;
alter table public.medicine_record  enable row level security;
-- replica identity full — moved here from the block above: this DDL section
-- runs AFTER the tables exist (20261127 ordering fix)
alter table public.medicine         replica identity full;
alter table public.medicine_record  replica identity full;

-- reads mirror warning / fine / termination_letter (writes go through the
-- security-definer RPCs below)
drop policy if exists medicine_select on public.medicine;
create policy medicine_select on public.medicine
  for select using (public.is_staff());
drop policy if exists medicine_record_select on public.medicine_record;
create policy medicine_record_select on public.medicine_record
  for select using (public.is_staff());

do $$ begin
  alter publication supabase_realtime add table public.medicine;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.medicine_record;
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------------
-- 2. payroll_employee.medicine_deduction_applied — how much of the stored
--    deduction was contributed by UNPAID medicine records scheduled for THIS
--    period (advance_book_applied's twin for the Deduction column)
-- ---------------------------------------------------------------------------
alter table public.payroll_employee
  add column if not exists medicine_deduction_applied numeric(12,2) not null default 0;

-- ---------------------------------------------------------------------------
-- 3. medicine_deduction_sync_period — recompute the medicine part of one
--    month's Deduction columns (mirrors advance_book_sync_period)
-- ---------------------------------------------------------------------------
create or replace function public.medicine_deduction_sync_period(p_year int, p_month int)
returns void language plpgsql volatile
security definer set search_path = public
as $$
declare v_period public.payroll_period;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll')
     and not public.has_menu_permission('medicine_registry') then
    raise exception 'Access denied';
  end if;

  select * into v_period from public.payroll_period
  where year = p_year and month = p_month;
  if v_period.id is null then return; end if;

  -- (a) rows whose records were paid / deleted / moved away: drop the old
  --     medicine part (clamped at 0 so the deduction >= 0 constraint can
  --     never fire)
  update public.payroll_employee pe set
    deduction = greatest(0, round(pe.deduction - pe.medicine_deduction_applied, 2)),
    medicine_deduction_applied = 0,
    net_salary = pe.gross_salary
                   - pe.advance
                   - greatest(0, round(pe.deduction - pe.medicine_deduction_applied, 2))
                   - pe.absent_deduction,
    updated_at = now()
  where pe.payroll_period_id = v_period.id
    and pe.payment_status <> 'paid'
    and pe.medicine_deduction_applied <> 0
    and not exists (
      select 1 from public.medicine_record mr
      where mr.employee_id = pe.employee_id
        and mr.paid = false
        and mr.cut_year = p_year and mr.cut_month = p_month);

  -- (b) rows with scheduled records: set / refresh the medicine part (idempotent)
  update public.payroll_employee pe set
    deduction = greatest(0, round(pe.deduction - pe.medicine_deduction_applied + v_sum.med_sum, 2)),
    medicine_deduction_applied = v_sum.med_sum,
    net_salary = pe.gross_salary
                   - pe.advance
                   - greatest(0, round(pe.deduction - pe.medicine_deduction_applied + v_sum.med_sum, 2))
                   - pe.absent_deduction,
    updated_at = now()
  from (
    select mr.employee_id, round(sum(mr.total_amount), 2) as med_sum
    from public.medicine_record mr
    where mr.paid = false and mr.cut_year = p_year and mr.cut_month = p_month
    group by mr.employee_id
  ) v_sum
  where pe.payroll_period_id = v_period.id
    and pe.employee_id = v_sum.employee_id
    and pe.payment_status <> 'paid'
    and pe.medicine_deduction_applied is distinct from v_sum.med_sum;

  -- (b2) per-record markers: every unpaid record scheduled for this month
  --      whose row exists and is UNPAID counts as folded in (full amount
  --      inside the Deduction column). Records of PAID rows keep their frozen
  --      marker — that is exactly what distinguishes "recovered by the paid
  --      salary" from "added after the payment" (cleared vs due).
  update public.medicine_record mr set
    applied_amount = round(mr.total_amount, 2)
  where mr.paid = false and mr.cut_year = p_year and mr.cut_month = p_month
    and exists (
      select 1 from public.payroll_employee pe
      where pe.payroll_period_id = v_period.id
        and pe.employee_id = mr.employee_id
        and pe.payment_status <> 'paid')
    and mr.applied_amount is distinct from round(mr.total_amount, 2);

  -- (b3) markers of records whose payroll row DISAPPEARED (regeneration
  --      dropped the employee) drop back to 0 → the record is due again.
  --      PAID rows never land here — their markers stay frozen as the
  --      "recovered by that salary" evidence (the cleared status).
  update public.medicine_record mr set
    applied_amount = 0
  where mr.applied_amount <> 0
    and mr.cut_year = p_year and mr.cut_month = p_month
    and not exists (
      select 1 from public.payroll_employee pe
      where pe.payroll_period_id = v_period.id
        and pe.employee_id = mr.employee_id);
end; $$;

-- ---------------------------------------------------------------------------
-- 4. save_medicine — add / edit a stock entry
--    payload: { id?, name, rate_per_tablet, quantity_available, is_active? }
-- ---------------------------------------------------------------------------
create or replace function public.save_medicine(p_payload jsonb)
returns public.medicine language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_id uuid := nullif(p_payload->>'id', '')::uuid;
  v_name text := btrim(coalesce(p_payload->>'name', ''));
  v_rate numeric := (p_payload->>'rate_per_tablet')::numeric;
  v_qty int := (p_payload->>'quantity_available')::int;
  v_active boolean := nullif(p_payload->>'is_active', '')::boolean;
  v_med public.medicine;
begin
  if not public.has_menu_permission('medicine_registry') then
    raise exception 'Access denied';
  end if;
  if v_name is null or length(v_name) = 0 then
    raise exception 'Medicine name is required';
  end if;
  if v_rate is null or v_rate < 0 then
    raise exception 'Rate per tablet must be 0 or more';
  end if;
  if v_qty is null or v_qty < 0 then
    raise exception 'Quantity available must be 0 or more';
  end if;

  if exists (select 1 from public.medicine
             where lower(name) = lower(v_name) and id is distinct from v_id) then
    raise exception '"%" already exists in the stock list', v_name;
  end if;

  if v_id is not null then
    update public.medicine set
      name = v_name,
      rate_per_tablet = round(v_rate, 2),
      quantity_available = v_qty,
      is_active = coalesce(v_active, public.medicine.is_active),
      updated_at = now()
    where id = v_id
    returning * into v_med;
    if v_med.id is null then raise exception 'Medicine not found'; end if;
    return v_med;
  end if;

  insert into public.medicine (name, rate_per_tablet, quantity_available, is_active)
  values (v_name, round(v_rate, 2), v_qty, coalesce(v_active, true))
  returning * into v_med;
  return v_med;
end; $$;

-- ---------------------------------------------------------------------------
-- 5. delete_medicine — remove a stock entry (records keep their snapshots)
-- ---------------------------------------------------------------------------
create or replace function public.delete_medicine(p_id uuid)
returns void language plpgsql volatile
security definer set search_path = public
as $$
begin
  if not public.has_menu_permission('medicine_registry') then
    raise exception 'Access denied';
  end if;
  if not exists (select 1 from public.medicine where id = p_id) then
    raise exception 'Medicine not found';
  end if;
  delete from public.medicine where id = p_id;
end; $$;

-- ---------------------------------------------------------------------------
-- 6. dispense_medicine — record medicines handed to an employee
--    payload: { employee_id, items: [{medicine_id, quantity}], paid,
--               dispensed_at? }
--    • validates every line (active medicine, quantity ≥ 1, in stock)
--    • decrements the stock, stores item SNAPSHOT lines + the total
--    • paid  → payroll untouched
--      unpaid → cut month = the dispense month while its settlement is
--      unpaid, else next month; the amount is folded into that month's
--      Deduction column by the sync
--    • returns the new record (joined with the employee, derived status)
-- ---------------------------------------------------------------------------
create or replace function public.dispense_medicine(p_payload jsonb)
returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_emp public.employee;
  v_items jsonb := p_payload->'items';
  v_paid boolean := coalesce((p_payload->>'paid')::boolean, false);
  v_dispensed_at timestamptz := coalesce(nullif(p_payload->>'dispensed_at', '')::timestamptz, now());
  v_actor text;
  v_line jsonb;
  v_med public.medicine;
  v_qty int;
  v_amount numeric;
  v_out_items jsonb := '[]'::jsonb;
  v_total numeric := 0;
  v_cut_year int;
  v_cut_month int;
  v_month_paid boolean;
  v_next_month date;
  v_period_id uuid;
  v_items_text text;
  v_rec public.medicine_record;
begin
  if not public.has_menu_permission('medicine_registry') then
    raise exception 'Access denied';
  end if;

  select * into v_emp from public.employee
  where id = (p_payload->>'employee_id')::uuid and status <> 'deleted';
  if v_emp.id is null then raise exception 'Employee not found'; end if;
  if v_emp.status = 'cancelled' then
    raise exception 'This employee is cancelled — restore them before dispensing medicines';
  end if;

  if v_items is null or jsonb_typeof(v_items) <> 'array' or jsonb_array_length(v_items) = 0 then
    raise exception 'Select at least one medicine';
  end if;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();

  -- validate + snapshot every line BEFORE touching the stock
  for i in 0 .. jsonb_array_length(v_items) - 1 loop
    v_line := v_items->i;
    select * into v_med from public.medicine where id = (v_line->>'medicine_id')::uuid;
    if v_med.id is null or not v_med.is_active then
      raise exception 'Medicine not found or inactive';
    end if;
    v_qty := (v_line->>'quantity')::int;
    if v_qty is null or v_qty < 1 then
      raise exception 'Enter how many % the employee takes', v_med.name;
    end if;
    if v_qty > v_med.quantity_available then
      raise exception 'Only % × % left in stock', v_med.quantity_available, v_med.name;
    end if;
    v_amount := round(v_med.rate_per_tablet * v_qty, 2);
    v_out_items := v_out_items || jsonb_build_object(
      'medicine_id', v_med.id, 'medicine_name', v_med.name,
      'rate_per_tablet', v_med.rate_per_tablet, 'quantity', v_qty, 'amount', v_amount);
    v_total := v_total + v_amount;
  end loop;
  v_total := round(v_total, 2);

  -- COMING SALARY: the dispense month's settlement while it is still unpaid —
  -- a paid settlement can never absorb it, so roll to the next month
  v_cut_year  := extract(year  from (v_dispensed_at at time zone 'Asia/Dubai'))::int;
  v_cut_month := extract(month from (v_dispensed_at at time zone 'Asia/Dubai'))::int;
  if not v_paid then
    select coalesce((
      select pe.payment_status = 'paid'
      from public.payroll_period p
      join public.payroll_employee pe
        on pe.payroll_period_id = p.id and pe.employee_id = v_emp.id
      where p.year = v_cut_year and p.month = v_cut_month
    ), false) into v_month_paid;
    if v_month_paid then
      select (make_date(v_cut_year, v_cut_month, 1) + interval '1 month')::date into v_next_month;
      v_cut_year  := extract(year  from v_next_month)::int;
      v_cut_month := extract(month from v_next_month)::int;
    end if;
  end if;

  -- decrement the stock
  for i in 0 .. jsonb_array_length(v_items) - 1 loop
    v_line := v_items->i;
    update public.medicine set
      quantity_available = quantity_available - ((v_line->>'quantity')::int),
      updated_at = now()
    where id = (v_line->>'medicine_id')::uuid;
  end loop;

  insert into public.medicine_record
    (employee_id, dispensed_at, items, total_amount, paid, paid_at,
     cut_year, cut_month, created_by)
  values
    (v_emp.id, v_dispensed_at, v_out_items, v_total, v_paid,
     case when v_paid then now() end,
     case when v_paid then null else v_cut_year  end,
     case when v_paid then null else v_cut_month end,
     auth.uid())
  returning * into v_rec;

  if not v_paid then
    perform public.medicine_deduction_sync_period(v_cut_year, v_cut_month);
  end if;

  -- audit trail (the cut month's period when one exists)
  select id into v_period_id from public.payroll_period
  where year = v_rec.cut_year and month = v_rec.cut_month;
  select string_agg(format('%s ×%s', x->>'medicine_name', x->>'quantity'), ', ')
  into v_items_text from jsonb_array_elements(v_rec.items) x;
  insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
  values (v_period_id, 'medicine_add', auth.uid(), v_actor,
          'Medicine: ' || v_items_text || ' given to ' || coalesce(v_emp.full_name, 'Unknown employee')
          || ' (' || coalesce(v_emp.employee_code, '—') || ') — '
          || round(v_rec.total_amount, 2)
          || case when v_rec.paid then ' paid at the counter'
                  else ' UNPAID → deducts from the '
                       || to_char(make_date(v_rec.cut_year, v_rec.cut_month, 1), 'TMMonth YYYY')
                       || ' salary (MED tag)' end);

  return jsonb_build_object(
    'id', v_rec.id,
    'employee_id', v_rec.employee_id,
    'employee_name', v_emp.full_name,
    'employee_code', v_emp.employee_code,
    'photo', v_emp.photo,
    'site_name', (select name from public.site where id = v_emp.current_site_id),
    'dispensed_at', v_rec.dispensed_at,
    'items', v_rec.items,
    'total_amount', v_rec.total_amount,
    'paid', v_rec.paid,
    'paid_at', v_rec.paid_at,
    'cut_year', v_rec.cut_year,
    'cut_month', v_rec.cut_month,
    'applied_amount', v_rec.applied_amount,
    'cleared', false,
    'cleared_at', null,
    'created_by_name', v_actor,
    'created_at', v_rec.created_at);
end; $$;

-- ---------------------------------------------------------------------------
-- 7. set_medicine_record_paid — the employee paid later: removes the pending
--    salary deduction (the sync re-folds the cut month without this record).
--    Cleared records (already recovered by a PAID salary) are refused.
-- ---------------------------------------------------------------------------
create or replace function public.set_medicine_record_paid(p_id uuid)
returns void language plpgsql volatile
security definer set search_path = public
as $$
declare v_rec public.medicine_record;
begin
  if not public.has_menu_permission('medicine_registry') then
    raise exception 'Access denied';
  end if;
  select * into v_rec from public.medicine_record where id = p_id;
  if v_rec.id is null then raise exception 'Medicine record not found'; end if;
  if v_rec.paid then return; end if;

  if exists (
    select 1 from public.payroll_period p
    join public.payroll_employee pe
      on pe.payroll_period_id = p.id and pe.employee_id = v_rec.employee_id
    where p.year = v_rec.cut_year and p.month = v_rec.cut_month
      and pe.payment_status = 'paid'
      and v_rec.applied_amount > 0) then
    raise exception 'This amount was already deducted from the paid % % salary — it cannot be marked paid afterwards',
      to_char(make_date(v_rec.cut_year, v_rec.cut_month, 1), 'TMMonth'), v_rec.cut_year;
  end if;

  update public.medicine_record set
    paid = true, paid_at = now(), cut_year = null, cut_month = null, applied_amount = 0
  where id = p_id;

  perform public.medicine_deduction_sync_period(v_rec.cut_year, v_rec.cut_month);
end; $$;

-- ---------------------------------------------------------------------------
-- 8. delete_medicine_record — annul a dispense that was never recovered by a
--    paid salary: restores the stock and removes the pending deduction.
--    Cleared records are kept as history.
-- ---------------------------------------------------------------------------
create or replace function public.delete_medicine_record(p_id uuid)
returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_rec public.medicine_record;
  v_line jsonb;
begin
  if not public.has_menu_permission('medicine_registry') then
    raise exception 'Access denied';
  end if;
  select * into v_rec from public.medicine_record where id = p_id;
  if v_rec.id is null then raise exception 'Medicine record not found'; end if;

  if exists (
    select 1 from public.payroll_period p
    join public.payroll_employee pe
      on pe.payroll_period_id = p.id and pe.employee_id = v_rec.employee_id
    where p.year = v_rec.cut_year and p.month = v_rec.cut_month
      and pe.payment_status = 'paid'
      and v_rec.applied_amount > 0) then
    raise exception 'This amount was already deducted from the paid % % salary — cleared records are kept as history',
      to_char(make_date(v_rec.cut_year, v_rec.cut_month, 1), 'TMMonth'), v_rec.cut_year;
  end if;

  -- restore the stock (the dispense is annulled)
  for v_line in select * from jsonb_array_elements(v_rec.items) loop
    update public.medicine set
      quantity_available = quantity_available + (v_line->>'quantity')::int,
      updated_at = now()
    where id = (v_line->>'medicine_id')::uuid;
  end loop;

  delete from public.medicine_record where id = p_id;
  perform public.medicine_deduction_sync_period(v_rec.cut_year, v_rec.cut_month);
end; $$;

-- ---------------------------------------------------------------------------
-- 9. list_medicine_records — the full history, newest first, with employee
--    names + DERIVED status. Normal admins only see the records of employees
--    working at one of their GRANTED sites (direct assignments + branch
--    sites), mirroring the demo scoping / the Advance Book philosophy.
-- ---------------------------------------------------------------------------
create or replace function public.list_medicine_records()
returns jsonb language sql stable
security definer set search_path = public
as $$
  select coalesce(jsonb_agg(payload order by dispensed_at desc), '[]'::jsonb)
  from (
    select jsonb_build_object(
        'id', r.id, 'employee_id', r.employee_id,
        'employee_name', e.full_name, 'employee_code', e.employee_code,
        'photo', e.photo,
        'site_name', s.name,
        'dispensed_at', r.dispensed_at,
        'items', r.items,
        'total_amount', r.total_amount,
        'paid', r.paid, 'paid_at', r.paid_at,
        'cut_year', r.cut_year, 'cut_month', r.cut_month,
        'applied_amount', r.applied_amount,
        'cleared', (coalesce(pe.payment_status, '') = 'paid' and r.applied_amount > 0),
        'cleared_at', case when coalesce(pe.payment_status, '') = 'paid' and r.applied_amount > 0
                           then pe.paid_at end,
        'created_by_name', (select coalesce(name, email) from public.profiles where id = r.created_by),
        'created_at', r.created_at
      ) as payload,
      r.dispensed_at as dispensed_at
    from public.medicine_record r
    join public.employee e on e.id = r.employee_id
    left join public.site s on s.id = e.current_site_id
    left join public.payroll_period p on p.year = r.cut_year and p.month = r.cut_month
    left join public.payroll_employee pe
      on pe.payroll_period_id = p.id and pe.employee_id = r.employee_id
    where public.is_super_admin() or (
      e.current_site_id is not null and (
        e.current_site_id in (select site_id from public.admin_site where profile_id = auth.uid())
        or e.current_site_id in (
          select s2.id from public.site s2
          where s2.branch_id in (select branch_id from public.admin_branch where profile_id = auth.uid()))
      ))
  ) rows;
$$;

-- ---------------------------------------------------------------------------
-- 10. generate_payroll_period v2 — 20261113e's body plus the medicine sync
--     at the end, so records scheduled for a month that had no payroll yet
--     fold into the Deduction column when that month is generated
-- ---------------------------------------------------------------------------
create or replace function public.generate_payroll_period(p_year int, p_month int)
returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_period public.payroll_period;
  v_month_end date := (make_date(p_year, p_month, 1) + interval '1 month' - interval '1 day')::date;
  v_emp record;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;

  insert into public.payroll_period (year, month, created_by)
  values (p_year, p_month, auth.uid())
  on conflict (year, month) do update set year = public.payroll_period.year
  returning * into v_period;

  if v_period.status = 'finalized' then
    raise exception 'Payroll for %/% is finalized — reopen it (with a reason) before regenerating', p_year, p_month;
  end if;

  for v_emp in
    select e.id from public.employee e
    where e.status <> 'deleted'
      and coalesce(e.join_date, e.created_at::date) <= v_month_end
    order by e.created_at
  loop
    perform public.payroll_upsert_employee(v_period, v_emp.id);
  end loop;

  -- drop employees that left the scope (e.g. hard-deleted since last generate)
  delete from public.payroll_employee pe
  where pe.payroll_period_id = v_period.id
    and (pe.employee_id is null or not exists (
      select 1 from public.employee e
      where e.id = pe.employee_id and e.status <> 'deleted'));

  -- fold due advance records scheduled for this month into the Advance column
  perform public.advance_book_sync_period(p_year, p_month);

  -- fold UNPAID medicine records scheduled for this month into the Deduction
  perform public.medicine_deduction_sync_period(p_year, p_month);

  return jsonb_build_object('id', v_period.id, 'year', v_period.year,
    'month', v_period.month, 'status', v_period.status);
end; $$;

-- ============================================================================
-- 15. CUSTOM RATES RPCs (20270104 — Trade / Ded Management → Custom Rates)
-- ============================================================================
-- 2. Effective-dated lookup (custom rate for employee × trade on a date)
-- ---------------------------------------------------------------------------
create or replace function public.employee_rate_on(
  p_employee_id uuid, p_trade_id uuid, p_date date
) returns numeric language sql stable
security definer set search_path = public
as $$
  select r.hourly_rate
  from public.employee_trade_rate r
  where r.employee_id = p_employee_id
    and r.trade_id = p_trade_id
    and r.effective_from <= p_date
    and (r.effective_to is null or r.effective_to >= p_date)
  order by r.effective_from desc limit 1;
$$;

-- ---------------------------------------------------------------------------
-- 3. list_employee_trade_rates — the Custom Rates tab's card list.
--    Returns the ACTIVE periods (in force today — open OR capped by a
--    future-scheduled change — plus future-scheduled ones); names are NOT
--    embedded (the client resolves them from its permission-scoped employee
--    list — no cross-branch name leakage). p_employee_id null → everyone.
-- ---------------------------------------------------------------------------
create or replace function public.list_employee_trade_rates(
  p_employee_id uuid default null
) returns jsonb language plpgsql stable
security definer set search_path = public
as $$
begin
  if not public.has_menu_permission('trade_management') then
    raise exception 'Access denied';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', r.id,
      'employee_id', r.employee_id,
      'trade_id', r.trade_id,
      'trade_name', t.name,
      'hourly_rate', r.hourly_rate,
      'effective_from', r.effective_from,
      'effective_to', r.effective_to,
      'created_at', r.created_at
    ) order by r.effective_from)
    from public.employee_trade_rate r
    join public.trades t on t.id = r.trade_id
    where (r.effective_to is null or r.effective_to >= current_date)
      and (p_employee_id is null or r.employee_id = p_employee_id)
  ), '[]'::jsonb);
end; $$;

-- ---------------------------------------------------------------------------
-- 4. upsert_employee_trade_rate — add a card / change a rate.
--    Same period semantics as update_trade_rates: a rate scheduled for
--    exactly this date replaces the old one, a strictly future-scheduled
--    rate caps the new period, and the currently open period closes the day
--    before the new effective date.
-- ---------------------------------------------------------------------------
create or replace function public.upsert_employee_trade_rate(
  p_employee_id uuid, p_trade_id uuid,
  p_hourly_rate numeric, p_effective_from date default null
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_actor text;
  v_eff date := coalesce(p_effective_from, current_date);
  v_cap date;
begin
  if not public.has_menu_permission('trade_management') then
    raise exception 'Access denied';
  end if;
  if not exists (select 1 from public.employee e
                 where e.id = p_employee_id and e.status <> 'deleted') then
    raise exception 'Employee not found';
  end if;
  if not exists (select 1 from public.trades where id = p_trade_id) then
    raise exception 'Trade not found';
  end if;
  if p_hourly_rate is null or p_hourly_rate < 0 then
    raise exception 'Hourly rate must be 0 or more';
  end if;
  if v_eff < current_date and not public.is_super_admin() then
    raise exception 'Only super admins can backdate custom rate changes';
  end if;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();

  -- a rate scheduled for exactly this date is replaced by the new one
  delete from public.employee_trade_rate
   where employee_id = p_employee_id
     and trade_id = p_trade_id
     and effective_from = v_eff;

  -- a strictly future-scheduled rate caps the new period (it wins from its date)
  select min(effective_from) - 1 into v_cap
    from public.employee_trade_rate
   where employee_id = p_employee_id
     and trade_id = p_trade_id
     and effective_from > v_eff;

  -- close the currently open period the day before the new effective date
  update public.employee_trade_rate
     set effective_to = v_eff - 1
   where employee_id = p_employee_id
     and trade_id = p_trade_id
     and effective_from < v_eff
     and (effective_to is null or effective_to >= v_eff);

  insert into public.employee_trade_rate (
    employee_id, trade_id, hourly_rate, effective_from, effective_to, created_by
  ) values (
    p_employee_id, p_trade_id, round(p_hourly_rate, 2), v_eff, v_cap, auth.uid()
  );

  insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
  values (null, 'custom_rate', auth.uid(), v_actor,
          'Custom rate ' || round(p_hourly_rate, 2) || ' AED/h for '
          || (select full_name from public.employee where id = p_employee_id)
          || ' — ' || (select name from public.trades where id = p_trade_id)
          || ' effective ' || v_eff
          || case when v_cap is not null then ' (until ' || v_cap || ')' else '' end);
end; $$;

-- ---------------------------------------------------------------------------
-- 5. delete_employee_trade_rate — remove the card.
--    Future-scheduled periods are deleted outright; a period already in
--    force is end-dated yesterday — historical payroll keeps its price and
--    the employee rejoins the GLOBAL rate grid from today.
-- ---------------------------------------------------------------------------
create or replace function public.delete_employee_trade_rate(
  p_employee_id uuid, p_trade_id uuid
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_actor text;
begin
  if not public.has_menu_permission('trade_management') then
    raise exception 'Access denied';
  end if;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();

  delete from public.employee_trade_rate
   where employee_id = p_employee_id
     and trade_id = p_trade_id
     and effective_from >= current_date;

  update public.employee_trade_rate
     set effective_to = current_date - 1
   where employee_id = p_employee_id
     and trade_id = p_trade_id
     and effective_from < current_date
     and effective_to is null;

  insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
  values (null, 'custom_rate', auth.uid(), v_actor,
          'Custom rate removed for '
          || (select full_name from public.employee where id = p_employee_id)
          || ' — ' || (select name from public.trades where id = p_trade_id)
          || ' (global rate grid applies from today; past payroll keeps its price)');
end; $$;

-- realtime stream for the Custom Rates tab (own-write notifications also fire)
do $$
begin
  alter publication supabase_realtime add table public.employee_trade_rate;
exception
  when duplicate_object then null; -- already in publication
end $$;

-- ---------------------------------------------------------------------------
-- 11. grants (same blanket pattern as the base schema)
-- ---------------------------------------------------------------------------
revoke execute on all functions in schema public from anon;
grant execute on all functions in schema public to authenticated;
