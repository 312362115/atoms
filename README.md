# Atoms Demo

应用构建工作台。部署时生成一组验收账号和密码。通过自然语言生成前端和后端，支持预览、源码、迭代、历史恢复、稳定地址发布与回滚。预算台覆盖全栈和 PostgreSQL 数据保存，温度换算器覆盖纯前端场景。

- [产品需求与验收](docs/atoms-demo-prd.md)
- [验收结果](docs/atoms-acceptance-status.md)
- [私有部署与复跑](docs/atoms-deployment.md)
- [生成服务器部署包](docs/atoms-deployment.md#生成部署包)
- [技术方案](docs/atoms-demo-technical-design.md)
- [产品调研与实测](docs/atoms-product-research.md)
- [技术配图与图源](docs/diagrams/README.md)
- [UI 原型](docs/ui/index.html)

## 本地运行

需要 Node.js 22.13 或以上、pnpm、PostgreSQL 和 Docker。准备专用 PostgreSQL 数据库，将 `DATABASE_URL` 写入本地 `.env`。真实生成使用 `OPENAI_BASE_URL`、`OPENAI_MODEL` 和 `OPENAI_API_KEY`。

```sh
pnpm install --frozen-lockfile
docker build -f Dockerfile.sandbox -t atoms-sandbox:local .
pnpm migrate
pnpm init:account
pnpm build
```

分别启动 `pnpm runner`、`pnpm worker` 和 `pnpm start`。默认工作台为 `http://localhost:3000`。验收凭据由初始化命令写入权限为 0600 的 `.data/acceptance.json`。发布后，工作台提供独立应用主机的链接，使用相同验收账号并建立独立会话。开发时可以用 `pnpm dev` 启动带 Vite 的 API。

生产使用 Linux、已配置 `runsc` 的 Docker Engine 和 HTTPS 反向代理。设置 `NODE_ENV=production`、`SANDBOX_PROVIDER=runsc`、工作台的 `SITE_ORIGIN` 和独立的 `APP_BASE_DOMAIN`。代理需覆盖工作台域名和 `*.APP_BASE_DOMAIN` 并保留原始 Host。只有 Runner 需要 Docker 访问权限，模型密钥仅配置于 Worker。API 和 Worker 通过受限 Unix 套接字向 Runner 发送应用数据。

当前实现的预算后端按请求在隔离容器中执行，PostgreSQL 保存工作台与线上数据。生产容量、真实模型生成和故障恢复以技术方案的验收要求为准。
