#!/usr/bin/env python3
"""Generate the 20270102b salary-qualification migration: recreates the three
salary engine functions with settings-driven thresholds instead of the
hardcoded 1,000 h / 6 months."""
import sys
sys.path.insert(0, '/home/z/my-project/scripts')
from extract_sql_fn import extract  # noqa: E402

SCHEMA = '/home/z/my-project/supabase/schema.sql'

DECLS = (
    "  -- configurable qualification rule (site_settings → Salary Qualification)\n"
    "  v_qual_hours int := public.salary_qual_hours();\n"
    "  v_qual_months int := public.salary_qual_months();\n"
)


def patch_comments(out: str) -> str:
    """neutralise the old hardcoded-rule comments (they now read from settings)"""
    out = out.replace(
        "  -- six calendar months from employment start (Postgres clamps month-end:\n"
        "  -- Aug 31 + 6 months = Feb 28/29)",
        "  -- configured calendar months from employment start (Postgres clamps\n"
        "  -- month-end: Aug 31 + N months = clamped to the last day)",
    )
    out = out.replace(
        "    -- tier split at the qualification point\n"
        "    --   • whole-day qualified on/after the six-month anniversary (start of day)\n"
        "    --   • mid-record split when the 1,000-hour threshold is crossed\n"
        "    --   • already >= 1,000 cumulative (incl. opening) → qualified",
        "    -- tier split at the qualification point\n"
        "    --   • whole-day qualified on/after the months anniversary (start of day)\n"
        "    --   • mid-record split when the hours threshold is crossed\n"
        "    --   • already >= threshold cumulative (incl. opening) → qualified",
    )
    out = out.replace(
        "  -- qualification = the EARLIER route (opening >= 1000 → from employment start)",
        "  -- qualification = the EARLIER route (opening >= threshold → from employment start)",
    )
    out = out.replace(
        "  -- threshold_date = first date the lifetime cumulative (opening + all\n"
        "  -- tracked attendance) reaches 1,000 h — computed chronologically.",
        "  -- threshold_date = first date the lifetime cumulative (opening + all\n"
        "  -- tracked attendance) reaches the configured hours threshold — computed\n"
        "  -- chronologically.",
    )
    out = out.replace(
        "--    Q = min(join_date + 6 calendar months, date lifetime hours reach 1,000)\n"
        "--    Opening balance counts toward the 1,000 hours; >= 1,000 opening hours\n"
        "--    qualifies from the employment start date.",
        "--    Q = min(join_date + N calendar months, date lifetime hours reach H)\n"
        "--    where H / N come from site_settings (default 1,000 h / 6 months).\n"
        "--    Opening balance counts toward the hours; >= H opening hours\n"
        "--    qualifies from the employment start date.",
    )
    return out


def patch_eligibility(src: str) -> str:
    out = src.replace(
        "  v_six_month := (coalesce(emp.join_date, emp.created_at::date) + interval '6 months')::date;",
        "  v_six_month := (coalesce(emp.join_date, emp.created_at::date) + make_interval(months => v_qual_months))::date;",
    )
    out = out.replace("where cum >= 1000 order by d limit 1;",
                      "where cum >= v_qual_hours order by d limit 1;")
    out = out.replace("if v_opening >= 1000 then", "if v_opening >= v_qual_hours then")
    out = out.replace("'threshold_hours',    1000,", "'threshold_hours',    v_qual_hours,")
    out = out.replace("greatest(0, round(1000 - v_lifetime, 2))",
                      "greatest(0, round(v_qual_hours - v_lifetime, 2))")
    out = out.replace("round(100.0 * v_lifetime / 1000, 1)",
                      "round(100.0 * v_lifetime / v_qual_hours, 1)")
    # insert the declares right after the `declare` line
    assert out.count("declare\n") == 1
    out = out.replace("declare\n", "declare\n" + DECLS, 1)
    out = patch_comments(out)
    assert "1000" not in out.replace('1,000', ''), f"leftover 1000:\n{out}"
    return out


def patch_calc(src: str) -> str:
    out = src.replace(
        "  v_six_month := (coalesce(emp.join_date, emp.created_at::date) + interval '6 months')::date;",
        "  v_six_month := (coalesce(emp.join_date, emp.created_at::date) + make_interval(months => v_qual_months))::date;",
    )
    out = out.replace("v_day_qualified := (r.date >= v_six_month) or (v_cum >= 1000);",
                      "v_day_qualified := (r.date >= v_six_month) or (v_cum >= v_qual_hours);")
    out = out.replace("elsif v_cum + r.hours >= 1000 then",
                      "elsif v_cum + r.hours >= v_qual_hours then")
    out = out.replace("v_b := 1000 - v_cum;                -- hours still below the threshold",
                      "v_b := v_qual_hours - v_cum;        -- hours still below the threshold")
    assert out.count("declare\n") == 1
    out = out.replace("declare\n", "declare\n" + DECLS, 1)
    out = patch_comments(out)
    assert "1000" not in out.replace('1,000', ''), f"leftover 1000:\n{out}"
    return out


def patch_sheet(src: str) -> str:
    out = src.replace(
        "'six_month_date', (coalesce(e.join_date, e.created_at::date) + interval '6 months')::date,",
        "'six_month_date', (coalesce(e.join_date, e.created_at::date) + make_interval(months => v_qual_months))::date,",
    )
    out = out.replace(") t where t.cum >= 1000),",
                      ") t where t.cum >= v_qual_hours),")
    assert out.count("declare\n") == 1
    out = out.replace("declare\n", "declare\n" + DECLS, 1)
    out = patch_comments(out)
    assert "1000" not in out.replace('1,000', ''), f"leftover 1000:\n{out}"
    return out


if __name__ == '__main__':
    gese = patch_eligibility(extract(SCHEMA, 2575))
    cep = patch_calc(extract(SCHEMA, 7802))
    gss = patch_sheet(extract(SCHEMA, 11022))
    with open('/tmp/gen_gese.sql', 'w') as f:
        f.write(gese)
    with open('/tmp/gen_cep.sql', 'w') as f:
        f.write(cep)
    with open('/tmp/gen_gss.sql', 'w') as f:
        f.write(gss)
    print('generated: /tmp/gen_gese.sql /tmp/gen_cep.sql /tmp/gen_gss.sql')
