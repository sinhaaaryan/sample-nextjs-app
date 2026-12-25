import { Menu, type MenuItemConstructorOptions } from 'electron'
import type { MenuItem } from '@shared/api'

export function installMenu(options: { dev: boolean; onItem(item: MenuItem): void; onRevealLog(): void }): void {
  const item = (id: MenuItem, label: string, accelerator: string): MenuItemConstructorOptions => ({
    id, label, accelerator, click: () => options.onItem(id),
  })
  const separator: MenuItemConstructorOptions = { type: 'separator' }
  const mac = process.platform === 'darwin'

  const template: MenuItemConstructorOptions[] = [
    {
      label: 'Hexarch',
      submenu: [
        { role: 'about' },
        separator,
        item('settings', 'Settings…', 'CmdOrCtrl+,'),
        separator,
        ...(mac ? ([{ role: 'services' }, separator, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, separator] as const) : []),
        { role: 'quit' },
      ],
    },
    {
      label: 'File',
      submenu: [
        item('new-unit', 'New Unit…', 'CmdOrCtrl+N'),
        item('found-city', 'Found City…', 'CmdOrCtrl+Shift+N'),
        separator,
        { role: 'close' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'Turn',
      submenu: [
        item('next-loop', 'Next Open Loop', 'CmdOrCtrl+J'),
        item('end-turn', 'End Turn', 'CmdOrCtrl+E'),
        separator,
        item('palette', 'Command Bar', 'CmdOrCtrl+K'),
      ],
    },
    {
      label: 'View',
      submenu: [
        item('overview', 'Overview', 'CmdOrCtrl+Shift+O'),
        item('ledger', 'Ledger', 'CmdOrCtrl+L'),
        separator,
        { role: 'togglefullscreen' },
        ...(options.dev ? ([separator, { role: 'reload' }, { role: 'toggleDevTools' }] as const) : []),
      ],
    },
    { role: 'windowMenu' },
    { role: 'help', submenu: [{ label: 'Show Log File', click: options.onRevealLog }] },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
