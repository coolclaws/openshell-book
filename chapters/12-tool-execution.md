# 第 12 章 工具调用（Tool Use）的安全执行

> "Give a program the least privilege it needs, and it will still surprise you with what it can do."
> —— 最小权限原则的工程现实

AI Agent 的核心能力在于**工具调用**（Tool Use）：读写文件、执行代码、发起网络请求。但这也恰恰是最危险的攻击面——一个被提示注入攻击操纵的 Agent 可能通过工具调用窃取文件、安装后门或横向移动到内部网络。OpenShell 的设计哲学是：**工具调用必须在受约束的沙箱中执行，每一次操作都要经过策略引擎的裁决，且所有行为都可追溯**。

## 12.1 工具调用的执行模型

当 Agent 决定调用一个工具时——比如执行 `curl https://api.example.com` 或写入一个文件——这个操作最终会在沙箱内的一个子进程中执行。`crates/openshell-sandbox/` 中的 Supervisor 作为容器的 PID 1 运行，负责生成和监管所有子进程。

`ProcessHandle::spawn()` 构造 `tokio::process::Command` 时，会按严格顺序应用安全约束：

1. **`setpgid`**：将子进程放入独立进程组
2. **`setns`（netns）**：进入隔离的网络命名空间
3. **`drop_privileges`**：放弃 root 权限，切换到策略指定的用户/组
4. **`sandbox::apply`**：应用 Landlock 文件系统规则和 seccomp 系统调用过滤

这个顺序经过精心设计（参见 `architecture/sandbox.md`）：网络隔离先于文件系统限制，文件系统限制先于能力移除。`pre_exec` 闭包中只执行异步信号安全的系统调用——没有堆分配，没有库函数调用。权限放弃过程采用纵深验证：`initgroups() → setgid() → 验证 GID → setuid() → 验证 UID → 验证 setuid(0) 失败`，最后一步确认进程确实无法重新获取 root 权限。

## 12.2 文件系统隔离：Landlock LSM

文件操作是最常见的工具调用类型。Agent 可能需要读取项目源码、写入生成的代码、创建临时文件。`crates/openshell-policy/` 中定义的策略通过 Linux Landlock LSM 实现文件系统访问控制：

```yaml
filesystem_policy:
  include_workdir: true
  read_only: [/usr, /lib]
  read_write: [/sandbox, /tmp]
```

Landlock 构建一个**显式允许列表**：只读路径获得受限访问权限，读写路径（包括工作目录）获得完整权限。策略之外的路径完全不可访问。

为什么选择 Landlock 而不是传统的 chroot 或 mount namespace？因为 Landlock 是内核原生的安全模块，不需要 root 权限即可启用，且可以叠加到已有的命名空间隔离之上。`compatibility` 字段支持 `best_effort` 模式——当内核版本不完全支持所有 Landlock 特性时，系统记录警告并继续运行，而非直接失败。这在混合集群环境中至关重要。

## 12.3 网络请求的策略控制

当工具调用发起网络请求时，安全机制变得更加精密。沙箱运行在隔离的网络命名空间中（veth 对：宿主侧 `10.200.0.1/24`，沙箱侧 `10.200.0.2/24`），所有出站流量必须通过 Supervisor 的 HTTP CONNECT 代理。

代理在处理每个连接时执行**进程身份绑定**——这是 OpenShell 防止工具滥用的核心机制：

1. 通过 `/proc/{entrypoint}/net/tcp` 将源端口映射到 socket inode
2. 在后代进程的文件描述符中查找该 inode，定位发起连接的 PID
3. 读取 `/proc/{pid}/exe` 获取二进制路径
4. **TOFU（Trust On First Use）验证**：首次观察到的 SHA256 哈希值成为该二进制在沙箱生命周期内的可信基线，后续哈希不匹配立即拒绝连接
5. 收集祖先进程链（通过 PPid 遍历）和命令行路径（用于脚本解释器场景）

所有这些信息作为输入提交给嵌入式 OPA 策略引擎（基于 `regorus` crate），引擎评估 `data.openshell.sandbox.network_action` Rego 规则，返回 `"allow"` 或 `"deny"`。

## 12.4 L4/L7 策略层次

`crates/openshell-policy/` 中的策略框架提供两个执行层次：

**L4（传输层）**是默认模式，评估 host:port 匹配和二进制身份，不检查应用层流量。适用于大多数 TCP 连接场景。

**L7（应用层）**在策略中设置 `protocol: rest` 时激活，启用逐请求的 HTTP 解析和方法+路径规则评估。L7 层提供三种访问预设：`read-only`（GET/HEAD/OPTIONS）、`read-write`（额外允许 POST/PUT/PATCH）、`full`（所有方法和路径）。

