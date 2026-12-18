import { ANTIGRAVITY_CLI } from "@/lib/manual-usage"
import { getPluginRecovery } from "@/lib/plugin-recovery"
import { useState } from "react"
import { openUrl } from "@tauri-apps/plugin-opener"
import { ArrowLeft, CheckCircle2, Clipboard, LoaderCircle } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ProviderConfigFields } from "@/components/provider-config-fields"
import { ProviderAccountControls } from "@/components/provider-account-controls"
import { useAppUiStore } from "@/stores/app-ui-store"
import type { SettingsPluginConfig } from "@/components/settings-plugin-item"
import { MuseConnection } from "@/components/muse-connection"
import { OllamaAccountsPage } from "@/pages/ollama-accounts"
import { isKiroCliLoginError } from "@/lib/plugin-recovery"
import { checkOllamaLegacyConnection, getOllamaAccounts } from "@/lib/ollama-accounts"

const LOCAL_STEPS: Record<string, { command?: string; step: string }> = {
  [ANTIGRAVITY_CLI]: { command: "agy", step: "在终端打开 Antigravity CLI（v1.5.22 或更新版本），按提示登录订阅账号。启用后，只有单独检查连接或刷新此服务商时才会读取额度。" },
  claude: { command: "claude", step: "在终端打开 Claude Code，输入 /login 完成登录。" },
  codex: { command: "codex login", step: "在终端完成 Codex 登录。" },
  kimi: { command: "kimi login", step: "在终端完成 Kimi 登录。" },
  factory: { command: "droid", step: "在终端打开 Droid，按提示登录。" },
  "opencode-go": { command: "opencode", step: "在 OpenCode 中连接 Go 账号。" },
  copilot: { command: "gh auth login", step: "在终端完成 GitHub 登录。" },
  grok: { command: "grok login", step: "在终端完成 Grok 登录。" },
  gemini: { command: "gemini", step: "在 Gemini CLI 中按提示完成登录。" },
  kiro: { step: "在 Kiro 中重新登录。" },
  amp: { step: "在 Amp Code 中重新登录。" },
  perplexity: { step: "在 Perplexity 应用中重新登录。" },
  cursor: { step: "在 Cursor 中登录，然后重新检查本机账号。" },
}

