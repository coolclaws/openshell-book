# 第 1 章 项目概览：AI Agent 的安全执行挑战

> "The best security is the kind that's built in from the start, not bolted on afterwards."
> —— Gene Spafford

## 1.1 当 AI Agent 开始"动手"

大语言模型（LLM）的能力边界正在从"对话"走向"行动"。Claude Code、Codex、OpenCode 等 AI Agent 不再满足于生成文本——它们需要读写文件系统、执行 Shell 命令、调用外部 API、甚至管理 Git 仓库。这种从"只读"到"读写"的转变，带来了一个根本性的安全问题：**我们如何信任一个自主运行的 AI Agent？**

传统的软件安全模型假设程序行为是确定性的——开发者编写代码，审计者审查代码，运维者部署代码。但 AI Agent 的行为本质上是非确定性的：同一个 prompt 可能在不同上下文中触发截然不同的系统调用序列。Agent 可能会：

- **越权访问文件系统**：读取 `/etc/shadow`、`~/.ssh/id_rsa` 等敏感文件
- **发起不受控的网络请求**：将代码或凭据通过 HTTP 请求泄露到外部服务器
- **滥用凭据**：将注入的 API Key 写入日志或发送到第三方 endpoint
- **推理数据泄露**：用户的私有代码通过 LLM 推理请求被发送到不受信任的模型提供商

这些并非理论上的风险。在 prompt injection 攻击日益成熟的今天，一个看似无害的 Agent 指令可能被恶意 payload 劫持，执行攻击者预设的操作。**问题的核心不在于 Agent 是否"想"做坏事，而在于我们能否从架构层面确保它"做不了"坏事。**

## 1.2 OpenShell 的定位与目标

NVIDIA OpenShell（GitHub: `NVIDIA/OpenShell`）正是为解决上述问题而生的开源项目。它的定位非常明确：**为 AI Agent 提供一个安全的、沙箱化的、策略驱动的自主执行运行时。**

OpenShell 的设计围绕三个核心目标展开：

**私有性（Privacy）**：用户的代码、数据和推理请求不应在未经授权的情况下离开受控边界。OpenShell 通过 Privacy Router 拦截所有推理流量——Agent 调用 `inference.local`，代理层决定将请求路由到哪个真实的 LLM API，从而实现推理层面的数据隔离。

**隔离性（Isolation）**：每个 Agent 运行在独立的沙箱容器中，使用 Linux 内核级安全机制——Landlock 文件系统访问控制、seccomp 系统调用过滤、网络命名空间隔离——构建多层防御。即使 Agent 被完全劫持，攻击面也被限制在沙箱内部。

**策略驱动的控制（Policy-based Control）**：安全规则以声明式 YAML 策略定义，通过 OPA（Open Policy Agent）/ Rego 引擎进行评估。这意味着安全策略与代码解耦，可以独立审计、版本管理和更新，而无需修改运行时本身。

## 1.3 项目背景与社区状态

OpenShell 由 NVIDIA 于 2025 年开源，采用 Apache 2.0 许可协议发布。截至目前，项目在 GitHub 上获得了约 2.3k star，处于 **alpha 阶段**——这意味着 API 和架构仍在快速迭代中，但核心设计理念已经稳定。

项目的技术栈以 Rust 为主（占比约 87.3%），这一选择并非偶然。Rust 的内存安全保证、零成本抽象和出色的异步运行时（Tokio）使其成为构建安全敏感基础设施的理想语言。整个项目由 9 个 Rust crate 组成，从 CLI 入口到沙箱执行，再到策略引擎和 TUI 界面，形成了一个完整的 workspace 生态。

在运行架构上，OpenShell 采用了一个精巧的设计：**将整个 K3s 集群封装在单个 Docker 容器中运行**。这使得用户可以用一条 `docker run` 命令启动完整的 Agent 运行环境，而不需要手动配置 Kubernetes 集群。Gateway（控制平面）、Sandbox（隔离容器）、Policy Engine（策略引擎）和 Privacy Router（隐私路由）作为 K3s 中的不同组件协同工作。

## 1.4 OpenShell 支持的 Agent 生态

OpenShell 目前支持三个主流 AI Agent：

| Agent | 用途 | 集成方式 |
|-------|------|---------|
| Claude Code | Anthropic 的编程 Agent | 通过 CLI wrapper 集成 |
| Codex | OpenAI 的编程 Agent | 通过 CLI wrapper 集成 |
| OpenCode | 开源编程 Agent | 通过 CLI wrapper 集成 |

这种"运行时无关"的设计使得 OpenShell 可以作为通用的 Agent 安全层，而不是绑定到特定的 LLM 提供商。Agent 的技能定义存放在 `.agents/skills/` 目录中，通过声明式配置描述 Agent 可以使用的工具和权限边界。

## 本章小结

本章从 AI Agent 的安全挑战出发，介绍了 OpenShell 的项目定位、核心目标（私有性、隔离性、策略驱动控制）以及基本架构。OpenShell 试图回答一个关键问题：如何在赋予 AI Agent 强大执行能力的同时，从架构层面确保安全可控。在接下来的章节中，我们将深入 OpenShell 的代码仓库结构，了解 9 个 Rust crate 各自的职责和它们之间的依赖关系。
