---
description: 查看 WorkBuddy 账号剩余积分与套餐到期情况
---

调用 `mcp__workbuddy__workbuddy_credits` 查询剩余积分。如果 `$ARGUMENTS` 非空，把 `$ARGUMENTS` 作为 `account` 参数传入。

然后用中文汇总：账号昵称、剩余积分、已用积分、总量、剩余百分比，以及即将到期的积分套餐（名称、剩余积分、到期时间）。如果查询失败，原样说明错误并提示检查 WorkBuddy 登录状态。
