import { expect, it } from 'vitest'
import { demoUnits } from './demo'
import { Random } from './engines/sim/random'
import { chooseScenario } from './engines/sim/scenarios'
import type { Turn } from './engines/sim/turn'

it('the demo opens with a varied map', () => {
  const chosen = demoUnits.flatMap(({ city, stance, order }) =>
    order ? [`${order} -> ${chooseScenario({ stance, order, rng: new Random(1, city, 1, order) } as Turn)}`] : [])
  expect(chosen.map((line) => line.split(' -> ')[1])).toEqual(['build', 'plan', 'escorts', 'failing-tests', 'question', 'build'])
})
