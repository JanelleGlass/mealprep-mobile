-- Recipe steps stored as steps, with their times. Run in the Supabase SQL
-- Editor after 016. Safe to re-run. Changes no existing rows.
--
-- recipes.steps: null (only the written recipe in `description`), or an array
-- in cooking order of
--   { "id": "dough", "text": "Mix the dough: whisk 567 g ...",
--     "active": 5, "wait": 10, "waitMax": 15, "waitLabel": "dough rests",
--     "after": [] }
--   active     hands-on minutes
--   wait       hands-off minutes that follow; waitMax is the upper end
--   waitLabel  what is happening meanwhile
--   after      ids of the steps that must be finished, waits included, before
--              this one starts. Missing: after the previous step. []: any time.
-- Only id and text are always there. js/recipesteps.js checks the rest.
--
-- `description` stays the readable copy. When steps exist, the app rewrites
-- its STEPS block from them on every save; SQL that changes one should change
-- the other.
alter table recipes add column if not exists steps jsonb;
alter table recipes drop constraint if exists recipes_steps_is_array;
alter table recipes add constraint recipes_steps_is_array
  check (steps is null or jsonb_typeof(steps) = 'array');

select count(*) as recipes, count(steps) as with_steps from recipes;
