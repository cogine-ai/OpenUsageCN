import { Image } from "@tauri-apps/api/image"
import { escapeXmlText, rasterizeSvgToRgba } from "@/lib/tray-bars-icon"
import { MAX_TRAY_PINS } from "@/lib/tray-pins"

export type TrayPinReading = {
  providerId: string
  iconUrl: string
  label: string
  text: string
}

function brand(iconUrl: string, x: number, y: number, size: number): string {
  // Manifest icons arrive as embedded SVGs. Never load an external resource in the preview.
  if (/^data:image\/svg\+xml;base64,[A-Za-z0-9+/]+={0,2}$/.test(iconUrl)) {
    return `<image x="${x}" y="${y}" width="${size}" height="${size}" href="${iconUrl}" preserveAspectRatio="xMidYMid meet"/>`
  }
  const stroke = Math.max(1, Math.round(size * 0.14))
  return `<circle cx="${x + size / 2}" cy="${y + size / 2}" r="${(size - stroke) / 2}" fill="none" stroke="black" stroke-width="${stroke}"/>`
}

function valueWidth(text: string, fontSize: number): number {
  // In the system font a percent sign needs a full em, while punctuation takes half a digit.
  let em = 0
  for (const char of text) {
    if (char === "%" || char === "—") em += 1.03
    else if (char === "." || char === ",") em += 0.35
    else em += 0.67
  }
  return Math.ceil(em * fontSize)
}

function compose(readings: TrayPinReading[], height: number) {
  const parts: string[] = []
  const unit = height / 18
  const pad = Math.round(unit)
  const single = readings.length === 1
  const rowHeight = single ? height : height / 2
  const fontSize = Math.round((single ? 13 : 9) * unit)
  let right = pad
  for (let start = 0; start < Math.min(readings.length, MAX_TRAY_PINS); start += 2) {
    const column = readings.slice(start, start + 2)
    const shared = single || column[0].providerId === column[1]?.providerId
    const iconSize = Math.round((shared ? 16 : 8) * unit)
    const iconX = right + (start === 0 ? 0 : Math.round(4 * unit))
    const textX = iconX + iconSize + Math.round(2 * unit)
    for (const [index, reading] of column.entries()) {
      const center = (index + 0.5) * rowHeight
      if (index === 0 || !shared) {
        const iconY = Math.round((shared ? height / 2 : center) - iconSize / 2)
        parts.push(brand(reading.iconUrl, iconX, iconY, iconSize))
      }
      const textY = Math.round(center + fontSize * 0.35)
      // An incomplete balance would be misleading. Use the unavailable mark instead of truncating.
      const value = reading.text.trim()
      const text = value && value.length <= 16 ? value : "–"
      parts.push(`<text x="${textX}" y="${textY}">${escapeXmlText(text)}</text>`)
      right = Math.max(right, textX + valueWidth(text, fontSize))
    }
  }
  const width = Math.max(height, right + pad)
  const svg = `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg" fill="black" font-family="-apple-system,BlinkMacSystemFont,'SF Pro Text',sans-serif" font-weight="700" font-size="${fontSize}">${parts.join("")}</svg>`
  return { svg, width, height }
}

export function buildTrayPinsSvg(readings: TrayPinReading[], sizePx: number): string {
  return compose(readings, sizePx).svg
}

export async function renderTrayPinsIcon(readings: TrayPinReading[], sizePx: number): Promise<Image> {
  const { svg, width, height } = compose(readings, sizePx)
  const rgba = await rasterizeSvgToRgba(svg, width, height)
  return Image.new(rgba, width, height)
}
