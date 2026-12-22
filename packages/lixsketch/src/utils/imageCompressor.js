/**
 * Adaptive image compression utility.
 * Compresses images to reduce size while maintaining quality.
 * Uses JPEG for opaque images, PNG for transparent ones.
 */

export const MAX_DIMENSION = 1920
export const TARGET_SIZE_BYTES = 300 * 1024 // 300KB target
export const MIN_QUALITY = 0.4
const QUALITY_STEP = 0.1

/**
 * Scale dimensions proportionally so neither width nor height exceeds the limits.
 * @param {number} width
 * @param {number} height
 * @param {number} [maxWidth=MAX_DIMENSION]
 * @param {number} [maxHeight=maxWidth]
 * @returns {{ width: number, height: number }}
 */
export function fitDimensions(width, height, maxWidth = MAX_DIMENSION, maxHeight = maxWidth) {
  if (width <= 0 || height <= 0) {
    return { width: 0, height: 0 }
  }
  const scale = Math.min(1, maxWidth / width, maxHeight / height)
  if (scale >= 1) {
    return { width, height }
  }
  return {
    width: Math.max(1, Math.min(maxWidth, Math.round(width * scale))),
    height: Math.max(1, Math.min(maxHeight, Math.round(height * scale))),
  }
}

/**
 * Clamp JPEG quality to [minQuality, 1].
 * @param {number} quality
 * @param {number} [minQuality=MIN_QUALITY]
 * @returns {number}
 */
export function clampQuality(quality, minQuality = MIN_QUALITY) {
  return Math.min(1, Math.max(minQuality, quality))
}

/**
 * Step JPEG quality down by 0.1 without floating-point drift or dropping below minQuality.
 * @param {number} currentQuality
 * @param {number} [minQuality=MIN_QUALITY]
 * @returns {number}
 */
export function nextQuality(currentQuality, minQuality = MIN_QUALITY) {
  const stepped = Math.round((currentQuality - QUALITY_STEP) * 1000) / 1000
  return Math.max(minQuality, stepped)
}

/**
 * Promisified canvas.toBlob wrapper that rejects clearly when the browser yields null.
 * @param {{ toBlob: Function }} canvas
 * @param {string} mimeType
 * @param {number} [quality]
 * @returns {Promise<Blob>}
 */
export function canvasToBlob(canvas, mimeType, quality) {
  return new Promise((resolve, reject) => {
    const callback = (blob) => {
      if (!blob) {
        reject(new Error(`Failed to encode image as ${mimeType}`))
        return
      }
      resolve(blob)
    }
    if (quality === undefined) {
      canvas.toBlob(callback, mimeType)
    } else {
      canvas.toBlob(callback, mimeType, quality)
    }
  })
}

/**
 * Compress a data URL image adaptively.
 * @param {string} dataUrl - Base64 data URL of the image
 * @param {object} [options]
 * @param {number} [options.maxWidth=1920] - Max width (also caps height unless maxHeight is provided)
 * @param {number} [options.maxHeight] - Max height (defaults to maxWidth)
 * @param {number} [options.quality=0.8] - Initial JPEG quality
 * @returns {Promise<{dataUrl: string, blob: Blob, width: number, height: number, originalSize: number, compressedSize: number}>}
 */
export async function compressImage(
  dataUrl,
  { maxWidth = MAX_DIMENSION, maxHeight = maxWidth, quality = 0.8 } = {},
) {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => {
      try {
        const originalSize = Math.ceil(dataUrl.length * 0.75) // approx bytes from base64
        const { width: w, height: h } = fitDimensions(img.width, img.height, maxWidth, maxHeight)

        const canvas = document.createElement('canvas')
        canvas.width = w
        canvas.height = h
        const ctx = canvas.getContext('2d')
        ctx.drawImage(img, 0, 0, w, h)

        // Detect transparency
        const hasAlpha = detectAlpha(ctx, w, h)
        const mimeType = hasAlpha ? 'image/png' : 'image/jpeg'

        let result
        let encodeQuality
        if (mimeType === 'image/jpeg') {
          encodeQuality = clampQuality(quality)
          result = canvas.toDataURL(mimeType, encodeQuality)
          let resultSize = Math.ceil(result.length * 0.75)

          // Reduce quality iteratively if still too large
          while (resultSize > TARGET_SIZE_BYTES && encodeQuality > MIN_QUALITY) {
            encodeQuality = nextQuality(encodeQuality)
            result = canvas.toDataURL(mimeType, encodeQuality)
            resultSize = Math.ceil(result.length * 0.75)
          }
        } else {
          // PNG — just use scaled version
          result = canvas.toDataURL(mimeType)
        }

        canvasToBlob(canvas, mimeType, encodeQuality)
          .then((blob) => {
            resolve({
              dataUrl: result,
              blob,
              width: w,
              height: h,
              originalSize,
              compressedSize: blob.size,
            })
          })
          .catch(reject)
      } catch (err) {
        reject(err)
      }
    }
    img.onerror = () => reject(new Error('Failed to load image for compression'))
    img.src = dataUrl
  })
}

function detectAlpha(ctx, w, h) {
  // Sample pixels to check for transparency (check corners and center)
  const points = [
    [0, 0], [w - 1, 0], [0, h - 1], [w - 1, h - 1],
    [Math.floor(w / 2), Math.floor(h / 2)],
  ]
  for (const [x, y] of points) {
    const pixel = ctx.getImageData(x, y, 1, 1).data
    if (pixel[3] < 255) return true
  }
  // Also do a quick scan of edges
  const topRow = ctx.getImageData(0, 0, w, 1).data
  for (let i = 3; i < topRow.length; i += 16) { // sample every 4th pixel
    if (topRow[i] < 255) return true
  }
  return false
}
