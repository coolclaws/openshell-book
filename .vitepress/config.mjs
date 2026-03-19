import { defineConfig } from 'vitepress'

export default defineConfig({
  lang: 'zh-CN',
  title: 'OpenShell 源码解析',
  description: 'NVIDIA 开源的 AI Agent 安全私有运行时——Rust 实现的自主 Agent 执行环境深度剖析',
  head: [
    ['link', { rel: 'icon', href: '/logo.png' }]
  ],
  themeConfig: {
    logo: '/logo.png',
    nav: [
      { text: '首页', link: '/' },
      { text: '开始阅读', link: '/chapters/01-overview' },
      { text: 'GitHub', link: 'https://github.com/NVIDIA/OpenShell' }
    ],
    sidebar: [
      {
        text: '第一部分：基础架构',
        items: [
          { text: '第1章 项目概览', link: '/chapters/01-overview' },
          { text: '第2章 Repo 结构与核心模块', link: '/chapters/02-repo-structure' },
          { text: '第3章 安全运行时设计理念', link: '/chapters/03-security-philosophy' },
          { text: '第4章 Rust 安全模型的应用', link: '/chapters/04-rust-safety' },
          { text: '第5章 Agent 执行环境抽象', link: '/chapters/05-agent-runtime' },
          { text: '第6章 进程隔离与沙盒机制', link: '/chapters/06-sandbox-isolation' }
        ]
      },
      {
        text: '第二部分：安全策略',
        items: [
          { text: '第7章 文件系统访问控制', link: '/chapters/07-filesystem-access' },
          { text: '第8章 网络访问策略', link: '/chapters/08-network-policy' },
          { text: '第9章 资源限制与配额', link: '/chapters/09-resource-limits' },
          { text: '第10章 密钥与凭证管理', link: '/chapters/10-credentials' },
          { text: '第11章 Agent 通信协议', link: '/chapters/11-communication' },
          { text: '第12章 工具调用的安全执行', link: '/chapters/12-tool-execution' }
        ]
      },
      {
        text: '第三部分：引擎与集成',
        items: [
          { text: '第13章 代码执行引擎', link: '/chapters/13-execution-engine' },
          { text: '第14章 审计日志与可观测性', link: '/chapters/14-observability' },
          { text: '第15章 威胁模型与攻击面', link: '/chapters/15-threat-model' },
          { text: '第16章 与 NVIDIA GPU 的集成', link: '/chapters/16-gpu-integration' },
          { text: '第17章 性能特征与基准测试', link: '/chapters/17-performance' },
          { text: '第18章 与主流 Agent 框架集成', link: '/chapters/18-framework-integration' }
        ]
      },
      {
        text: '附录',
        items: [
          { text: '附录 A 推荐阅读路径', link: '/chapters/appendix-a-reading-path' },
          { text: '附录 B 核心 API 速查', link: '/chapters/appendix-b-api-reference' },
          { text: '附录 C 名词解释', link: '/chapters/appendix-c-glossary' }
        ]
      }
    ],
    socialLinks: [
      { icon: 'github', link: 'https://github.com/NVIDIA/OpenShell' }
    ],
    footer: {
      message: '基于 Apache 2.0 许可发布',
      copyright: 'OpenShell 源码解析 © 2026'
    },
    outline: {
      label: '本页目录',
      level: [2, 3]
    },
    lastUpdated: {
      text: '最后更新'
    },
    docFooter: {
      prev: '上一章',
      next: '下一章'
    },
    search: {
      provider: 'local',
      options: {
        translations: {
          button: { buttonText: '搜索', buttonAriaLabel: '搜索' },
          modal: {
            noResultsText: '没有找到结果',
            resetButtonTitle: '清除',
            footer: { selectText: '选择', navigateText: '切换' }
          }
        }
      }
    }
  }
})
