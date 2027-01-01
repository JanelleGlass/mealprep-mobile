-- Staples that don't need counting. Run in the Supabase SQL Editor after 015.
-- Safe to re-run. Changes no existing rows.
--
-- ingredients.tracking: 'count' (a number in the pantry) or 'stock' (have /
-- low / out). Null means "whatever its pantry section defaults to", which the
-- app decides: Spices & Seasonings, Sauces & Oils and Baking are stock,
-- everything else is count (js/shopping.js). Only a choice you make yourself
-- is stored, so refiling an ingredient moves its default along with it.
alter table ingredients add column if not exists tracking text;
alter table ingredients drop constraint if exists ingredients_tracking_check;
alter table ingredients add constraint ingredients_tracking_check
  check (tracking in ('count', 'stock'));

-- pantry_items.stock_level: only read for stock items. Null means it was never
-- set: a row with a quantity above 0 reads as 'have', anything else as 'out'.
-- quantity is left alone, so switching an item back to count loses nothing.
alter table pantry_items add column if not exists stock_level text;
alter table pantry_items drop constraint if exists pantry_items_stock_level_check;
alter table pantry_items add constraint pantry_items_stock_level_check
  check (stock_level in ('have', 'low', 'out'));

-- How the defaults land on what you have now.
select case when category in ('Spices & Seasonings', 'Sauces & Oils', 'Baking')
            then 'stock' else 'count' end as default_tracking,
       coalesce(nullif(category, ''), '(unfiled -> Other)') as section, count(*)
from ingredients group by 1, 2 order by 1 desc, 2;
