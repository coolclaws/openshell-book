# 第 9 章 资源限制与配额（CPU/内存/IO）

> "系统的可靠性不取决于单个组件是否会失败，而取决于一个组件的失败是否会拖垮整个系统。"
> —— 故障隔离的工程哲学

## 9.1 多租户环境下的资源隔离挑战

在 OpenShell 的典型部署场景中，多个 AI Agent 沙箱同时运行在同一物理集群上。每个 Agent 的资源消耗具有高度不确定性——一个代码生成任务可能仅需几百兆内存，而一个数据处理任务可能试图占用数十 GB。如果没有严格的资源隔离，一个行为异常的 Agent 就能耗尽整个节点的资源，导致其他所有 Agent 的任务失败。

这不仅是稳定性问题，更是**安全问题**。攻击者可以通过精心构造的提示触发资源耗尽——例如让 Agent 生成一个无限循环的程序、分配巨量内存、或执行密集的磁盘写入。这类**资源耗尽攻击**（Resource Exhaustion Attack）虽然不直接窃取数据，却能有效地造成拒绝服务（DoS），影响平台上的所有用户。

OpenShell 选择基于 **K3s/Kubernetes** 原语来实现资源管理，这一决策的核心考量是：不重新发明轮子。Kubernetes 的资源管理经过了大规模生产环境的验证，其 cgroup 集成、调度算法和配额系统已经是工业级解决方案。OpenShell 要做的是将这些能力正确地映射到 Agent 沙箱的场景中。

## 9.2 Kubernetes 资源请求与限制

在 OpenShell 的部署架构中，每个 Agent 沙箱对应一个 Kubernetes Pod。资源控制通过 Pod 的 `resources` 字段来声明，分为 `requests`（请求）和 `limits`（限制）两个维度。

```yaml
# deploy/ 目录下的沙箱 Pod 模板
resources:
  requests:
    cpu: "500m"
    memory: "512Mi"
    ephemeral-storage: "1Gi"
  limits:
    cpu: "2000m"
    memory: "2Gi"
    ephemeral-storage: "5Gi"
```

**Requests** 是调度器的承诺——Kubernetes 保证该 Pod 至少能获得这些资源。**Limits** 是硬性上限——超过就会被强制限制或终止。为什么需要两个值而非一个？因为 Agent 的资源使用具有突发性：大多数时间它可能只需要 500m CPU，但在编译代码时短暂需要 2000m。requests/limits 的分离允许资源**超售**（overcommit），提高集群利用率，同时通过 limits 防止单个 Agent 失控。

在 `deploy/` 配置中，OpenShell 为不同的 Agent 类型定义了不同的资源配置模板。代码编写类 Agent 通常需要更多 CPU 和临时存储，而对话类 Agent 则更侧重内存。这种差异化配置避免了一刀切造成的资源浪费。

## 9.3 基于 cgroup 的 CPU 约束

Kubernetes 的 CPU limits 最终通过 Linux cgroup v2 的 CPU 控制器来执行。当一个 Agent 沙箱被分配 `cpu: "2000m"`（即 2 个 CPU 核心）的限制时，cgroup 会在每个调度周期（通常 100ms）内限制该进程组最多使用 200ms 的 CPU 时间。

OpenShell 在 CPU 管理上做了一个重要的权衡：**不绑定特定 CPU 核心**（即不使用 cpuset），而是允许沙箱在所有可用核心上调度。原因在于 Agent 的 CPU 使用模式是典型的突发性负载——短时间高峰之后是长时间空闲。固定核心绑定会导致高峰时受限于少数核心的算力，而空闲时又浪费了预留的核心。通过 CFS（Completely Fair Scheduler）带宽控制，Agent 可以灵活利用集群中瞬时空闲的 CPU 资源，同时在竞争加剧时被公平地限流。

这一设计通过 Kubernetes 的 Kube crate 接口与底层 cgroup 交互，在 Rust 层面确保了资源配置的正确传递。

## 9.4 内存约束与 OOM 处理

内存限制是资源管理中最严苛的一环，因为内存不像 CPU 那样可以"节流"——当进程试图分配超出限制的内存时，内核的 OOM Killer 会直接终止该进程。

