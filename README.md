# Nexus Sync

面向 Obsidian 的自托管、全平台实时同步与插件生态管理系统。

完整产品与架构设计请见 [docs/DESIGN.md](./docs/DESIGN.md)。

## 仓库结构

```text
nexus/
├── apps/
│   ├── obsidian-plugin/   # Obsidian 核心插件 (TypeScript + esbuild)
│   ├── server/            # Nexus Server 服务端 (Go + SQLite WAL)
│   ├── console/           # Web 管理后台 (React + TypeScript, V1.0)
│   └── cli/               # Nexus CLI 发布工具 (V0.5)
├── packages/
│   ├── protocol/          # 客户端与服务端共享的协议类型与常量
│   ├── shared/            # 跨包通用工具（路径规范化、哈希等）
│   └── sdk/               # 供自研业务插件使用的 Nexus SDK (V0.5)
├── deploy/                # Docker / Docker Compose / Caddy 配置
├── docs/                  # 架构与协议文档
└── tests/                 # 端到端与集成测试
```

## 快速开始（V0.1）

### 1. 安装前端/插件依赖并构建

```bash
npm install
npm run build
npm test
```

构建后的 Obsidian 插件产物位于 `apps/obsidian-plugin/dist/`（`main.js`、`manifest.json`、`styles.css`）。

### 2. 运行 Go 服务端

需要 Go 1.22+：

```bash
cd apps/server
go test ./...
go run ./cmd/nexus-server
```

默认监听 `:8787`，可通过环境变量配置：
- `NEXUS_ADDR`（默认 `:8787`）
- `NEXUS_DATA_DIR`（默认 `./data`）
- `NEXUS_BOOTSTRAP_SECRET`（首次注册设备用的引导密钥，默认 `dev-bootstrap-secret`）
