// Downscale a picked image to a small square data URL for an agent's avatar. The server caps the
// stored string (MAX_AVATAR_CHARS, 60k chars), so this aims well under it.
export async function imageToAvatar(file: File, size = 128): Promise<string> {
  if (!file.type.startsWith('image/')) throw new Error('Pick an image file')
  const url = URL.createObjectURL(file)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('Could not read that image'))
      el.src = url
    })
    const canvas = document.createElement('canvas')
    canvas.width = size
    canvas.height = size
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Canvas unavailable')
    // Centre-crop to a square.
    const side = Math.min(img.naturalWidth, img.naturalHeight)
    ctx.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, size, size)
    for (const quality of [0.85, 0.7, 0.5]) {
      const data = canvas.toDataURL('image/webp', quality)
      if (data.startsWith('data:image/webp') && data.length < 55_000) return data
    }
    const png = canvas.toDataURL('image/jpeg', 0.6)
    if (png.length < 55_000) return png
    throw new Error('That image is too detailed to store; try a simpler one')
  } finally {
    URL.revokeObjectURL(url)
  }
}
