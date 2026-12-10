-- Practice spot ratings: a 1–5 rating, per day, for each numbered spot in a
-- practice item's detail. Run in the Supabase SQL Editor after 013. Safe to
-- re-run.
--
-- A spot is a detail line written "• 1. Bar 1: …" (a bullet that starts with
-- a number, a period and a space). Its number is `spot`; `label` keeps the
-- spot's text as it read when rated, because Claude edits details over time.
-- Ratings: 1 lands · 2 have to think · 3 hit or miss · 4 usually misses ·
-- 5 not yet. Clearing a rating deletes its row. Rating a spot never ticks the
-- item.

create table if not exists practice_spot_ratings (
  item_id   uuid        not null references practice_items (id) on delete cascade,
  date      date        not null,
  -- the spot's number in the detail
  spot      integer     not null,
  -- the spot's text when rated
  label     text,
  rating    smallint    not null check (rating between 1 and 5),
  rated_at  timestamptz not null default now(),
  primary key (item_id, date, spot)
);

create index if not exists practice_spot_ratings_date_idx on practice_spot_ratings (date);

-- Same access rule as practice_item_ticks: the one signed-in account (sign-ups
-- are turned off) can do anything.
alter table practice_spot_ratings enable row level security;
drop policy if exists owner_all_practice_spot_ratings on practice_spot_ratings;
create policy owner_all_practice_spot_ratings on practice_spot_ratings for all to authenticated using (true) with check (true);
