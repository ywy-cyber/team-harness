# Team Harness

本地多 Agent 协作工作台。用户在聊天框同时向会话成员发送消息。Agent 通过原生工具公开发言或点对点交流。右侧工作流展示任务、事项、Agent 状态和交互记录。

## 本地运行

需要 Node.js 22.19 或更新版本、pnpm、Python 3，以及版本均为 `1.7.0` 的 Pi `@earendil-works/pi-agent-core` 和 `@earendil-works/pi-ai`。如 Pi 不在默认安装路径，把 `PI_MODULES_ROOT` 指向同时包含这两个模块目录的 `@earendil-works` 目录。

```sh
pnpm --dir src/interfaces/web install --frozen-lockfile
pnpm --dir src/interfaces/web build
node src/interfaces/cli/main.mjs help
node src/interfaces/cli/main.mjs accept --stage all
```

使用本机启动管理器时，配置以下启动命令。在仅供自己访问的本机开发环境，也可以直接运行这条命令。

```sh
HARNESS_LAUNCHER_APPROVED=1 node src/interfaces/cli/main.mjs serve --file configs/teamharness.example.json --port 8765
```

打开 <http://127.0.0.1:8765>。示例配置关闭模型网络。接入真实模型时，把示例复制为已忽略的 `configs/teamharness.json`，设置兼容 OpenAI Chat Completions 的 HTTPS 端点和模型，明确启用 `network`，并通过 `credential_ref` 引用环境变量，例如 `env:HARNESS_API_KEY`。默认 SQLite 位于 `var/data/`。

## 源码结构

- `contracts/` 与 `scripts/` 提供协议契约及类型生成。
- `src/domain/` 和 `src/application/` 管理领域规则、会话、调度与 Agent 协作。
- `src/infrastructure/` 提供 SQLite、Pi、模型网关与工具执行。
- `src/interfaces/` 提供 Web 工作台、HTTP 和 CLI。
- `tests/` 包含离线测试。接口见 [API 文档](docs/API.md)。
