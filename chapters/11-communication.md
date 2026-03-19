# 第 11 章 Agent 通信协议

> "Any sufficiently advanced distributed system is indistinguishable from a mess of serialization bugs."
> —— 改编自 Arthur C. Clarke

AI Agent 系统的通信层决定了整个架构的上限。Agent 需要创建沙箱、推送策略、拉取凭证、流式传输日志、建立 SSH 隧道——这些操作对延迟、类型安全和传输安全都有不同的要求。OpenShell 的答案是在单个 TCP 端口上复用 gRPC 和 HTTP 两套协议栈，由 Tonic 0.12 + Prost 0.13 处理 gRPC，Axum 0.8 处理 HTTP，`rustls` 提供 TLS 层，所有流量共享同一套 mTLS 认证基础设施。

## 11.1 Proto 定义：协议即契约

`proto/` 目录是 OpenShell 通信层的源头。这里存放了五个 Protocol Buffers 定义文件：

- **`openshell.proto`**：核心服务定义，涵盖沙箱生命周期管理（Create / Get / List / Delete Sandbox）、Watch 流式接口（状态变更、日志、Kubernetes 事件）、SSH 会话管理、Provider CRUD、策略交付与环境配置、策略推荐的提交与审批工作流
- **`inference.proto`**：推理路由服务，管理集群级别的推理端点配置、基于 Provider 的端点解析、带版本控制的 Bundle 交付
- **`datamodel.proto`**：共享数据模型定义，被其他 proto 文件引用
- **`sandbox.proto`**：沙箱相关的消息类型定义
- **`test.proto`**：测试用的服务和消息定义

为什么选择 gRPC 而非 REST？核心原因有三：一是 **强类型契约**，Proto 定义在编译期捕获接口不匹配；二是 **双向流式传输**，Watch 接口需要服务端持续推送沙箱状态变更和日志，这在 REST 中需要 Long Polling 或 SSE 等不够优雅的方案；三是 **高效二进制编码**，Protobuf 的序列化体积和速度远优于 JSON。

Prost 0.13 负责从 `.proto` 文件生成 Rust 类型，Tonic 0.12 则生成服务端和客户端的 trait 及桩代码。生成的代码位于构建产物中，与 `crates/openshell-server/` 和 `crates/openshell-cli/` 中的手写实现代码对接。

## 11.2 Gateway gRPC 服务实现

`crates/openshell-server/` 是 Gateway 的核心实现。它暴露两个 gRPC 服务：

**OpenShell Service** 处理所有沙箱生命周期操作。以 `CreateSandbox` 为例，CLI 提交沙箱规格后，Gateway 将其持久化到对象存储，触发 Kubernetes 资源协调，然后通过 Watch 流向客户端推送状态变更。`GetSandboxProviderEnvironment` 则是沙箱 Supervisor 用来拉取凭证的专用 RPC——这个调用必须通过 mTLS 认证，确保只有持有合法客户端证书的沙箱才能获取凭证。

**Inference Service** 管理推理路由配置。它采用延迟绑定（late-binding）设计：配置时只指定 Provider 类型和端点，实际的 API 密钥和模型名称在请求时才解析。这允许在不重启沙箱的情况下切换推理后端。

## 11.3 协议复用：一个端口，两套协议

`architecture/gateway.md` 描述了 OpenShell 最具特色的通信设计之一：**请求级协议复用**。Gateway 在单个 TCP 端口上同时服务 gRPC 和 HTTP 流量，路由逻辑检查 `content-type` 请求头：

- `application/grpc` → 进入 `GrpcRouter`
- 其他 → 进入 Axum HTTP 处理器

`GrpcRouter` 进一步根据 URI 路径将流量分发到 OpenShell Service 或 Inference Service。

为什么不用两个端口？因为在 Kubernetes 环境中，NodePort 资源有限且配置复杂。单端口复用简化了网络策略、防火墙规则和负载均衡配置。但这带来了一个技术挑战：gRPC（基于 Tonic）和 HTTP（基于 Axum）的响应体类型不兼容。Gateway 通过自定义 `BoxBody` 包装器——本质上是 `UnsyncBoxBody<Bytes, Box<dyn Error>>`——将两种响应归一化为 Hyper 可消费的统一类型。

值得注意的是，`architecture/gateway.md` 明确指出这套架构"刻意避免使用 Tower 中间件，而是直接与 Hyper 集成并实现自定义复用逻辑，优先考虑确定性路由而非中间件组合"。这是一个务实的工程决策：当路由逻辑本身就是核心功能时，中间件栈的抽象层反而增加了调试难度。

## 11.4 Axum HTTP 层

Axum 0.8 负责处理非 gRPC 的 HTTP 流量，提供以下端点：

