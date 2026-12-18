import { act, fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { PluginConfigField } from "@/lib/plugin-types"
const tauri = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }))
import { ProviderConnectionPage } from "@/pages/provider-connection"
import { useAppUiStore } from "@/stores/app-ui-store"

beforeEach(() => {
  tauri.invoke.mockReset()
  tauri.invoke.mockImplementation((command) => command === "get_provider_config" ? Promise.resolve({ values: {} }) : Promise.resolve())
  useAppUiStore.getState().resetState()
})

describe("New Provider Connection Routing", () => {
  it.each(["保存并检查", "清除 API Key"])("requires a fresh view after an external key change on %s", async (action) => {
    const id = "deepseek"
    const onCheck = vi.fn()
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const fields: PluginConfigField[] = [{ id: "apiKey", type: "secret", label: "API Key", options: [] }]
    const view = (revision: string, hint: string) => ({ revision, values: { apiKey: { type: "secret", configured: true, hint } } })
    tauri.invoke.mockResolvedValueOnce(view("first", "...1111")).mockRejectedValueOnce("provider_config_changed")
      .mockResolvedValueOnce(view("second", "...2222")).mockResolvedValueOnce(undefined).mockResolvedValueOnce({ values: {} })
    useAppUiStore.getState().openConnection(id, "config")
    render(<ProviderConnectionPage plugin={{ id, name: id, enabled: true, config: { fields } }} onCheck={onCheck} onAccountChangeRefresh={vi.fn()} />)
    await screen.findByPlaceholderText("已保存 ...1111")
    fireEvent.click(screen.getByRole("button", { name: action }))
    expect(await screen.findByRole("alert")).toHaveTextContent("连接设置已更改")
    expect(tauri.invoke.mock.calls[1][1].expectedRevision).toBe("first")
    expect(onCheck).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "重新读取配置" }))
    await screen.findByPlaceholderText("已保存 ...2222")
    expect(tauri.invoke).toHaveBeenCalledTimes(3)
    fireEvent.click(screen.getByRole("button", { name: "清除 API Key" }))
    await screen.findByText("连接成功")
    expect(tauri.invoke).toHaveBeenCalledWith("delete_provider_config_field", { pluginId: id, fieldId: "apiKey", expectedRevision: "second" })
    error.mockRestore()
  })

  it("uses Meta authorization even when native credentials are declared in the manifest", async () => {
    useAppUiStore.getState().openConnection("muse", "config", "accessToken")
    const fields: PluginConfigField[] = [{ id: "accessToken", type: "secret", label: "Access Token", options: [] }]
    render(<ProviderConnectionPage plugin={{ id: "muse", name: "Muse Code", enabled: false, config: { fields } }} onCheck={vi.fn()} onAccountChangeRefresh={vi.fn()} />)
    await act(async () => {})
    expect(screen.getByRole("button", { name: "连接 Meta 账号" })).toBeVisible()
    expect(screen.queryByLabelText("Access Token")).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "保存并检查" })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "返回" }))
    expect(useAppUiStore.getState().connection).toBeNull()
  })
  it.each(["claude-platform", "workbuddy", "trae-cn", "litellm", "siliconflow"])("keeps %s on the existing masked configuration flow", async (id) => {
    useAppUiStore.getState().openConnection(id, "config")
    const fields: PluginConfigField[] = [{ id: "apiKey", type: "secret", label: "API Key", options: [], required: true }]
    render(<ProviderConnectionPage plugin={{ id, name: id, enabled: false, config: { fields } }} onCheck={vi.fn()} onAccountChangeRefresh={vi.fn()} />)
    await act(async () => {})
    expect(screen.getByLabelText("API Key")).toHaveAttribute("type", "password")
    expect(screen.getByRole("button", { name: "保存并检查" })).toBeDisabled()
    expect(screen.queryByRole("button", { name: "连接 Meta 账号" })).not.toBeInTheDocument()
    expect(tauri.invoke).toHaveBeenCalledWith("get_provider_config", { pluginId: id })
    expect(tauri.invoke).not.toHaveBeenCalledWith("start_muse_login")
  })
})
