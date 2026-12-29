---
description: 查看 WorkBuddy 可用模型并选择要接入 Kimi Code 的模型
---

调用 `mcp__workbuddy__workbuddy_list_models` 获取当前账号的可用模型，用中文列出模型 ID、名称、上下文长度、输出上限与能力（思考档位、图片、工具），并标出推荐模型。

如果 `$ARGUMENTS` 非空：把这些参数按逗号或空白拆分为模型 ID 列表（例如 `kimi-k3.1-pro,glm-5.3`），调用 `mcp__workbuddy__workbuddy_install` 并传入 `models` 更新接入配置，然后提醒用户执行 `/reload` 或新开会话生效。

如果 `$ARGUMENTS` 为空：只展示模型列表，并询问用户是否要更新接入的模型；用户确认后再调用 `mcp__workbuddy__workbuddy_install`。
