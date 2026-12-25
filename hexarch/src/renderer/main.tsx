import '@fontsource/josefin-sans/latin-400.css'
import '@fontsource/josefin-sans/latin-600.css'
import '@fontsource/josefin-sans/latin-ext-600.css'
import '@fontsource/alegreya-sans/400.css'
import '@fontsource/alegreya-sans/400-italic.css'
import '@fontsource/alegreya-sans/500.css'
import '@fontsource/alegreya-sans/700.css'
import '@fontsource/jetbrains-mono/latin-400.css'
import '@fontsource/jetbrains-mono/latin-ext-400.css'
import '@fontsource/jetbrains-mono/latin-700.css'
import './theme.css'
import './hud/ui/base.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './hud/App'
import { connect, perform, services, useRealm } from './store'
import { createVoiceController } from './voice'

services.voice = createVoiceController({
  context: () => {
    const { snapshot, selectedUnitId, focused } = useRealm.getState()
    if (!snapshot) throw new Error('Hexarch is still loading.')
    return { snapshot, selectedUnitId, focusedLoopId: focused?.loop.id }
  },
  settings: () =>
    useRealm.getState().snapshot?.settings.voice ?? { speakLoops: false, rate: 1, model: '', readBackMs: 2500 },
  perform: (intent) => void perform(intent),
})

connect()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
