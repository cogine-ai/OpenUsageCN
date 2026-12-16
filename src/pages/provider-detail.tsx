import { Button } from "@/components/ui/button"
import { useAppUiStore } from "@/stores/app-ui-store"
import { ProviderAccountControls } from "@/components/provider-account-controls"
import { ProviderCard } from "@/components/provider-card"
import { CodexUsageHistory } from "@/components/codex-usage-history"
import { ServerUsageReports } from "@/components/server-usage-reports"
import { ProviderConfigFields } from "@/components/provider-config-fields"
import { OllamaAccountsPage } from "@/pages/ollama-accounts"
import { checkOllamaLegacyConnection, getOllamaAccounts } from "@/lib/ollama-accounts"
import type { PluginDisplayState } from "@/lib/plugin-types"
import type { DisplayMode, ResetTimerDisplayMode, TimeFormatMode } from "@/lib/settings"

interface ProviderDetailPageProps {
  plugin: PluginDisplayState | null
  onRetry?: () => void
  onAccountChangeRefresh?: () => void
  displayMode: DisplayMode
  resetTimerDisplayMode: ResetTimerDisplayMode
  timeFormatMode?: TimeFormatMode
  onResetTimerDisplayModeToggle?: () => void
}

/** Combines provider usage and account controls with explicit connection repair routes. */
export function ProviderDetailPage({
  plugin,
  onRetry,
  onAccountChangeRefresh,
  displayMode,
  resetTimerDisplayMode,
  timeFormatMode = "auto",
  onResetTimerDisplayModeToggle,
}: ProviderDetailPageProps) {
  const openConnection = useAppUiStore((state) => state.openConnection)
  const initialAccount = useAppUiStore((state) => state.ollamaAccount)
  const clearAccount = useAppUiStore((state) => state.clearOllamaAccount)
  if (!plugin) {
    return (
      <div className="text-center text-muted-foreground py-8">
        未找到服务商
      </div>
    )
  }

  const usage = (
    <>
      <ProviderCard
        capabilities={plugin.meta}
        onRecovery={(recovery) => openConnection(plugin.meta.id, recovery.action === "accounts" ? "accounts" : recovery.action === "config" ? "config" : "local", recovery.focusField)}
        providerId={plugin.meta.id}
        name={plugin.meta.name}
        plan={plugin.data?.plan}
        links={plugin.meta.links}
        showSeparator={false}
        loading={plugin.loading}
        error={plugin.error}
        lines={(plugin.data?.lines ?? []).map((line) =>
          plugin.meta.id === "cursor" && line.label === "Total usage"
            ? { ...line, label: "Monthly Total" }
            : line
        )}
        skeletonLines={plugin.meta.lines.map((line) =>
          plugin.meta.id === "cursor" && line.label === "Total usage"
            ? { ...line, label: "Monthly Total" }
            : line
        )}
        statusPage={plugin.meta.statusPage}
        lastManualRefreshAt={plugin.lastManualRefreshAt}
        lastUpdatedAt={plugin.lastUpdatedAt}
        onRetry={onRetry}
        scopeFilter="all"
        displayMode={displayMode}
        resetTimerDisplayMode={resetTimerDisplayMode}
        timeFormatMode={timeFormatMode}
        onResetTimerDisplayModeToggle={onResetTimerDisplayModeToggle}
      />
      {plugin.meta.id === "codex" ? <CodexUsageHistory
        sourceRefreshing={plugin.loading} lastUpdatedAt={plugin.lastUpdatedAt}
      /> : null}
      {plugin.meta.id === "deepseek" && !plugin.loading && !plugin.error && plugin.data?.plan === "API Key" && (
        <section className="mt-4 space-y-2 rounded-lg border p-3">
          <h3 className="text-sm font-semibold">用量历史</h3>
          <p className="text-xs text-muted-foreground">API Key 仅支持余额查询。切换为平台会话后，余额与近 30 天用量均来自该平台账号。</p>
          <Button size="sm" variant="outline" onClick={() => openConnection("deepseek", "config", "platformToken")}>
            连接 DeepSeek 开放平台
          </Button>
        </section>
      )}
      {plugin.meta.id === "openrouter" || (plugin.meta.id === "deepseek" && plugin.data?.plan === "Platform" && !plugin.error) ? <ServerUsageReports
        key={`${plugin.meta.id}:${plugin.loading}:${plugin.lastUpdatedAt}`}
        providerId={plugin.meta.id}
        sourceRefreshing={plugin.loading}
      /> : null}
      {plugin.meta.accountSupport ? (
        <ProviderAccountControls
          key={plugin.meta.id}
          providerId={plugin.meta.id}
          browserBinding={plugin.meta.accountSupport.browserBinding}
          modelHistory={plugin.meta.accountSupport.modelHistory}
          onOpenConnections={() => openConnection(plugin.meta.id, "accounts")}
          onOpenLocalLogin={() => openConnection(plugin.meta.id, "local")}
          onAccountChangeRefresh={onAccountChangeRefresh}
        />
      ) : null}
    </>
  )
  if (plugin.meta.id === "ollama") {
    return <OllamaAccountsPage
      legacyConfiguration={plugin.meta.config ? <ProviderConfigFields
        pluginId="ollama"
        fields={plugin.meta.config.fields}
        onSaved={async () => {
          const current = await getOllamaAccounts()
          if (current.primary.mode === "legacy") onAccountChangeRefresh?.()
          await checkOllamaLegacyConnection()
        }}
      /> : undefined}
      onPrimaryChange={onAccountChangeRefresh}
      allRefreshing={plugin.loading}
      initialAccount={initialAccount}
      onAccountBack={clearAccount}
      displayMode={displayMode}
      resetTimerDisplayMode={resetTimerDisplayMode}
      timeFormatMode={timeFormatMode}
    />
  }
  return usage
}
