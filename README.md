# OpenUsageCN

在 macOS 菜单栏或 Windows 系统托盘查看 AI 编程工具的用量和额度。

![Cogine 图标在应用、macOS 菜单栏和 Windows 系统托盘中的预览](design/brand/cogine-openusage/preview.png)

图标预览；应用界面截图将在新版本打包运行后更新。

## 下载

[**下载最新版**](https://github.com/cogine-ai/OpenUsageCN/releases/latest)

- macOS：支持 macOS 13 及以上版本，提供 Apple Silicon 和 Intel 构建。
- Windows：支持 Windows 10 22H2 和 Windows 11 x64，使用 NSIS 为当前用户安装，无需管理员权限。

如果当前 Release 中还没有 `x64-setup.exe`，表示该版本尚未发布 Windows 构建。

Windows MVP 暂无 Authenticode 签名，仍可安装，但 Windows 可能显示 SmartScreen 警告，企业策略也可能阻止运行。请从正式 Release 下载，并用 Release 提供的 SHA-256 校验安装包。

Windows 将 API Key、代理配置、插件数据和缓存放在 `%LOCALAPPDATA%\ai.cogine.openusagecn`，将主题、刷新间隔和启用的服务商等非敏感偏好放在 `%APPDATA%\ai.cogine.openusagecn`。

## 主要功能

OpenUsageCN 常驻菜单栏或系统托盘，用一个轻量面板展示各类 AI 编程工具的订阅、额度和使用进度。你不需要反复打开各个服务的后台，就能快速看到当前用量。

- **集中查看。** 把多个 AI 工具的用量放在同一个托盘面板里。
- **[菜单栏数值](docs/menu-bar.md)。** macOS 可跟随当前服务商，也可以固定最多 4 项额度或余额。
- **自动刷新。** 按你设置的间隔更新；已知额度重置后，会优先刷新对应服务商。
- **故障恢复。** 登录、权限、网络和限流问题提供操作建议及重试入口；更新失败时保留上次成功的数据。支持的服务商还会显示状态页提示。
- **[用量历史](docs/usage-history.md)。** Cursor 分组展示调用、扣减记录与标价估算，支持导出 CSV；Codex 在详情页切换官方统计与本机估算，Claude 的本地历史按需加载，实时额度不等待日志统计。
- **[额度通知](docs/pace-notifications.md)。** 首页可展开「需要关注」查看额度变化和更新失败。macOS 可按需开启即将用尽、额度闲置、接近上限和预计提前用尽四类通知。
- **全局快捷键。** macOS 可以用快捷键从任何地方打开或关闭面板。
- **轻量常驻。** 启动快，不打断当前工作流。
- **登录时启动。** macOS 和 Windows 都可以在设置中开启。
- **插件化服务商。** 新服务通过插件接入，主程序保持稳定。
- **[本地 HTTP API](docs/local-http-api.md)。** 其他本地工具可以从 `127.0.0.1:6736` 读取用量，或通过 `/v1/limits` 获取稳定的机器可读额度。
- **[全局 CLI](docs/cli.md)。** macOS 可安装 `openusage` 命令，让脚本和本地智能体读取或刷新额度；`openusage guard` 可在启动任务前检查剩余额度阈值，并区分不足与无法判断。
- **[代理支持](docs/proxy.md)。** 服务商请求会继承环境变量及 macOS/Windows 系统代理，也可以使用手动配置的 SOCKS5 或 HTTP 代理。

## 支持的服务商

Windows MVP 启用和展示 **Codex、BigModel CN、OpenAI API、OpenRouter、Z.ai、DeepSeek、Moonshot、Ollama Cloud、Doubao、xAI、Claude Platform、WorkBuddy、Trae CN、LiteLLM、SiliconFlow、Xiaomi MiMo 和 Muse Code**。Codex 默认启用；DeepSeek、Moonshot、Ollama Cloud、Doubao 和 xAI 在首次出现时可依据已配置凭据[自动启用](docs/provider-enablement.md)，其余服务商仍需手动启用。Windows 首版暂不提供 CLI、额度通知、全局快捷键、动态托盘图标和托盘标题。macOS 继续支持下面的完整服务商列表。

- [**Alibaba Coding Plan**](docs/providers/alibaba-coding-plan.md)：5 小时、weekly、monthly coding plan quota
- [**Alibaba Token Plan**](docs/providers/alibaba-token-plan.md)：token plan quota、remaining、expires
- [**Amp**](docs/providers/amp.md)：免费额度、付费 Other/Orb 额度、奖励额度、credits
- [**Antigravity**](docs/providers/antigravity.md)：macOS 上通过官方 CLI v1.5.22 或以上版本手动读取 5 小时及每周额度，默认关闭
- [**BigModel CN**](docs/providers/bigmodel-cn.md)：token/credit 计划的 session、weekly、web searches、设置页 API Key
- [**Claude**](docs/providers/claude.md)：session、weekly、按模型区分的周额度、可用时显示各产品每周用量占比、原币种 extra usage、按需加载本地 token 用量（ccusage）、可验证的 Team 席位、本机账号的浏览器连接补充
- [**Codex**](docs/providers/codex.md)：5 小时、每周、代码审查、点数、手动重置、独立的 ChatGPT 服务端日报与本地日志历史
- [**Copilot**](docs/providers/copilot.md)：Premium、Chat、Completions，限流时保留登录
- [**Cursor**](docs/providers/cursor.md)：Desktop/CLI 合并账号预付余额、总用量、Cursor 3.27+ 加密登录读取、macOS 桌面授权、Chrome/Arc 独立刷新、Desktop/CLI/Chrome/Arc 多账号与完整身份隔离、月度或共享周额度、当前用户月度额外消费、Grok Bot、按模型用量、已知按量扣费、事件数和 CSV 导出
- [**DeepSeek**](docs/providers/deepseek.md)：通过 API Key 查询余额，也可改用开放平台会话，按需查看近 30 天的请求数、Token 和分币种费用
- [**Doubao**](docs/providers/doubao.md)：火山引擎 Ark Coding Plan 与 Agent Plan 配额
- [**Factory / Droid**](docs/providers/factory.md)：standard、premium tokens
- [**Gemini**](docs/providers/gemini.md)：Gemini CLI OAuth quota、Pro、Flash、Flash Lite
- [**Grok**](docs/providers/grok.md)：credits used、plan、pay-as-you-go cap
- [**JetBrains AI Assistant**](docs/providers/jetbrains-ai-assistant.md)：quota、remaining
- [**Kiro**](docs/providers/kiro.md)：桌面端或只读 CLI 登录、主 credits、独立 overage 与 bonus credits，奖励到期单列
- [**Kimi Code**](docs/providers/kimi.md)：5 小时、每周和月度总额度，提示月度限制
- [**MiniMax**](docs/providers/minimax.md)：API Key session、China Web 的 session/weekly、Boost 与 Unlimited
- [**Moonshot / Kimi Open Platform**](docs/providers/moonshot.md)：中国站与国际站 API 余额、现金和代金券
- [**Ollama Cloud**](docs/providers/ollama.md)：首页统一按连接分别展示多账号、多 API Key 及已配置原有连接的额度与余额，不计算合计；同一账号的多个 Key 可能共享额度；主账号用于菜单栏和本地 API，支持按连接加载 7/30 天模型统计，保留原有 Cookie 和环境变量配置
- [**OpenAI API**](docs/providers/openai-api.md)：organization spend、requests、tokens、legacy credits
- [**OpenCode**](docs/providers/opencode.md)：opencode.ai session、weekly subscription usage
- [**OpenCode Go**](docs/providers/opencode-go.md)：账号级 5h、weekly、monthly 额度百分比及官方重置时间，可验证并更换独立的 API Key，未配置时读取当前 CLI 登录
- [**OpenRouter**](docs/providers/openrouter.md)：余额、单 Key 预算、管理 Key 多 Key 消费、BYOK 分列与独立 Activity 报告
- [**Perplexity**](docs/providers/perplexity.md)：本地 app API credits，或网站个人/组织订阅 credits 与成员上限
- [**Synthetic**](docs/providers/synthetic.md)：新 Weekly Plan 额度与独立再生信息，兼容旧 subscription、search、weekly token、5h limits
- [**xAI**](docs/providers/xai.md)：Management API 已入账预付余额、实时预估余额和最近 30 天消费
- [**Xiaomi MiMo**](docs/providers/mimo.md)：中国区和新加坡区 Token Plan 积分、到期时间，普通 API Key 可查询账户余额
- [**Devin**](docs/providers/devin.md)：weekly quota、extra usage
- [**Z.ai**](docs/providers/zai.md)：token/credit 计划的 session、weekly、web searches、只读重置券与到期时间、设置页 API Key

- [**Claude Platform**](docs/providers/claude-platform.md)：独立于 Claude Code 的 Console API 余额、赠送与购买 credit、按组织读取的当月消费
- [**LiteLLM**](docs/providers/litellm.md)：自建代理的个人、成员和团队预算及消费，按范围分别展示
- [**SiliconFlow**](docs/providers/siliconflow.md)：中国站人民币或国际站美元的 API 总余额、充值额和赠额，保留负余额
- [**WorkBuddy**](docs/providers/workbuddy.md)：账单 credits 总额、可用额、预留额及其中的奖励部分
- [**Trae CN**](docs/providers/trae-cn.md)：国内站 Cookie 连接，显示服务端汇总的 credits 已用、总额与剩余
- [**Muse Code**](docs/providers/muse.md)：Meta 设备码授权，显示当前账号的 session 和 weekly 配额

## 参与项目

OpenUsageCN 的服务商通过插件接入。新增或调整服务商时，优先查看 [Plugin API](docs/plugins/api.md)，并保持改动聚焦。PR 的测试与构建检查覆盖所有目标分支，分批提交的后续 PR 也会接受检查。

- **新增服务商。** 参考现有插件和 [Plugin API](docs/plugins/api.md)。
- **修复问题。** 尽量说明问题原因，并在适合时补充回归测试。
- **提出需求。** 可以在 [GitHub Issues](https://github.com/cogine-ai/OpenUsageCN/issues/new) 描述你的使用场景。

## 项目来源

OpenUsageCN 基于 OpenUsage 二次开发，并面向中文本地化使用场景调整。项目也参考了 [CodexBar](https://github.com/steipete/CodexBar) 的产品方向。

## 许可证

[MIT](LICENSE)

---

<details>
<summary><strong>从源码运行</strong></summary>

> **提示**：`main` 分支可能包含尚未发布的改动。正式使用时优先选择已发布版本。

### 开发

```bash
bun install
bun run dev
```

### 构建

```bash
bun run build
bun tauri build
```

### 发布

维护自用发布版本时，参考 [发布与更新](docs/release.md)。

</details>

### 连接检查

在设置中点击服务商，可以配置或恢复连接。`保存并检查` 会读取本次真实结果，保存凭据不等于连接成功。已停用的服务商也可主动检查，不会因此开启自动刷新。浏览器账号由用户选择来源后检查。快捷键录制支持 Esc 取消，清除是独立操作。
