# 附录 C 名词解释

> "定义清楚的术语是一切精确讨论的前提。"

以下术语按字母顺序排列，涵盖 OpenShell 文档和源码中频繁出现的核心概念。

---

**Agent Runtime（Agent 运行时）**：AI Agent 的执行环境，在 OpenShell 中即沙箱内经过权限降级后的受限进程空间。Agent 在此环境中运行代码、调用工具、发起推理请求。

**CRD（Custom Resource Definition）**：Kubernetes 自定义资源定义。OpenShell 通过 CRD 将沙箱抽象为 Kubernetes 原生资源，由专用的 CRD 控制器管理其生命周期。

**Ephemeral CA（临时证书颁发机构）**：每个沙箱独立生成的短生命周期 CA，用于 TLS 终止场景下的 MITM 解密。CA 证书写入 `/etc/openshell-tls/ca-bundle.pem`。

**Gateway（网关）**：OpenShell 的控制平面核心组件，运行在 K3s 集群内（`crates/openshell-server/`）。负责沙箱编排、策略分发、凭证管理和认证。通过 gRPC 端口 8080 对外提供服务。

**gRPC**：Google 开发的高性能远程过程调用框架，基于 HTTP/2 和 Protocol Buffers。OpenShell 用 gRPC 实现所有组件间通信，定义文件位于 `proto/` 目录。

**HTTP CONNECT 代理**：运行在沙箱 supervisor 内的网络代理，拦截所有沙箱出站流量。通过 OPA 策略评估决定是否允许连接，对 `inference.local` 执行特殊的推理路由处理。

**inference.local**：OpenShell 定义的虚拟主机名，作为沙箱内 Agent 访问 LLM API 的统一端点。代理拦截发往 `inference.local:443` 的请求，透明地完成认证注入和后端路由。

**K3s**：Rancher 开发的轻量级 Kubernetes 发行版。OpenShell 将 K3s 集群运行在单个 Docker 容器内，提供 Pod 编排、CRD 支持和设备插件等能力，无需用户单独安装 Kubernetes。

**L4 / L7 策略**：L4（传输层）策略基于目标主机和端口进行访问控制；L7（应用层）策略在 TLS 终止后对 HTTP 请求的方法和路径进行细粒度检查。两者均由 OPA/Rego 引擎评估。

**Landlock**：Linux 内核安全模块（LSM），允许非特权进程限制自身的文件系统访问范围。OpenShell 用 Landlock 实现沙箱的文件系统隔离，在 `pre_exec` 阶段应用，创建后不可修改。

**mTLS（Mutual TLS）**：双向 TLS 认证，通信双方都验证对方的证书。OpenShell 的 CLI/TUI 与 Gateway 之间、Gateway 与沙箱 supervisor 之间均使用 mTLS 保护通信。

**NVIDIA Container Toolkit**：NVIDIA 提供的容器运行时扩展，将 GPU 设备节点和驱动库自动挂载到容器中。是 OpenShell GPU 沙箱的前置依赖。

**OPA（Open Policy Agent）**：CNCF 毕业项目，通用策略引擎。OpenShell 在沙箱内嵌入 OPA 引擎，使用 Rego 语言编写的规则评估每个网络请求的合法性。

**PKI（Public Key Infrastructure）**：公钥基础设施。OpenShell 使用 PKI 体系管理 mTLS 所需的证书链，包括 Gateway CA、客户端证书和沙箱临时 CA。

**Policy Engine（策略引擎）**：OpenShell 的策略执行组件（`crates/openshell-policy/`），整合 Landlock 文件系统策略、seccomp 系统调用过滤、OPA 网络策略和权限降级四个层次的安全控制。

**Privacy Router（隐私路由器）**：`crates/openshell-router/` 实现的推理请求路由组件。将 Agent 的 LLM API 调用路由到配置的后端，同时注入凭证、替换模型名称，确保敏感上下文不泄露。

**Provider（提供者）**：OpenShell 中凭证的抽象单元（`crates/openshell-providers/`），封装了 API Key、认证方式（Bearer / x-api-key）、基础 URL 等信息。支持自动发现和显式注册两种模式。

**Rego**：OPA 的声明式策略语言，用于编写访问控制规则。OpenShell 的网络策略用 Rego 表达 L4/L7 访问控制逻辑，支持 glob 模式匹配和进程祖先链检查。

**Sandbox（沙箱）**：OpenShell 的核心执行单元，以 Kubernetes Pod 形式运行。每个沙箱包含一个特权 supervisor 进程和一个受限的 Agent 进程，通过网络命名空间、Landlock、seccomp 实现多层隔离。

**seccomp（Secure Computing Mode）**：Linux 内核机制，限制进程可使用的系统调用。OpenShell 使用 seccomp BPF 过滤器阻止危险的套接字域（AF_NETLINK、AF_PACKET 等）。

**SSRF（Server-Side Request Forgery）**：服务端请求伪造攻击。OpenShell 的代理层实现多重 SSRF 防护：始终阻止回环地址和云元数据地址（169.254.0.0/16），默认阻止 RFC 1918 私有地址段。

**Supervisor（监管进程）**：沙箱内以特权身份运行的守护进程，负责初始化网络命名空间、启动代理和 SSH 服务器、加载策略引擎、执行权限降级，然后以受限身份启动 Agent 进程。实现位于 `crates/openshell-sandbox/`。

**Tool Use（工具使用）**：AI Agent 调用外部工具（如执行代码、访问 API、操作文件系统）的能力。OpenShell 的沙箱环境确保 Tool Use 在策略约束下安全执行。

**TUI（Terminal User Interface）**：OpenShell 的终端用户界面（`crates/openshell-tui/`），通过 `openshell term` 启动。提供键盘驱动的集群监控，每 2 秒自动刷新状态。

**veth pair（虚拟以太网对）**：Linux 网络命名空间间的虚拟网络接口对。OpenShell 为每个沙箱创建一对 veth 接口（宿主端 10.200.0.1、沙箱端 10.200.0.2），所有流量强制经过代理。

## 本章小结

本词汇表覆盖了理解 OpenShell 所需的核心术语。当阅读其他章节遇到不熟悉的概念时，可随时回到此处查阅。术语之间的交叉引用关系也反映了 OpenShell 各组件的紧密协作。
