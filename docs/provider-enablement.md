# Automatic Provider Enablement

OpenUsageCN checks local credentials once when it first sees a provider. On a fresh install, the existing Claude, Codex, and Cursor starter set remains on, and providers with detected credentials are added. After an update, the check runs only for providers that were not present in the saved provider order.

The current automatic checks cover DeepSeek, Moonshot, Ollama Cloud, Doubao, and xAI. They read only values saved in OpenUsageCN Settings and the same process or interactive-shell environment variables that provider plugins can read. The check makes no network request, does not read browser cookies, and does not test whether a key is still valid or has the required plan. The first regular refresh verifies access.

| Provider | Local evidence required |
| --- | --- |
| DeepSeek | A saved platform session when selected, otherwise a saved or environment API key |
| Moonshot | Key for the selected China Mainland or International region |
| Ollama Cloud | A session Cookie for the Cookie source, or a key for the explicitly selected API Key source |
| Doubao | Volcengine Access Key ID and Secret Access Key |
| xAI | Management API key and valid Team ID |

An Ollama installation or `~/.ollama/id_ed25519` file does not prove access to Ollama Cloud. A model inference key does not replace Doubao AK/SK or an xAI Management API key.

The saved provider order records which providers this installation has already seen. Once a provider has been checked, the app will not turn it on again automatically. Manually turning a provider off always sticks. If you add credentials later, turn the provider on in Settings. Shell lookup has a five-second limit. If it fails or times out, the app logs the error, saves providers it can confirm from other local sources, and leaves unresolved providers unseen so the next launch can retry. A region selected through an environment variable must be confirmed before Moonshot or Doubao is enabled. If the detection command fails entirely, none of its new provider checks are saved. Changing provider settings can mark unresolved providers as seen before that retry.

Other providers keep their current defaults and manual switches. Their credential sources include provider-owned files, Keychain, and databases, which need separate provider-specific checks before automatic enablement can be added safely.

A connection-page check can verify a disabled provider without enabling it. Use its enable switch separately to include it in regular refreshes. The connection page's saved or environment-source status is not the one-time startup enablement decision and does not prove account access.

If environment inspection fails, Settings keeps saved connections available and the connection page shows a warning. Saved credentials can still be edited, cleared, and checked. An unconfirmed automatic region must be selected explicitly. Confirmed missing environment values are cached for the running app; failed lookups remain retryable.

For connections such as DeepSeek, OpenCode Go and the original Ollama Cloud connection, opening the form reads the latest saved settings. If another process changes that connection while the form is open, saving or clearing stops. Choose **重新读取配置**, check the current credential, and try again. The app never repeats the change automatically. For the original Ollama Cloud connection, a failed save also leaves the previous usage reading in place until a save succeeds.

If `providers.json` disappears while the app is running, saving a connection restores the other connections the app still has in memory. A replacement file takes precedence, even if it contains no connections.

If both the settings file and its backup are damaged, move both files aside before saving again.

## Antigravity

On macOS, enable **Antigravity** manually and refresh its card. Enabling it does not run the
CLI. Existing installations must opt in again, even if an older version used Antigravity.
