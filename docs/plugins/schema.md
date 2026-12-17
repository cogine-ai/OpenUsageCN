# Plugin Schema

Plugin structure, manifest format, output schema, and lifecycle.

## Architecture Overview

```
Auto-update timer fires (or app loads)
       |
Tauri command `start_probe_batch(pluginIds?)`
       |
For each enabled plugin:
  -> Create fresh QuickJS sandbox
  -> Inject host APIs (`ctx.host.*`)
  -> Evaluate plugin.js
  -> Call `probe(ctx)`
  -> Parse returned `{ lines: MetricLine[] }`
       |
Publish each current result as `probe:result`
       |
UI renders via ProviderCard component
```

Key points:

- Each probe runs in **isolated QuickJS runtime** (no shared state between plugins or calls)
- Plugins are **synchronous or Promise-based** (unresolved promises timeout)
- **Auto-update timer** - runs on app load and on configurable interval (5/15/30/60 min)

## Plugin Directory Layout

```
plugins/<id>/
  plugin.json    <- manifest (required)
  plugin.js      <- entry script (required)
  icon.svg       <- plugin icon (required)
```

Bundled plugins live under `src-tauri/resources/bundled_plugins/<id>/`.

## Manifest Schema (`plugin.json`)

```json
{
  "schemaVersion": 1,
  "id": "my-provider",
  "name": "My Provider",
  "version": "0.0.1",
  "entry": "plugin.js",
  "icon": "icon.svg",
  "links": [{ "label": "Status", "url": "https://status.example.com" }],
  "statusPage": {
    "apiUrl": "https://status.example.com/api/v2/status.json",
    "url": "https://status.example.com/"
  },
  "config": {
    "fields": [
      {
        "id": "apiKey",
        "type": "secret",
        "label": "API Key",
        "placeholder": "key.secret",
        "help": "留空则使用环境变量",
        "defaultSource": true
      }
    ]
  },
  "lines": [
    { "type": "badge", "label": "Plan", "scope": "overview" },
    {
      "type": "progress",
      "label": "Usage",
      "scope": "overview",
      "primaryOrder": 1,
      "limitResource": { "key": "usage", "kind": "consumption" }
    },
    { "type": "text", "label": "Details", "scope": "detail" }
  ]
}
```

| Field           | Type   | Required | Description                                |
| --------------- | ------ | -------- | ------------------------------------------ |
| `schemaVersion` | number | Yes      | Always `1`                                 |
| `id`            | string | Yes      | Unique identifier (kebab-case recommended) |
| `name`          | string | Yes      | Display name shown in UI                   |
| `version`       | string | Yes      | Semver version                             |
| `entry`         | string | Yes      | Relative path to JS entry file             |
| `supportingScripts` | string[] | No | Ordered classic JS files evaluated before entry; distinct files within the plugin directory |
| `icon`          | string | Yes      | Relative path to SVG icon file             |
| `links`         | array  | No       | Optional quick links shown on detail page  |
| `statusPage`    | object | No       | Optional provider outage status source     |
| `config`        | object | No       | Optional Settings fields for this plugin   |
| `accountSupport` | object | No      | Optional account-related capabilities      |
| `lines`         | array  | Yes      | Output shape used for loading skeletons    |

Validation rules:

- `entry` must be relative (not absolute)
- `entry` must exist within the plugin directory
- `id` must match `globalThis.__openusage_plugin.id`
- `icon` must be relative and point to an SVG file (use `fill="currentColor"` for theme compatibility)
- `links[].url` (if provided) must be an `http://` or `https://` URL
- `statusPage.apiUrl` and `statusPage.url` must be absolute `https://` URLs

### Links Array (Optional)

| Field   | Type   | Required | Description |
|---------|--------|----------|-------------|
| `label` | string | Yes      | Link text shown in the provider detail quick-actions row |
| `url`   | string | Yes      | External destination opened in the browser (`http/https` only) |

### Status Page (Optional)

`statusPage` enables a lightweight outage notice for providers that publish an Atlassian Statuspage v2 status endpoint. The app checks it every five minutes while the panel is visible. Reopening the panel shows the latest result immediately and only requests a new one if the result is missing or overdue. Healthy providers do not add anything to the UI. If a later check cannot reach the status service, the last successful result remains visible instead of guessing that the provider is healthy or unavailable.

| Field    | Type   | Required | Description |
|----------|--------|----------|-------------|
| `apiUrl` | string | Yes      | Statuspage v2 `/api/v2/status.json` endpoint (`https` only) |
| `url`    | string | Yes      | Public status page opened from an incident notice (`https` only) |

