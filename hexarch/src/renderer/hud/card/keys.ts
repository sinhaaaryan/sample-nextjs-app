/** What the keyboard can do to the card on screen. Set by the card while it is mounted. */
export interface CardKeys {
  pick(n: number): void
  reply(): void
  /** Returns whether Enter was used up; otherwise it presses the turn button. */
  enter?(): boolean
  details?(): void
}

export const cardKeys: { current: CardKeys | null } = { current: null }
