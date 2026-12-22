import type { TrayPrimaryBar } from "@/lib/tray-primary-progress"

export type TraySettingsPreviewData = {
  bars: TrayPrimaryBar[]
  providerBars: TrayPrimaryBar[]
  providerIconUrl?: string
  providerText: string
}

/** Skip React state updates when tray preview fields are unchanged. */
export function isSameTraySettingsPreview(
  a: TraySettingsPreviewData,
  b: TraySettingsPreviewData,
): boolean {
  if (a.providerIconUrl !== b.providerIconUrl) return false
  if (a.providerText !== b.providerText) return false
  if (a.bars.length !== b.bars.length) return false
  if (a.providerBars.length !== b.providerBars.length) return false
  for (let i = 0; i < a.bars.length; i += 1) {
    if (a.bars[i]?.id !== b.bars[i]?.id) return false
    if (a.bars[i]?.fraction !== b.bars[i]?.fraction) return false
  }
  for (let i = 0; i < a.providerBars.length; i += 1) {
    if (a.providerBars[i]?.id !== b.providerBars[i]?.id) return false
    if (a.providerBars[i]?.fraction !== b.providerBars[i]?.fraction) return false
  }
  return true
}