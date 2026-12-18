# Xiaomi MiMo

在设置中启用 Xiaomi MiMo，选择查询来源并填入对应的密钥。套餐密钥可从 [Token Plan](https://mimo.mi.com/platform/token-plan) 获取。

升级后，MiMo 默认关闭。首次打开新版应用前运行 `openusage` 或 `openusage --force`，也不会自动查询 MiMo。

| 来源 | 所需凭据 | 显示内容 |
| --- | --- | --- |
| 中国套餐 | 中国集群的 `tp-` 密钥 | 套餐积分和有效期 |
| 新加坡套餐 | 新加坡集群的 `tp-` 密钥 | 套餐积分和有效期 |
| API 余额 | 普通 `sk-` 密钥 | 按量付费账户余额和币种 |

三种来源分别保存密钥。刷新时只向选定的服务发送一次只读请求。选错地区或密钥类型时，请回到连接页更正。没有浏览器登录或环境变量要求。

## 套餐积分

详情页显示已用、总量、剩余积分和服务端提供的周期结束时间。小米使用 UTC 时间，倒计时按同一时刻计算。没有截止时间时不推算重置日期。

套餐尚未生效、已到期或总额度为零时，首页显示状态。正常使用中的套餐通过本地 API 的 `credits` 提供积分读数。已用积分可以超过总量，剩余积分最低为零。

## API 余额

余额按小米报告的原币种显示，包含冻结部分。有冻结金额时会注明。现金、赠金和可用授信额度分别列在详情页。API 当前是否可用由小米报告。账户余额与套餐积分互相独立。

参见小米官方的[区域选择](https://mimo.mi.com/docs/zh-CN/tokenplan/Token%20Plan/quick-access)、[套餐余量](https://mimo.mi.com/docs/zh-CN/api/asset/credits-get)和[账号余额](https://mimo.mi.com/docs/zh-CN/api/asset/balance-get)说明。
