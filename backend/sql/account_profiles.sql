begin;

alter table public.profiles add column if not exists public_id text;

-- Preserve the application IDs already used by student and calendar records.
update public.profiles
set public_id = case
  when role = 'admin' and lower(btrim(username)) = 'admin' then 'admin-demo'
  else lower(btrim(username))
end
where public_id is null and nullif(btrim(username), '') is not null;

create unique index if not exists profiles_public_id_unique
  on public.profiles (public_id);
create unique index if not exists profiles_username_normalized_unique
  on public.profiles (lower(btrim(username)));
create unique index if not exists profiles_email_normalized_unique
  on public.profiles (lower(btrim(email)))
  where nullif(btrim(email), '') is not null;

commit;
