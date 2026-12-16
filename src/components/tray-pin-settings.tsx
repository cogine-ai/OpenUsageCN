import { ArrowDown, ArrowUp, X } from "lucide-react"
import { arrayMove } from "@dnd-kit/sortable"
import { Button } from "@/components/ui/button"
import type { TrayPinSettings } from "@/hooks/app/use-tray-pins"
import { MAX_TRAY_PINS, samePin } from "@/lib/tray-pins"
import { buildTrayPinsSvg } from "@/lib/tray-pins-icon"

export function TrayPinControls({ settings }: { settings: TrayPinSettings }) {
  const { pins, options, readings, busy, error, change } = settings
  const remaining = options.filter((opt) => !pins.some((pin) => samePin(pin, opt)))
  return (
    <div className="mt-3 space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-sm font-medium">固定指标</span>
        {pins.length > 0 && (
          <Button variant="ghost" size="sm" className="h-6 text-xs" disabled={busy} onClick={() => change([])}>
            恢复自动显示
          </Button>
        )}
      </div>
      {pins.length > 0 && (
        <div className="rounded-lg bg-muted/50 p-1.5">
          <div className="flex items-center justify-center py-2">
            <img className="h-6 max-w-full dark:invert" alt="固定指标预览"
              src={"data:image/svg+xml;charset=utf-8," + encodeURIComponent(buildTrayPinsSvg(readings, 36))} />
          </div>
          {readings.map(({providerId, label, text}, index) => (
            <div key={providerId + label} className="flex items-center gap-1 pl-1 text-xs">
              <span className="flex-1 truncate" title={label}>{label}</span>
              <span className="tabular-nums">{text}</span>
              <Button variant="ghost" size="sm" className="size-7 p-0" aria-label={"上移 " + label}
                disabled={busy || index === 0} onClick={() => change(arrayMove(pins, index, index - 1))}>
                <ArrowUp className="size-3.5" />
              </Button>
              <Button variant="ghost" size="sm" className="size-7 p-0" aria-label={"下移 " + label}
                disabled={busy || index === pins.length - 1} onClick={() => change(arrayMove(pins, index, index + 1))}>
                <ArrowDown className="size-3.5" />
              </Button>
              <Button variant="ghost" size="sm" className="size-7 p-0" aria-label={"取消固定 " + label}
                disabled={busy} onClick={() => change(pins.filter((_, i) => i !== index))}>
                <X className="size-3.5" />
              </Button>
            </div>
          ))}
        </div>
      )}
      {pins.length < MAX_TRAY_PINS && (
        <select aria-label="添加固定指标" value="" disabled={busy || !remaining.length}
          className="h-8 w-full rounded-md border bg-background px-2 text-sm disabled:opacity-60"
          onChange={(event) => {
            const option = remaining[Number(event.target.value)]
            if (event.target.value && option) void change([...pins, option])
          }}>
          <option value="" disabled>{remaining.length ? "添加固定指标…" : "暂无可添加的指标"}</option>
          {remaining.map((option, index) => (
            <option key={option.title} value={index}>{option.title}</option>
          ))}
        </select>
      )}
      <p className="text-xs text-muted-foreground">最多固定 4 项，切换页面时保持显示。{pins.length ? "缺少读数时显示短横线。" : ""}</p>
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
  )
}
