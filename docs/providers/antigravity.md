# Antigravity

OpenUsageCN 在 macOS 上通过官方 [Antigravity CLI](https://antigravity.google/docs/cli/commands/usage/) 查询当前登录账号的额度。此功能默认关闭，按需手动刷新。

## 开始使用

1. 安装 Antigravity CLI v1.5.22 或更高版本，在终端打开 `agy` 并按提示登录订阅账号。Google 暂不支持用 Gemini API Key 登录后执行此命令。
2. 在 OpenUsageCN 设置中启用 **Antigravity**。
3. 单独刷新 **Antigravity**。应用会执行 `agy usage --json`。登录和额度查询由官方 CLI 处理，插件无需填写密钥或读取登录凭据。

启动应用、启用服务、后台更新和刷新全部都不会执行查询。已有读数显示上次查询的时间。超过 5 分钟的快照保留读数，并停止预测。手动快照不参与用量预测提醒或闲置提醒。切换 CLI 账号后，请重新单独刷新，确认看到的是当前账号的额度。

使用 [OpenUsageCN 命令行](../cli.md)时，`openusage antigravity-cli` 只读缓存。启用服务后，`openusage antigravity-cli --force` 可单独查询最新额度。

## 显示的额度

| 名称 | 所属模型 | 周期 |
| --- | --- | --- |
| Gemini 5h | Gemini | 5 小时 |
| Gemini Weekly | Gemini | 每周 |
| Argon Weekly | Gemini Argon | 每周 |
| Other 5h | 第三方模型 | 5 小时 |
| Other Weekly | 第三方模型 | 每周 |

只展示 CLI 明确报告且已启用的额度。剩余 0% 表示该项已经用完。没有上报的额度不会补成零，未开始的周期也不会推算重置时间。

## 查询失败

在终端运行 `agy --version` 检查版本。如需更新，请使用官方安装方式。确认 `agy usage` 可以显示当前账号的额度，再回到应用单独刷新。若结果重复、缺少比例或周期与额度类型不符，应用会提示数据异常。
