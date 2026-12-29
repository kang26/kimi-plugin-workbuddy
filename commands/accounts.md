---
description: 查看或切换 WorkBuddy 账号
---

先调用 `mcp__workbuddy__workbuddy_list_accounts` 展示检测到的账号列表（标注当前所选与桌面端当前登录账号）。

如果 `$ARGUMENTS` 非空：把 `$ARGUMENTS` 作为 `account` 参数调用 `mcp__workbuddy__workbuddy_select_account` 切换账号，并展示该账号的剩余积分。如果 `$ARGUMENTS` 为空，询问用户要选择哪个账号（可提供列表序号）；若只有一个账号，直接说明当前账号并查询其剩余积分即可。
