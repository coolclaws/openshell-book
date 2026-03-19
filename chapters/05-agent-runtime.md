# 第 5 章 Agent 执行环境抽象

> "Any sufficiently advanced abstraction is indistinguishable from a platform."
> —— 改编自 Arthur C. Clarke

## 5.1 问题：每个 Agent 都是一座孤岛

Claude Code 使用 Anthropic API，Codex 使用 OpenAI API，OpenCode 支持 OpenAI 和 OpenRouter，Ollama 在本地运行模型——每个 AI Agent 都有自己的认证方式、API 端点、环境变量约定和运行时需求。如果 OpenShell 为每个 Agent 编写独立的集成代码，维护成本将随 Agent 数量线性增长，而且每次新增 Agent 都需要修改核心运行时。

**OpenShell 的解决方案是：定义一个统一的执行环境抽象层，让所有 Agent 看到的都是"一个沙箱 + 一组环境变量 + 一个透明代理"。** Agent 不需要知道自己运行在 OpenShell 中——它只需要像平常一样调用 API，OpenShell 在底层处理安全、路由和隔离。

## 5.2 Bootstrap 流程：从命令行到运行中的沙箱

当用户在终端输入 `openshell run claude-code` 时，一条从 CLI 到沙箱内 Agent 进程的启动链被触发。这个流程的核心逻辑在 `crates/openshell-bootstrap/` 中实现。

**第一阶段：预检（Preflight）**

Bootstrap 首先验证运行环境的可用性。对于本地部署，它检查 Docker 守护进程是否可达，端口是否冲突，以及是否存在上一次未清理的 Gateway 资源。对于远程部署（通过 SSH 连接远程 Docker 主机），它还需要验证 SSH 连接和远程 Docker 的状态。**为什么需要如此详尽的预检？** 因为 K3s 集群的启动代价很高——如果在启动过程中才发现端口冲突或 Docker 不可用，用户已经等待了数十秒。预检将失败点提前，让错误消息清晰且可操作。

**第二阶段：基础设施初始化**

Bootstrap 创建 Docker 网络和持久化卷，拉取 Gateway 镜像，并生成 TLS Subject Alternative Names（SANs）。整个 K3s 集群被封装在单个 Docker 容器中——这是 OpenShell 最核心的部署创新之一。用户不需要手动配置 Kubernetes 集群，一个 `docker run` 命令就能启动完整的控制平面。

**第三阶段：PKI 与密钥管理**

TLS 证书管理采用"协调"（reconcile）模式：如果持久化卷中已有有效证书，则复用；否则生成新的 PKI。证书更新后，Bootstrap 会重启已有的 OpenShell 工作负载以加载新证书。这一设计在 `crates/openshell-bootstrap/src/lib.rs` 的启动序列中清晰可见。

**第四阶段：工作负载部署与就绪验证**

Bootstrap 等待 openshell 命名空间就绪，推送组件镜像（开发模式下），然后持续轮询 Gateway 的健康状态直到它报告可用。最后，Gateway 的元数据和凭据被持久化到本地文件系统。

**关键设计决策：任何步骤失败后自动清理。** 如果 PKI 生成失败，已创建的 Docker 资源会被回收，确保用户可以直接重试，而不是手动清理残留状态。

## 5.3 沙箱创建生命周期

当 Gateway 收到创建沙箱的请求后，一个更精细的生命周期在 `crates/openshell-sandbox/` 中展开：

1. **策略加载**：从本地文件（开发模式）或 Gateway（生产模式）获取安全策略
2. **OPA 引擎初始化**：编译 Rego 规则，准备策略评估器
3. **凭据获取**：从 Provider 模块解析 Agent 所需的 API Key 和 Token
4. **TLS CA 生成**：为 L7 检查生成临时证书颁发机构
5. **网络命名空间创建**：在 Linux 上创建 veth 对，建立隔离的网络栈
6. **SSH 服务器启动**：（如果启用）为交互式访问准备端口
7. **Agent 进程产生**：在完整的安全约束下 exec 目标进程
8. **后台任务启动**：策略轮询、路由刷新、拒绝事件聚合

