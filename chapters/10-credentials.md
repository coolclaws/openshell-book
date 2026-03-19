# 第 10 章 密钥与凭证管理

> "The best secret is the one that never touches disk."
> —— 安全工程领域的古老信条

在 AI Agent 的运行时环境中，凭证管理是一个被严重低估的工程难题。Agent 需要调用 Claude、GPT、GitHub 等外部服务，这意味着 `ANTHROPIC_API_KEY`、`OPENAI_API_KEY`、`GITHUB_TOKEN` 等敏感令牌必须以某种方式到达进程空间。传统做法是将密钥写入 `.env` 文件或挂载 Kubernetes Secret 卷——但这两种方式都会让明文凭证出现在沙箱的文件系统上，给攻击者留下可利用的窗口。OpenShell 选择了一条完全不同的路径：**凭证永远不落盘，只在运行时通过环境变量占位符注入，真正的密钥值仅存在于 Supervisor 进程的内存中**。

## 10.1 Provider 抽象：为什么需要"命名凭证包"

打开 `crates/openshell-providers/` 目录，你会发现 OpenShell 没有在每个工具或每个沙箱中各自管理密钥，而是引入了一个一等公民实体——**Provider**。一个 Provider 包含以下字段：

- **id**：系统自动生成的唯一标识符
- **name**：用户自定义的可读标签
- **type**：规范化的服务类型标识（`claude`、`github`、`gitlab`、`openai` 等）
- **credentials**：密钥键值对（仅此字段为机密数据）
- **config**：非机密的配置参数

这种设计背后的核心考量是**关注点分离**。用户只需配置一次 Provider，之后任何需要访问该外部服务的沙箱都可以通过名称引用它。`crates/openshell-providers/` 中的每个 Provider 类型都实现了 `ProviderPlugin` trait，定义了该类型的凭证发现逻辑。系统还内置了别名归一化机制：`"gh"` 自动映射为 `"github"`，`"glab"` 映射为 `"gitlab"`，避免用户因命名差异而重复创建。

## 10.2 凭证自动发现

Provider 系统支持从多个渠道自动发现已有凭证：

**环境变量扫描**方面，系统会检测 `ANTHROPIC_API_KEY`、`CLAUDE_API_KEY`（Claude）、`GITHUB_TOKEN`、`GH_TOKEN`（GitHub）、`GITLAB_TOKEN`、`GLAB_TOKEN`、`CI_JOB_TOKEN`（GitLab）、`NVIDIA_API_KEY`、`OPENAI_API_KEY` 等常见变量。

**配置文件发现**方面，系统会读取 `~/.claude.json`、`~/.config/gh/hosts.yml`、`~/.config/glab-cli/config.yml` 等标准位置。值得注意的是，发现引擎会拒绝包含 `..` 路径逃逸组件的路径展开，且只解析 `.json` 文件——`.yml` 和 `.yaml` 文件仅检查是否存在。

为什么要做自动发现？因为开发者通常已经在本地配置好了这些工具的凭证。自动发现减少了手动输入的摩擦，让 `openshell sandbox create` 可以在交互模式下自动从本地状态创建缺失的 Provider，并在名称冲突时自动重试。发现逻辑通过 `DiscoveryContext` 抽象与实际文件系统解耦，生产环境使用 `RealDiscoveryContext`，测试使用 `MockDiscoveryContext`。

## 10.3 环境变量注入：为什么不用文件系统

这是 OpenShell 凭证管理最关键的设计决策。沙箱创建时，凭证**不会**嵌入到 Pod 规格中。取而代之的是，沙箱 Supervisor 在运行时通过 `GetSandboxProviderEnvironment` gRPC 调用从 Gateway 获取凭证，然后执行一套占位符策略：

