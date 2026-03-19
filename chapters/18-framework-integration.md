# 第 18 章 与主流 Agent 框架的集成

> "最好的基础设施是让使用者感受不到它存在的基础设施。" —— Werner Vogels

OpenShell 的设计目标不是取代现有的 AI Agent 框架，而是为它们提供一个安全的运行时环境。本章将深入探讨 OpenShell 如何与 Claude Code、OpenCode、Codex、OpenClaw、Ollama 等主流框架实现零代码集成，以及 `inference.local` 透明代理如何成为这一切的关键枢纽。

## 18.1 统一沙箱接口的设计哲学

OpenShell 面对的核心挑战是：不同 Agent 框架使用不同的 LLM API（Anthropic API、OpenAI API、OpenRouter API），不同的认证方式（`Authorization: Bearer`、`x-api-key`），甚至不同的 API 路径（`/v1/chat/completions`、`/v1/messages`、`/v1/responses`）。如果要求每个 Agent 修改代码适配 OpenShell，那就违背了"基础设施透明"的原则。

OpenShell 的解决方案是**三层解耦**：

1. **Provider 层**（`crates/openshell-providers/`）：将凭证抽象为命名的 bundle，包含 API Key、认证方式、基础 URL。系统自动从宿主机环境变量中发现已知 Agent 的凭证（如 `ANTHROPIC_API_KEY`、`OPENAI_API_KEY`、`OPENROUTER_API_KEY`），也支持通过 `openshell provider create --type <type>` 显式注册
2. **推理路由层**（`crates/openshell-router/`）：根据请求的 API 路径模式自动识别协议类型，注入正确的凭证头，替换模型名称，路由到配置的后端
3. **透明代理层**（沙箱内的 HTTP CONNECT 代理）：拦截 Agent 发往 `inference.local:443` 的 CONNECT 请求，执行 TLS 终止和请求转发

这三层的组合效果是：Agent 代码只需将 API 端点指向 `https://inference.local`，其他一切——认证、路由、策略评估——由 OpenShell 在幕后完成。

## 18.2 Claude Code 集成

Claude Code 是 Anthropic 官方的 CLI Agent，使用 Anthropic Messages API。集成方式极为直接：

```bash
# 宿主机设置 API Key（OpenShell 自动发现）
export ANTHROPIC_API_KEY=sk-ant-xxx

# 创建沙箱并启动 Claude Code
openshell sandbox create -- claude
```

在这个流程中：

- OpenShell 检测到宿主机环境中的 `ANTHROPIC_API_KEY`，自动创建 Anthropic 类型的 Provider
- Provider 定义了认证方式为 `x-api-key` 头部，默认端点为 `https://api.anthropic.com/v1`，并自动注入 `anthropic-version: 2023-06-01` 版本头
- 沙箱内的 Claude Code 发出的 `POST /v1/messages` 请求被代理拦截，路由器匹配到 Anthropic messages 模式，注入凭证后转发到 Anthropic API

关键安全特性：**凭证零暴露文件系统模型**。API Key 仅作为环境变量注入沙箱进程，不写入任何文件。即使 Agent 代码试图扫描文件系统，也无法找到凭证。`crates/openshell-providers/` 中的 Provider 解析发生在请求时刻，这意味着即使在沙箱运行期间轮换了凭证，下一次请求就会自动使用新凭证。

## 18.3 OpenCode 与 Codex 集成

OpenCode 支持 OpenAI 和 OpenRouter 作为后端，Codex 使用 OpenAI API：

```bash
# OpenCode 通过 OpenRouter
export OPENROUTER_API_KEY=sk-or-xxx
openshell sandbox create -- opencode

# Codex 通过 OpenAI
export OPENAI_API_KEY=sk-xxx
openshell sandbox create -- codex
```

OpenAI 类型的 Provider 使用 `Authorization: Bearer` 认证方式，默认端点为 `https://api.openai.com/v1`。推理路由器识别以下 OpenAI 格式的 API 模式：

| API 路径 | HTTP 方法 | 用途 |
|----------|----------|------|
| `/v1/chat/completions` | POST | 对话补全 |
| `/v1/completions` | POST | 文本补全 |
| `/v1/responses` | POST | Responses API |
| `/v1/models` 及子路径 | GET | 模型发现 |

不匹配任何已知模式的请求会收到 403 响应，消息为 `"connection not allowed by policy"`。这不是 bug，而是深思熟虑的安全设计——只允许推理 API 通过，阻止 Agent 利用 `inference.local` 作为通用出站通道。

## 18.4 OpenClaw 与 Ollama：社区框架集成

OpenClaw 和 Ollama 不属于默认内置的 Agent，需要通过自定义启动方式集成：

