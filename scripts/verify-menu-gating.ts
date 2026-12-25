// Quick verification of the NEW menu-permission gating + ICP table (not committed).
import { buildAiScope } from '../src/lib/ai/scope';
import { runAiQuery, parseAiQueryDirective, queryableTablesDoc } from '../src/lib/ai/query-engine';
import { buildAiKnowledgeBase, buildAiSystemPrompt } from '../src/lib/ai/knowledge';
import { db as demoDb } from '../src/lib/data/demo-store';
import type { BranchWithCount, EmployeeVM, MenuPermissionMap, SiteWithCount } from '../src/lib/types';
import type { SiteSettings } from '../src/lib/types';

const employees = demoDb.employees.map((e) => ({ ...e })) as EmployeeVM[];
const allBranches = demoDb.branches.map((b) => ({ ...b, site_count: 0, employee_count: 0 })) as BranchWithCount[];
const allSites = demoDb.sites.map((s) => ({ ...s, employee_count: 0 })) as SiteWithCount[];

const ALL_ON: MenuPermissionMap = {
  employees: true, branches: true, sites: true, camps: true, attendance: true,
  working_hours: true, salary_sheet: true, payroll: true, advance_book: true,
  trade_management: true, uniform_registry: true, medicine_registry: true,
  icp_expiry: true, noc: true, leave_requests: true, cancellation_requests: true, notifications: true,
  employees_all_branches: false, noc_templates: false, noc_branding: false,
};
// only employees + icp_expiry — everything else denied
const MINIMAL: MenuPermissionMap = { ...ALL_ON, ...Object.fromEntries(
  Object.keys(ALL_ON).map((k) => [k, false]),
), employees: true, icp_expiry: true, employees_all_branches: false, noc_templates: false, noc_branding: false } as MenuPermissionMap;

const fullScope = buildAiScope({
  viewerName: 'Full Admin', viewerRole: 'admin', unrestricted: true,
  branches: allBranches, allSites, assignedSiteIds: new Set(),
  employees, cancelledEmployees: [], menuPermissions: ALL_ON,
});
const minimalScope = buildAiScope({
  viewerName: 'Minimal Admin', viewerRole: 'admin', unrestricted: true,
  branches: allBranches, allSites, assignedSiteIds: new Set(),
  employees, cancelledEmployees: [], menuPermissions: MINIMAL,
});

let fails = 0;
const check = (name: string, ok: boolean, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${extra ? ` (${extra})` : ''}`);
  if (!ok) fails += 1;
};

// 1. ICP table query works for an icp_expiry viewer
const icpParsed = parseAiQueryDirective('[[QUERY]] {"table":"icp_tracking","limit":5}');
check('icp_tracking directive parses', icpParsed !== null && 'spec' in icpParsed);
if (icpParsed && 'spec' in icpParsed) {
  const res = await runAiQuery(icpParsed.spec, fullScope);
  const rows = (res.match(/- /g) ?? []).length;
  check('icp_tracking query returns rows for icp_expiry viewer', rows > 0, `${rows} rows`);
  check('icp_tracking result carries worker + UID', /unified_number: \d+/.test(res));
}

// 2. ICP aggregate over total_expenses
const aggParsed = parseAiQueryDirective('[[QUERY]] {"table":"icp_tracking","aggregate":"sum","on":"total_expenses"}');
if (aggParsed && 'spec' in aggParsed) {
  const res = await runAiQuery(aggParsed.spec, fullScope);
  check('icp_tracking aggregate works', /sum\(total_expenses\) = /.test(res), res.split('\n')[0]);
}

// 3. denied menu → query blocked with the permission error
const attParsed = parseAiQueryDirective('[[QUERY]] {"table":"attendance","month":"2026-12"}');
if (attParsed && 'spec' in attParsed) {
  const res = await runAiQuery(attParsed.spec, minimalScope);
  check('denied-menu query is blocked', res.includes('NO menu permission'), res.slice(0, 60));
}

// 4. dictionary drops denied tables, keeps allowed ones
const dict = queryableTablesDoc(minimalScope);
check('dictionary keeps icp_tracking for the icp_expiry viewer', dict.includes('icp_tracking'));
check('dictionary drops attendance for the minimal viewer', !/\- attendance /.test(dict));
check('dictionary drops salary_sheet for the minimal viewer', !/\- salary_sheet /.test(dict));
const fullDict = queryableTablesDoc(fullScope);
check('full dictionary lists attendance', /\- attendance /.test(fullDict));

// 5. snapshot sections gated
const kb = await buildAiKnowledgeBase(minimalScope);
const settings: SiteSettings = {
  project_name: 'PULSE', company_name: 'Demo', accent: 'brand', logo_data_url: null,
  ai_enabled: true, ai_base_url: '', ai_model: '', ai_api_key_masked: '',
} as unknown as SiteSettings;
const prompt = buildAiSystemPrompt(kb, settings, minimalScope);
check('minimal snapshot marks ATTENDANCE as not available', prompt.includes('ATTENDANCE — not available'));
check('minimal snapshot marks SALARY SHEET as not available', prompt.includes('SALARY SHEET — not available'));
check('minimal snapshot marks BRANCHES as not available', prompt.includes('BRANCHES — not available'));
check('minimal snapshot keeps EMPLOYEE DIRECTORY', prompt.includes('EMPLOYEE DIRECTORY ('));
check('minimal snapshot carries ICP TRACKING section', prompt.includes('ICP TRACKING (ICP Expiry'));
check('minimal prompt carries the denied-module STRICT RULE', prompt.includes('Modules WITHOUT permission'));
check('minimal prompt names ICP Expiry as allowed', /Modules the viewer may use:.*ICP Expiry/.test(prompt));

// 6. full viewer prompt has everything + menu block says all allowed
const kbFull = await buildAiKnowledgeBase(fullScope);
const promptFull = buildAiSystemPrompt(kbFull, settings, fullScope);
check('full snapshot carries ICP TRACKING', promptFull.includes('ICP TRACKING (ICP Expiry'));
check('full snapshot has no "not available" markers', !promptFull.includes('— not available: the viewer has NO menu permission'));
check('full prompt lists denied modules as none… actually lists allowed', promptFull.includes('Modules the viewer may use:'));

// 7. super admin scope: everything allowed, no denied labels
const superScope = buildAiScope({
  viewerName: 'Super', viewerRole: 'super_admin', unrestricted: true,
  branches: allBranches, allSites, assignedSiteIds: new Set(),
  employees, cancelledEmployees: [], menuPermissions: null,
});
check('super admin has zero denied menus', superScope.deniedMenuLabels.length === 0);
check('super admin menuAccess(icp_expiry)', superScope.menuAccess('icp_expiry'));
check('super admin menuAccess(noc)', superScope.menuAccess('noc'));

console.log(fails === 0 ? '\nALL GREEN' : `\n${fails} FAILURE(S)`);
process.exit(fails === 0 ? 0 : 1);
