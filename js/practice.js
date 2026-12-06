/* Practice items: the checklist under a Practice step, kept in its own tables
   (practice_items, practice_item_ticks) so Claude can add, change and retire
   items without touching RoutinePlan, which the app saves whole.

   Item ticks are deliberately separate from the routines log: they never count
   toward a habit, a streak or a section's count. Only the parent step does. */
import { S, cached, queuePracticeTick } from './store.js';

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

/* The small text under an item, as lines: the detail keeps its line breaks, and
   a line starting "• " is a bullet. Minutes lead the first line ("10 min · slow,
   with a drone"), or stand alone when the detail opens with a bullet. Blank
   lines are dropped; the spacing between lines does that job. */
export function itemDescLines(it){
  const lines = String(it.detail || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean)
    .map(l => l.startsWith('• ') ? { text: l.slice(2).trim(), bullet: true } : { text: l, bullet: false });
  if (it.minutes){
    const min = `${it.minutes} min`;
    if (lines.length && !lines[0].bullet) lines[0].text = `${min} · ${lines[0].text}`;
    else lines.unshift({ text: min, bullet: false });
  }
  return lines;
}
