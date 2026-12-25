import { createController } from './controller'
import { createRecorder } from './recorder'
import { createSpeaker } from './speaker'
import { createTranscriber } from './transcriber'
import type { VoiceController, VoiceHost } from './types'

export { interpret } from './interpret'
export { DEFAULT_MODEL } from './controller'
export { chooseVoice } from './speaker'
export { speakable } from './speakable'
export type * from './types'

/** Touches neither the microphone nor the network until the first press. */
export function createVoiceController(host: VoiceHost): VoiceController {
  return createController(host, { recorder: createRecorder(), transcriber: createTranscriber(), createSpeaker })
}
