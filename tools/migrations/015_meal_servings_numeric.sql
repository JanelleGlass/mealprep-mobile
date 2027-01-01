-- Fractional meal servings: meals.servings was an integer, so planning 1.5
-- servings saved as 2. Run in the Supabase SQL Editor after 014. Safe to re-run.
-- Existing whole numbers keep their value. recipes.servings (what a recipe
-- makes) stays an integer.

alter table meals alter column servings type numeric using servings::numeric;

-- meal_type 3 is now 'snack'. 001 never put a check on meal_type, so nothing
-- here changes; if the first query below lists a check constraint that
-- mentions meal_type, it has to be widened before a snack can be saved.
select conname, pg_get_constraintdef(oid) as definition
from pg_constraint where conrelid = 'meals'::regclass and contype = 'c';

select data_type as servings_type from information_schema.columns
where table_schema = 'public' and table_name = 'meals' and column_name = 'servings';
