---
layout: home
hero:
  name: OpenShell 源码解析
  text: AI Agent 安全私有运行时
  tagline: NVIDIA 开源的 Rust 实现——自主 Agent 执行环境深度剖析
  image:
    src: /logo.png
    alt: OpenShell
  actions:
    - theme: brand
      text: 开始阅读
      link: /chapters/01-overview
    - theme: alt
      text: GitHub
      link: https://github.com/NVIDIA/OpenShell

features:
  - icon:
      src: /icons/shield.svg
    title: 安全隔离
    details: 多层安全沙盒架构——Landlock 文件系统隔离、seccomp 系统调用过滤、网络命名空间，结合 OPA/Rego 声明式策略引擎
  - icon:
      src: /icons/rust.svg
    title: Rust 实现
    details: 87% Rust 代码量，9 个核心 crate 协同工作——从 CLI 到策略引擎、从沙盒运行时到推理路由，享受内存安全与零成本抽象
  - icon:
      src: /icons/gpu.svg
    title: GPU 集成
    details: 原生支持 NVIDIA GPU 直通，通过 Container Toolkit 实现 AI 推理加速，自定义容器镜像可集成完整 CUDA 工具链
  - icon:
      src: /icons/agent.svg
    title: Agent 原生
    details: 开箱即用支持 Claude Code、Codex、OpenCode 等主流 AI Agent，透明代理推理 API 请求，凭证隔离，零代码改造接入
---