```bash
# 从社区目录启动 OpenClaw
openshell sandbox create --from openclaw -- openclaw

# Ollama（需要 GPU 沙箱运行本地模型）
openshell sandbox create --gpu --from ollama-gpu-image -- ollama
```

Ollama 的特殊之处在于它是本地推理引擎，运行在沙箱内部而非调用外部 API。当 Agent 需要与沙箱内的 Ollama 实例通信时，流量不经过 `inference.local` 代理，而是在沙箱本地网络命名空间内直接完成。这种架构天然支持完全离线的隐私敏感场景——敏感数据从始至终不离开沙箱边界。

OpenShell 还支持 NVIDIA 自有的推理端点（默认 URL `https://integrate.api.nvidia.com/v1`），使用与 OpenAI 兼容的协议，适合需要 NVIDIA NIM 微服务的企业场景。

## 18.5 inference.local 透明代理机制详解

`inference.local` 是 OpenShell 推理集成的核心机制，值得深入理解其工作原理。

沙箱内的 HTTP CONNECT 代理**只拦截**目标为 `inference.local:443` 的 CONNECT 请求，对其他主机名的处理由网络策略（OPA/Rego）决定。拦截后的请求处理流程：

1. **TLS 终止**：代理使用沙箱专属的临时 CA（ephemeral CA）生成动态证书，对 Agent 的 TLS 连接执行 MITM 解密。CA 证书写入 `/etc/openshell-tls/ca-bundle.pem` 并通过环境变量暴露，确保 Agent 信任该 CA
2. **HTTP 解析**：从解密后的 TLS 隧道中提取原始 HTTP 请求，支持 Content-Length 和 chunked 编码
3. **模式检测**：将请求的方法和路径与内置的六种 API 模式匹配
4. **请求变换**：注入认证头（剥离原始的 `authorization`、`x-api-key`、`host` 等敏感头部），替换请求体中的 `model` 字段为配置的目标模型，构造最终的上游 URL（智能处理 `/v1` 前缀去重）
5. **流式转发**：收到上游第一个响应头即开始向 Agent 回传，通过 `next_chunk()` 方法逐块传输 SSE 事件，避免全量缓冲

请求体大小限制为 10 MiB，超出返回 413。

## 18.6 Python 绑定

`python/openshell/` 目录提供了 Python SDK，通过 PyPI 安装（`uv tool install -U openshell`）。Python 绑定封装了 gRPC 客户端接口，允许开发者在 Python 脚本中编程式地管理沙箱生命周期和策略配置，适合将 OpenShell 集成到自动化流水线或自定义 Agent 编排框架中。

## 18.7 示例工作流

`examples/` 目录包含多种集成场景的示例。结合 `.agents/skills/` 目录下的 Agent 技能文件（如 `openshell-cli`、`debug-inference`、`generate-sandbox-policy`），开发者可以快速了解不同框架的集成模式。

一个典型的多框架工作流：

```bash
# 1. 配置推理路由
openshell inference set --provider anthropic --model claude-sonnet-4-20250514

# 2. 创建沙箱，Claude Code 自动使用配置的推理路由
openshell sandbox create -- claude

# 3. 运行时更新网络策略，允许 Agent 访问特定 API
openshell policy set my-sandbox --policy expanded-policy.yaml

# 4. 连接到已运行的沙箱
openshell sandbox connect my-sandbox

# 5. 使用 TUI 监控所有活跃沙箱
openshell term
```

策略热更新（`policy set`）是无需重启沙箱的——OPA 引擎被原子替换，上一个策略在新策略加载成功前保持有效，加载失败则回退。

## 18.8 推理配置管理

`openshell inference set` 命令支持两种路由：

- **用户路由**（`inference.local`）：`openshell inference set --provider <name> --model <id>`，处理 Agent 的常规推理请求
- **系统路由**（`sandbox-system`）：`openshell inference set --system --provider <name> --model <id>`，为平台内部功能（如策略顾问）提供独立的推理通道

配置时 Gateway 会验证 Provider 是否存在、API Key 是否可用、端点是否可达。如果端点暂时不可用，可以使用 `--no-verify` 跳过验证。

## 本章小结

OpenShell 与主流 Agent 框架的集成建立在三个核心设计之上：Provider 抽象统一了凭证管理，推理路由器自动识别和转换不同 LLM API 协议，`inference.local` 透明代理让 Agent 代码无需任何修改即可安全地访问 LLM 服务。这种"基础设施即透明"的理念，使得 Claude Code、OpenCode、Codex、OpenClaw、Ollama 等框架可以在同一套安全管控下运行，而每个框架的开发者都不需要了解 OpenShell 的存在。
