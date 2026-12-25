import type { ImageInput } from '@shared/types'

const TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const

export const imageUrl = (image: ImageInput): string => `data:${image.mediaType};base64,${image.data}`

export const imageFiles = (list: FileList | undefined | null): File[] =>
  [...(list ?? [])].filter((f) => (TYPES as readonly string[]).includes(f.type))

export async function readImage(file: File): Promise<ImageInput> {
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error ?? new Error(`Could not read ${file.name}`))
    reader.readAsDataURL(file)
  })
  return { mediaType: file.type as ImageInput['mediaType'], data: url.slice(url.indexOf(',') + 1), name: file.name }
}
