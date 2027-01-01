/* How a shopping item reads, shared by the week list (Plan) and a cook day's
   list (Routines). */
import { esc } from './common.js';
import { pantrySync } from './pantryledger.js';

/* { t, d, flag }: title, second line, extra row class */
export function shopText(x){
  if (x.stock) return { t: x.name, flag: '',
    d: x.got ? undefined : x.stock === 'low' ? 'running low — optional' : 'out' };
  return { t: `${x.name} — ${x.need} ${x.unit}`,
    /* once it's in the cart, pantry commentary is just noise */
    d: x.got ? undefined
       : x.covered ? `✓ pantry has ${x.have} ${x.unit}`
       : x.have > 0 ? `pantry has ${x.have} of ${x.need} ${x.unit}` : undefined,
    flag: (!x.got && x.covered) ? 'haveIt' : '' };
}

export const pantryNote = () => pantrySync.msg
  ? `<div class="cSub" style="color:var(--iron);">${esc(pantrySync.msg)}</div>` : '';
