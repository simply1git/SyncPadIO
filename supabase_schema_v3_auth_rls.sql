-- ============================================================================
-- SYNC-PAD-IO V3 OPTIONAL SECURITY MIGRATION (ANONYMOUS AUTH + SCOPED RLS)
-- ----------------------------------------------------------------------------
-- PREREQUISITES BEFORE APPLYING TO PRODUCTION:
--   1. Supabase Dashboard -> Authentication -> Providers -> enable Anonymous Sign-Ins.
--   2. Update client to call supabase.auth.signInAnonymously() on startup and
--      insert/join via room_members (or signed Edge Function room token).
--   3. Deploy supabase/functions/cleanup-expired-rooms/index.ts and schedule via
--      pg_cron / Supabase Scheduled Functions so Storage blobs are deleted too.
-- Do NOT apply directly to a database serving legacy V2 anonymous clients.
-- ============================================================================

create table if not exists room_members (
  room_id text not null references rooms(id) on delete cascade,
  user_id uuid not null default auth.uid(),
  joined_at bigint not null default (extract(epoch from now()) * 1000)::bigint,
  role text not null default 'member' check (role in ('creator', 'member')),
  primary key (room_id, user_id)
);

alter table room_members enable row level security;

-- Helper: true when the calling anonymous JWT is a member of the target room
create or replace function is_room_member(target_room_id text)
returns boolean as $$
  select exists (
    select 1
    from room_members rm
    where rm.room_id = target_room_id
      and rm.user_id = auth.uid()
  );
$$ language sql stable security definer;

-- Drop legacy open V2 policies
drop policy if exists "Allow public read rooms" on rooms;
drop policy if exists "Allow public insert rooms" on rooms;
drop policy if exists "Allow public update rooms" on rooms;
drop policy if exists "Allow public delete rooms" on rooms;
drop policy if exists "Allow public read snippets" on snippets;
drop policy if exists "Allow public insert snippets" on snippets;
drop policy if exists "Allow public delete snippets" on snippets;
drop policy if exists "Allow public read files" on files;
drop policy if exists "Allow public insert files" on files;
drop policy if exists "Allow public delete files" on files;
drop policy if exists "Public Access" on storage.objects;
drop policy if exists "Public Upload Access" on storage.objects;
drop policy if exists "Public Delete Access" on storage.objects;

-- Room Members policies
create policy "Members read own memberships"
  on room_members for select
  to authenticated
  using (user_id = auth.uid());

create policy "Authenticated users join rooms"
  on room_members for insert
  to authenticated
  with check (user_id = auth.uid() and length(room_id) >= 2 and length(room_id) <= 24);

create policy "Members leave rooms"
  on room_members for delete
  to authenticated
  using (user_id = auth.uid());

-- Rooms: authenticated lookup by exact membership (prevents full table enumeration)
create policy "Members read rooms"
  on rooms for select
  to authenticated
  using (is_room_member(id));

create policy "Authenticated create rooms"
  on rooms for insert
  to authenticated
  with check (length(id) >= 2 and length(id) <= 24);

create policy "Creators update rooms"
  on rooms for update
  to authenticated
  using (
    exists (
      select 1 from room_members rm
      where rm.room_id = rooms.id and rm.user_id = auth.uid() and rm.role = 'creator'
    )
  );

create policy "Creators delete rooms"
  on rooms for delete
  to authenticated
  using (
    exists (
      select 1 from room_members rm
      where rm.room_id = rooms.id and rm.user_id = auth.uid() and rm.role = 'creator'
    )
  );

-- Snippets scoped strictly to room members
create policy "Members read snippets"
  on snippets for select
  to authenticated
  using (is_room_member(room_id));

create policy "Members insert snippets"
  on snippets for insert
  to authenticated
  with check (is_room_member(room_id) and length(text) <= 500000);

create policy "Members delete snippets"
  on snippets for delete
  to authenticated
  using (is_room_member(room_id));

-- Files scoped strictly to room members
create policy "Members read files"
  on files for select
  to authenticated
  using (is_room_member(room_id));

create policy "Members insert files"
  on files for insert
  to authenticated
  with check (is_room_member(room_id) and size <= 52428800);

create policy "Members delete files"
  on files for delete
  to authenticated
  using (is_room_member(room_id));

-- Safe exact-match room lookup for join screens (avoids full table enumeration)
create or replace function room_exists(target_room_id text)
returns boolean as $$
  select exists (select 1 from rooms where id = upper(trim(target_room_id)));
$$ language sql stable security definer;

-- Storage bucket policies scoped to "<room_id>/..." and "_sig/<room_id>/..." prefixes
create policy "Members read storage objects"
  on storage.objects for select
  to authenticated
  using (
    bucket_id = 'uploads'
    and is_room_member(case when name like '_sig/%' then split_part(name, '/', 2) else split_part(name, '/', 1) end)
  );

create policy "Members upload storage objects"
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'uploads'
    and is_room_member(case when name like '_sig/%' then split_part(name, '/', 2) else split_part(name, '/', 1) end)
  );

create policy "Members delete storage objects"
  on storage.objects for delete
  to authenticated
  using (
    bucket_id = 'uploads'
    and is_room_member(case when name like '_sig/%' then split_part(name, '/', 2) else split_part(name, '/', 1) end)
  );

-- Storage GC helper for Edge Function cleanup-expired-rooms
create or replace function list_expired_room_files()
returns table(storage_path text) as $$
  declare
    cutoff_24h bigint := (extract(epoch from now()) * 1000) - (24 * 60 * 60 * 1000);
    cutoff_1h  bigint := (extract(epoch from now()) * 1000) - (1 * 60 * 60 * 1000);
  begin
    return query
      select f.storage_path
      from files f
      join rooms r on r.id = f.room_id
      where (r.status = 'keep-24h' and r.last_activity < cutoff_24h)
         or (coalesce(r.status, 'active') != 'keep-24h' and r.last_activity < cutoff_1h);
  end;
$$ language plpgsql security definer;
