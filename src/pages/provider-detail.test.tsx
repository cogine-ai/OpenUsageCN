import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: tauri.invoke,
}))

vi.mock("@tauri-apps/api/event", () => ({
  listen: tauri.listen,
}))

import { ProviderDetailPage } from "@/pages/provider-detail"
import { ProviderConnectionPage } from "@/pages/provider-connection"
import { useAppUiStore } from "@/stores/app-ui-store"

describe("ProviderDetailPage", () => {
  beforeEach(() => {
    tauri.invoke.mockReset()
    tauri.listen.mockReset()
    tauri.listen.mockResolvedValue(vi.fn())
    useAppUiStore.getState().resetState()
  })

  it("shows not found when plugin missing", () => {
    render(<ProviderDetailPage plugin={null} displayMode="used" resetTimerDisplayMode="relative" />)
    expect(screen.getByText("未找到服务商")).toBeInTheDocument()
  })

  it("renders ProviderCard with all scope when plugin present", async () => {
    render(
      <ProviderDetailPage
        displayMode="used"
        resetTimerDisplayMode="relative"
        plugin={{
          meta: { id: "a", name: "Alpha", iconUrl: "", lines: [] },
          data: { providerId: "a", displayName: "Alpha", iconUrl: "", lines: [] },
          loading: false,
          error: null,
          lastManualRefreshAt: null,
          lastUpdatedAt: null,
        }}
      />
    )
    expect(screen.getAllByText("Alpha").length).toBeGreaterThan(0)
  })

  it("renders when plugin data is null (still shows provider name)", () => {
    render(
      <ProviderDetailPage
        displayMode="used"
        resetTimerDisplayMode="relative"
        plugin={{
          meta: { id: "a", name: "Alpha", iconUrl: "", lines: [] },
          data: null,
          loading: false,
          error: null,
          lastManualRefreshAt: null,
          lastUpdatedAt: null,
        }}
      />
    )
    expect(screen.getAllByText("Alpha").length).toBeGreaterThan(0)
    expect(screen.queryByRole("heading", { name: "账号" })).not.toBeInTheDocument()
  })

  it("renders quick links when provided by plugin meta", () => {
    render(
      <ProviderDetailPage
        displayMode="used"
        resetTimerDisplayMode="relative"
        plugin={{
          meta: {
            id: "a",
            name: "Alpha",
            iconUrl: "",
            lines: [],
            links: [{ label: "Status", url: "https://status.example.com" }],
          },
          data: null,
          loading: false,
          error: null,
          lastManualRefreshAt: null,
          lastUpdatedAt: null,
        }}
      />
    )
    expect(screen.getByRole("button", { name: /status/i })).toBeInTheDocument()
  })

  it("opens account management while retaining active-account model history on Cursor detail", async () => {
    tauri.invoke.mockImplementation((command: string) => {
      if (command === "get_provider_account_view") {
        return Promise.resolve({
          providerId: "cursor",
          selection: { mode: "auto" },
          activeAccountId: "account-1",
          accounts: [],
        })
      }
      if (command === "get_cursor_history_snapshot") return Promise.resolve(null)
      if (command === "refresh_cursor_history") {
        return Promise.resolve({ snapshot: null, stale: false })
      }
      throw new Error(`Unexpected command: ${command}`)
    })

    render(
      <ProviderDetailPage
        displayMode="used"
        resetTimerDisplayMode="relative"
        plugin={{
          meta: {
            id: "cursor",
            name: "Cursor",
            iconUrl: "",
            lines: [],
            accountSupport: {
              localDiscovery: true,
              browserBinding: true,
              modelHistory: true,
            },
          },
          data: null,
          loading: false,
          error: null,
          lastManualRefreshAt: null,
          lastUpdatedAt: null,
        }}
      />
    )

    expect(
      await screen.findByRole("heading", { name: "账号" })
    ).toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "账号" }))
    expect(useAppUiStore.getState().connection).toEqual({ providerId: "cursor", kind: "accounts" })
    expect(screen.queryByRole("button", { name: "添加账号" })).not.toBeInTheDocument()
    expect(await screen.findByRole("heading", { name: "Model Usage" })).toBeInTheDocument()
  })

  it("refreshes the provider quota after the active account changes", async () => {
    const initialView = {
      providerId: "cursor",
      selection: { mode: "pinned", accountId: "account-1" },
      activeAccountId: "account-1",
      accounts: [
        {
          accountId: "account-1",
          label: "Work",
          connectionKinds: ["desktop"],
          connections: [],
          selected: true,
          stale: false,
        },
        {
          accountId: "account-2",
          label: "Personal",
          connectionKinds: ["desktop"],
          connections: [],
          selected: false,
          stale: false,
        },
      ],
    }
    tauri.invoke.mockImplementation((command: string) => {
      if (command === "get_provider_account_view") return Promise.resolve(initialView)
      if (command === "perform_provider_account_operation") return Promise.resolve({
        operationId: "operation-select",
        status: "succeeded",
        sourceOutcomes: [],
        view: {
          ...initialView,
          selection: { mode: "pinned", accountId: "account-2" },
          activeAccountId: "account-2",
        },
      })
      throw new Error(`Unexpected command: ${command}`)
    })
    const onRetry = vi.fn()
    const onAccountChangeRefresh = vi.fn()
    const user = userEvent.setup()

    const detail = render(
      <ProviderDetailPage
        displayMode="used"
        resetTimerDisplayMode="relative"
        onRetry={onRetry}
        onAccountChangeRefresh={onAccountChangeRefresh}
        plugin={{
          meta: {
            id: "cursor",
            name: "Cursor",
            iconUrl: "",
            lines: [],
            accountSupport: {
              localDiscovery: true,
              browserBinding: false,
              modelHistory: false,
            },
          },
          data: null,
          loading: false,
          error: null,
          lastManualRefreshAt: null,
          lastUpdatedAt: null,
        }}
      />
    )

    await user.click(screen.getByRole("button", { name: "账号" }))
    expect(useAppUiStore.getState().connection).toEqual({ providerId: "cursor", kind: "accounts" })
    detail.unmount()
    render(<ProviderConnectionPage
      plugin={{ id: "cursor", name: "Cursor", enabled: true, accountSupport: { localDiscovery: true, browserBinding: false, modelHistory: false } }}
      onCheck={vi.fn()} onAccountChangeRefresh={onAccountChangeRefresh}
    />)
    await user.click(await screen.findByRole("radio", { name: /Personal/i }))

    await waitFor(() => expect(onAccountChangeRefresh).toHaveBeenCalledTimes(1))
    expect(onRetry).not.toHaveBeenCalled()
  })
})

