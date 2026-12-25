import type { GroundPoint } from './camera'

/** How the canvas tells the minimap what the camera sees; their props have no connection. */
let footprint: GroundPoint[] = []
const listeners = new Set<() => void>()

export const viewChannel = {
  get: (): GroundPoint[] => footprint,
  publish(next: GroundPoint[]): void {
    footprint = next
    for (const l of listeners) l()
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },
}
