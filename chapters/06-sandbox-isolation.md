# 第 6 章 进程隔离与沙盒机制

> "Defense in depth is the only strategy that survives contact with a determined adversary."
> —— NSA Information Assurance Technical Framework

## 6.1 隔离的哲学：纵深防御

沙盒隔离不是一道墙，而是一系列同心圆——每一层都假设外层可能被突破。OpenShell 在 `crates/openshell-sandbox/` 中实现了四层隔离机制：容器级隔离（K3s Pod）、网络命名空间隔离、文件系统访问控制（Landlock）、系统调用过滤（seccomp）。即使攻击者突破了策略层面的网络控制，seccomp 仍然阻止它创建原始套接字；即使绕过了 seccomp，网络命名空间的路由规则仍然将流量导向代理；即使突破了代理，Landlock 仍然阻止它访问敏感文件。

**为什么需要这么多层？** 因为 AI Agent 的攻击面与传统应用有本质区别。Agent 执行的指令来自 LLM 的推理结果，而 LLM 的行为可以通过 prompt injection 被外部攻击者操纵。单一的安全机制无法应对这种"内部威胁"模型——攻击者不是在试图从外部进入沙盒，而是在沙盒内部操纵一个拥有执行权限的进程。

## 6.2 容器级隔离：单 Docker 容器中的 K3s

OpenShell 的部署模型令人印象深刻：**整个 K3s 集群运行在单个 Docker 容器中。** Gateway（控制平面）和 Sandbox（数据平面）作为 K3s 中的 Pod 运行。这一设计在 `architecture/sandbox.md` 中有详细描述。

每个沙盒作为一个独立的容器运行 `openshell-sandbox` 二进制文件。但 OpenShell 的沙盒被设计为可以脱离集群独立运行——文档明确指出："The sandbox is designed to operate both as part of a cluster and as a standalone component without any cluster infrastructure." 这种双模能力支持三个关键场景：

- **本地开发**：无需 Gateway，直接以文件策略启动沙盒
- **CI/CD 集成**：在 Pipeline 中以独立模式运行 Agent 任务
- **离线部署**：在无网络环境中提供完整的沙盒隔离

**为什么选择 K3s 而非完整的 Kubernetes？** K3s 是 Kubernetes 的轻量级发行版，单二进制文件部署，内存占用仅为完整 K8s 的一半。对于"开发者本地运行"的核心使用场景，完整 Kubernetes 的资源开销是不可接受的。

## 6.3 网络命名空间：隔离的网络栈

Linux 网络命名空间是 OpenShell 网络隔离的基石。在 `crates/openshell-sandbox/` 的启动序列中，沙盒创建一个完全独立的网络栈：

```
宿主命名空间                    沙盒命名空间
veth-h-{uuid}                 veth-s-{uuid}
10.200.0.1/24  ←— veth 对 —→  10.200.0.2/24
     ↓                              ↓
代理监听器                      Agent 进程
     ↓                        (默认路由 → 10.200.0.1)
Internet (经 OPA 过滤)
```

沙盒命名空间内的默认路由指向宿主侧的代理监听器——这意味着 **Agent 进程的每一个出站连接都必须经过 HTTP CONNECT 代理**。UUID 命名的 veth 对确保多沙盒并行运行时不会冲突。

在 pre-exec 闭包中（`fork()` 之后、`exec()` 之前），`setns()` 系统调用将子进程切换到沙盒命名空间。**这个时间窗口极其敏感——只能执行 async-signal-safe 操作。** 这也是为什么这段代码必须使用 unsafe Rust：`setns` 是一个直接操作内核状态的 FFI 调用。

### 旁路检测

一个设计良好的沙盒不仅要阻止越权行为，还要能**检测到越权尝试**。OpenShell 通过 iptables 规则和 `/dev/kmsg` 内核日志监控实现旁路检测：

- **快速拒绝**：绕过代理的 TCP/UDP 连接立即收到 ICMP 拒绝响应，而不是超时
- **结构化日志**：每个拒绝事件记录目标地址、端口、协议和尝试连接的二进制路径
- **速率限制**：日志限制在每秒 5 条、突发 10 条，防止日志洪水

这些检测事件通过 `bypass_monitor` 模块汇入拒绝事件聚合管道，为策略改进提供数据支撑。

## 6.4 Landlock 文件系统隔离

Landlock 是 Linux 5.13 引入的安全模块（LSM），允许非特权进程自行限制文件系统访问。OpenShell 使用 Landlock ABI V1 实现细粒度的文件访问控制：

- **只读路径**：仅授予 `GET`/`LIST`/`OPEN` 权限——Agent 可以读取代码但无法修改
- **读写路径**：授予完整权限（包括 `DELETE`/`CREATE`/`CHMOD`）——仅限于工作目录等必要路径
- **空列表处理**：如果读和写列表都为空，则跳过 Landlock——这是一个有意识的"退出"机制

**为什么使用 Landlock 而非传统的 chroot 或 bind mount？** Landlock 在进程层面生效，不需要 root 权限或复杂的文件系统准备。更关键的是，Landlock 规则一旦在 `exec()` 前应用就不可修改——即使 Agent 进程被完全劫持，攻击者也无法放宽文件系统限制。

兼容性策略在 `crates/openshell-sandbox/` 中通过枚举类型表达：`BestEffort` 模式在 Landlock 不可用时记录警告并继续运行，`HardRequirement` 模式则直接终止沙盒。这种设计让运维人员可以根据安全需求选择适当的降级策略。