/** Shows the local login or access step and verifies it with a real provider check. */
function LocalConnection({ plugin, error, onCheck }: { plugin: SettingsPluginConfig; error?: string | null; onCheck: (id: string) => Promise<void> }) {
  const [phase, setPhase] = useState<"idle" | "checking" | "done">("idle")
  const [failure, setFailure] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const isAntigravity = plugin.id === ANTIGRAVITY_CLI
  const localPermission = /credentials could not be read|EACCES|(?:file|keychain|local).*permission/i.test(error ?? "")
  const accountPermission = !localPermission && /subscription|HTTP\s*403|forbidden|access denied/i.test(error ?? "")
  const accountLink = plugin.links?.find((link) => /^https:\/\//.test(link.url) && /billing|usage|account|console|dashboard/i.test(link.url))
  const fileStorage = plugin.id === "codex" && /Windows requires Codex file storage/i.test(error ?? "")
  const steps = plugin.id === "kiro" && isKiroCliLoginError(error ?? "")
    ? { command: "kiro-cli login", step: "在终端完成 Kiro CLI 登录，然后重新检查连接。" }
    : LOCAL_STEPS[plugin.id]
  /** Reports a connection only after the supplied verification completes. */
  const check = async () => {
    setPhase("checking"); setFailure(null)
    try { await onCheck(plugin.id); setPhase("done") } catch (err) { console.error("Failed to check local connection:", err); setPhase("idle"); setFailure(isAntigravity ? getPluginRecovery(String(err), plugin.id).advice : "尚未连上，请检查登录和读取权限后重试。") }
  }
  /** Copies the displayed login command without executing it. */
  const copy = async () => {
    try { await navigator.clipboard.writeText(steps!.command!); setCopied(true) } catch (err) { console.error("Failed to copy login command:", err); setFailure("无法复制，请手动输入命令。") }
  }
  return <div className="space-y-4">
    <p className="text-sm leading-relaxed">{accountPermission ? "在服务商控制台检查当前账号的订阅和访问权限，然后检查连接。" : localPermission ? "允许 OpenUsageCN 读取本机登录文件或钥匙串，再检查连接。" : steps?.step ?? "在服务商应用完成登录或设置凭据，然后检查连接。"}</p>
    {fileStorage && <p className="select-text text-sm">先在 Codex 的 config.toml 设置 <code>cli_auth_credentials_store = "file"</code>。</p>}
    {accountPermission && accountLink && <Button variant="outline" className="w-full" onClick={() => void openUrl(accountLink.url).catch((cause) => { console.error("Failed to open account page:", cause); setFailure("无法打开服务商页面。") })}>打开服务商控制台</Button>}
    {!localPermission && !accountPermission && steps?.command && <div className="flex items-center justify-between rounded-lg border bg-muted/30 p-3"><code className="select-text text-sm">{steps.command}</code><Button variant="ghost" size="icon-sm" aria-label={copied ? "已复制" : "复制登录命令"} onClick={() => void copy()}>{copied ? <CheckCircle2 className="size-4" /> : <Clipboard className="size-4" />}</Button></div>}
    {isAntigravity && !plugin.enabled ? <p className="text-xs text-muted-foreground">请先返回设置，启用 Antigravity。</p> :
    <Button className="h-10 w-full" disabled={phase === "checking"} onClick={() => void check()}>{phase === "checking" && <LoaderCircle className="size-4 animate-spin" />}{phase === "checking" ? "正在检查连接" : isAntigravity ? "检查连接并读取额度" : "检查连接"}</Button>}
    <div role="status" className="text-xs">{phase === "done" ? "连接成功" : failure && <span role="alert" className="text-destructive">{failure}</span>}</div>
  </div>
}

/** Hosts the selected connection method without changing the provider's enable switch. */
export function ProviderConnectionPage({ plugin, error, onCheck, onAccountChangeRefresh, onAuthorizeCursorDesktop }: {
  plugin: SettingsPluginConfig | null
  error?: string | null
  onCheck: (id: string) => Promise<void>
  onAccountChangeRefresh: (id: string) => void
  onAuthorizeCursorDesktop?: () => Promise<void>
}) {
  const { connection, closeConnection, openConnection } = useAppUiStore()
  if (!connection || !plugin) return <Button variant="ghost" onClick={closeConnection}><ArrowLeft className="size-4" />返回</Button>
  if (plugin.id === "muse") return <MuseConnection onBack={closeConnection} onSaved={onCheck} />
  if (plugin.id === "ollama") {
    return <OllamaAccountsPage
      initialScreen="keys"
      onBack={closeConnection}
      onPrimaryChange={() => onAccountChangeRefresh("ollama")}
      legacyConfiguration={plugin.config ? <ProviderConfigFields
        pluginId="ollama"
        fields={plugin.config.fields}
        focusField={connection.focusField}
        onSaved={async () => {
          const current = await getOllamaAccounts()
          if (current.primary.mode === "legacy") onAccountChangeRefresh("ollama")
          await checkOllamaLegacyConnection()
        }}
      /> : undefined}
    />
  }
  return <div className="space-y-5 py-3">
    <div className="flex items-center gap-2"><Button variant="ghost" size="icon-sm" aria-label="返回" onClick={closeConnection}><ArrowLeft className="size-4" /></Button><h2 className="min-w-0 truncate text-base font-semibold">{plugin.name} · {connection.kind === "accounts" ? "账号" : "连接"}</h2></div>
    {connection.kind === "config" && plugin.config ? <ProviderConfigFields key={plugin.id} pluginId={plugin.id} fields={plugin.config.fields} focusField={connection.focusField} onSaved={onCheck} /> : connection.kind === "accounts" && plugin.accountSupport ? (
      <ProviderAccountControls
        key={plugin.id}
        providerId={plugin.id}
        browserBinding={plugin.accountSupport.browserBinding}
        modelHistory={false}
        standalone
        onOpenLocalLogin={() => openConnection(plugin.id, "local")}
        onAccountChangeRefresh={() => onAccountChangeRefresh(plugin.id)}
        onAuthorizeCursorDesktop={onAuthorizeCursorDesktop}
        onRefreshCursor={plugin.id === "cursor" ? () => onCheck(plugin.id) : undefined}
      />
    ) : <LocalConnection key={plugin.id} plugin={plugin} error={error} onCheck={onCheck} />}
  </div>
}
