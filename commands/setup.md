---
description: 检测 WorkBuddy 登录状态，选择账号与模型并完成 Kimi Code 接入
---

请使用 workbuddy 插件提供的 MCP 工具完成 WorkBuddy 接入，严格按以下顺序执行：

1. 调用 `mcp__workbuddy__workbuddy_status` 检测登录状态、账号、剩余积分和现有配置。
2. 如果返回的 `loggedIn` 为 false：告诉用户先打开 WorkBuddy 桌面端并完成登录，然后重新运行 `/workbuddy:setup`，结束流程。
3. 如果账号列表中有多个带凭据账号：调用 `mcp__workbuddy__workbuddy_list_accounts` 展示账号，然后询问用户选择哪个账号（可用 AskUserQuestion，或直接列出选项让用户回复），再调用 `mcp__workbuddy__workbuddy_select_account` 传入用户选择的账号。只有一个账号时直接使用，不需要询问。
4. 调用 `mcp__workbuddy__workbuddy_list_models` 获取当前账号可用模型，向用户展示模型 ID、名称、上下文长度和主要能力（推荐模型优先）。如果用户在 `$ARGUMENTS` 中已经指定了模型（例如 `/workbuddy:setup kimi-k3.1-pro`），直接使用这些模型；否则询问用户要接入哪些模型，可提示“接入推荐模型（默认）”、“只接入某一个模型”或“全部接入”。将用户确认的模型 ID 保存在列表中。
5. 调用 `mcp__workbuddy__workbuddy_install`，传入 `models`（用户选择的模型 ID 数组）。只有用户明确要求把某个模型设为 Kimi Code 默认模型时才传 `set_default: true`。
6. 把结果用中文简洁汇总：WorkBuddy 账号昵称、已接入的模型别名（`workbuddy/<id>`）、本地转发服务端口、当前剩余积分（含已用/总量与百分比），并提醒用户执行 `/reload` 或新开会话后在模型选择器中选择 `workbuddy/<模型>`。

如果任意步骤返回错误，请原样说明错误信息并给出下一步建议；不要修改与 WorkBuddy 无关的其他配置。
