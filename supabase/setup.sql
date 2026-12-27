-- ============================================================
--  comoriauhama 홈 설정문
--  Supabase > SQL Editor > New query 에 전부 붙여넣고 Run.
--  여러 번 실행해도 괜찮아요.
-- ============================================================

create extension if not exists pgcrypto with schema extensions;

-- ---------- 회원 ----------
create table if not exists public.profiles (
  id         uuid primary key references auth.users on delete cascade,
  username   text unique not null,
  status     text not null default 'pending' check (status in ('pending','approved','rejected')),
  is_admin   boolean not null default false,
  created_at timestamptz not null default now()
);
alter table public.profiles enable row level security;
alter table public.profiles add column if not exists memo text;

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select is_admin from profiles where id = auth.uid()), false)
$$;

create or replace function public.is_member() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select is_admin or status = 'approved' from profiles where id = auth.uid()), false)
$$;

-- 가입하면 자동으로 '승인 대기' 회원이 됨. 맨 처음 가입한 사람(=홈 주인)은 바로 관리자.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
declare first_user boolean;
begin
  select not exists (select 1 from profiles where is_admin) into first_user;
  insert into profiles (id, username, status, is_admin, memo)
  values (new.id,
          lower(coalesce(new.raw_user_meta_data->>'username', split_part(new.email, '@', 1))),
          case when first_user then 'approved' else 'pending' end,
          first_user,
          left(nullif(btrim(new.raw_user_meta_data->>'memo'), ''), 200));
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

drop policy if exists "profiles: 본인 또는 관리자" on public.profiles;
create policy "profiles: 본인 또는 관리자" on public.profiles
  for select to authenticated using (id = auth.uid() or public.is_admin());

drop policy if exists "profiles: 관리자만 수정" on public.profiles;
create policy "profiles: 관리자만 수정" on public.profiles
  for update to authenticated using (public.is_admin()) with check (public.is_admin());

-- 관리자: 회원 비밀번호 초기화
create or replace function public.admin_set_password(target uuid, new_password text) returns void
language plpgsql security definer set search_path = public, extensions as $$
begin
  if not public.is_admin() then raise exception '관리자만 할 수 있어요' using errcode = '42501'; end if;
  if char_length(new_password) < 6 then raise exception '비밀번호는 6자 이상이어야 해요'; end if;
  update auth.users set encrypted_password = extensions.crypt(new_password, extensions.gen_salt('bf'))
   where id = target;
end $$;

