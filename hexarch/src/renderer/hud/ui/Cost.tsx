import { COST_NOTE, money } from '../lib/format'

/** Engines report what the tokens would cost at API prices, whatever plan the user is on. */
export function Cost({ usd }: { usd: number }) {
  return <span className="num nowrap" title={COST_NOTE}>{money(usd)} <span className="est">est.</span></span>
}