- **健康检查**：`/health`、`/healthz`、`/readyz`，用于 Kubernetes 存活和就绪探针
- **SSH 隧道**：`/connect/ssh`，通过 HTTP CONNECT 方法建立双向 TCP 代理，将 SSH 连接中继到目标沙箱
- **Cloudflare 集成**：`/auth/connect` 提供浏览器登录中继，`/_ws_tunnel` 提供 WebSocket 桥接

SSH 隧道端点利用了 Hyper 的 `serve_connection_with_upgrades()` 方法，该方法支持 HTTP 协议升级，使得 HTTP 握手完成后可以切换到原始 TCP 双向代理模式。这是 Agent 通过 Gateway 安全连接到沙箱 SSH 的关键路径。

## 11.5 WebSocket 隧道与边缘认证

当 Gateway 部署在 Cloudflare Access 等边缘代理之后时，直接的 mTLS 连接不可行。OpenShell 提供了 WebSocket 隧道模式（参见 `architecture/gateway-deploy-connect.md`）：

1. CLI 在本地绑定一个临时 TCP 端口作为隧道代理
2. 向 `wss://<gateway>/_ws_tunnel` 发起 WebSocket 连接，携带 Bearer Token 认证
3. Gateway 的 `ws_tunnel.rs` 处理器将 WebSocket 升级并桥接到内存中的 `MultiplexService` 实例
4. gRPC 通道通过隧道以明文 HTTP/2 连接

Token 通过浏览器认证流程获取（访问 `/auth/connect`），存储在 `~/.config/openshell/clusters/<name>/edge_token` 中。这套设计让 OpenShell 能够无缝适配企业级零信任网络架构，而不需要在边缘代理上暴露 gRPC 端口。

## 11.6 CLI 到 Gateway 的连接模式

`crates/openshell-cli/` 实现了三种连接模式，按优先级排列的端点解析顺序为：

1. `--gateway-endpoint <URL>` 命令行标志
2. `--cluster <NAME>` / `-g <NAME>` 标志
3. `OPENSHELL_GATEWAY` 环境变量
4. `~/.config/openshell/active_gateway` 中存储的活跃 Gateway

**mTLS 模式**（默认）：使用 `~/.config/openshell/clusters/<name>/mtls/` 下的三个 PEM 文件（`ca.crt`、`tls.crt`、`tls.key`）构建 `tonic::transport::ClientTlsConfig`，通过 HTTP/2 进行 gRPC 通信。

**边缘认证 WebSocket 隧道**：如上节所述，适用于部署在边缘代理之后的场景。

**明文 HTTP/2**：Gateway 以 `--plaintext` 启动时禁用 TLS，适用于 Gateway 位于已处理 TLS 终止的可信反向代理之后的场景。

## 11.7 mTLS 传输安全

沙箱到 Gateway 的通信同样受 mTLS 保护。沙箱 Pod 通过以下环境变量获取证书路径：

- `OPENSHELL_TLS_CA`：`/etc/openshell-tls/client/ca.crt`
- `OPENSHELL_TLS_CERT`：`/etc/openshell-tls/client/tls.crt`
- `OPENSHELL_TLS_KEY`：`/etc/openshell-tls/client/tls.key`

沙箱 gRPC 客户端使用这些证书构建 `tonic::transport::ClientTlsConfig`，同时验证服务端证书（确认连接的是合法 Gateway）和呈递客户端证书（证明自身是合法沙箱）。经过 mTLS 认证的通道上，`x-sandbox-id` 元数据头用于标识具体沙箱身份。

TLS 层由 `rustls` 实现，ALPN 协商同时公告 HTTP/2 和 HTTP/1.1。Gateway 在 TLS 握手完成后、HTTP 解析之前完成身份验证，这确保了即使 HTTP 层存在漏洞，未认证的连接也无法到达应用逻辑。

## 本章小结

OpenShell 的通信架构体现了一系列深思熟虑的工程权衡。`proto/` 目录中的五个 Proto 文件定义了严格的类型契约，Tonic 0.12 和 Prost 0.13 将这些契约转化为 Rust 的编译期保证。`crates/openshell-server/` 中的 Gateway 在单个端口上复用 gRPC 和 HTTP，用自定义路由替代 Tower 中间件以获得确定性行为。Axum 0.8 处理健康检查、SSH 隧道和 WebSocket 桥接等 HTTP 需求。三种连接模式（mTLS、WebSocket 隧道、明文）让系统能适配从本地开发到企业零信任网络的各种部署场景。所有这些都建立在 `rustls` 提供的 mTLS 传输安全之上，确保 Agent 与 Gateway、沙箱与 Gateway 之间的每一次通信都经过双向身份验证。
