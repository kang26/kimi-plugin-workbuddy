---
description: 查看 WorkBuddy 登录状态、所选账号、剩余积分与接入状态
---

调用 `mcp__workbuddy__workbuddy_status` 和 `mcp__workbuddy__workbuddy_list_accounts`，然后用中文简洁汇总：

- WorkBuddy 登录状态（是否已登录、桌面端当前账号）；
- 当前所选账号（昵称、uid 后几位、是否有可用凭据）；
- 当前剩余积分（剩余/已用/总量/百分比）；
- 已接入 Kimi Code 的模型别名与本地转发服务状态；
- 如果尚未登录或尚未接入，给出下一步操作建议（例如打开 WorkBuddy 登录后运行 `/workbuddy:setup`）。
