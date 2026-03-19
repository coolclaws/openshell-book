# 附录 B 核心 API 速查

> "好的参考手册不需要从头读到尾，只需要在需要时找得到。"

本附录汇总 OpenShell 的核心接口，供日常开发和运维快速查阅。

## B.1 CLI 命令速查

### 沙箱管理

| 命令 | 说明 |
|------|------|
| `openshell sandbox create -- <agent>` | 创建沙箱并启动指定 Agent |
| `openshell sandbox create --gpu --from <source> -- <agent>` | 创建 GPU 沙箱，指定自定义镜像来源 |
| `openshell sandbox create --from ./dir -- <cmd>` | 从本地 Dockerfile 构建沙箱 |
| `openshell sandbox create --from registry.io/img:tag -- <agent>` | 从容器仓库拉取镜像 |
| `openshell sandbox create --remote user@host -- <agent>` | 在远程主机上创建沙箱 |
| `openshell sandbox connect [name]` | SSH 连接到运行中的沙箱 |
| `openshell sandbox list` | 列出所有沙箱 |

### 策略管理

| 命令 | 说明 |
|------|------|
| `openshell policy set <name> --policy file.yaml` | 应用或更新沙箱的运行时策略 |
| `openshell policy get <name>` | 查看沙箱当前策略 |

### 推理配置

| 命令 | 说明 |
|------|------|
| `openshell inference set --provider <p> --model <m>` | 配置用户推理路由 |
| `openshell inference set --system --provider <p> --model <m>` | 配置系统推理路由 |

### Provider 管理

| 命令 | 说明 |
|------|------|
| `openshell provider create --type <type>` | 注册凭证 Provider |

### 监控与调试

| 命令 | 说明 |
|------|------|
| `openshell term` | 启动 TUI 实时监控面板 |
| `openshell logs [name] --tail` | 流式查看沙箱日志 |

## B.2 核心 Crate 公开接口概览

| Crate | 路径 | 核心职责 |
|-------|------|----------|
| `openshell-bootstrap` | `crates/openshell-bootstrap/` | K3s 集群引导与初始化 |
| `openshell-cli` | `crates/openshell-cli/` | 命令行解析与子命令分发 |
| `openshell-core` | `crates/openshell-core/` | 共享类型定义、错误类型、工具函数 |
| `openshell-policy` | `crates/openshell-policy/` | OPA/Rego 引擎封装、Landlock/seccomp 策略应用 |
| `openshell-providers` | `crates/openshell-providers/` | 凭证 Provider 管理、API Key 注入 |
| `openshell-router` | `crates/openshell-router/` | 推理请求路由、协议识别、请求变换 |
| `openshell-sandbox` | `crates/openshell-sandbox/` | Supervisor 进程、网络命名空间、代理服务器 |
| `openshell-server` | `crates/openshell-server/` | Gateway gRPC 服务、SQLite 存储、CRD 控制器 |
| `openshell-tui` | `crates/openshell-tui/` | 终端 UI、键盘导航、实时状态刷新 |

## B.3 gRPC 服务定义

Proto 文件位于 `proto/` 目录：

| 文件 | 大小 | 用途 |
|------|------|------|
| `openshell.proto` | 24 KB | 核心服务定义：沙箱生命周期、策略管理、Provider CRUD |
| `sandbox.proto` | 4 KB | 沙箱与 Gateway 间的双向通信：策略拉取、日志上报 |
| `inference.proto` | 3.6 KB | 推理路由配置与请求转发消息定义 |
| `datamodel.proto` | 2.4 KB | 共享数据模型：策略结构、端点定义、Provider 配置 |
| `test.proto` | 0.3 KB | 测试用消息定义 |

Gateway gRPC 端口：8080（NodePort 30051），所有连接使用 mTLS 双向认证。

## B.4 策略 YAML 模式概览

```yaml
version: 1

filesystem_policy:          # 静态：创建时锁定
  include_workdir: true     # 自动将工作目录加入读写列表
  read_only:
    - /usr
    - /etc
  read_write:
    - /tmp

landlock:                   # 静态：Landlock LSM 行为
  compatibility: best_effort  # 或 hard_requirement

process:                    # 静态：权限降级
  run_as_user: sandbox
  run_as_group: sandbox

network_policies:           # 动态：运行时可热更新
  my_policy:
    name: my_policy
    endpoints:
      - host: "api.example.com"
        ports: [443]
        protocol: rest        # 启用 L7 检查
        tls: terminate        # MITM 解密
        enforcement: enforce  # 或 audit
        rules:
          - method: GET
            path: "/v1/**"
    binaries:
      - path: /usr/bin/curl
```

## B.5 关键环境变量

| 变量 | 用途 |
|------|------|
| `ANTHROPIC_API_KEY` | Anthropic Provider 自动发现 |
| `OPENAI_API_KEY` | OpenAI Provider 自动发现 |
| `OPENROUTER_API_KEY` | OpenRouter Provider 自动发现 |
| `NVIDIA_VISIBLE_DEVICES` | GPU 沙箱可见设备控制 |
| `NVIDIA_DRIVER_CAPABILITIES` | GPU 能力子集选择 |

沙箱内部由 OpenShell 自动设置的环境变量包括 TLS CA 路径（指向 `/etc/openshell-tls/ca-bundle.pem`）和代理配置。

## 本章小结

本附录覆盖了 OpenShell 日常使用中最常查阅的接口信息。CLI 命令、crate 结构、gRPC 定义、策略模式和环境变量构成了与 OpenShell 交互的五大接口维度。建议将本页加入书签，作为快速参考使用。
