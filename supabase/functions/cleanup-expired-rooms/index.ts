// Supabase Edge Function (Deno): deletes orphaned encrypted blobs in `uploads`
// storage bucket BEFORE purging expired rows from `rooms` (which cascade DB metadata).
// Schedule via Supabase Cron / GitHub Actions with Authorization: Bearer <CRON_SECRET>.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const BATCH_SIZE = 100;

Deno.serve(async (req) => {
  const cronSecret = Deno.env.get('CRON_SECRET');
  if (cronSecret) {
    const authHeader = req.headers.get('Authorization') || '';
    if (authHeader !== `Bearer ${cronSecret}`) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !serviceRoleKey) {
    return new Response(JSON.stringify({ error: 'Missing Supabase service credentials' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey);

  // 1. Gather storage paths belonging to expired rooms
  const { data: fileRows, error: listErr } = await supabase.rpc('list_expired_room_files');
  if (listErr) {
    return new Response(JSON.stringify({ error: 'Failed to list expired files', details: listErr.message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const paths = (fileRows || [])
    .map((r: { storage_path?: string }) => r.storage_path)
    .filter((p: string | undefined): p is string => Boolean(p));

  let deletedFiles = 0;
  for (let i = 0; i < paths.length; i += BATCH_SIZE) {
    const batch = paths.slice(i, i + BATCH_SIZE);
    const { error: rmErr } = await supabase.storage.from('uploads').remove(batch);
    if (!rmErr) {
      deletedFiles += batch.length;
    }
  }

  // 2. Purge expired rooms (cascades snippets, files, room_members)
  const { data: deletedRooms, error: purgeErr } = await supabase.rpc('cleanup_expired_rooms');
  if (purgeErr) {
    return new Response(JSON.stringify({ error: 'Failed to purge rooms', details: purgeErr.message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  return new Response(
    JSON.stringify({
      ok: true,
      deletedFiles,
      deletedRooms: deletedRooms ?? 0,
      ranAt: new Date().toISOString(),
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
});
