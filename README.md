# WorkBuddy Kimi Code 插件

把 WorkBuddy 桌面端已登录账号的模型接入 Kimi Code。安装插件后，在 Kimi Code 里即可：

- 检测 WorkBuddy 桌面端登录状态
- 选择要使用的 WorkBuddy 账号（支持记住多个曾经登录过的账号凭据）
- 查看当前账号可用的 WorkBuddy 模型与能力
- 查看 WorkBuddy 剩余积分、已用/总量、百分比与套餐到期时间
- 一键写入 `workbuddy` provider 与 `workbuddy/*` 模型配置，并自动启动本地转发服务

## 安装

在 Kimi Code 中执行：

```text
/plugins install https://github.com/kang26/kimi-plugin-workbuddy
```

安装完成后按提示执行 `/reload` 或新开一个会话。首次使用运行：

```text
/workbuddy:setup
```

`/workbuddy:setup` 会先检测 WorkBuddy 登录状态：

1. 如果未登录，会提示先打开 WorkBuddy 桌面端登录。
2. 如果检测到多个带凭据的账号，会让你选择账号。
3. 展示当前账号可用的 WorkBuddy 模型，让你选择要接入哪些模型。
4. 启动本地转发服务，把 `workbuddy` provider 和所选模型写入 Kimi Code 的 `config.toml`。
5. 汇总账号、已接入模型别名与剩余积分，并提示执行 `/reload` 或新开会话。

之后在 Kimi Code 模型选择器里选择 `workbuddy/<模型 ID>` 即可，例如 `workbuddy/kimi-k3.1-pro`。

## 斜杠命令

| 命令 | 作用 |
| --- | --- |
| `/workbuddy:setup [模型ID...]` | 检测登录、选择账号和模型、写入配置并查看积分 |
| `/workbuddy:status` | 查看 WorkBuddy 登录状态、当前账号、积分与接入状态 |
| `/workbuddy:credits [账号]` | 查看剩余积分与即将到期套餐 |
| `/workbuddy:models [模型ID...]` | 查看可用模型；带参数时更新接入的模型 |
| `/workbuddy:accounts [账号/序号]` | 查看或切换 WorkBuddy 账号 |
| `/workbuddy:remove` | 移除 `workbuddy` provider/模型配置并停止转发服务 |

## MCP 工具

插件内置名为 `workbuddy` 的 MCP 服务，提供以下工具（工具全名为 `mcp__workbuddy__<工具名>`）：

- `workbuddy_status`
- `workbuddy_list_accounts`
- `workbuddy_select_account`
- `workbuddy_list_models`
- `workbuddy_credits`
- `workbuddy_install`
- `workbuddy_remove`

也可以直接用自然语言提问，例如“查一下我 WorkBuddy 还剩多少积分”“把 WorkBuddy 的 kimi-k3.1-pro 接入进来”。

## 多账号说明

插件每次检测 WorkBuddy 登录状态时，会把当前账号的凭据快照保存到 `$KIMI_CODE_HOME/workbuddy/accounts.json`（默认 `~/.kimi-code/workbuddy/`）。

要添加第二个账号：在 WorkBuddy 桌面端切换到另一个账号并登录一次，然后重新运行 `/workbuddy:setup` 或 `/workbuddy:accounts` 选择即可。此前登录过的账号凭据会保留在快照中。

## 工作原理

- Kimi Code 插件本身不能直接注册模型 provider，因此本插件通过 MCP 工具把 `providers.workbuddy` 与 `models."workbuddy/<id>"` 写入 Kimi Code 的 `config.toml`，并获得 `/reload` / 新会话生效。
- 本地转发服务（`relay/server.mjs`）只监听 `127.0.0.1`，使用插件自动生成的本地 API Key 鉴权，把 OpenAI Chat Completions 请求转发到 WorkBuddy 桌面端的模型接口。
- 凭据读取自 WorkBuddy 桌面端本机登录文件，在内存中解密使用；刷新后的 token 只保存在本机 `$KIMI_CODE_HOME/workbuddy/`。插件不会上传或共享账号凭据。
- 模型列表、余额与模型元数据实时来自 WorkBuddy 当前账号的接口。

## 环境要求

- 已安装并登录 WorkBuddy 桌面端（Windows 已验证；macOS 提供常见路径探测，未实机验证）。
- Kimi Code 版本支持插件与 MCP（使用 `/plugins` 安装、支持插件内 MCP 服务）。
- 如果 WorkBuddy 安装路径不在默认位置，可设置环境变量 `WORKBUDDY_APP_EXECUTABLE` 指向 WorkBuddy 桌面端可执行文件；自定义登录文件路径可设置 `WORKBUDDY_AUTH_FILE`。

## 安全与免责声明

- 本项目使用 WorkBuddy 桌面端的非公开接口，仅用于驱动使用者本人的 WorkBuddy 账号在本机使用。
- 本项目与腾讯、WorkBuddy、Kimi Code 官方无关，未获其授权或认可。
- WorkBuddy 更新后，凭据格式或模型接口可能变化，届时可能需要更新插件。
- 使用前请自行确认符合 WorkBuddy 与 Kimi Code 的服务条款。

## 故障排查

- 查看状态：`/workbuddy:status` 或调用 `workbuddy_status`。
- 日志文件：`$KIMI_CODE_HOME/workbuddy/relay.log`（默认 `~/.kimi-code/workbuddy/relay.log`）。
- 未检测到登录：打开 WorkBuddy 桌面端完成登录，再重新运行 `/workbuddy:setup`。
- 模型调用报未授权：运行 `/workbuddy:setup` 重新启动转发服务；若 token 失效，在 WorkBuddy 桌面端重新登录后重试。
- 移除接入：`/workbuddy:remove`。

## 许可证

MIT
