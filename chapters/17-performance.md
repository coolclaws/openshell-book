# 第 17 章 性能特征与基准测试

> "过早优化是万恶之源，但忽视性能则是失职。" —— 改编自 Donald Knuth

安全与隔离通常伴随着性能代价。OpenShell 选择 Rust 作为核心实现语言、Tokio 作为异步运行时、gRPC 作为通信协议，这些技术选型并非偶然，而是在安全性与性能之间寻找最优平衡点的结果。本章将系统分析 OpenShell 各层的性能特征，为读者提供量化的性能心智模型。

## 17.1 Rust 零成本抽象的性能影响

OpenShell 的九个核心 crate（`openshell-bootstrap`、`openshell-cli`、`openshell-core`、`openshell-policy`、`openshell-providers`、`openshell-router`、`openshell-sandbox`、`openshell-server`、`openshell-tui`）全部使用 Rust 编写。Rust 的零成本抽象原则意味着：

- **trait 的静态分发**：`crates/openshell-policy/` 中 OPA 引擎的策略评估接口在编译期完成单态化（monomorphization），运行时无虚函数表（vtable）查找开销
- **所有权系统消除 GC 暂停**：与 Go 或 Java 实现的容器运行时不同，OpenShell 不存在垃圾回收引发的停顿（stop-the-world pause），对于需要亚毫秒级策略评估的场景尤为关键
- **内存安全无运行时开销**：边界检查在 release 构建中被优化，unsafe 代码块仅在必要的系统调用交互（如 Landlock、seccomp）中使用

这意味着 OpenShell 的安全层——策略评估、权限降级、网络代理——在 release 构建下的性能接近手写 C 代码，但拥有远超 C 的内存安全保证。

## 17.2 Tokio 异步运行时特征

OpenShell 的 Gateway（`crates/openshell-server/`）和沙箱 supervisor（`crates/openshell-sandbox/`）均基于 Tokio 多线程运行时。这带来几个关键性能特征：

**高并发连接处理**：每个沙箱的 supervisor 需要同时维护与 Gateway 的 gRPC 连接、SSH 隧道、HTTP CONNECT 代理和 OPA 策略引擎。Tokio 的 work-stealing 调度器允许这些任务在少量线程间高效复用，而不是为每个连接创建独立线程。

**I/O 密集型优化**：沙箱代理的核心工作是转发网络流量——从 Agent 进程到外部 API，从 Gateway 到沙箱。这是典型的 I/O 密集型场景，Tokio 的 epoll/kqueue 事件循环确保在等待网络 I/O 时不消耗 CPU 时间。

**流式推理响应**：`crates/openshell-router/` 的推理路由器支持流式模式，收到后端第一个响应 chunk 即开始向 Agent 传输，time-to-first-byte 取决于后端 LLM 的延迟而非 OpenShell 的缓冲策略。非流式模式则将完整响应读入内存后返回。

为什么选择 Tokio 而非 async-std 或其他运行时？Tokio 拥有最成熟的生态系统，特别是 tonic（gRPC 库）、hyper（HTTP 库）和 tower（中间件框架）都基于 Tokio 构建，`proto/` 目录下五个 Protocol Buffer 定义文件（`openshell.proto`、`sandbox.proto`、`inference.proto`、`datamodel.proto`、`test.proto`）通过 tonic 代码生成，直接融入 Tokio 运行时。

## 17.3 gRPC vs REST 的权衡

OpenShell 选择 gRPC 作为 CLI、TUI 与 Gateway 之间，以及 Gateway 与沙箱 supervisor 之间的通信协议，而非 REST API。这一选择背后的考量：

**序列化效率**：Protocol Buffers 的二进制编码比 JSON 小 3-5 倍，反序列化速度快一个数量级。对于高频操作（如策略轮询——沙箱每 10 秒向 Gateway 拉取策略更新），这种差异累积效应显著。

**类型安全**：`proto/openshell.proto`（24 KB，是最大的 proto 文件）定义了完整的服务接口和消息类型，编译期即可发现协议不匹配问题，避免运行时的 JSON 解析失败。

**双向流**：gRPC 原生支持服务端流和双向流，沙箱日志的实时传输（`openshell logs --tail`）和 SSH 隧道的 CONNECT 升级都受益于此。

**额外开销**：gRPC 的 HTTP/2 帧开销和 TLS 握手比简单的 HTTP/1.1 REST 调用更重。但在 OpenShell 的场景下，连接是长生命周期的（沙箱生命周期内持续维护），HTTP/2 多路复用在同一连接上传输多种请求类型，摊薄了初始握手成本。Gateway 监听的 gRPC 端口为 8080（NodePort 30051）。

## 17.4 K3s 运行时开销

OpenShell 将整个 K3s 集群打包在单个 Docker 容器内运行（Kubernetes v1.35.2-k3s1）。这一架构引入了不可忽视的基础开销：