1. **获取凭证**：Supervisor 通过 mTLS 保护的 gRPC 通道从 Gateway 拉取真实密钥值
2. **生成占位符**：将凭证转换为 `openshell:resolve:env:ANTHROPIC_API_KEY` 形式的占位符
3. **注入子进程**：子进程（包括入口点和 SSH 会话）的环境变量中只包含占位符
4. **出站代理重写**：Supervisor 在出站 HTTP 代理层拦截请求，将占位符替换为真实密钥值

这套机制确保了**子进程永远不会接触到原始凭证**。即使沙箱内的恶意代码执行 `env | grep API_KEY`，看到的也只是无意义的占位符字符串。真正的密钥解析发生在 Supervisor 的代理层，而 Supervisor 运行在沙箱的信任边界之外。

为什么不直接用 Kubernetes Secret 挂载？因为挂载卷意味着凭证以文件形式存在于容器文件系统中，任何能读取 `/run/secrets/` 的进程都能获取明文。OpenShell 的占位符方案将攻击面从"文件系统读取"缩小到"内存中的代理进程"，后者的防护面显著更小。

## 10.4 Gateway mTLS 与 PKI 引导

凭证在 Supervisor 和 Gateway 之间传输时，靠什么保护？答案是**双向 TLS（mTLS）**。`architecture/gateway-security.md` 详细描述了这套 PKI 体系：

集群引导时，`crates/openshell-bootstrap/` 中的 `reconcile_pki()` 函数使用 `rcgen` 库生成一套单层 CA 体系：

- **Root CA**（`openshell-ca`）：自签名根证书
- **Server 证书**（`openshell-server`）：Gateway 身份，包含 DNS SAN
- **Client 证书**（`openshell-client`）：CLI 和所有沙箱 Pod 共享

一个重要的设计选择是：CA 私钥**不持久化**到 Kubernetes Secret 中，只在生成时存在于内存。这意味着无法在线签发新证书，轮换时必须重新生成整套 PKI。这看似不便，实则大幅缩小了密钥泄露的影响半径——没有持久化的 CA 私钥，就没有被窃取后持续签发恶意证书的风险。

证书通过三个 Kubernetes Secret 分发：`openshell-server-tls`（Gateway 使用）、`openshell-server-client-ca`（Gateway 验证客户端）、`openshell-client-tls`（沙箱和 CLI 使用）。文件写入采用原子操作策略：临时目录写入、验证、重命名，失败时回滚。

## 10.5 凭证轮换与信任模型

当 Provider 凭证需要更新时，用户通过 `UpdateProvider` gRPC 调用提交新值，Gateway 在对象存储中更新记录。下一次沙箱 Supervisor 拉取环境时，会自动获得最新凭证。已运行的沙箱则需要重启或重新拉取才能生效。

信任模型的边界清晰（参见 `architecture/sandbox-providers.md`）：

- CLI 输出刻意省略密钥值
- 凭证不持久化到沙箱规格中
- `OPENSHELL_SSH_HANDSHAKE_SECRET` 显式排除在子进程环境之外
- 包含点号、短横线、空格等无效环境变量名的凭证会被跳过并发出警告
- 当多个 Provider 存在重复的凭证键时，第一个 Provider 的值优先

这套信任模型接受了一个明确的折中：所有沙箱共享同一张客户端证书（`CN=openshell-client`），TLS 之后的身份识别依赖 `x-sandbox-id` gRPC 元数据头。这在 mTLS 认证的通道上是安全的，但意味着单张客户端证书泄露会影响整个集群。

## 本章小结

OpenShell 的凭证管理体系围绕一个核心原则构建：**密钥永远不应该出现在沙箱可访问的文件系统上**。`crates/openshell-providers/` 中的 Provider 抽象将凭证管理集中化，自动发现机制降低了配置摩擦，占位符注入方案将真实密钥隔离在 Supervisor 内存中，而 mTLS PKI 体系保护了凭证在传输过程中的安全。这些设计选择共同构成了一道纵深防御体系：即使沙箱被完全攻破，攻击者也无法从环境变量或文件系统中提取出可用的 API 密钥。