The frontend sends only the plugin id when checking status. The backend resolves `apiUrl` from the loaded manifest, so UI code cannot supply an arbitrary request URL.

### Account Support (Optional)

`accountSupport` advertises account experiences implemented by the provider and the app:

```json
{
  "accountSupport": {
    "localDiscovery": true,
    "browserBinding": true,
    "modelHistory": true
  }
}
```

| Field            | Description |
|------------------|-------------|
| `localDiscovery` | The provider implements the account-aware discovery, credential-generation, and scoped-probe contract. |
| `browserBinding` | The app has an explicit, allowlisted browser-profile integration for this provider. |
| `modelHistory`   | The app has an account-scoped model-history integration for this provider. |

Each field is an optional boolean and defaults to `false`. When `accountSupport` is omitted, the existing single-view probe behavior is unchanged and plugin metadata omits the capability object. These flags advertise implemented contracts; they do not grant new filesystem, browser, credential, or network access to plugin JavaScript. Do not set a flag until the matching plugin callbacks and app-owned integration exist. See [Host API Reference](./api.md#account-capability-declarations) for the local discovery contract.

### Config Fields (Optional)

Plugins can declare Settings fields under `config.fields`. OpenUsageCN renders the form, saves the values, and injects them into `ctx.host.config` during probes.

Supported field types:

| Type     | Value passed to plugin                  | Notes                                      |
|----------|------------------------------------------|--------------------------------------------|
| `secret` | `string \| null`                         | Used for API keys. UI never returns plaintext after save. |
| `text`   | `string \| null`                         | Generic text input.                         |
| `select` | `string`                                 | Must have at least one option.              |
| `toggle` | `boolean`                                | Defaults to `false` when unset.             |

Field properties:

| Field         | Type   | Required | Description |
|---------------|--------|----------|-------------|
| `id`          | string | Yes      | Unique field id within this plugin. |
| `type`        | string | Yes      | One of `secret`, `text`, `select`, `toggle`. |
| `label`       | string | Yes      | Label shown in Settings. |
| `placeholder` | string | No       | Placeholder shown in text-like inputs. |
| `help`        | string | No       | Optional help text available on demand. |
| `options`     | array  | Select only | Select options: `{ "value": "...", "label": "..." }`. |
| `default`     | any    | No       | Default value used when no saved value exists. |
| `defaultSource` | boolean | No    | Declares a possible plugin-managed fallback; it is not evidence that credentials were detected. |
| `required` | boolean | No | Defaults to `false`; only for `secret` and `text` fields. A visible required field needs a new value, saved value, or confirmed environment source before the form can submit. |
| `visibleWhen` | object | No | `{ "field": "source", "values": ["api-key"] }`; edit this field only for those values of a select field. Hidden saved values remain intact. Unsaved input for another method stays in the open form when the selected method is saved; it is not saved until that method is selected. |
| `environmentVariables` | string[] | No | Declared sources from the provider's existing environment whitelist. The configuration view reports actual presence, never a secret value. |
| `autoValue` | string | No | A select option that delegates selection to the plugin. It must be a declared option. |

Validation rules:

- Field ids must be unique within a plugin.
- Select fields must have non-empty options and unique option values.
- Conditional fields must reference an existing select and valid option values without dependency cycles. Environment names must pass the provider whitelist. Only public region variables may decorate a select value.
- If a saved select value is no longer valid after a plugin update, OpenUsageCN falls back to the field default or the first option.

If `providers.json` is damaged and cannot be read or parsed, OpenUsageCN keeps the last readable backup when one exists. If neither `providers.json` nor `providers.json.bak` can be recovered, saves are blocked until you rename or remove the damaged files so other providers' keys are not silently overwritten. Secret fields such as API keys are stored as plaintext in that local file, protected only by best-effort private file permissions (`0600` on macOS/Linux). Bundled plugins are copied into the app data plugin directory on startup and may overwrite plugin files, so user-provided config must not be stored inside `plugins/<id>/`.

If the file goes missing while OpenUsageCN is running, saving a connection preserves the other connections still in memory. An existing file with an empty provider list stays authoritative.

## Output Shape Declaration

Plugins must declare their output shape in `plugin.json`. This enables the UI to render
loading skeletons instantly while probes execute asynchronously.

### Lines Array

| Field     | Type    | Required | Description                                       |
|-----------|---------|----------|---------------------------------------------------|
| `type`    | string  | Yes      | One of: `text`, `progress`, `badge`, `barChart`   |
| `label`   | string  | Yes      | Static label shown in the UI for this line        |
| `scope`   | string  | Yes      | `"overview"` or `"detail"` - where line appears   |
| `primaryOrder` | number | No | Lower number = higher priority; orders this progress line among the tray-icon candidates (see below) |
| `period`  | string  | No       | `"weekly"` marks this line as the provider's weekly metric (see below) |
| `limitResource` | object | No | Exports this progress line through the stable `/v1/limits` contract |

- `"overview"` - shown on both Overview tab and plugin detail pages
- `"detail"` - shown only on plugin detail pages

### Machine-Readable Limit Resource

Add `limitResource` only to progress lines that should be available to scripts and local apps. Lines without it remain UI-only.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `key` | string | Yes | Stable provider-local id such as `session` or `weekly`; starts lowercase and contains letters or digits only |
| `kind` | string | No | `consumption` by default. Bundled progress resources currently use consumption; unbounded balance export is reserved for a future raw-scalar line type |
| `countUnit` | string | Count rows | Stable unit such as `tokens`, `requests`, or `credits` |

Keys must be unique within a plugin. Static runtime progress lines match their manifest label. Dynamic runtime labels must pass the same stable key as `limitResourceKey` to `ctx.line.progress`. Formatted suffixes and text rows are not exported as machine data.

### Primary Progress (Tray Icon)

Progress lines opt into the system tray icon by setting `primaryOrder` (a number). Lines are sorted by `primaryOrder` into an ordered list of candidates, and the tray shows the **first candidate that has runtime data** — falling back to the next when an earlier one is absent. This lets a provider prefer a short-window metric but degrade gracefully when it isn't reported.

Rules:
- Only `type: "progress"` lines are candidates (`primaryOrder` is ignored on other types)
- Lower `primaryOrder` wins; the frontend walks the ordered list and uses the first one present in live data
- Up to 4 enabled plugins are shown in the tray (in plugin order)
- If no data is available yet, the bar shows as a track without fill

Example:

```json
{
  "lines": [
    { "type": "badge", "label": "Plan", "scope": "overview" },
    { "type": "progress", "label": "Plan usage", "scope": "overview", "primaryOrder": 1 },
    { "type": "progress", "label": "Overage", "scope": "overview", "primaryOrder": 2 },
    { "type": "text", "label": "Resets", "scope": "detail" }
  ]
}
```

### Weekly Metric (Menubar)

A provider can mark one progress line with `"period": "weekly"`. The **Default** menubar metric prefers the provider's primary line and falls back to its weekly line when the primary line is temporarily absent from the current response. The **Weekly** setting reverses that priority: it prefers the weekly line and falls back to the primary line when needed.

The provider must still define a primary (`primaryOrder`) line to appear in the menubar; a provider that declares only a weekly line is skipped. Providers without a weekly line keep showing their primary. `period` only recognizes `"weekly"` (other values are ignored), and only the first `"period": "weekly"` line is used.

```json
{
  "lines": [
    { "type": "progress", "label": "Session", "scope": "overview", "primaryOrder": 1 },
    { "type": "progress", "label": "Weekly", "scope": "overview", "period": "weekly" }
  ]
}
```

## Entry Point Structure

Plugins must register themselves on the global object:

```javascript
globalThis.__openusage_plugin = {
  id: "my-provider",  // Must match manifest.id
  probe: function(ctx) { ... }
}
```

Bundled Codex and Claude also export `probeHistory(ctx, connectionTarget?)`. The detail page calls
it only after an explicit local history request, in its own sandbox. Its `{ lines }` result contains
text and chart rows, is held only by the detail view, and does not replace the `probe` result.
For Claude, the target carries the selected local connection key and credential generation. This
optional detail entry point is currently enabled only for those two bundled providers.

## Output Schema

`probe(ctx)` must return (or resolve to):

```javascript
{ lines: MetricLine[] }
```

### Line Types

```typescript
type MetricLine =
  | { type: "text"; label: string; value: string; color?: string; subtitle?: string }
  | {
      type: "progress";
      label: string;
      used: number;
      limit: number;
      format:
        | { kind: "percent" }
        | { kind: "dollars" }
        | { kind: "count"; suffix: string };
      resetsAt?: string; // ISO timestamp
      periodDurationMs?: number; // period length in ms for pace tracking
      color?: string;
    }
  | { type: "badge"; label: string; text: string; color?: string; subtitle?: string }
  | {
      type: "barChart";
      label: string;
      points: Array<{ label: string; value: number; valueLabel?: string }>;
      note?: string;
      color?: string;
    }
```

- `color`: optional hex string (e.g. `#22c55e`)
- `subtitle`: optional text displayed below the line in smaller muted text
- `resetsAt`: optional ISO timestamp (UI shows "Resets in ..." automatically)
- `periodDurationMs`: optional period length in milliseconds (enables pace indicator when combined with `resetsAt`)

### Text Line

Simple label/value pair.

```javascript
ctx.line.text({ label: "Account", value: "user@example.com" })
ctx.line.text({ label: "Status", value: "Active", color: "#22c55e", subtitle: "Since Jan 2024" })
```

### Progress Line

Shows a progress bar with optional formatting.

```javascript
ctx.line.progress({ label: "Usage", used: 42, limit: 100, format: { kind: "percent" } })
// Renders (depending on user settings): "42%" or "58% left"

ctx.line.progress({ label: "Spend", used: 12.34, limit: 100, format: { kind: "dollars" } })
// Renders: "$12.34" or "$87.66 left"

ctx.line.progress({
  label: "Session",
  used: 75,
  limit: 100,
  format: { kind: "percent" },
  resetsAt: ctx.util.toIso("2026-02-01T00:00:00Z"),
})
// UI will show: "Resets in …"
```

### Bar Chart Line

Shows a compact vertical bar chart for small history snapshots.

```javascript
ctx.line.barChart({
  label: "Usage Trend",
  points: [
    { label: "Feb 1", value: 1200, valueLabel: "1.2K tokens" },
    { label: "Feb 2", value: 2400, valueLabel: "2.4K tokens" },
  ],
  note: "Estimated from local logs",
})
```

### Badge Line

Status indicator with colored border.

```javascript
ctx.line.badge({ label: "Plan", text: "Pro", color: "#000000" })
ctx.line.badge({ label: "Status", text: "Connected", color: "#22c55e", subtitle: "Last sync 5m ago" })
```

## Error Handling

| Condition                  | Result                                        |
| -------------------------- | --------------------------------------------- |
| Plugin throws a string     | Error badge with that string                  |
| Plugin throws non-string   | Error badge with a generic fallback message   |
| Promise rejects            | Error badge                                   |
| Promise never resolves     | Error badge (timeout)                         |
| Invalid line type          | Error badge                                   |
| Missing `lines` array      | Error badge                                   |
| Invalid progress values    | Error badge (line-specific validation error)  |

Prefer throwing short, actionable strings (not `Error` objects).

## Minimal Example

A complete, working plugin that fetches data and displays all three line types.

**`plugin.json`:**

```json
{
  "schemaVersion": 1,
  "id": "minimal",
  "name": "Minimal Example",
  "version": "0.0.1",
  "entry": "plugin.js",
  "icon": "icon.svg",
  "lines": [
    { "type": "badge", "label": "Status", "scope": "overview" },
    { "type": "progress", "label": "Usage", "scope": "overview", "primaryOrder": 1 },
    { "type": "text", "label": "Fetched at", "scope": "detail" }
  ]
}
```

**`plugin.js`:**

```javascript
(function () {
  globalThis.__openusage_plugin = {
    id: "minimal",
    probe: function (ctx) {
      let resp
      try {
        resp = ctx.host.http.request({
          method: "GET",
          url: "https://httpbin.org/json",
          timeoutMs: 5000,
        })
      } catch (e) {
        throw "Request failed. Check your connection."
      }

      if (resp.status !== 200) {
        throw "Request failed (HTTP " + resp.status + "). Try again later."
      }

      let data
      try {
        data = JSON.parse(resp.bodyText)
      } catch {
        throw "Invalid JSON. Try again later."
      }

      return {
        lines: [
          ctx.line.badge({ label: "Status", text: "Connected", color: "#22c55e" }),
          ctx.line.progress({
            label: "Usage",
            used: 42,
            limit: 100,
            format: { kind: "percent" },
            resetsAt: ctx.util.toIso("2026-02-01T00:00:00Z"),
          }),
          ctx.line.text({ label: "Fetched at", value: ctx.nowIso }),
        ],
      }
    },
  }
})()
```

## Best Practices

- Wrap all host API calls in try/catch
- Throw short, user-friendly strings (not raw exception objects)
- Use `ctx.app.pluginDataDir` for plugin-specific state/config
- Keep probes fast (users wait on refresh)
- Validate API responses before accessing nested fields

## See Also

- [Host API Reference](./api.md) - Full documentation of `ctx.host.*` APIs
