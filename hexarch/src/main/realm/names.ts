/**
 * Leaders, explorers and scientists. People address units by voice, so every name is easy to say, sounds
 * unlike the others, and is not a word that shows up in ordinary orders.
 */
export const NAME_POOL: readonly string[] = [
  'Ada', 'Akbar', 'Amelia', 'Babbage', 'Bolivar', 'Boudica', 'Brunel', 'Curie', 'Cyrus', 'Darwin', 'Dido',
  'Edison', 'Faraday', 'Fermi', 'Florence', 'Gagarin', 'Galileo', 'Hannibal', 'Humboldt', 'Hypatia', 'Imhotep',
  'Isabel', 'Juana', 'Kepler', 'Kublai', 'Leif', 'Lincoln', 'Livia', 'Magellan', 'Mansa', 'Mendel',
  'Moctezuma', 'Nefertiti', 'Newton', 'Nobel', 'Nzinga', 'Olga', 'Orellana', 'Pachacuti', 'Pascal', 'Pericles', 'Ramses',
  'Rosalind', 'Rumi', 'Saladin', 'Sejong', 'Shaka', 'Suleiman', 'Tamar', 'Tesla', 'Tokugawa', 'Trajan',
  'Turing', 'Tycho', 'Victoria', 'Wangari', 'Xerxes', 'Zenobia', 'Zheng',
]

const fold = (name: string): string => name.trim().toLowerCase()

export function isNameTaken(name: string, taken: Iterable<string>): boolean {
  const wanted = fold(name)
  for (const other of taken) if (fold(other) === wanted) return true
  return false
}

/** A free name. Prefers one whose first letter is not in use yet, which keeps a small army easy to tell apart. */
export function pickName(taken: Iterable<string>, random: () => number = Math.random): string {
  const used = new Set([...taken].map(fold))
  const initials = new Set([...used].map((name) => name[0]))
  for (let round = 1; ; round++) {
    const free = NAME_POOL.map((name) => (round === 1 ? name : `${name} ${round}`)).filter((name) => !used.has(fold(name)))
    const distinct = free.filter((name) => !initials.has(fold(name)[0]))
    const from = distinct.length > 0 ? distinct : free
    if (from.length > 0) return from[Math.floor(random() * from.length)]!
  }
}

/** For branch and directory names. */
export function slug(name: string): string {
  const plain = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  return plain.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'unit'
}