-- 관리자: 회원 내보내기(계정 삭제)
create or replace function public.admin_delete_user(target uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception '관리자만 할 수 있어요' using errcode = '42501'; end if;
  if target = auth.uid() then raise exception '자기 자신은 삭제할 수 없어요'; end if;
  delete from auth.users where id = target;
end $$;

-- ---------- 홈 내용 (대사, 캐릭터, 로그 등) ----------
create table if not exists public.docs (
  path       text primary key,
  coll       text not null,
  data       jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  updated_by uuid default auth.uid()
);
create index if not exists docs_coll_idx on public.docs (coll);
alter table public.docs enable row level security;
alter table public.docs replica identity full;

-- 코멘트(notes)를 뺀 나머지 내용
create or replace function public.strip_notes(j jsonb) returns jsonb
language plpgsql immutable as $$
declare r jsonb; k text; v jsonb;
begin
  if jsonb_typeof(j) = 'object' then
    r := '{}'::jsonb;
    for k, v in select * from jsonb_each(j) loop
      if k <> 'notes' then r := r || jsonb_build_object(k, public.strip_notes(v)); end if;
    end loop;
    return r;
  elsif jsonb_typeof(j) = 'array' then
    select coalesce(jsonb_agg(public.strip_notes(e) order by o), '[]'::jsonb) into r
      from jsonb_array_elements(j) with ordinality t(e, o);
    return r;
  end if;
  return j;
end $$;

-- 다른 사람이 쓴 코멘트 모음
create or replace function public.foreign_notes(j jsonb, me text) returns jsonb
language plpgsql immutable as $$
declare acc jsonb := '[]'::jsonb; k text; v jsonb; e jsonb;
begin
  if jsonb_typeof(j) = 'object' then
    for k, v in select * from jsonb_each(j) loop
      if k = 'notes' and jsonb_typeof(v) = 'array' then
        for e in select * from jsonb_array_elements(v) loop
          -- compared by id and text only: the page may tidy other fields (adds "hl", fills "by") when it saves
          if coalesce(e->>'by', '') <> me then
            acc := acc || jsonb_build_array(jsonb_build_object('id', coalesce(e->>'id', ''), 'text', btrim(coalesce(e->>'text', ''))));
          end if;
        end loop;
      else
        acc := acc || public.foreign_notes(v, me);
      end if;
    end loop;
  elsif jsonb_typeof(j) = 'array' then
    for e in select * from jsonb_array_elements(j) loop acc := acc || public.foreign_notes(e, me); end loop;
  end if;
  return acc;
end $$;

create or replace function public.sorted(j jsonb) returns jsonb
language sql immutable as $$
  select coalesce(jsonb_agg(x order by x::text), '[]'::jsonb) from jsonb_array_elements(j) x
$$;

-- 관리자가 아닌 회원은: 자기 닉네임 문서, 그리고 '자기 코멘트'만 바꿀 수 있음
create or replace function public.guard_docs() returns trigger
language plpgsql security definer set search_path = public as $$
declare me text := coalesce(auth.uid()::text, '');
begin
  if public.is_admin() or auth.uid() is null and current_user in ('postgres', 'service_role') then
    if tg_op <> 'DELETE' then new.updated_at := now(); end if;
    return case when tg_op = 'DELETE' then old else new end;
  end if;
  if not public.is_member() then raise exception '승인된 회원만 쓸 수 있어요' using errcode = '42501'; end if;

  -- 페어 > Secret 에 회원이 쓰는 글(scposts): 글 하나가 문서 하나. 자기 글만 쓰고, 고치고, 지울 수 있음
  if tg_op = 'DELETE' then
    if old.coll in ('scposts', 'mapreads', 'mapmemos') and old.data->>'by' = me then return old; end if;
    raise exception '삭제 권한이 없어요' using errcode = '42501';
  end if;
  if new.coll = 'scposts' then
    if tg_op = 'INSERT' then
      if new.path !~ '^scposts/[A-Za-z0-9_-]{4,40}$'
         or char_length(coalesce(new.data->>'pair', '')) not between 3 and 130
         or char_length(coalesce(new.data->>'th', '')) not between 1 and 20 then
        raise exception '글을 저장할 수 없어요' using errcode = '42501';
      end if;
      -- 쓴 사람과 시간은 서버가 정함. 하트·형광펜·사진은 회원이 넣을 수 없음
      new.data := jsonb_build_object('pair', new.data->>'pair', 'th', new.data->>'th',
        't', btrim(coalesce(new.data->>'t', '')), 'q', left(coalesce(new.data->>'q', ''), 40),
        'by', me, 'at', floor(extract(epoch from clock_timestamp()) * 1000)::bigint,
        'liked', false, 'hl', '[]'::jsonb, 'imgs', '[]'::jsonb);
      new.updated_by := auth.uid();
    else
      if old.coll <> 'scposts' or new.path <> old.path or coalesce(old.data->>'by', '') <> me then
        raise exception '내 글만 고칠 수 있어요' using errcode = '42501';
      end if;
      new.data := old.data || jsonb_build_object('t', btrim(coalesce(new.data->>'t', '')), 'q', left(coalesce(new.data->>'q', ''), 40));
    end if;
    if char_length(new.data->>'t') > 2000 or (new.data->>'t' = '' and new.data->>'q' = '' and coalesce(jsonb_array_length(new.data->'imgs'), 0) = 0) then
      raise exception '글은 1~2000자로 써 주세요' using errcode = '42501';
    end if;
    new.updated_at := now();
    return new;
  end if;

  -- 맵 > 읽음 기록(mapreads): 회원 한 명이 스토리 하나에 문서 하나. 날짜(d)·감상평(m)은 비워도 됨. pv = 나만 보기
  if new.coll = 'mapreads' then
    if coalesce(new.data->>'s', '') !~ '^[A-Za-z0-9_-]{1,40}$' or new.path <> 'mapreads/' || me || '_' || (new.data->>'s') then
      raise exception '내 기록만 쓸 수 있어요' using errcode = '42501';
    end if;
    if tg_op = 'UPDATE' then
      if old.coll <> 'mapreads' or old.path <> new.path then raise exception '내 기록만 고칠 수 있어요' using errcode = '42501'; end if;
    end if;
    if coalesce(new.data->>'d', '') !~ '^([0-9]{4}-[0-9]{2}-[0-9]{2})?$' or char_length(coalesce(new.data->>'m', '')) > 2000 then
      raise exception '날짜나 감상평을 저장할 수 없어요' using errcode = '42501';
    end if;
    new.data := jsonb_build_object('s', new.data->>'s', 'd', coalesce(new.data->>'d', ''), 'm', btrim(coalesce(new.data->>'m', '')),
      'pv', coalesce(new.data->>'pv', 'false') = 'true', 'by', me, 'at', floor(extract(epoch from clock_timestamp()) * 1000)::bigint);
    new.updated_by := auth.uid();
    new.updated_at := now();
    return new;
  end if;

  -- 맵 > 나만 보는 감상평(mapmemos): 읽음 기록과 따로 둠. 본인만 쓰고 봄
  if new.coll = 'mapmemos' then
    if coalesce(new.data->>'s', '') !~ '^[A-Za-z0-9_-]{1,40}$' or new.path <> 'mapmemos/' || me || '_' || (new.data->>'s')
       or (tg_op = 'UPDATE' and (old.coll <> 'mapmemos' or old.path <> new.path)) then
      raise exception '내 감상평만 쓸 수 있어요' using errcode = '42501';
    end if;
    if char_length(btrim(coalesce(new.data->>'m', ''))) not between 1 and 2000 then raise exception '감상평을 저장할 수 없어요' using errcode = '42501'; end if;
    new.data := jsonb_build_object('s', new.data->>'s', 'm', btrim(new.data->>'m'), 'by', me, 'at', floor(extract(epoch from clock_timestamp()) * 1000)::bigint);
    new.updated_by := auth.uid();
    new.updated_at := now();
    return new;
  end if;

  -- 페어 > Secret 하트(schearts): 회원마다 문서 하나, 하트 누른 글 id 목록. 본인만 쓰고 봄
  if new.coll = 'schearts' then
    if new.path <> 'schearts/' || me or (tg_op = 'UPDATE' and (old.coll <> 'schearts' or old.path <> new.path)) then
      raise exception '내 하트만 바꿀 수 있어요' using errcode = '42501';
    end if;
    if jsonb_typeof(new.data->'ids') is distinct from 'array' then raise exception '하트를 저장할 수 없어요' using errcode = '42501'; end if;
    if jsonb_array_length(new.data->'ids') > 5000
       or exists (select 1 from jsonb_array_elements(new.data->'ids') x where jsonb_typeof(x) <> 'string' or x#>>'{}' !~ '^[A-Za-z0-9_-]{1,40}$') then
      raise exception '하트를 저장할 수 없어요' using errcode = '42501';
    end if;
    new.data := jsonb_build_object('ids', new.data->'ids');
    new.updated_by := auth.uid();
    new.updated_at := now();
    return new;
  end if;

  if new.path = 'nicks/' || me and new.coll = 'nicks' then
    if coalesce(new.data->>'owner', 'false') = 'true' then
      raise exception '권한이 없어요' using errcode = '42501';
    end if;
    new.updated_at := now();
    return new;
  end if;

  if tg_op = 'UPDATE' and new.path = old.path and old.coll in ('stories', 'pairs') then
    if public.strip_notes(new.data) is distinct from public.strip_notes(old.data)
       or public.sorted(public.foreign_notes(new.data, me)) is distinct from public.sorted(public.foreign_notes(old.data, me)) then
      raise exception '내 코멘트만 쓰거나 고칠 수 있어요' using errcode = '42501';
    end if;
    new.updated_at := now();
    return new;
  end if;

  raise exception '수정 권한이 없어요' using errcode = '42501';
end $$;

drop trigger if exists guard_docs on public.docs;
create trigger guard_docs before insert or update or delete on public.docs
  for each row execute function public.guard_docs();

drop policy if exists "docs: 회원만 보기" on public.docs;
create policy "docs: 회원만 보기" on public.docs
  for select to authenticated using (public.is_member()
    and (coll <> 'mapreads' or coalesce(data->>'pv', 'false') <> 'true' or data->>'by' = auth.uid()::text)   -- '나만 보기' 읽음 기록은 쓴 사람에게만
    and (coll <> 'mapmemos' or data->>'by' = auth.uid()::text)   -- 나만 보는 감상평은 쓴 사람에게만 (주인도 못 봄)
    and (coll <> 'schearts' or path = 'schearts/' || auth.uid()::text));   -- Secret 하트는 본인에게만
drop policy if exists "docs: 회원 쓰기" on public.docs;
create policy "docs: 회원 쓰기" on public.docs
  for insert to authenticated with check (public.is_member());
drop policy if exists "docs: 회원 고치기" on public.docs;
create policy "docs: 회원 고치기" on public.docs
  for update to authenticated using (public.is_member()) with check (public.is_member());
drop policy if exists "docs: 관리자 삭제" on public.docs;
create policy "docs: 관리자 삭제" on public.docs
  for delete to authenticated using (public.is_admin());
drop policy if exists "docs: 내 Secret 글 삭제" on public.docs;
create policy "docs: 내 Secret 글 삭제" on public.docs
  for delete to authenticated using (public.is_member() and coll = 'scposts' and data->>'by' = auth.uid()::text);
drop policy if exists "docs: 내 읽음 기록 삭제" on public.docs;
create policy "docs: 내 읽음 기록 삭제" on public.docs
  for delete to authenticated using (public.is_member() and coll in ('mapreads', 'mapmemos') and data->>'by' = auth.uid()::text);
-- 이 문서가 있어야 Map에 읽음 체크가 보임
insert into public.docs (path, coll, data) values ('site/mapreads', 'site', '{"open":true}') on conflict (path) do nothing;
-- 읽음은 모두에게, 감상평만 나만 보기
update public.docs set data = data || '{"memo":true}' where path = 'site/mapreads';
-- 이 문서가 있어야 회원에게 Secret 글쓰기 칸이 보임 (open 을 false 로 바꾸면 칸이 숨겨짐)
insert into public.docs (path, coll, data) values ('site/secret', 'site', '{"open":true}') on conflict (path) do nothing;
-- 회원별 하트 켜기
update public.docs set data = data || '{"hearts":true}' where path = 'site/secret';

-- 문서 일부만 바꾸기 (코멘트 저장 등)
create or replace function public.doc_merge(p_path text, p_patch jsonb) returns jsonb
language plpgsql security invoker set search_path = public as $$
declare out jsonb;
begin
  update docs set data = data || p_patch where path = p_path returning data into out;
  if out is null then raise exception '문서를 찾을 수 없어요' using errcode = 'P0002'; end if;
  return out;
end $$;

-- ---------- 방명록 ----------
create table if not exists public.guestbook (
  id         bigint generated always as identity primary key,
  user_id    uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  body       text not null check (char_length(body) between 1 and 1000),
  created_at timestamptz not null default now()
);
alter table public.guestbook enable row level security;
alter table public.guestbook add column if not exists secret boolean not null default false;   -- 비밀글: 쓴 사람과 주인만 봄

drop policy if exists "guestbook: 회원만 보기" on public.guestbook;
create policy "guestbook: 회원만 보기" on public.guestbook
  for select to authenticated using (public.is_member() and (not secret or user_id = auth.uid() or public.is_admin()));
-- 목록: 모든 회원에게 모든 글을 보여 주되, 남의 비밀글은 내용과 작성자를 가림
create or replace function public.guestbook_feed() returns table (id bigint, user_id uuid, body text, secret boolean, hidden boolean, created_at timestamptz)
language sql stable security definer set search_path = public as $$
  select g.id,
         case when g.secret and g.user_id <> auth.uid() and not public.is_admin() then null else g.user_id end,
         case when g.secret and g.user_id <> auth.uid() and not public.is_admin() then null else g.body end,
         g.secret,
         (g.secret and g.user_id <> auth.uid() and not public.is_admin()),
         g.created_at
    from public.guestbook g
   where public.is_member()
   order by g.created_at
   limit 500
$$;
revoke all on function public.guestbook_feed() from public, anon;
grant execute on function public.guestbook_feed() to authenticated;

drop policy if exists "guestbook: 회원만 쓰기" on public.guestbook;
create policy "guestbook: 회원만 쓰기" on public.guestbook
  for insert to authenticated with check (public.is_member() and user_id = auth.uid());
drop policy if exists "guestbook: 본인만 고치기" on public.guestbook;
create policy "guestbook: 본인만 고치기" on public.guestbook
  for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists "guestbook: 본인 또는 관리자 삭제" on public.guestbook;
create policy "guestbook: 본인 또는 관리자 삭제" on public.guestbook
  for delete to authenticated using (user_id = auth.uid() or public.is_admin());

-- ---------- 바깥에서 접근할 수 있는 범위 (로그인한 사람만, 그 안에서도 위 규칙대로) ----------
revoke all on public.profiles, public.docs, public.guestbook from anon;
grant select, update on public.profiles to authenticated;
grant select, insert, update, delete on public.docs to authenticated;
grant select, insert, update (body), delete on public.guestbook to authenticated;
revoke all on function public.admin_set_password(uuid, text) from public, anon;
revoke all on function public.admin_delete_user(uuid) from public, anon;
grant execute on function public.admin_set_password(uuid, text) to authenticated;
grant execute on function public.admin_delete_user(uuid) to authenticated;
grant execute on function public.doc_merge(text, jsonb) to authenticated;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.is_member() to authenticated;

-- 실시간 반영 (다른 회원이 단 코멘트가 바로 보이게)
do $$ begin
  alter publication supabase_realtime add table public.docs;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.guestbook;
exception when duplicate_object then null; end $$;

-- ---------- 소개 페이지(/about): 로그인 없이 이 문서 하나만 읽기 ----------
create or replace function public.about_page() returns jsonb
language sql stable security definer set search_path = public as $$
  select data from public.docs where path = 'about/main'
$$;
revoke all on function public.about_page() from public;
grant execute on function public.about_page() to anon, authenticated;
notify pgrst, 'reload schema';

-- ---------- 소개 페이지 방문 수 ----------
create table if not exists public.about_views (day date primary key, n integer not null default 0);
alter table public.about_views enable row level security;
revoke all on public.about_views from anon, authenticated;

-- 한 번 열릴 때마다 오늘(한국 시간) 숫자에 1을 더해요
create or replace function public.about_hit() returns void
language sql volatile security definer set search_path = public as $$
  insert into public.about_views as v (day, n) values ((now() at time zone 'Asia/Seoul')::date, 1)
  on conflict (day) do update set n = v.n + 1
$$;
-- 숫자는 주인만 볼 수 있어요
create or replace function public.about_count() returns jsonb
language sql stable security definer set search_path = public as $$
  select case when public.is_admin() then jsonb_build_object(
    'today', coalesce((select n from public.about_views where day = (now() at time zone 'Asia/Seoul')::date), 0),
    'total', coalesce((select sum(n) from public.about_views), 0)) end
$$;
revoke all on function public.about_hit() from public;
revoke all on function public.about_count() from public, anon;
grant execute on function public.about_hit() to anon, authenticated;
grant execute on function public.about_count() to authenticated;
notify pgrst, 'reload schema';

-- ---------- 사진·영상 보관함 (잠금) ----------
insert into storage.buckets (id, name, public, file_size_limit)
values ('assets', 'assets', false, 52428800)
on conflict (id) do update set public = false;

drop policy if exists "assets: 회원만 보기" on storage.objects;
create policy "assets: 회원만 보기" on storage.objects
  for select to authenticated using (bucket_id = 'assets' and public.is_member());
drop policy if exists "assets: 관리자만 올리기" on storage.objects;
create policy "assets: 관리자만 올리기" on storage.objects
  for insert to authenticated with check (bucket_id = 'assets' and public.is_admin());
drop policy if exists "assets: 관리자만 고치기" on storage.objects;
create policy "assets: 관리자만 고치기" on storage.objects
  for update to authenticated using (bucket_id = 'assets' and public.is_admin());
drop policy if exists "assets: 관리자만 지우기" on storage.objects;
create policy "assets: 관리자만 지우기" on storage.objects
  for delete to authenticated using (bucket_id = 'assets' and public.is_admin());

-- ---------- 주인용: 용량 보기 ----------
create or replace function public.admin_usage() returns jsonb
language plpgsql stable security definer set search_path = public, storage as $$
begin
  if not public.is_admin() then raise exception '관리자만 볼 수 있어요' using errcode = '42501'; end if;
  return jsonb_build_object(
    'db_bytes', pg_database_size(current_database()),
    'storage_bytes', (select coalesce(sum((metadata->>'size')::bigint), 0) from storage.objects where bucket_id = 'assets'),
    'files', (select count(*) from storage.objects where bucket_id = 'assets'),
    'members', (select count(*) from public.profiles where status = 'approved' and not is_admin),
    'pending', (select count(*) from public.profiles where status = 'pending'),
    'guestbook', (select count(*) from public.guestbook)
  );
end $$;
revoke all on function public.admin_usage() from public, anon;
grant execute on function public.admin_usage() to authenticated;

select '설정 완료!' as result;
