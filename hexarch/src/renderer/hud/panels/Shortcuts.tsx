import { Screen } from '../ui/Screen'

const GROUPS: { title: string; keys: [string[], string][] }[] = [
  {
    title: 'Closing loops',
    keys: [
      [['↵'], 'Do what the turn button says'], [['Tab', 'N'], 'Next loop'], [['⇧N'], 'Previous loop'], [['1', '…', '9'], 'Pick an answer'],
      [['R'], 'Write your own answer'], [['S'], 'Snooze'], [['D'], 'See all changes'], [['⇧↵'], 'End the turn anyway'],
    ],
  },
  {
    title: 'Commanding',
    keys: [
      [['Space'], 'Hold to talk'], [['/'], 'Command bar'], [['⌘K'], 'Every command'], [['⌘J'], 'Next loop, even while typing'], [['⌘E'], 'End turn, even while typing'], [['↵'], 'Send'], [['⌘↵'], 'Send the other way: queue or steer'],
      [['⇧↵'], 'New line'], [['/'], 'At the start: commands and skills'], [['@'], 'Mention a file'],
    ],
  },
  {
    title: 'Looking around',
    keys: [
      [['C'], 'Conversation of the selected unit'], [['U', '⌘N'], 'New unit'], [['⇧⌘N'], 'Found a city'], [['F', '⇧⌘O'], 'All units'], [['L', '⌘L'], 'Ledger'], [[','], 'Settings'],
      [['0'], 'Whole map'], [['F6'], 'Next panel, then Tab inside it'], [['Esc'], 'Back out one level'], [['?'], 'This list'],
    ],
  },
]

export function Shortcuts() {
  return (
    <Screen title="Keyboard" size="wide">
      <div className="shortcut-groups">
        {GROUPS.map((g) => (
          <section key={g.title}>
            <h3 className="section-title caps">{g.title}</h3>
            <dl>{g.keys.map(([keys, what]) => <div key={what}><dt>{keys.map((k) => <kbd key={k} className="kbd">{k}</kbd>)}</dt><dd>{what}</dd></div>)}</dl>
          </section>
        ))}
      </div>
      <p className="help">Single keys do nothing while you are typing.</p>
    </Screen>
  )
}