执行模式分为 `audit`（默认，违规记录但放行）和 `enforce`（违规返回 403 JSON 响应）。审计模式允许团队在不中断工作流的情况下逐步收紧策略，这对于 Agent 工具调用的策略调优尤为重要——你很难预先知道 Agent 会调用哪些端点。

对于 HTTPS 流量的 L7 检查，策略可以设置 `tls: terminate`，此时 Supervisor 使用**临时沙箱 CA**（每个沙箱独立生成，与集群 mTLS PKI 完全隔离）执行中间人解密。解密后的明文 HTTP 经过 L7 规则评估，然后使用 Mozilla 根 CA 重新加密转发到上游。

## 12.5 防止工具权限提升

工具调用中的权限提升威胁来自多个方向，OpenShell 逐一设防：

**系统调用过滤**（seccomp BPF）：`SYS_socket` 调用被拦截并检查地址族参数。`AF_NETLINK`（防止操纵路由/防火墙）、`AF_PACKET`（防止原始数据包访问）、`AF_BLUETOOTH`、`AF_VSOCK` 始终被阻断。在代理模式下，仅允许 `AF_INET` 和 `AF_INET6` 以便与本地代理通信。

**SSRF 防护**：无论策略如何配置，以下地址始终被阻断——IPv4/IPv6 回环地址（`127.0.0.0/8`、`::1`）和链路本地地址（`169.254.0.0/16`、`fe80::/10`）。RFC 1918 私有地址（`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`）默认阻断，除非策略中 `allowed_ips` 显式允许。代理在连接前先解析 DNS 并验证所有解析出的 IP，防止通过 DNS 重绑定绕过。

**二进制完整性**：TOFU 哈希验证确保工具二进制在沙箱生命周期内不被篡改。如果 Agent 的工具调用试图替换 `curl` 为恶意版本后再发起请求，哈希不匹配会触发立即拒绝。

**旁路检测**：iptables 规则拦截试图绕过代理的直接网络连接。即使没有 iptables，网络命名空间的路由隔离仍提供基础防护。

## 12.6 动态策略更新

运行中的沙箱支持策略热更新（仅 gRPC 模式）。用户通过 `UpdateSandboxPolicy` RPC 提交新策略，Gateway 验证静态字段（文件系统策略、Landlock、进程配置）未被修改，然后持久化新版本。沙箱后台任务每 10 秒轮询一次（可配置），检测到新版本后调用 `OpaEngine::reload_from_proto()` 构建全新的策略引擎，原子替换旧引擎。

如果新策略加载失败，前一个引擎保持不变（Last-Known-Good 模式），确保沙箱始终有有效的安全策略。策略版本从 1 开始递增，每个版本有明确的状态追踪：`pending`（已接受未加载）、`loaded`（已生效）、`failed`（加载失败）、`superseded`（被更新版本取代）。

这套机制使得安全团队可以在不中断 Agent 工作的情况下**收紧或放宽工具调用的权限边界**——比如发现 Agent 需要访问新的 API 端点时，无需重建沙箱。

## 12.7 审计追踪

每一次经过代理的网络连接都会产生结构化日志，包含：发起进程的二进制路径、完整的祖先进程链、目标主机和端口、策略评估结果（allow/deny）、匹配的策略规则名称。日志可通过 `source`（`gateway`/`sandbox`/`all`）和 `level`（ERROR/WARN/INFO/DEBUG/TRACE）过滤，支持一次性查询和流式传输两种模式。

对于 L7 层的 HTTP 请求，审计粒度进一步细化到具体的 HTTP 方法和路径。`audit` 执行模式下的违规记录尤其有价值——它们揭示了 Agent 的实际行为模式，为策略从 `audit` 到 `enforce` 的迁移提供数据依据。

## 本章小结

OpenShell 的工具调用安全执行模型是一套纵深防御体系。`crates/openshell-sandbox/` 中的 Supervisor 以 PID 1 身份运行，按精确顺序叠加网络命名空间隔离、权限放弃、Landlock 文件系统规则和 seccomp 系统调用过滤。`crates/openshell-policy/` 中的策略框架通过嵌入式 OPA 引擎在 L4 和 L7 两个层次评估每一次网络连接，结合进程身份绑定和 TOFU 二进制验证确保工具调用的来源可信。SSRF 防护、动态策略更新和结构化审计追踪共同确保了：Agent 的工具调用能力被限制在安全边界之内，而安全团队拥有持续可见性和实时调整能力。