## 6.5 Seccomp 系统调用过滤

Seccomp BPF（Berkeley Packet Filter）在内核层面过滤系统调用。OpenShell 的 seccomp 策略关注一个特定目标：**阻止创建可以绕过代理的网络套接字。**

策略根据网络模式分为三级：

| 模式 | 始终阻止 | 额外阻止 | 允许 |
|------|---------|---------|------|
| Block | AF_NETLINK, AF_PACKET, AF_BLUETOOTH, AF_VSOCK | AF_INET, AF_INET6 | — |
| Proxy | AF_NETLINK, AF_PACKET, AF_BLUETOOTH, AF_VSOCK | — | AF_INET/AF_INET6（经代理） |
| Allow | — | — | 全部 |

**为什么在 Proxy 模式下允许 AF_INET/AF_INET6？** 因为 Agent 进程需要通过 veth 对连接到宿主侧的代理——这本身就是一个 TCP 连接。seccomp 在这里与网络命名空间形成互补：命名空间确保流量必须经过代理，seccomp 阻止创建可能绕过 TCP/IP 协议栈的原始套接字。

值得注意的是，`AF_NETLINK` 被始终阻止。Netlink 套接字可以查询和修改内核的网络配置——如果 Agent 获得了 Netlink 访问权，它可能修改路由表来绕过代理。这是一个深思熟虑的安全决策，体现了对 Linux 网络子系统攻击面的深入理解。

## 6.6 代理层的策略执行

HTTP CONNECT 代理是网络隔离的"关卡"，运行在宿主命名空间中。每个连接请求都经过严格的处理流水线：

1. **解析**：提取目标主机名和端口
2. **身份解析**：通过 `/proc` 文件系统确定发起进程的二进制路径、PID、祖先链
3. **TOFU 验证**：验证二进制文件的 SHA256 哈希自首次观察以来未变（Trust-On-First-Use）
4. **OPA 评估**：将完整的执行上下文提交给策略引擎
5. **SSRF 防护**：拒绝任何解析到内部 IP（RFC 1918、环回、链路本地）的连接
6. **建立隧道**：允许则建立 TCP 隧道，否则返回 403 Forbidden

SSRF 防护值得特别强调——即使策略允许某个域名，如果该域名解析到内部 IP 地址，连接仍会被拒绝。这防止了攻击者通过 DNS 重绑定攻击从沙盒内部访问宿主网络。

## 6.7 SSH 隧道与交互式访问

`crates/openshell-sandbox/` 中的 `ssh` 模块使用 `russh` crate 实现了一个嵌入式 SSH 服务器，为开发者提供交互式访问沙盒的能力（sandbox-connect 功能）。

SSH 认证采用预握手验证机制：HMAC-SHA256 签名覆盖一个秘密 token、时间戳和 nonce，支持可配置的时钟偏差容忍度。连接建立后，SSH 会话分配 PTY（伪终端）对用于交互式 Shell，并追踪终端窗口尺寸变化。

**关键安全约束：SSH Shell 进程与主 Agent 进程经历完全相同的隔离流程。** 它进入同一个网络命名空间、执行相同的权限降低、应用相同的 Landlock 和 seccomp 规则。SSH 不是"后门"——它是另一个受沙盒约束的入口点。

## 6.8 自定义容器与平台兼容性

OpenShell 支持自定义容器镜像，允许用户为特定的 Agent 工作负载构建专用环境。在沙盒创建时，用户可以指定基础镜像，OpenShell 在其上叠加安全层。

平台兼容性矩阵反映了 Linux 优先的设计：Landlock、seccomp、网络命名空间和进程身份绑定在 Linux 上完整可用，在其他平台上优雅降级为 no-op stub。代理和 SSH 功能在所有平台上可用，但隔离能力受限。**这种降级策略允许开发者在 macOS 上进行开发和测试，同时确保生产环境在 Linux 上获得完整的安全保护。**

## 6.9 资源清理与僵尸进程回收

作为沙盒容器中的 PID 1 进程，`openshell-sandbox` 承担了 init 进程的职责。它注册 SIGCHLD 信号处理器和后台回收任务，收集被孤立的子进程。这是一个容易被忽视但极其重要的细节——如果 Agent 产生的子进程成为孤儿，没有 PID 1 的回收机制，它们将变成僵尸进程，最终耗尽进程表。

沙盒退出时的清理包括：删除 veth 对和网络命名空间、清理临时 TLS 文件（`/etc/openshell-tls/`）、回收所有子进程。这种"创建即注册清理"的模式确保无论沙盒如何退出——正常结束、超时（退出码 124）还是异常终止——都不会留下资源泄漏。

## 本章小结

本章深入分析了 OpenShell 的四层隔离机制：K3s Pod 提供容器级隔离，网络命名空间配合 HTTP CONNECT 代理实现策略驱动的网络控制，Landlock 限制文件系统访问范围，seccomp 阻止危险的系统调用。这些机制在 `crates/openshell-sandbox/` 中协同工作，形成纵深防御体系。旁路检测、SSRF 防护和 TOFU 验证等细节体现了对真实攻击场景的深入考量。SSH 隧道提供了交互式访问能力而不削弱隔离保证。在设计上，这套机制遵循"先建墙再放人"的原则——所有安全约束在 Agent 进程启动前就位，一旦应用就不可修改。
