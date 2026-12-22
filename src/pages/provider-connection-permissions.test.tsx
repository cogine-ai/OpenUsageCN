import { fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { ProviderConnectionPage } from "@/pages/provider-connection"
import { useAppUiStore } from "@/stores/app-ui-store"

const openUrl = vi.hoisted(() => vi.fn(() => Promise.resolve()))

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl,
}))

const claudePlugin = {
  id: "claude",
  name: "Claude",
  enabled: true,
  links: [{ label: "Usage", url: "https://console.anthropic.com/settings/billing" }],
}

const codexPlugin = {
  id: "codex",
  name: "Codex",
  enabled: true,
}

beforeEach(() => {
  openUrl.mockClear()
  useAppUiStore.getState().resetState()
  useAppUiStore.getState().openConnection("claude", "local")
})

describe("Local Connection Permission Routing", () => {
  it.each([
    "Credentials could not be read from the local keychain.",
    "EACCES: permission denied while reading auth file",
    "Keychain permission was denied for this account.",
  ])("steers local permission failures toward file and keychain access: %s", (error) => {
    render(
      <ProviderConnectionPage
        plugin={claudePlugin}
        error={error}
        onCheck={vi.fn()}
        onAccountChangeRefresh={vi.fn()}
      />,
    )
    expect(
      screen.getByText("允许 OpenUsageCN 读取本机登录文件或钥匙串，再检查连接。"),
    ).toBeVisible()
    expect(screen.queryByRole("button", { name: "打开服务商控制台" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "复制登录命令" })).not.toBeInTheDocument()
  })

  it.each([
    "Usage request failed (HTTP 403).",
    "Access denied for this subscription.",
    "Forbidden: account cannot access usage.",
  ])("steers subscription and HTTP 403 failures toward the provider console", (error) => {
    render(
      <ProviderConnectionPage
        plugin={claudePlugin}
        error={error}
        onCheck={vi.fn()}
        onAccountChangeRefresh={vi.fn()}
      />,
    )
    expect(
      screen.getByText("在服务商控制台检查当前账号的订阅和访问权限，然后检查连接。"),
    ).toBeVisible()
    fireEvent.click(screen.getByRole("button", { name: "打开服务商控制台" }))
    expect(openUrl).toHaveBeenCalledExactlyOnceWith("https://console.anthropic.com/settings/billing")
  })

  it("shows the Codex file-storage prerequisite without hiding the login command", () => {
    useAppUiStore.getState().openConnection("codex", "local")
    render(
      <ProviderConnectionPage
        plugin={codexPlugin}
        error="Windows requires Codex file storage for local auth."
        onCheck={vi.fn()}
        onAccountChangeRefresh={vi.fn()}
      />,
    )
    expect(screen.getByText(/cli_auth_credentials_store = "file"/)).toBeVisible()
    expect(screen.getByText("codex login", { selector: "code" })).toBeVisible()
  })

  it("prioritizes local permission messaging over HTTP 403 when both patterns appear", () => {
    render(
      <ProviderConnectionPage
        plugin={claudePlugin}
        error="Credentials could not be read (HTTP 403 forbidden)."
        onCheck={vi.fn()}
        onAccountChangeRefresh={vi.fn()}
      />,
    )
    expect(
      screen.getByText("允许 OpenUsageCN 读取本机登录文件或钥匙串，再检查连接。"),
    ).toBeVisible()
    expect(screen.queryByRole("button", { name: "打开服务商控制台" })).not.toBeInTheDocument()
  })
})