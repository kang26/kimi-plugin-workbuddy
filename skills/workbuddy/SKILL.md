---
name: workbuddy
description: 在 Kimi Code 中使用 WorkBuddy 账号的模型与积分。当用户询问 WorkBuddy 登录状态、账号选择、可用模型、剩余积分、接入或切换 WorkBuddy 模型时使用。
---

# WorkBuddy 接入

本插件把 WorkBuddy 桌面端已登录账号的模型接入 Kimi Code，并提供账号切换与积分查询。

## 工具

- `mcp__workbuddy__workbuddy_status`：检测 WorkBuddy 登录状态、账号、剩余积分、转发服务与 Kimi Code 配置状态。任何 WorkBuddy 相关请求的第一步都应调用它。
- `mcp__workbuddy__workbuddy_list_accounts`：列出检测到的账号（当前所选、桌面端当前登录、是否有凭据）。
- `mcp__workbuddy__workbuddy_select_account`：选择用于 Kimi Code 的账号，返回该账号剩余积分。
- `mcp__workbuddy__workbuddy_list_models`：列出当前账号可用的 WorkBuddy 模型及能力。
- `mcp__workbuddy__workbuddy_credits`：查询剩余积分、已用/总量、百分比与套餐到期时间。
- `mcp__workbuddy__workbuddy_install`：启动本地转发服务并把 `workbuddy` provider 与所选模型写入 Kimi Code `config.toml`。
- `mcp__workbuddy__workbuddy_remove`：移除 `workbuddy` provider、模型配置，并可停止转发服务。

## 典型流程

1. `workbuddy_status` 检查登录状态和账号。未登录时提示用户在 WorkBuddy 桌面端登录。
2. 需要切换账号时用 `workbuddy_list_accounts` + `workbuddy_select_account`。
3. 用 `workbuddy_list_models` 选择模型（不指定时使用推荐模型：kimi-k3.1-pro、kimi-k3.2-flash、deepseek-v4.1-flash、glm-5.3、minimax-m4、qwen4-max 中当前可用的部分）。
4. 用 `workbuddy_install` 写入配置；之后提醒用户执行 `/reload` 或新开会话，在模型选择器中选择 `workbuddy/<模型>`。
5. 用户询问额度时调用 `workbuddy_credits`，汇总剩余积分与即将过期套餐。

## 账号说明

插件会自动记住每次在 WorkBuddy 桌面端登录过的账号凭据，保存在 `$KIMI_CODE_HOME/workbuddy/accounts.json`。要添加第二个账号，请在 WorkBuddy 桌面端切换到该账号登录一次，然后再次运行 `/workbuddy:setup` 或 `/workbuddy:accounts` 选择它。
