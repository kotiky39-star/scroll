-- «Тушь»: таблица синхронизации. Выполнить один раз в Supabase → SQL Editor.
create table if not exists public.tush_state (
  user_id uuid primary key references auth.users (id) on delete cascade,
  state jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.tush_state enable row level security;

drop policy if exists "own state select" on public.tush_state;
drop policy if exists "own state insert" on public.tush_state;
drop policy if exists "own state update" on public.tush_state;

create policy "own state select" on public.tush_state
  for select using (auth.uid() = user_id);
create policy "own state insert" on public.tush_state
  for insert with check (auth.uid() = user_id);
create policy "own state update" on public.tush_state
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

grant select, insert, update on public.tush_state to authenticated;
