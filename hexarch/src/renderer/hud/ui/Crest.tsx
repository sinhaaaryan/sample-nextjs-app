import type { EngineId } from '@shared/types'

const FIELDS = [
  'M50 6V94M12 28 88 72M88 28 12 72', // gyronny
  'M12 40 50 62 88 40M12 56 50 78 88 56M12 24 50 46 88 24', // chevrons
  'M30 17V83M50 6V94M70 17V83', // pales
  'M12 34H88M12 50H88M12 66H88', // bars
  'M50 20 76 50 50 80 24 50ZM50 34 64 50 50 66 36 50Z', // lozenges
  'M12 72 50 50 88 72M12 28 50 50 88 28', // saltire
] as const

const hash = (s: string): number => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7)

export const engineColor = (engine: EngineId): string => `var(--engine-${engine})`

/** A unit's coat of arms: rim in the engine's colour, field derived from its id so it stays put. */
export function Crest({ id, name, engine, size = 56 }: { id: string; name: string; engine: EngineId; size?: number }) {
  const color = engineColor(engine)
  const letter = name.trim().charAt(0).toUpperCase() || '?'
  return (
    <svg className="crest" width={size} height={size} viewBox="0 0 100 100" aria-hidden="true">
      <path d="M50 3 91 26.5V73.5L50 97 9 73.5V26.5Z" fill="var(--ink-950)" stroke={color} strokeWidth="4" />
      <path d={FIELDS[hash(id) % FIELDS.length]} stroke={color} strokeOpacity="0.4" strokeWidth="4" fill="none" />
      <path d="M50 11 84 30.5V69.5L50 89 16 69.5V30.5Z" fill="none" stroke="var(--brass-400)" strokeOpacity="0.6" strokeWidth="1.5" />
      <circle cx="50" cy="50" r="23" fill="var(--ink-900)" stroke={color} strokeWidth="2" />
      <text x="50" y="62.5" textAnchor="middle" fontFamily="var(--font-display)" fontWeight="600" fontSize="35" fill="var(--ivory)">{letter}</text>
    </svg>
  )
}

/** The engine's own mark: one plain shape each, so they can be told apart without colour. */
export function EngineMark({ engine, size = 14 }: { engine: EngineId; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke={engineColor(engine)} strokeWidth="1.8" aria-hidden="true" style={{ flex: 'none' }}>
      {engine === 'claude' && <path d="M2 13 8 3l6 10M5.5 13 8 8.5 10.5 13" />}
      {engine === 'codex' && <path d="M8 1.5 13.6 4.75v6.5L8 14.5 2.4 11.25v-6.5ZM8 5v6" />}
      {engine === 'sim' && <circle cx="8" cy="8" r="5.5" strokeDasharray="2.5 2" />}
    </svg>
  )
}
