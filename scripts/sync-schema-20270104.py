#!/usr/bin/env python3
"""Sync supabase/schema.sql with the 20270104 custom-rates migration
(fresh-install path):
  1. payroll_salary_line CREATE TABLE gains the is_custom_rate snapshot column
  2. employee_trade_rate CREATE TABLE + index (after trade_rate_history)
  3. RLS enable line for the new table
  4. realtime publication gains employee_trade_rate
  5. the 4 salary functions are REPLACED IN PLACE (their last/current
     definition) with the custom-rate bodies from the migration
  6. the 4 new RPCs (employee_rate_on + list/upsert/delete) are appended in a
     dedicated section before the final blanket grants
"""
import sys
sys.path.insert(0, '/home/z/my-project/scripts')
from extract_sql_fn import extract  # noqa: E402

SCHEMA = '/home/z/my-project/supabase/schema.sql'
MIG = '/home/z/my-project/supabase/migrations/20270104_custom_rates.sql'


def read(p):
    with open(p) as f:
        return f.read()


def replace_once(hay, old, new, label):
    assert hay.count(old) == 1, f'{label}: expected 1 occurrence, found {hay.count(old)}'
    return hay.replace(old, new, 1)


def extract_last(path, header):
    """extract the LAST function definition whose first line starts with header"""
    with open(path) as f:
        lines = f.readlines()
    starts = [i for i, ln in enumerate(lines) if ln.startswith(header)]
    assert starts, f'header not found: {header}'
    start = starts[-1]
    for i in range(start, len(lines)):
        if lines[i].rstrip() == 'end; $$;':
            return ''.join(lines[start:i + 1])
    raise RuntimeError(f'no end found for {header}')


def slice_between(text, start_marker, end_marker):
    i = text.index(start_marker)
    j = text.index(end_marker, i)
    return text[i:j]


schema = read(SCHEMA)
mig = read(MIG)

# ---------------------------------------------------------------------------
# 1. payroll_salary_line — is_custom_rate snapshot column
# ---------------------------------------------------------------------------
schema = replace_once(
    schema,
    """  hours               numeric(12,2) not null check (hours > 0),
  hourly_rate         numeric(10,2) not null,
  gross_amount        numeric(12,2) not null
);
create index if not exists idx_payroll_line_emp on public.payroll_salary_line(payroll_employee_id);
""",
    """  hours               numeric(12,2) not null check (hours > 0),
  hourly_rate         numeric(10,2) not null,
  gross_amount        numeric(12,2) not null,
  -- true → priced by a CUSTOM per-employee rate (Custom Rates tab); the
  -- Salary Sheet paints these lines teal (20270104)
  is_custom_rate      boolean not null default false
);
create index if not exists idx_payroll_line_emp on public.payroll_salary_line(payroll_employee_id);
""",
    'payroll_salary_line is_custom_rate column',
)

# ---------------------------------------------------------------------------
# 2. employee_trade_rate table (right after the trade_rate_history indexes)
# ---------------------------------------------------------------------------
schema = replace_once(
    schema,
    """create index if not exists idx_trade_rate_trade on public.trade_rate_history(trade_id);
create index if not exists idx_trade_rate_cell on public.trade_rate_history(trade_id, salary_role, experience_tier, effective_from);
""",
    """create index if not exists idx_trade_rate_trade on public.trade_rate_history(trade_id);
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
""",
    'employee_trade_rate table',
)

# ---------------------------------------------------------------------------
# 3. RLS — the new table follows the RPC-only stance
# ---------------------------------------------------------------------------
schema = replace_once(
    schema,
    """alter table public.trade_rate_audit_log    enable row level security;
""",
    """alter table public.trade_rate_audit_log    enable row level security;
alter table public.employee_trade_rate     enable row level security;
""",
    'employee_trade_rate RLS',
)

# ---------------------------------------------------------------------------
# 4. realtime publication — appended with the RPCs at the END of the file
#    (the section-14 DO block runs BEFORE the new table is created, so the
#    publication add must live after it)
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# 5. replace the 4 salary functions in place (their LAST definition)
# ---------------------------------------------------------------------------
# eligibility is the migration's LAST function — slice from its header to EOF
_i = mig.index('create or replace function public.get_employee_salary_eligibility(\n')
elig_new = mig[_i:]
elig_old = extract_last(SCHEMA, 'create or replace function public.get_employee_salary_eligibility(')
schema = replace_once(schema, elig_old, elig_new.rstrip('\n'), 'get_employee_salary_eligibility')

calc_new = slice_between(mig, 'create or replace function public.calculate_employee_payroll(\n', '\n-- ---------------------------------------------------------------------------\n-- 7. payroll_upsert_employee')
calc_old = extract_last(SCHEMA, 'create or replace function public.calculate_employee_payroll(')
schema = replace_once(schema, calc_old, calc_new.rstrip('\n'), 'calculate_employee_payroll')

upsert_new = slice_between(mig, 'create or replace function public.payroll_upsert_employee(\n', '\n-- ---------------------------------------------------------------------------\n-- 8. get_salary_sheet')
upsert_old = extract_last(SCHEMA, 'create or replace function public.payroll_upsert_employee(')
schema = replace_once(schema, upsert_old, upsert_new.rstrip('\n'), 'payroll_upsert_employee')

sheet_new = slice_between(mig, 'create or replace function public.get_salary_sheet(p_year int, p_month int)\n', '\n-- ---------------------------------------------------------------------------\n-- 9. get_employee_salary_eligibility')
sheet_old = extract_last(SCHEMA, 'create or replace function public.get_salary_sheet(p_year int, p_month int)')
schema = replace_once(schema, sheet_old, sheet_new.rstrip('\n'), 'get_salary_sheet')

# ---------------------------------------------------------------------------
# 6. append the new RPCs before the final blanket grants
# ---------------------------------------------------------------------------
rpcs_new = slice_between(
    mig,
    '-- 2. Effective-dated lookup (custom rate for employee × trade on a date)',
    '\n-- ---------------------------------------------------------------------------\n-- 6. calculate_employee_payroll',
)
grants_marker = """-- ---------------------------------------------------------------------------
-- 11. grants (same blanket pattern as the base schema)
-- ---------------------------------------------------------------------------
revoke execute on all functions in schema public from anon;
grant execute on all functions in schema public to authenticated;
"""
assert schema.count(grants_marker) == 1, 'final grants block not unique'
schema = schema.replace(
    grants_marker,
    """-- ============================================================================
-- 15. CUSTOM RATES RPCs (20270104 — Trade / Ded Management → Custom Rates)
-- ============================================================================
""" + rpcs_new.rstrip('\n') + """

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
""",
    1,
)

with open(SCHEMA, 'w') as f:
    f.write(schema)
print('schema.sql synced OK (20270104 custom rates)')