OpenShell 通过 cgroup 的 `memory.max` 控制实施内存硬限制。当 Agent 沙箱的内存使用触达上限时，沙箱进程会被终止，OpenShell 会记录 OOM 事件并向用户报告任务失败原因。为什么选择直接终止而非其他策略（如 swap 到磁盘）？因为在多租户环境中，swap 会将内存压力转化为 IO 压力，影响范围从单个沙箱扩散到整个节点上的所有工作负载。快速失败（fail fast）比缓慢降级更符合 Agent 执行场景的需求——用户宁愿立即收到错误并调整参数，也不愿等待一个越来越慢最终超时的任务。

在 `deploy/` 的配置中，OpenShell 还设置了 `memory.high` 作为软限制阈值。当内存使用接近软限制时，内核会主动回收该 cgroup 的可回收内存（如页缓存），在真正触发 OOM 之前进行缓冲。

## 9.5 IO 限制与存储配额

磁盘 IO 是另一个容易被忽视但影响深远的资源维度。一个 Agent 如果不受限制地执行密集磁盘写入，会占用块设备的全部 IO 带宽，导致同一节点上的其他 Agent 响应延迟急剧上升。

OpenShell 通过两个层面控制 IO 资源：

**IO 吞吐量限制**：利用 cgroup v2 的 `io.max` 控制器，对沙箱的读写带宽设置上限。例如限制单个沙箱的写入速率不超过 50MB/s，防止突发性的大量写入拖垮存储后端。

**临时存储配额**：通过 Kubernetes 的 `ephemeral-storage` 限制，控制沙箱可以使用的临时磁盘空间总量。当 Agent 生成的临时文件（日志、编译产物、下载内容等）超出配额时，Pod 会被驱逐。这一机制在 `deploy/` 配置中定义，由 K3s 的 kubelet 负责监控和执行。

选择 `ephemeral-storage` 而非独立的磁盘卷配额，是因为 Agent 沙箱的存储需求是临时性的——任务完成后数据即可丢弃。使用临时存储避免了持久卷的管理开销，同时简化了沙箱的生命周期管理。

## 9.6 K3s 如何执行资源配额

OpenShell 选择 K3s 而非完整 Kubernetes 发行版作为底层编排器，原因之一是 K3s 的轻量级特性更适合沙箱场景——它的内存占用远小于标准 Kubernetes，让更多资源留给实际的 Agent 工作负载。

在 K3s 中，资源配额的执行链路如下：Pod 的资源声明通过 kubelet 转化为对应的 cgroup 配置，cgroup v2 控制器在内核层面执行实际的资源限制。OpenShell 通过 `deploy/` 目录下的 Kubernetes 清单文件定义 ResourceQuota 和 LimitRange 对象，在命名空间级别设置资源总量上限。

**ResourceQuota** 限制了一个命名空间内所有沙箱的资源总和——例如一个租户最多使用 32 个 CPU 核心和 64GB 内存。**LimitRange** 则设置了单个沙箱的默认值和允许范围——防止用户创建资源配置过大或过小的沙箱。

这种两级配额体系（命名空间级 + Pod 级）确保了资源公平性：单个沙箱不能耗尽节点资源，单个租户也不能耗尽集群资源。

## 9.7 资源使用监控与告警

资源限制只是防线的一半，另一半是**可观测性**。OpenShell 通过 Kubernetes 原生的 Metrics API 采集每个沙箱的实时资源使用数据，包括 CPU 使用率、内存占用、IO 吞吐量和网络流量。

监控数据的价值不仅在于事后分析，更在于**异常检测**。一个正常的代码编写 Agent 的 CPU 使用模式通常呈现"短时高峰、长时低谷"的特征。如果监控系统观察到某个 Agent 持续高 CPU 使用且无相应输出，这可能意味着它陷入了无限循环或正在执行挖矿程序。这类异常模式可以触发自动告警甚至自动终止机制，将资源监控从被动观察升级为主动防御。

## 本章小结

本章探讨了 OpenShell 基于 K3s/Kubernetes 原语的资源管理体系。通过 requests/limits 的分层配置，OpenShell 在资源利用率和安全隔离之间取得了平衡。cgroup v2 在内核层面执行 CPU 带宽限制、内存硬限制和 IO 吞吐量控制，确保单个 Agent 的异常行为不会影响其他租户。`deploy/` 目录下的 ResourceQuota 和 LimitRange 在命名空间级别提供了多租户资源公平保障。选择 K3s 作为编排器、采用临时存储而非持久卷、实施快速失败的 OOM 策略——这些设计决策都围绕着同一个目标：在不可预测的 Agent 行为面前，保持平台整体的稳定性和安全性。结合前两章的文件系统和网络控制，OpenShell 的安全三角——**访问控制、通信管控、资源隔离**——至此完整闭合。
