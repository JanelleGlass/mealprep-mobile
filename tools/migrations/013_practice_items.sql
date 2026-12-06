-- Practice items: the checklist under a Practice step (Scales, Repertoire, …),
-- and a tick per item per day. Run in the Supabase SQL Editor after 012. Safe
-- to re-run.
--
-- Why not inside RoutinePlan: that blob is saved whole by the app, so anything
-- Claude wrote into it would be overwritten by the next edit made on the phone.
-- Here every item is its own row, written by Claude (claude.ai, through the
-- Supabase connector) and only read by the app.
--
-- Items are never deleted to retire them: set active = false, or give them an
-- end_date. Item ticks live apart from the routines log, so they never count
-- toward a habit or a streak.

create table if not exists practice_items (
  id          uuid        primary key default gen_random_uuid(),
  -- the Routines step it hangs under: 'scales', 'repertoire', or a 'u…' step id
  step_id     text        not null,
  title       text        not null,
  detail      text,
  minutes     integer     check (minutes is null or minutes > 0),
  sort        integer     not null default 0,
  -- weekdays it shows, 0 = Sunday … 6 = Saturday; null means every day
  days        integer[]   check (days is null or days <@ array[0,1,2,3,4,5,6]),
  start_date  date,
  end_date    date,
  active      boolean     not null default true,
  -- who added it and why
  note        text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index if not exists practice_items_step_idx on practice_items (step_id, sort);

create or replace function practice_items_touch() returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists practice_items_touch on practice_items;
create trigger practice_items_touch before update on practice_items
  for each row execute function practice_items_touch();

-- One row per item per day, so a recurring item gets a fresh box every day.
-- Unticking deletes the row.
create table if not exists practice_item_ticks (
  item_id    uuid        not null references practice_items (id) on delete cascade,
  date       date        not null,
  ticked_at  timestamptz not null default now(),
  primary key (item_id, date)
);

create index if not exists practice_item_ticks_date_idx on practice_item_ticks (date);

-- Same access rule as every other table: the one signed-in account (sign-ups
-- are turned off) can do anything.
alter table practice_items enable row level security;
drop policy if exists owner_all_practice_items on practice_items;
create policy owner_all_practice_items on practice_items for all to authenticated using (true) with check (true);

alter table practice_item_ticks enable row level security;
drop policy if exists owner_all_practice_item_ticks on practice_item_ticks;
create policy owner_all_practice_item_ticks on practice_item_ticks for all to authenticated using (true) with check (true);
