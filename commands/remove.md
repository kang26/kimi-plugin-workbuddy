---
description: 移除 workbuddy provider、workbuddy 模型配置并停止本地转发服务
---

调用 `mcp__workbuddy__workbuddy_remove`（默认同时停止本地转发服务），然后用中文说明已从 `config.toml` 移除 `workbuddy` provider 与 `workbuddy/*` 模型配置，并提醒执行 `/reload` 或新开会话生效。WorkBuddy 登录凭据快照与本地转发服务文件会保留在 `$KIMI_CODE_HOME/workbuddy/`，如需彻底清理可提示用户手动删除该目录。
