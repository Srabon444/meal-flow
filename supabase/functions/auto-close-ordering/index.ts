import { createClient } from 'npm:@supabase/supabase-js@2';

// Cron-only endpoint: closes ordering automatically at 11:00 Asia/Dhaka
// (05:00 UTC) by inserting today's date into ordering_pause — the same table
// the admin uses manually from the dashboard. If ordering is already paused
// (admin beat the cron or it already ran today) the upsert is a no-op.
// Auth is a shared CRON_SECRET header, never a user session.
Deno.serve(async (req) => {
  const cronSecret = Deno.env.get('CRON_SECRET');
  if (!cronSecret || req.headers.get('x-cron-secret') !== cronSecret) {
    return new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const client = createClient(supabaseUrl, serviceRoleKey);

  // Use Dhaka timezone so "today" matches what the app shows employees.
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Dhaka' });

  // Find the admin user to use as paused_by (required FK). Pick any active
  // admin — the system-initiated close is attributed to the first admin found.
  const { data: admins, error: adminsError } = await client
    .from('profiles')
    .select('id')
    .eq('role', 'admin')
    .eq('active', true)
    .limit(1);

  if (adminsError || !admins || admins.length === 0) {
    return new Response(
      JSON.stringify({ error: adminsError?.message ?? 'no active admin found' }),
      { status: 500 }
    );
  }

  const adminId = admins[0].id;

  // upsert: if already paused (admin did it manually), this is a no-op.
  const { error } = await client
    .from('ordering_pause')
    .upsert(
      { paused_date: today, paused_by: adminId },
      { onConflict: 'paused_date', ignoreDuplicates: true }
    );

  if (error) {
    return new Response(JSON.stringify({ error: error.message }), { status: 500 });
  }

  return new Response(JSON.stringify({ closed: today }), { status: 200 });
});
