// Runs on the audio thread. Plain JavaScript because it is served as is, outside the bundle.
const CHUNK = 320 // 20 ms at 16 kHz

class Capture extends AudioWorkletProcessor {
  constructor() {
    super()
    this.chunk = new Float32Array(CHUNK)
    this.filled = 0
  }

  process([input]) {
    const samples = input?.[0]
    if (!samples) return true
    for (const sample of samples) {
      this.chunk[this.filled++] = sample
      if (this.filled === CHUNK) {
        this.port.postMessage(this.chunk, [this.chunk.buffer])
        this.chunk = new Float32Array(CHUNK)
        this.filled = 0
      }
    }
    return true
  }
}

registerProcessor('capture', Capture)
