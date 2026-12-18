// ============================================================================
// PULSE Workforce OS — ICP hourly notification scheduler endpoint
// ----------------------------------------------------------------------------
// PRD §7: server-side scheduled processing. Vercel Cron hits this route every
// hour (see vercel.json "crons"); it verifies the cron secret and then calls
// the icp_process_notifications Postgres RPC with the SERVICE-ROLE key
// (server-only — never exposed to the browser). The RPC is idempotent per
// record × recipient × hourly cycle, so duplicate scheduler runs are harmless.
//
// Auth: Vercel Cron sends `Authorization: Bearer $CRON_SECRET` automatically.
// Manual runs may pass `?secret=$CRON_SECRET`. Without a CRON_SECRET the
// route refuses to run (401) rather than exposing an open endpoint.
// ============================================================================

import { createClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const cronSecret = process.env.CRON_SECRET;
  const authHeader = req.headers.get('authorization');
  const providedSecret = url.searchParams.get('secret');

  const authorized = cronSecret
    ? (authHeader === `Bearer ${cronSecret}` || providedSecret === cronSecret)
    : false;

  if (!authorized) {
    return NextResponse.json({ error: 'Unauthorized — scheduler secret required' }, { status: 401 });
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    return NextResponse.json(
      { error: 'Supabase is not configured (need NEXT_PUBLIC_SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY on the server)' },
      { status: 503 },
    );
  }

  // service-role client — server-only, never shipped to the browser
  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });
  const { data, error } = await admin.rpc('icp_process_notifications');

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  return NextResponse.json({
    ok: true,
    notificationsCreated: Number(data ?? 0),
    ranAt: new Date().toISOString(),
  });
}
