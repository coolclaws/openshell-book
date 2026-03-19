# 第 2 章 Repo 结构与核心模块

> "Good architecture is not about building complex systems, but about making complex systems manageable."
> —— Robert C. Martin

## 2.1 目录全景

打开 OpenShell 的仓库根目录，你会看到一个组织清晰的项目结构。每个顶级目录都有明确的职责边界，这种布局本身就传达了项目的架构意图：

```
OpenShell/
├── .agents/skills/    # Agent 技能定义（声明式 YAML）
├── architecture/      # 架构设计文档与决策记录
├── crates/            # 9 个 Rust crate（核心代码）
├── deploy/            # K3s / Docker 部署配置
├── docs/              # 用户文档与 API 参考
├── e2e/               # 端到端测试套件
├── examples/          # 使用示例与 quickstart
├── proto/             # gRPC / Protobuf 协议定义
├── python/            # Python SDK 与工具脚本
├── scripts/           # 构建、部署、CI 辅助脚本
└── Cargo.toml         # Workspace 根配置
```

**为什么采用这种布局？** 将 `proto/` 独立出来而不是放在某个 crate 内部，是因为 Protobuf 定义是 Gateway 与 Sandbox 之间的"合约"——它需要被多个 crate 共同引用，独立存放可以避免循环依赖。`architecture/` 目录的存在说明团队重视设计决策的可追溯性——这在一个安全敏感项目中尤为重要，每个架构选择都应该有据可查。

## 2.2 九个 Rust Crate 的职责划分

OpenShell 的核心逻辑分布在 `crates/` 目录下的 9 个 Rust crate 中。理解它们各自的职责和依赖关系，是深入阅读源码的前提。

### openshell-bootstrap

路径：`crates/openshell-bootstrap/`

启动引导模块，负责初始化整个 OpenShell 运行时环境。它处理 K3s 集群的启动序列、容器编排的初始化以及各组件的健康检查。**为什么需要单独的 bootstrap crate？** 因为启动逻辑涉及大量与操作系统和容器运行时交互的代码，将其隔离可以让其他 crate 保持纯粹的业务逻辑。

### openshell-cli

路径：`crates/openshell-cli/`

命令行入口，是用户与 OpenShell 交互的主要界面。它解析命令行参数，调用 `openshell-core` 提供的 API 执行操作。CLI 的设计遵循 Unix 哲学——每个子命令做且只做一件事。

### openshell-core

路径：`crates/openshell-core/`

核心业务逻辑层，定义了 OpenShell 的领域模型——Session、Sandbox、Policy、Credential 等核心抽象。其他 crate 依赖 `openshell-core` 获取共享的类型定义和接口规范。**它是整个 workspace 的"引力中心"**，几乎所有 crate 都直接或间接依赖它。

### openshell-policy

路径：`crates/openshell-policy/`

策略引擎的 Rust 接口层。它负责加载 YAML 策略定义，将其编译为 OPA/Rego 规则，并提供运行时的策略评估 API。当 Agent 请求执行某个操作时，`openshell-policy` 会判断该操作是否符合当前策略。

### openshell-providers

路径：`crates/openshell-providers/`

凭据提供者模块，实现了 OpenShell 的"运行时注入"安全模型。它管理 API Key、OAuth Token 等敏感凭据，**在 Agent 进程启动时通过环境变量注入，而从不将凭据写入文件系统**。这一设计决策至关重要——文件系统中的凭据可能被 Agent 读取并泄露，而环境变量的生命周期与进程绑定，攻击面更小。

### openshell-router

路径：`crates/openshell-router/`

推理路由模块，也就是 Privacy Router 的实现。Agent 发起的所有 LLM 推理请求都指向 `inference.local` 这个虚拟地址，`openshell-router` 作为代理层拦截请求并路由到实际的 LLM API endpoint。**为什么要多此一层代理？** 因为它让运行时可以在不修改 Agent 代码的情况下，控制推理数据的流向——可以选择本地模型、私有部署或公有云 API，甚至对请求内容进行脱敏处理。

### openshell-sandbox

路径：`crates/openshell-sandbox/`

沙箱执行环境的核心实现。它封装了 Landlock、seccomp、网络命名空间等 Linux 内核安全机制，为 Agent 构建隔离的执行空间。这是整个安全模型的"最后一道防线"。

### openshell-server

路径：`crates/openshell-server/`

Gateway 服务端实现，即控制平面。它使用 Axum 构建 HTTP API，使用 Tonic 提供 gRPC 服务，负责管理 Session 生命周期、调度 Sandbox 以及协调策略评估。SQLx 用于持久化 Session 状态和审计日志。

### openshell-tui

路径：`crates/openshell-tui/`

基于 Ratatui 构建的终端用户界面，提供实时的 Session 监控、日志查看和交互式管理能力。**为什么需要 TUI 而不仅仅依赖 CLI？** 因为 Agent 的执行过程是长时间运行的异步流程，TUI 能提供实时的状态可视化，这对调试和监控至关重要。

## 2.3 Cargo Workspace 配置

OpenShell 使用 Cargo workspace 管理所有 crate，根 `Cargo.toml` 中的关键配置反映了项目的技术选择：

```toml
[workspace]
resolver = "2"
members = ["crates/*"]

[workspace.package]
edition = "2024"
rust-version = "1.88"
```

**Resolver 2** 是 Cargo 在 2021 edition 后推荐的依赖解析策略，它能更智能地处理 feature 统一问题——在一个包含 9 个 crate 的 workspace 中，这避免了许多不必要的 feature 激活导致的编译膨胀。**Edition 2024** 和 **最低 Rust 版本 1.88** 说明项目积极跟进 Rust 语言的最新特性，这在安全项目中很常见——新版本的编译器通常包含更多的安全检查和优化。

## 2.4 关键依赖一览

workspace 级别统一管理的核心依赖及其选择理由：

| 依赖 | 用途 | 为什么选它 |
|------|------|-----------|
| **Tokio** | 异步运行时 | Rust 生态事实标准，成熟的 io_uring 支持 |
| **Axum** | HTTP 框架 | Tower 生态集成，类型安全的路由提取 |
| **Tonic** | gRPC 框架 | Gateway-Sandbox 间高效二进制通信 |
| **Kube** | Kubernetes 客户端 | 管理 K3s 中的 Pod 生命周期 |
| **SQLx** | 数据库访问 | 编译时 SQL 检查，异步原生 |
| **Ratatui** | TUI 框架 | 轻量、声明式的终端 UI 渲染 |

这些依赖的选择有一个共同的主题：**类型安全优先**。Axum 的提取器在编译时验证请求参数类型，SQLx 在编译时检查 SQL 语句的正确性，Tonic 从 Protobuf 自动生成类型安全的客户端和服务端代码。在安全敏感的系统中，尽可能多地将错误推到编译阶段发现，是一条基本原则。

## 本章小结

本章梳理了 OpenShell 的仓库目录结构和 9 个 Rust crate 的职责分工。从 `openshell-core` 作为共享领域模型，到 `openshell-sandbox` 实现内核级隔离，再到 `openshell-router` 控制推理数据流向，每个模块都在整体安全架构中承担明确的角色。理解了这个"零件清单"之后，下一章我们将深入 OpenShell 的安全运行时设计理念，看看这些零件是如何组装成一个纵深防御体系的。