**这个顺序不是任意的——它遵循"先建墙，再放人"的原则。** 网络隔离和策略引擎必须在 Agent 进程启动之前就位，否则会存在一个安全窗口期，Agent 可以在未受约束的状态下执行操作。

## 5.4 环境变量注入：Agent 无感知的安全层

OpenShell 通过环境变量将安全层"注入"到 Agent 的感知范围之外。在 `crates/openshell-sandbox/` 的 `ProcessHandle::spawn()` 中，Agent 进程启动前会接收到一组精心构造的环境变量：

- **代理 URL**：`HTTP_PROXY` 和 `HTTPS_PROXY` 指向沙箱内的 HTTP CONNECT 代理，所有出站流量都必须经过策略评估
- **TLS 信任存储路径**：指向包含临时 CA 证书的路径，使 Agent 信任代理的 TLS 拦截
- **Provider 凭据**：API Key 等敏感信息通过环境变量注入，而非写入文件系统

**为什么选择环境变量而非配置文件？** 环境变量的生命周期与进程绑定——进程退出后，凭据不会残留在文件系统中。这对于 AI Agent 尤为重要：Agent 可以读取文件系统（在策略允许的范围内），但进程的环境变量对子进程可见而不易被写入日志或发送到外部。`crates/openshell-providers/` 模块专门负责这一凭据管理逻辑。

## 5.5 inference.local 透明代理模式

OpenShell 最精巧的抽象之一是 `inference.local` 虚拟主机。当 Agent 发出推理请求（例如 Claude Code 调用 Anthropic API）时，请求被路由到 `inference.local`，代理层在本地拦截并处理：

1. **模式检测**：识别标准 API 模式——OpenAI Chat Completions、Anthropic Messages 等
2. **请求变换**：剥离原始认证头，重写 `model` 字段以匹配配置的路由目标
3. **本地路由**：将请求转发到推理路由包（Inference Route Bundle）指定的后端
4. **流式响应**：使用 chunked transfer encoding 返回响应，保持首 token 延迟语义

**关键设计决策：`inference.local` 的连接完全绕过 OPA 策略评估。** 这不是安全疏忽——推理路由是由管理员配置的，属于"已知信任"的流量。将其与一般的出站网络请求区分开来，避免了策略引擎成为推理延迟的瓶颈，同时确保推理端点始终可达，不受网络策略变更的影响。

推理路由支持两种来源：独立模式下的本地 YAML 文件，以及集群模式下通过 gRPC 从 Gateway 获取的路由包（每 30 秒刷新）。这种双模设计让 OpenShell 既可以在本地开发中独立运行，也可以在生产集群中集中管理。

## 5.6 多 Agent 统一运行时

通过上述抽象层，OpenShell 将"支持一个新 Agent"的工作从"修改运行时核心代码"简化为"定义一组环境变量和推理路由规则"。Claude Code、Codex、OpenCode、Ollama——它们看到的都是相同的接口：一个设置了代理的网络环境、一组包含凭据的环境变量、以及一个始终可达的 `inference.local` 端点。

社区维护的 Agent（如 OpenClaw）可以在不修改 OpenShell 源码的情况下接入，只需在 `.agents/skills/` 中添加声明式配置。**这种"运行时与 Agent 解耦"的设计，是 OpenShell 作为通用安全层而非特定 Agent 插件的关键架构选择。**

## 本章小结

本章追踪了从 `openshell run` 到 Agent 进程启动的完整路径：Bootstrap 阶段初始化 K3s 集群和 Gateway（`crates/openshell-bootstrap/`），沙箱阶段按严格顺序建立隔离环境（`crates/openshell-sandbox/`），环境变量注入使安全层对 Agent 透明，`inference.local` 透明代理实现了推理路由的零配置接入。这种抽象层的设计使得 OpenShell 能够以统一的方式支持不同的 AI Agent，而不需要为每个 Agent 编写专门的集成代码。下一章将深入沙箱的进程隔离机制，了解 Linux 内核如何为 AI Agent 构建安全边界。