it("keeps DeepSeek API keys balance-only and offers reports only for a platform connection", async () => {
  const base = {
    meta: { id: "deepseek", name: "DeepSeek", iconUrl: "", lines: [], primaryCandidates: [] },
    loading: false, error: null, lastManualRefreshAt: null, lastUpdatedAt: 15,
  }
  const view = (plan: string) => <ProviderDetailPage displayMode="left" resetTimerDisplayMode="relative"
    plugin={{ ...base, data: {providerId: "deepseek", displayName: "DeepSeek", plan, iconUrl: "", lines: []} }} />
  const {rerender} = render(view("API Key"))
  expect(screen.queryByRole("button", {name: "加载用量历史"})).not.toBeInTheDocument()
  await userEvent.click(screen.getByRole("button", {name: "连接 DeepSeek 开放平台"}))
  expect(useAppUiStore.getState().connection).toEqual({providerId:"deepseek", kind:"config", focusField:"platformToken"})
  rerender(view("Platform"))
  expect(screen.getByRole("button", {name: "加载用量历史"})).toBeEnabled()
  expect(screen.queryByRole("button", {name: "连接 DeepSeek 开放平台"})).not.toBeInTheDocument()
  expect(tauri.invoke).not.toHaveBeenCalledWith("refresh_provider_reports", expect.anything())
})

it("requires enabling Antigravity before a deliberate connection check", async () => {
  const onCheck = vi.fn().mockResolvedValue(undefined)
  const view = (enabled: boolean) => <ProviderConnectionPage
    plugin={{id: "antigravity-cli", name: "Antigravity", enabled}} onCheck={onCheck} onAccountChangeRefresh={vi.fn()} />
  useAppUiStore.getState().openConnection("antigravity-cli", "local")
  const {rerender} = render(view(false))
  expect(screen.getByText(/请先返回设置/)).toBeVisible()
  expect(screen.queryByRole("button", {name: "检查连接并读取额度"})).toBeNull()
  rerender(view(true))
  expect(onCheck).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole("button", {name:"检查连接并读取额度"}))
  expect(onCheck).toHaveBeenCalledExactlyOnceWith("antigravity-cli")
  expect(await screen.findByText("连接成功")).toBeInTheDocument()
})
