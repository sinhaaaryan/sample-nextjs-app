export type Device = 'webgpu' | 'wasm'

export type ToWorker =
  | { type: 'load'; model: string; avoidGpu: boolean }
  | { type: 'transcribe'; id: number; audio: Float32Array; names: string[] }

export type FromWorker =
  /** Opening the model on this device. Sent again when the files are there and it is tried out. */
  | { type: 'starting'; device: Device }
  /** 0..1, only while downloading. */
  | { type: 'progress'; value: number }
  | { type: 'ready'; device: Device }
  | { type: 'load-failed'; device: Device; kind: 'offline' | 'download' | 'runtime'; message: string }
  | { type: 'text'; id: number; text: string }
  | { type: 'text-failed'; id: number; message: string }