- **K3s 进程本身**：API Server、调度器、控制器管理器、Helm 控制器，约占 200-400 MB 内存
- **etcd 替代**：K3s 默认使用 SQLite 替代 etcd，降低了存储层的资源消耗，但在高频 CRD 更新场景下（大量沙箱快速创建/销毁），SQLite 的写锁可能成为瓶颈
- **容器运行时**：K3s 内置的 containerd 实例管理沙箱 Pod 的生命周期

为什么接受这些开销？K3s 提供了成熟的容器编排原语——Pod 生命周期管理、设备插件（GPU 支持）、CRD 自定义资源、RBAC——这些如果从零实现，工程复杂度远超 K3s 本身的资源开销。OpenShell 通过专用的 CRD 控制器管理沙箱生命周期，复用了 Kubernetes 的声明式协调模型。

## 17.5 沙箱启动延迟

沙箱启动延迟是用户体验的关键指标。`openshell sandbox create` 的端到端延迟可分解为：

1. **镜像拉取**（首次）：取决于镜像大小和网络带宽，默认精简镜像通常数百 MB，GPU 自定义镜像可能超过数 GB
2. **Pod 调度**：K3s 单节点调度几乎瞬时
3. **Supervisor 启动**：Rust 二进制启动极快（通常 < 50 ms），随后初始化网络命名空间（创建 veth 对、配置 IP 地址 10.200.0.1/10.200.0.2）、启动 SSH 服务器、启动 HTTP CONNECT 代理
4. **策略加载**：Landlock 和 seccomp 过滤器在 `pre_exec` 阶段同步应用，OPA 引擎从 proto 反序列化策略
5. **Agent 进程启动**：权限降级后启动目标 Agent（如 Claude Code）

镜像已缓存的情况下，从执行 `create` 命令到 Agent 可交互，延迟通常在秒级范围内。其中最不可控的变量是镜像拉取，这也是默认镜像追求精简的性能动因之一。

## 17.6 网络代理开销

所有沙箱出站流量必须经过 HTTP CONNECT 代理，代理在独立的网络命名空间中运行。额外延迟来源于：

- **TLS 终止与重加密**：当策略指定 `tls: terminate` 进行 L7 检查时，代理需要执行 MITM 解密、明文解析、再加密到上游。这引入一次额外的 TLS 握手
- **OPA 策略评估**：每个 CONNECT 请求触发 L4 层 Rego 规则评估；每个 HTTP 请求（在 TLS 终止模式下）触发 L7 层规则评估
- **DNS 验证**：当配置了 `allowed_ips` 进行 SSRF 防护时，代理在连接前验证 DNS 解析结果是否在允许的 CIDR 范围内

对于 TLS 直通（`tls: passthrough`，默认模式）场景，代理只评估 L4 策略——目标主机和端口——开销极小。L7 检查（TLS 终止 + HTTP 解析 + Rego 评估）的开销更显著，但通常仍在个位数毫秒级别，因为 OPA 策略评估是纯内存计算，不涉及外部 I/O。

## 17.7 内存占用分析

单个沙箱的内存占用可以分解为：

- **Supervisor 进程**：Rust 二进制 + Tokio 运行时 + OPA 引擎，基线约 10-30 MB
- **SSH 服务器**：作为 supervisor 的内嵌组件，不额外消耗显著内存
- **HTTP CONNECT 代理**：流式模式下按 chunk 转发，不缓冲完整响应体（除非使用非流式推理模式）
- **Agent 进程**：取决于具体 Agent——Claude Code（Node.js）通常 100-300 MB，Python 类 Agent 50-200 MB

推理请求体限制为 10 MiB（超出返回 413），这为内存使用设定了上界。

## 17.8 基准测试方法论

对 OpenShell 进行性能基准测试时，建议关注以下维度和方法：

- **沙箱启动延迟**：测量从 CLI 发出 `create` 命令到 Agent 进程响应首次输入的端到端时间，区分冷启动（首次镜像拉取）和热启动（镜像已缓存）
- **策略评估延迟**：在 `crates/openshell-policy/` 的 OPA 评估路径上插入计时点，测量 L4 和 L7 规则评估的 P50/P99 延迟
- **推理代理吞吐量**：使用流式和非流式模式分别测量 `inference.local` 代理的 time-to-first-byte 和总吞吐量，对比直连后端的基线数据
- **并发沙箱容量**：逐步增加沙箱数量，监控 K3s 容器的 CPU 和内存使用率，找到单节点部署的实际上限

`e2e/` 目录包含端到端测试用例，可以作为构建性能基准测试的起点。

## 本章小结

OpenShell 的性能特征由其技术选型决定：Rust 消除了 GC 暂停和运行时开销，Tokio 提供了高效的异步 I/O 处理，gRPC 的二进制编码和 HTTP/2 多路复用适合长连接场景，K3s 以可接受的基础开销换来了成熟的编排能力。性能瓶颈通常不在 OpenShell 本身，而在外部因素——镜像拉取速度、LLM 后端延迟和 Agent 进程的资源消耗。理解这些性能特征，有助于在实际部署中做出合理的资源规划和策略配置决策。
