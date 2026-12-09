/* Practice items: the checklist under a Practice step, kept in its own tables
   (practice_items, practice_item_ticks) so Claude can add, change and retire
   items without touching RoutinePlan, which the app saves whole.

   Item ticks are deliberately separate from the routines log: they never count
   toward a habit, a streak or a section's count. Only the parent step does. */
import { S, cached, queuePracticeTick, queueSpotRating } from './store.js';

/* the items a step shows on one date: active, inside start/end, on that weekday */
export function itemsFor(stepId, dk){
  const dow = new Date(dk + 'T00:00:00').getDay();
  return (cached('practice_items') || [])
    .filter(it => it.step_id === stepId && it.active !== false
      && (it.days == null || it.days.includes(dow))
      && (!it.start_date || it.start_date <= dk)
      && (!it.end_date || it.end_date >= dk))
    .sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0) || String(a.title).localeCompare(String(b.title)));
}

/* ticked, counting a tick or untick still waiting in the outbox */
export function itemTicked(itemId, dk){
  for (let i = S.outbox.length - 1; i >= 0; i--){
    const o = S.outbox[i];
    if (o.table === 'practice_item_ticks' && o.match.item_id === itemId && o.match.date === dk) return o.on;
  }
  return (cached('practice_item_ticks') || []).some(t => t.item_id === itemId && t.date === dk);
}

export const toggleItem = (itemId, dk) => queuePracticeTick(itemId, dk, !itemTicked(itemId, dk));

/* An item's detail, split in two. Lines keep their breaks, and a line starting
   "• " is a bullet. A bullet whose text starts with a number, a period and a
   space ("• 1. Bar 1: …") is a SPOT, a target rated 1–5 each day; every other
   line is INFORMATION, kept in its original order even when spots come between.
   Minutes lead the first information line ("10 min · slow, with a drone"), or
   stand alone when the information opens with a bullet. Blank lines are
   dropped; the spacing between lines does that job. */
const SPOT = /^(\d+)\.\s+(.*)$/;
export function itemDetail(it){
  const info = [], spots = [];
  for (const raw of String(it.detail || '').split(/\r?\n/)){
    const l = raw.trim();
    if (!l) continue;
    if (!l.startsWith('• ')){ info.push({ text: l, bullet: false }); continue; }
    const text = l.slice(2).trim(), m = text.match(SPOT);
    if (m) spots.push({ n: +m[1], text: m[2].trim() });
    else info.push({ text, bullet: true });
  }
  if (it.minutes){
    const min = `${it.minutes} min`;
    if (info.length && !info[0].bullet) info[0].text = `${min} · ${info[0].text}`;
    else info.unshift({ text: min, bullet: false });
  }
  return { info, spots };
}
export const itemDescLines = it => itemDetail(it).info;

/* today's rating for one spot (1–5, or 0 for none), counting a change still
   waiting in the outbox */
export function spotRating(itemId, dk, spot){
  for (let i = S.outbox.length - 1; i >= 0; i--){
    const o = S.outbox[i];
    if (o.table === 'practice_spot_ratings' && o.match.item_id === itemId && o.match.date === dk
        && o.match.spot === spot) return o.rating || 0;
  }
  const r = (cached('practice_spot_ratings') || [])
    .find(x => x.item_id === itemId && x.date === dk && x.spot === spot);
  return r ? r.rating : 0;
}

/* tapping a number rates the spot; tapping the filled one again clears it.
   Never ticks the item: items are ticked by hand. */
export function rateSpot(itemId, dk, spot, n, label){
  queueSpotRating(itemId, dk, spot, spotRating(itemId, dk, spot) === n ? null : n, label);
}

export const RATING_LEGEND = 'Rate your first try: 1 lands · 2 have to think · 3 hit or miss · 4 usually misses · 5 not yet';
