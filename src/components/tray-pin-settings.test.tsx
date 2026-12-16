import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, expect, it, vi } from "vitest"
import { TrayPinControls } from "./tray-pin-settings"
import { useTrayIcon } from "@/hooks/app/use-tray-icon"
import type { PluginMeta } from "@/lib/plugin-types"

const mocks = vi.hoisted(() => ({
  storage: new Map(), setIcon: vi.fn(), setTitle: vi.fn(), save: vi.fn(), image: vi.fn(),
}))
vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: class {
    get(key: string) { return mocks.storage.get(key) }
    set(key: string, value: unknown) { mocks.storage.set(key, value) }
    save = mocks.save
  },
}))
vi.mock("@tauri-apps/api/path", () => ({resolveResource: async () => "/fake.png"}))
vi.mock("@tauri-apps/api/tray", () => ({
  TrayIcon: {getById: async () => ({ setIcon: mocks.setIcon, setTitle: mocks.setTitle, setIconAsTemplate: vi.fn() })},
}))
vi.mock("@/lib/tray-bars-icon", async (importActual) => ({
  ...await importActual<typeof import("@/lib/tray-bars-icon")>(), renderTrayBarsIcon: async () => ({}),
}))
vi.mock("@/lib/tray-pins-icon", async (importActual) => ({
  ...await importActual<typeof import("@/lib/tray-pins-icon")>(), renderTrayPinsIcon: mocks.image,
}))

const pluginsMeta: PluginMeta[] = ["Alpha", "Beta"].map(name => ({
  id: name, name, primaryCandidates: ["Session"], iconUrl: "",
  lines: [{type: "progress", label: "Session", scope: "overview"}],
}))
const pluginSettings = { order: ["Alpha", "Beta"], disabled: [] }
function Example({activeView}: {activeView: string}) {
  const { traySettingsPreview } = useTrayIcon({
    dynamicTrayIconSettings: true, nativeTrayTitle: true, activeView, pluginsMeta, pluginSettings,
    displayMode: "left", menubarIconStyle: "provider", menubarMetric: "default",
    pluginStates: { Alpha: {
      loading: false, error: null, lastUpdatedAt: 1, lastManualRefreshAt: null,
      data: { providerId: "Alpha", displayName: "Alpha", iconUrl: "", lines: [
        {type: "progress", label: "Session", used: 25, limit: 100, format: {kind: "percent"}},
      ] },
    }},
  })
  return <TrayPinControls settings={traySettingsPreview.pinSettings!} />
}

beforeEach(() => {
  mocks.storage.clear()
  mocks.image.mockResolvedValue({ close: vi.fn() })
})

it("pins, reorders, restores after restart and clears to resume the native title", async () => {
  const user = userEvent.setup()
  const first = render(<Example activeView="Alpha" />)
  const select = screen.getByLabelText("添加固定指标")
  await waitFor(() => expect(select).toBeEnabled())
  await user.selectOptions(select, "Alpha · Session")
  await user.selectOptions(select, "Beta · Session")
  await user.click(screen.getByRole("button", {name: "上移 Beta · Session"}))
  expect(mocks.storage.get("menubarPins")).toEqual([
    {providerId: "Beta", label: "Session"}, {providerId: "Alpha", label: "Session"},
  ])
  first.unmount()
  mocks.image.mockClear()
  const second = render(<Example activeView="Beta" />)
  await waitFor(() => expect(mocks.image).toHaveBeenCalledWith([
    expect.objectContaining({providerId: "Beta", text: "–"}), expect.objectContaining({providerId: "Alpha", text: "75%"}),
  ], expect.any(Number)))
  expect(mocks.setTitle).toHaveBeenLastCalledWith("")
  second.rerender(<Example activeView="Alpha" />)
  await user.click(screen.getByRole("button", {name: "取消固定 Beta · Session"}))
  await waitFor(() => expect(mocks.image.mock.calls.at(-1)?.[0]).toHaveLength(1))
  await user.click(screen.getByRole("button", {name: "恢复自动显示"}))
  expect(mocks.storage.get("menubarPins")).toEqual([])
  await waitFor(() => expect(mocks.setTitle).toHaveBeenLastCalledWith("75%"))
})
