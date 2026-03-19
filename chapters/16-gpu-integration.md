# 第 16 章 与 NVIDIA GPU 的集成

> "任何足够先进的技术都与魔法无异。" —— Arthur C. Clarke

在前面的章节中，我们已经深入了解了 OpenShell 如何通过多层隔离为 AI Agent 构建安全的执行环境。但当 Agent 需要运行本地推理、微调模型或执行 CUDA 计算密集型任务时，纯 CPU 沙箱就显得力不从心了。本章将详细探讨 OpenShell 如何将宿主机的 NVIDIA GPU 安全地透传到沙箱内部，以及为什么默认镜像刻意排除了 GPU 库。

## 16.1 GPU 透传的前提条件

要在 OpenShell 沙箱中使用 GPU，宿主机必须满足两个硬性要求：

1. **NVIDIA 驱动程序**：宿主机内核必须安装与 GPU 硬件匹配的 NVIDIA 驱动。驱动负责在内核态与 GPU 硬件通信，是整条链路的地基。
2. **NVIDIA Container Toolkit**：这是 NVIDIA 官方提供的容器运行时扩展，它通过 `nvidia-container-runtime` hook 在容器启动时将 GPU 设备节点（`/dev/nvidia*`）、驱动库和 CUDA 运行时自动挂载到容器内部。

OpenShell 的部署模型是 K3s 运行在单个 Docker 容器内。当启用 GPU 时，K3s 容器本身需要获得宿主机 GPU 的访问权限，然后再通过 Kubernetes 的设备插件机制将 GPU 资源调度给沙箱 Pod。这种层级透传的设计保证了 GPU 访问始终在容器运行时的管控之下，而不是绕过隔离直接暴露硬件。

## 16.2 为什么默认镜像不包含 GPU 库

这是一个刻意的设计决策，背后有两层考量：

**安全极简主义（Security Minimalism）**：OpenShell 的核心哲学是最小权限原则。默认沙箱镜像只包含 Agent 运行所需的最小工具集——Python 3.13、Node 22、git、基本网络诊断工具等。CUDA 工具链和 GPU 驱动库体积庞大（通常超过 2 GB），而且包含直接与内核驱动交互的二进制文件。将这些库纳入默认镜像，意味着每个沙箱——即使完全不需要 GPU——都会携带一个额外的攻击面。正如 `crates/openshell-sandbox/` 中沙箱构建逻辑所体现的，镜像层越少，可被利用的组件就越少。

**镜像体积控制**：默认镜像需要在 `openshell sandbox create` 时快速拉取和启动。如果默认包含 CUDA 库，镜像体积会从数百 MB 膨胀到数 GB，严重影响首次启动体验。对于绝大多数文本交互型 Agent（如 Claude Code、OpenCode、Codex），GPU 完全是非必要的。

这种"默认精简、按需扩展"的策略，与 OpenShell 策略系统中静态策略（创建时锁定）和动态策略（运行时热更新）的分层思想一脉相承：只在明确需要时才引入额外能力。

## 16.3 构建 GPU 自定义镜像

当确实需要 GPU 支持时，OpenShell 提供了灵活的自定义容器机制。用户可以通过 `--from` 参数指定自定义 Dockerfile 或镜像：

```bash
# 从本地 Dockerfile 构建 GPU 镜像
openshell sandbox create --gpu --from ./gpu-sandbox/ -- claude

# 从容器仓库拉取预构建的 GPU 镜像
openshell sandbox create --gpu --from registry.io/my-gpu-image:v1 -- claude
```

自定义 GPU 镜像的 Dockerfile 通常基于 NVIDIA 官方 CUDA 基础镜像，然后叠加 OpenShell 沙箱所需的工具链。关键要点是：沙箱的 supervisor 进程始终从节点文件系统侧加载（side-loaded），而非烘焙到镜像中，这保证了即使使用自定义镜像，OpenShell 的安全监管层也不会被绕过。

OpenShell 还内置了一个智能检测机制：当镜像名的最后一个组件包含 `gpu` 字符串时（例如 `nvidia-gpu:latest`），系统会自动推断 GPU 意图，等效于传递了 `--gpu` 标志。这个启发式设计减少了用户的心智负担。

## 16.4 CUDA 工具链集成

在 GPU 沙箱内部，CUDA 工具链的运作依赖以下关键路径：

- **设备节点**：`/dev/nvidia0`、`/dev/nvidiactl`、`/dev/nvidia-uvm` 等由 Container Toolkit 在容器启动时自动挂载
- **驱动库**：`libnvidia-ml.so`、`libcuda.so` 等从宿主机动态映射
- **CUDA 运行时**：`libcudart.so` 及相关库由自定义镜像自身携带
- **环境变量**：`NVIDIA_VISIBLE_DEVICES`、`NVIDIA_DRIVER_CAPABILITIES` 控制沙箱可见的 GPU 数量和能力子集

这种分离——驱动库来自宿主机，CUDA 运行时来自镜像——是 NVIDIA Container Toolkit 的标准架构，OpenShell 通过 K3s 的设备插件机制将其无缝衔接。

## 16.5 GPU 加速 Agent 推理的应用场景

GPU 沙箱为以下场景打开了大门：

1. **本地模型推理**：通过 Ollama 在沙箱内运行量化模型（如 Llama、Mistral），结合 OpenShell 的 `inference.local` 透明代理，Agent 可以在完全离线的环境中完成推理，敏感数据不出沙箱边界。
2. **模型微调与评估**：Agent 可在隔离环境中安全地运行 LoRA 微调任务，策略引擎确保训练数据不会被意外外泄。
3. **计算密集型工具调用**：当 Agent 的 tool use 涉及图像处理、向量检索或科学计算时，GPU 加速可以将延迟从秒级降低到毫秒级。

值得注意的是，`crates/openshell-router/` 中的推理路由器在流式响应模式下直接在沙箱内执行，不需要经过 Gateway 中转，这意味着本地 GPU 推理的延迟取决于模型本身，而非网络链路。

## 16.6 安全约束与 GPU

GPU 透传并不意味着安全降级。OpenShell 的多层防护在 GPU 场景下依然生效：

- **Seccomp 过滤器**：默认策略屏蔽了 `AF_NETLINK`（防止路由表操纵）、`AF_PACKET`（防止原始包捕获）等危险套接字域，GPU 计算所需的 IOCTL 系统调用不受影响
- **网络命名空间隔离**：所有出站流量仍然通过 veth 对（10.200.0.1 ↔ 10.200.0.2）经由 HTTP CONNECT 代理，OPA/Rego 策略引擎照常评估每个请求
- **权限降级**：supervisor 在启动 Agent 进程前仍会执行 `setuid()`/`setgid()` 权限降级，确保即使 Agent 能访问 GPU，也无法提升到 root 权限

唯一的额外风险在于 GPU 驱动本身的攻击面——这是任何容器化 GPU 方案的固有限制，OpenShell 通过 Landlock 文件系统策略将 GPU 设备节点的访问范围限制在必要的最小集合内。

## 本章小结

本章揭示了 OpenShell 在 GPU 集成上的设计哲学：默认安全、按需启用。通过将 GPU 库排除在默认镜像之外，OpenShell 为绝大多数不需要 GPU 的 Agent 保持了精简和安全；而通过 NVIDIA Container Toolkit 集成和自定义镜像机制，需要 GPU 的工作负载可以在不牺牲沙箱隔离的前提下获得硬件加速能力。GPU 不是特权的入口，而是策略管控下的另一种资源——这正是 OpenShell 安全优先理念的自然延伸。
