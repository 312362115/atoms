# Atoms 私有部署与验收

剩余生产门槛和各组所需输入见 [生产验收交接](atoms-production-handoff.md)。

## 本地复跑

前置条件为 Node 22.13 以上、pnpm、OpenSSL、Docker、可创建数据库的专用回环 PostgreSQL，以及 Playwright Chromium。先安装、构建，再把专用测试库连接串通过环境交给验收进程。

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
pnpm build
docker build -f Dockerfile.sandbox -t atoms-sandbox:local .
pnpm acceptance:fixture
```

`ATOMS_TEST_DATABASE_URL` 指向本机测试 PostgreSQL。脚本每次创建名称随机的独立数据库并在结束时清理。应用、测试模型、Runner 和 TLS 代理均在本机。浏览器仅信任本轮 TLS 公钥，使用两个分离的站点验证 Secure Cookie 和访问边界。脱敏 JSON 记录与截图写到 `.data/acceptance-evidence/`。退出码 0 对应本轮指定检查通过。

| 命令 | 作用 |
| --- | --- |
| `pnpm acceptance:local` | 集中验收全部本机 PRD 用例，包含浏览器构建、预览、发布回滚和独立数据库中的模型超时及重试 |
| `pnpm acceptance:agent` | 使用一次性 PostgreSQL、HTTPS MCP fixture 和 Chromium，验证资料、计划审批、限次修复、源码、定时构建、发布更新和回滚 |
| `pnpm acceptance:replies` | 验收流式问答、刷新保留、停止和断流、分片工具调用及团队角色回复 |
| `pnpm acceptance:team` | 验收 Mike 规划、专业角色意见交接、Alex 构建、多人问答及队列、重试和定时指派 |
| `pnpm acceptance:research` | 使用回环检索工具和 Chromium 验收 Iris 引文、Markdown 下载、报告复用和定时研究 |
| `pnpm acceptance:race` | 使用独立 PostgreSQL、回环模型和 Chromium 验收多模型竞赛、候选数据隔离、选用与固定地址发布 |
| `pnpm acceptance:reminders` | 用真实 Chromium 和 PostgreSQL 验收定时提醒、暂停、重启补送、去重和跨会话已读 |
| `pnpm acceptance:templates` | 用真实 Chromium 验收模板过滤、收藏、隔离试用、创建、发布与 Agent 改版 |
| `pnpm acceptance:app-jobs` | 验收应用后台任务的定时执行、暂停、重启、并发发布保护和运行历史 |
| `pnpm acceptance:data` | 用真实 Chromium 验收开发与线上数据、后端校验、并发冲突、CSV 与重新发布后的数据保留 |
| `pnpm acceptance:data-schema` | 实际创建数据表、验证默认值和唯一约束、发布与回滚字段变更，并用 ZIP 复导结构 |
| `pnpm acceptance:storage` | 用真实 Chromium 验收应用文件上传下载、分块完整性、开发／线上／历史隔离及回滚 |
| `pnpm acceptance:models` | 使用两个回环模型接口验证计划审批、队列、重试、定时执行及配置变更后的模型绑定 |
| `pnpm acceptance:model-connection` | 使用回环模型接口和 Chromium 验收模型连接检测、流式回复、工具调用、授权错误和 Worker 中断 |
| `pnpm acceptance:model-budget` | 使用两个 Worker 和回环模型接口核对并发预留、按用量结算、费用拒绝、诊断用量和断流恢复 |
| `pnpm acceptance:attachments` | 验收输入框上传与粘贴、私有资料库、图像模型请求格式、移除截图重试和定时引用 |
| `pnpm acceptance:documents` | 验收 PDF、DOCX、XLSX、PPTX、嵌套目录、分段读取和授权下载 |
| `pnpm acceptance:workspace` | 使用沙箱镜像和一次性 PostgreSQL，验收多文件构建、Agent 分段读取、增量改版与候选修复、发布更新及回滚 |
| `pnpm acceptance:pages` | 验收多页独立编译、预览与线上子页直达、跨页数据、路由回滚及导出导航 |
| `pnpm acceptance:routes` | 验收版本化业务 API、历史预览数据隔离、幂等和并发写入、回滚及导出后的独立执行 |
| `pnpm acceptance:python` | 验收 Python WSGI 构建、PostgreSQL 读写、版本切换、混合运行时、独立导出与复导 |
| `pnpm acceptance:asgi` | 验收 FastAPI 生命周期、入参校验、依赖锁、部署版本切换、独立导出和本地源码导入 |
| `pnpm acceptance:export` | 验收版本 ZIP、摘要校验、静态浏览、独立应用的文件和业务数据，以及项目复导 |
| `pnpm acceptance:import` | 验收本地源码 ZIP、导出包复导、旧版多页入口补配、独立发布及构建失败重试 |
| `pnpm acceptance:remix` | 验收从当前版、历史版和发现页线上版创建独立项目，检查数据快照、来源、失败重试和独立发布 |
| `pnpm acceptance:messages` | 验收项目消息分页、字面搜索、旧反馈迁移、手机端跳转和项目访问边界 |
| `pnpm acceptance:compare` | 验收源码与应用配置的版本差异、发布前审阅，以及上游故障与预览过期同时发生时的恢复 |
| `pnpm acceptance:github` | 验收 GitHub 分支预检、固定提交构建、失败后按原提交重试、线上版本与数据保留 |
| `pnpm acceptance:github --public` | 使用 Chromium 从实际 GitHub 公共仓库下载源码并构建预览 |
| `pnpm acceptance:github-push` | 使用本地私有仓库测试服务复测推送确认、分支冲突和断线后核对 |
| `pnpm acceptance:github-repository` | 通过浏览器复测私库创建、恢复关联、首次推送和改版拉回 |
| `pnpm acceptance:github-visual` | 通过浏览器验收图片、视频随仓库同步，损坏的媒体归档被拒绝 |
| `pnpm acceptance:domains` | 用专用 DNS 与 HTTPS 验收自定义域名的验证、会话、发布更新、回滚和断开 |
| `pnpm acceptance:hosted-address` | 验收首次发布前选名、名称冲突、旧链接、会话隔离、更新回滚和恢复 |
| `pnpm acceptance:runtime-observation` | 验收线上请求汇总、故障 ID、版本筛选、脱敏及 API 重启后读回 |
| `pnpm acceptance:availability` | 在浏览器验收暂停、在途写入保护、后台计划、重启和原地址恢复 |
| `pnpm acceptance:release-refresh` | 验收已打开的发布页提示版本切换、保留当前编辑、加载失败重试和原地址重新发布 |
| `pnpm acceptance:initial-release-data` | 验收开发记录和附件的首次迁移、过期快照拒绝及后续发布更新 |
| `pnpm acceptance:project-organization` | 验收文件夹整理、项目归档恢复、从项目列表下线及删除保护 |
| `pnpm acceptance:project-index` | 验收跨页项目搜索、收藏和文件夹筛选、归档分页以及定时任务选择较早项目 |
| `pnpm acceptance:published-discovery` | 核对已发布应用分页、手机搜索、原发布地址和从发现页创建 Remix |
| `pnpm acceptance:visual` | 验收可视化草稿、直接保存、样式无法生效时的拒绝、发布、复导和回滚 |
| `pnpm acceptance:followups` | 验收后续任务入队、编辑、调序、取消、Worker 重启、版本衔接以及定时任务与过期处理 |
| `pnpm acceptance:composer-drafts` | 验收首页和项目草稿隔离、刷新恢复、提交响应丢失后的请求去重及退出清理 |
| `pnpm acceptance:entry-loading` | 测量 Chromium 冷缓存下登录、工作台和发布应用实际请求的 JavaScript，并检查工作台模块加载失败后的重载 |
| `pnpm acceptance:session-recovery` | 验收工作台与发布应用分别在会话到期后重新登录、原地址恢复及草稿和数据保留 |
| `pnpm acceptance:connector-oauth` | 使用隔离的 HTTPS OAuth/MCP fixture 和 Chromium，验收工具目录、连接诊断、凭据续期、重连后的任务授权边界及撤销 |
| `pnpm acceptance:connector-actions` | 使用回环 MCP 服务和 Chromium，验收逐项写入确认、拒绝、重复请求、撤权、过期和 Worker 崩溃后的防重放 |
| `pnpm acceptance:local timeout` | 独立验证 120 秒模型夹具超时、产物检查失败、重试及缺配置提示 |
| `pnpm acceptance:fixture` | 全套本地 HTTPS、真实 PostgreSQL、真实隔离执行与测试模型 |
| `pnpm acceptance:account-bootstrap` | 用一次性 PostgreSQL 验证首次建号时事务提交失败、并发重试及凭据文件权限 |
| `pnpm acceptance:deployment-readiness` | 验证迁移提交前拒绝就绪、失败回滚后可重试、Web 入口资源检查，以及迁移后恢复登录与任务派发 |
| `pnpm acceptance:operation-status` | 在真实 Chromium 中验收任务排队、Runner 占用、Worker 心跳过期以及停机后的发布写入 |
| `pnpm acceptance:fixture flow` | 登录边界、验证产物、保存重读、候选失败、发布更新和回滚 |
| `pnpm acceptance:fixture budget` | 使用测试模型验证同一套预算业务断言，以及错误的总额舍入被沙箱拒绝 |
| `pnpm acceptance:fixture recovery` | 在模型响应前杀死 Worker，重启后检查没有再次调用同一任务 |
| `pnpm acceptance:fixture controls` | 排队与在途取消、模型请求断开、幂等重试和取消后重新提交 |
| `pnpm acceptance:recover-local` | 一次性 PostgreSQL 的逻辑备份、新库恢复、Worker 停机读写和本地容量基线 |
| `pnpm acceptance:recover-wal` | 本机两个 PostgreSQL 实例间的在线基础备份、归档 WAL 回放、时间点暂停和固定 HTTPS 恢复读写 |
| `pnpm acceptance:real` | 使用调用方配置的模型生成预算台及换算器，检查手机在线编辑、逐行舍入和分类对账、线上预算增删改及 PostgreSQL 读回、更新回滚，并记录模型调用与版本关系 |
| `pnpm acceptance:real agent` | 用真实模型从计划审批走到构建、发布和预算读回，并核对调用与发布版本 |
| `pnpm acceptance:real workspace` | 在真实模型方案中核对多文件源码、编译工具链和发布后的预算读回 |

真实模型模式读取调用方显式注入的模型目录或兼容变量 `OPENAI_MODEL`、`OPENAI_BASE_URL` 和 `OPENAI_API_KEY`。已运行的本机兼容模型可以使用回环地址。配置不足时返回非零退出码。fixture 故障注入仅在回环代理中启用。恢复检查推进本轮任务的租约和 outbox 时间戳，验证真实进程退出后的重新认领与模型调用幂等。

### 工作台模型选择

单模型部署只需在 `/etc/atoms/atoms.env` 配置模型。API 与 Worker 共用模型地址和标识，systemd 仅向 Worker 传入 `OPENAI_API_KEY`。文件由 root 持有，权限为 0600。

```dotenv
OPENAI_BASE_URL=https://models.example.internal/v1
OPENAI_MODEL=deployment-model-id
OPENAI_API_KEY=your-provider-key
```

地址填写服务商的 API 基础地址，Worker 会追加 `/chat/completions`。首次升级到共用配置时安装新版 API 和 Worker unit 并执行 `sudo systemctl daemon-reload`。修改模型配置后执行 `sudo systemctl restart atoms-api atoms-worker`。

多模型部署可在 `/etc/atoms/atoms.env` 设置 `ATOMS_MODEL_PROFILES_FILE`，让 API 和 Worker 读取同一份目录。目录最长 64 KiB，最多列出 16 个模型。`baseUrl` 指向 OpenAI 兼容的 API 基础地址，支持 HTTPS 和回环 HTTP。模型服务需支持工作区 Agent 使用的聊天和工具调用格式。`keyEnv` 指定 Worker 读取密钥的环境变量，密钥值通过 Worker 专用的 `/etc/atoms/worker.env` 提供。模型列表展示名称、模型标识和图片能力。

```json
{
  "default": "balanced",
  "profiles": [
    {
      "id": "balanced",
      "label": "均衡模型",
      "model": "deployment-model-id",
      "baseUrl": "https://models.example.internal/v1",
      "keyEnv": "ATOMS_MODEL_KEY_BALANCED",
      "tier": "balanced",
      "vision": true
    }
  ]
}
```

工作台、等待队列和定时调度采用提交时记录的模型配置。计划审批后的构建和默认重试沿用该配置。用户可在「编辑并重试」时修改模型。服务地址、模型标识或能力变更后，旧任务会提示重新选择。凭据更新沿用同一环境变量即可。部署时迁移数据库并重启 API 和 Worker，再用 `pnpm acceptance:models` 检查本地路由，用 `pnpm acceptance:real` 验证实际模型。

聊天请求默认发送 `max_tokens`。若模型服务要求 `max_completion_tokens`，在该模型条目设置 `"tokenLimitField": "max_completion_tokens"`，或在使用 `OPENAI_` 变量时设置 `ATOMS_MODEL_TOKEN_LIMIT_FIELD=max_completion_tokens`。变更这个字段会更新模型配置版本。

工作台左侧的「模型连接」可分别检测文本回复和工具调用。检测由 Worker 使用部署侧配置发送一条合成请求，计入模型调用额度。结果包含模型、耗时、HTTP 状态和响应格式。若 Worker 在发送请求后中断，历史会显示「结果未确认」，可在工作台重新发起检测。实际应用生成和发布仍按 `pnpm acceptance:real` 验收。

任务的「查看活动」显示最近 50 次模型请求，包含模型、阶段、结果、时间和可用的用量。Agent 读取工具后继续请求模型时，每轮各有一条记录。竞赛请求关联候选，生成请求通过任务 ID 关联版本。服务商标识及响应校验以摘要保存。升级时先运行 `pnpm migrate`，再更新 API、Worker 和 Web 构建产物。升级后由 Worker 发出的新请求会生成这组记录。

### 模型 token 与费用额度

`ATOMS_MODEL_TOKENS_PER_HOUR` 与 `ATOMS_MODEL_COST_MICROS_PER_HOUR` 可单独启用，按最近一小时内发出的请求计量。费用单位为百万分之一美元。模型请求和连接检测共用额度。部署时为所有 Worker 使用相同配置，先迁移数据库，再重启 Worker。

启用任一额度时，在模型条目的 `billing.maxInputTokens` 填写服务商实际强制的每请求输入 token 上限，包含图片和工具调用上下文。Worker 以该上限和本次请求的输出上限预留额度。启用费用额度还需提供 `billing.inputPriceMicrosPerMillion` 和 `billing.outputPriceMicrosPerMillion`，分别填写每百万 token 的美元微单位单价。应使用适用的计费上限。兼容单模型模式对应 `ATOMS_MODEL_MAX_INPUT_TOKENS`、`ATOMS_MODEL_INPUT_PRICE_MICROS_PER_MILLION` 和 `ATOMS_MODEL_OUTPUT_PRICE_MICROS_PER_MILLION`。

Worker 在发出请求前将预留写入 PostgreSQL。供应商返回输入和输出用量时，用实报用量和发出请求时的单价估算占用金额。中断或无完整用量时保留预留，直到该请求离开小时窗口。兼容的流式端点可配置 `streamUsage: true`，单模型可设 `ATOMS_MODEL_STREAM_USAGE=1`。费用以供应商账单为准。［[流式用量字段](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)］

### Agent 实时回复

普通问答和团队角色答复默认请求 Chat Completions 流式响应。相同请求返回完整 JSON 时，工作台按原方式展示答复。仅支持完整 JSON 的私有供应商可在模型条目设定 `"stream": false`，旧式环境变量配置可使用 `ATOMS_MODEL_STREAM=0`。结构化计划、研究引用和应用构建继续通过各自的完整输出校验。［[流式响应格式](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create#body-stream)］

回复正文由 Worker 分段保存，刷新工作台可读回当前草稿。工具调用参数在收齐后按现有流程校验；调用工具时会撤下此前的临时文字。停止或断流会保留已保存的部分答复并展示对应状态，只有完整回复进入后续对话历史。升级时先执行数据库迁移，再重启 API 和 Worker。

### Agent 团队模式

首页、项目对话和定时任务可以开启团队模式。普通团队提供 Mike、Alex、Emma、Bob 和 David。输入 `@` 可选择角色。Mike 将构建需求拆成可执行简报，在需要用户决定时暂停并展示计划。受邀角色各自给出意见，Alex 根据简报和意见执行构建与候选检查。多人问答展示各角色的回复。活动记录实际处理角色及交接，队列和定时任务沿用提交时的指派。专业角色使用当前任务授权的只读工具。各角色的模型调用计入既有小时限额。更新时迁移数据库并重启 API 和 Worker。［[参考产品的 Agent 协作流程](https://help.atoms.dev/en/articles/12129548-working-with-agents)］

### Iris 深度研究

在执行方式中选择「深度研究」，再选本次可使用的资料或已连接的只读工具。网页检索可以使用 `web-search` 连接器。部署方可为 MCP 服务在 `tools` 中登记可读取的工具，并在 `researchTools` 中标记其中的网页检索工具。工具可在 `structuredContent.results` 返回 `title`、`url` 和 `snippet`，Iris 会为其中可引用的网页分配来源编号。普通只读工具的文本可按工具名称引用。报告保存在项目对话，提供 Markdown 下载和引用到构建。定时研究沿用任务绑定的来源范围。升级时迁移数据库并重启 API 和 Worker。［[参考产品的 Iris](https://help.atoms.dev/en/articles/12129380-your-agents-team)］

### 多模型竞赛

在模型目录登记至少两个模型，即可从首页或项目的直接构建入口发起竞赛。快速组优先选响应较快的模型，标准组优先选均衡和推理模型，自选组允许选择两到四个。Worker 对所选模型并行发起请求，候选依次进入隔离构建和浏览器检查。已授权的只读连接器可用于本次需求。每次实际调用计入共用配额。

可在项目的竞赛面板切换或并排操作候选预览，试填数据存入当前候选的临时会话。采用候选会重新检查产物和既有数据兼容性，成功后创建工作台版本。之后通过「发布此版本」更新固定发布地址。升级需先运行数据库迁移，再重启 API 和 Worker。［[参考产品的对话与竞赛入口](https://help.atoms.dev/zh/articles/12129552-input-chat)］

多文件构建使用新版沙箱镜像。升级时保留上一镜像，在 Runner 配置里切到新镜像。镜像构建时按锁文件安装 esbuild、React 和 Playwright，任务执行时使用容器内的工具链。

```sh
docker build -f Dockerfile.sandbox -t atoms-sandbox:workspace .
ATOMS_SANDBOX_IMAGE=atoms-sandbox:workspace pnpm acceptance:workspace
```

工作区清单声明 HTML、前端、可选样式和适用的后端入口。平台支持 React、JavaScript、TypeScript、相对模块和本地图像，后端通过业务数据契约读写。版本记录一并保存源码、编译产物、镜像 ID 与编译器版本。发布和回滚重新校验并检查已封存的产物。

Python 全栈项目用 `python-web-v1`，入口是导出 WSGI `application` 的 `.py` 文件。当前镜像提供 Python 3.12 标准库和项目模块。导出的运行包在本机使用缓存的 Python 3.12 兼容镜像，默认 `python:3.12-slim`，也可通过 `ATOMS_EXPORT_IMAGE` 选用工作台沙箱镜像。部署时更新 API、Worker 和 Runner，按新版 Dockerfile 重建沙箱镜像。

FastAPI 项目用 `python-asgi-v1`，入口为导出 `app` 或 `application` 的 `.py` 文件。导入普通源码时识别 FastAPI，也可在 Python 运行方式中选择 ASGI。镜像构建阶段使用固定版本和 SHA-256 校验的 Wheel。独立导出包默认使用版本记录里的缓存镜像 ID，也可通过 `ATOMS_EXPORT_IMAGE` 选择包含同一依赖锁的镜像。当前 ASGI 网关面向有界 HTTP JSON 请求。［[FastAPI 部署文档](https://fastapi.tiangolo.com/deployment/manually/) · [ASGI HTTP 规范](https://asgi.readthedocs.io/en/latest/specs/www.html)］

已有项目的问答、规划和迭代可调用 `read_workspace_source`，按源码索引和偏移读取当前任务绑定的项目文本。增量生成可增加、删除或编辑单个文件，也可同时修改入口或路由清单。片段替换必须在所绑定的文件中唯一匹配。自动修复读取实际失败的候选版本，重新构建通过后才保存新版本。工作台活动记录成功和拒绝的源码读取。

多页面工作区通过 `workspace.pages` 声明子页和入口。每个子页独立编译与检查，与首页共享对应项目环境的数据。发布后可直接访问同一应用地址下已声明的路径。部署时用新版 Dockerfile 构建镜像，再用该镜像运行 `pnpm acceptance:pages`。

全栈工作区可通过 `workspace.routes` 声明最多八条业务 API。每条路由定义方法、路径、后端命名导出、读写模式、输入及输出字段类型和合成探针。例如下列条目接收一个整数并返回合计金额。

```json
{"method":"POST","path":"/quote","handler":"quote","mode":"read","input":{"quantity":"integer"},"output":{"total":"number"},"probe":{"input":{"quantity":2}}}
```

候选版本在隔离环境中执行各路由的探针。前端通过 `Atoms.call('POST', '/quote', {quantity: 2})` 调用。已登录发布应用的同源客户端也可请求 `/api/app/quote`，同时带上 `/api/live` 提供的 `X-Atoms-Version` 和 `X-Atoms-Generation`。非 GET 请求使用 `{input, revision}` JSON，GET 请求可传 JSON 编码的 `input` 查询参数。写入带上最近读取的 `revision` 和独立的 `Idempotency-Key`。API 返回 `{revision, data}`。冲突返回 409，调用方应读取最新 revision 并按需提示用户重试。历史预览的读写对应短效租约内的临时数据。升级前执行 `pnpm migrate`，再使用按新版 Dockerfile 构建的镜像运行 `pnpm acceptance:routes`。

工作台的源码页可以下载选定版本或单个文件夹，发布页可以下载当前线上版本。项目 ZIP 包含源码、封存产物、版本清单与文件摘要。解压后可运行 `node verify.mjs` 检查摘要。静态项目可直接打开 `dist/index.html`，需要使用文件存储时可运行 `node run.mjs`。全栈项目用 `node run.mjs` 启动，需要 Node.js 22.13 或以上版本及本机 Docker。独立运行器只监听本机回环地址，从空白的本地存储开始。运维数据备份按下文单独执行。

首页和项目列表可以导入 24 MiB 以内的本地源码 ZIP，以及 48 MiB 以内的工作台导出包。导出包先校验 SHA-256，并恢复封存的主题、可视化改动和媒体。普通源码包会识别常见 HTML、React 和 TypeScript 入口。旧多页导出包可以在确认时逐页补选入口。Runner 使用固定工具链重新构建，业务数据按新项目初始化。升级需要迁移数据库，并按新版 Dockerfile 重建 Runner 镜像。［[参考产品的本地项目导入](https://help.atoms.dev/zh/articles/12129487-project-file-management)］

### 模板与发现

首页和资源页提供活动预算台、库存台账、温度换算器和应用上线清单。首页精选展示最近发布的应用。「资源 → 发现」支持在工作区所有未归档的发布应用中按名称搜索、分批浏览、访问线上地址和创建 Remix。模板库支持按名称、分类和收藏状态浏览，封面来自实际模板预览。

试用在工作台会话内保存临时数据，关闭试用或到期后清理。使用模板会将其完整源码交给 Worker 构建一个独立项目，先建立可编辑的首版，再由用户继续交给 Agent 修改或发布。创建过程直接使用模板源码，项目数据从空白开始。升级时先执行数据库迁移，再重启 API 和 Worker。［[参考产品的首页与模板入口](https://help.atoms.dev/zh/articles/12129544-create-an-account)］

可视化视频替换接受 20 MiB、30 秒以内的 MP4 或 WebM。Runner 在断网的 Docker 沙箱中使用 FFmpeg 转为 WebM，保留原有音轨，每段封存文件上限为 6 MiB。视频随版本封存，发布和回滚使用对应版本的影片。升级时执行 `pnpm migrate`，重建 Runner 镜像并运行 `pnpm acceptance:video`。

媒体重制由专用 ComfyUI 服务执行。为 API 和 Worker 设置相同的 `ATOMS_COMFY_ORIGIN` 和 `ATOMS_COMFY_WORKFLOWS`。服务地址使用 HTTPS 或回环 HTTP，认证代理可以通过 `ATOMS_COMFY_TOKEN` 接收 Bearer 授权。ComfyUI 版本需要支持调用方提供 `prompt_id`，以及按 ID 查看和取消任务。［[ComfyUI 服务路由](https://docs.comfy.org/development/comfyui-server/comms_routes) · [任务 API 实现](https://github.com/Comfy-Org/ComfyUI/blob/master/server.py)］

工作流配置文件最多 256 KiB。键为 `image` 和 `video`，可以配置其中一项。每项的 `graph` 使用 ComfyUI 导出的 API 格式，另填 `source`、`instruction` 和 `output` 三个节点位置。图像工作流使用 `LoadImage` 和 `SaveImage`，视频使用 `LoadVideo` 和 `SaveVideo`。将出片节点配置为静态图片或 MP4、WebM，控制成片不超过上传限制。生成节点应连接原素材和提示词。可用下面的命令把已跑通的 API 工作流导出包封成 Atoms 配置，命令中的节点号和提示词字段需要按实际工作流填写。

```sh
jq -n --slurpfile image image-api.json --slurpfile video video-api.json \\
  '{image:{graph:$image[0],source:"1",instruction:{node:"7",input:"text"},output:"10"},video:{graph:$video[0],source:"3",instruction:{node:"15",input:"text"},output:"21"}}' \\
  > media-workflows.json
```

原素材和生成产物在 ComfyUI 的 `atoms-remake/<任务编号>` 子目录隔离存放。生成服务运维按自身保留周期清理这些文件。Atoms 完成或取消任务后清除暂存原件，失败原件保留 24 小时供重试。结果写入资料库，再由用户选入预览和保存版本。配置工作流后执行 `pnpm migrate` 并重启 API 和 Worker。上线前连接实际模型各完成一次图像和视频重制，另外检查运行中取消。`pnpm acceptance:media-remake` 使用回环接口模拟生成服务来核对应用行为。

当前预览、历史和发现页的线上应用都可以发起 Remix。新项目从该来源版本开始，由 Worker 在沙箱中复核封存产物后开放预览，并保留来源链接。新项目默认从空数据开始。复用当前开发版或线上版时，可以明确选择把相应环境的数据快照复制到新项目的开发预览。新项目的发布数据在自己的应用地址内保存。升级前运行 `pnpm migrate`，再部署 API 和 Worker。［[参考产品的 Remix 流程](https://help.atoms.dev/en/articles/12129575-remix-a-project)］

项目历史分为消息和版本。消息时间线可搜索项目需求、计划反馈和仍保留在队列记录中的需求，跳转后显示对应消息及相邻对话。旧的计划反馈从库中已保存的最后一条迁移，后续每次提交的反馈都单独保留。升级前运行 `pnpm migrate` 并重启 API。［[参考产品的消息时间线](https://help.atoms.dev/en/articles/12129556-message-timeline)］

在「历史 → 比较版本」选择基准和目标。新增、删除、修改和重命名的文件可按路径搜索。比较同时显示应用入口、页面、业务路由、数据结构和后台任务的改动。在发布页点「查看上线差异」可从当前线上版对比本次候选。差异过长时，可打开完整源码或下载版本 ZIP。升级需要重新构建工作台并重启 API。［[参考产品的源码工作区](https://help.atoms.dev/en/articles/12129559-code-and-files)］

在「导入项目 → GitHub」填入仓库地址和可选分支或完整提交 SHA。预检解析固定提交并读取 48 MiB 以内的源码 ZIP。跟踪分支的项目可点「获取 GitHub 更新」，确认新提交的入口后由 Worker 新建版本。历史记录显示每次构建对应的提交，线上更新仍从发布面板发起。升级时先运行 `pnpm migrate`，再部署 API 和 Worker。［[GitHub 源码归档 API](https://docs.github.com/en/rest/repos/contents#download-a-repository-archive-zip)］

API 出站访问 `api.github.com` 和 `codeload.github.com`。公开仓库可匿名读取。私有仓库由部署方为 API 提供具有仓库 Contents 读取权限的 `ATOMS_GITHUB_READ_TOKEN`，并在 `ATOMS_GITHUB_READ_REPOSITORIES` 用逗号列出获准的 `owner/repository`。API 按仓库使用令牌，归档下载沿用 GitHub 的临时重定向地址。受信的 GitHub API 代理可通过 `ATOMS_GITHUB_API_URL` 和 `ATOMS_GITHUB_ARCHIVE_URL` 配置固定 HTTPS 地址。［[GitHub 版本与提交 API](https://docs.github.com/en/rest/commits/commits#get-a-commit)］

跟踪私有仓库的项目支持推送。部署方在专用工作台 API 配置具有 Contents 写入权限的 `ATOMS_GITHUB_WRITE_TOKEN`，并在 `ATOMS_GITHUB_WRITE_REPOSITORIES` 列出获准仓库。GraphQL 代理使用 `ATOMS_GITHUB_GRAPHQL_URL`。用户在「推送到 GitHub」审阅文件增删改并显式确认。提交以审阅时的分支头为条件，远端先有改动时需要重新拉取。遇到结果待核对，面板从远端读取提交记录并显示确认状态。［[GitHub 原子提交接口](https://docs.github.com/en/graphql/reference/commits#createcommitonbranch)］

可视化替换的图片和视频随一次提交写入 `visual/assets/`，由 `atoms.workspace.json` 中的内容摘要引用。相同内容复用已有文件，删掉最后一处引用后随版本移除文件。拉取时，Runner 校验摘要和媒体格式，确认后才用拉取的版本构建应用。升级时按新版 Dockerfile 重建 Runner 镜像，并与 API 一并部署。

部署方配置个人 GitHub 账号 `ATOMS_GITHUB_CREATE_OWNER` 和对应的 `ATOMS_GITHUB_CREATE_TOKEN` 后，工作台已构建的项目可以创建私有仓库。创建凭据需要仓库创建权限，并能读取新仓库与默认分支。仓库名称选自同一账号下已获准写入的名称。创建完成后由用户独立审阅首次推送。首次推送包含源码及 `atoms.workspace.json` 入口清单。后续拉取使用前文的私库读取配置。［[GitHub 创建仓库接口](https://docs.github.com/en/rest/repos/repos#create-a-repository-for-the-authenticated-user)］

工作台预览控制台展示当前版本的日志、页面和预览脚本位置，限制消息速率并遮盖常见凭据。用户选择修复时，工作台把所选页面的脱敏诊断交给 Agent。候选检查失败后，问题详情保留编译或浏览器错误，发起修复可以继续使用该次候选源码。修复成功生成新的工作台版本，更新线上版仍由发布操作触发。升级时迁移数据库并重启 API、Worker 和 Runner，复测 `pnpm acceptance:diagnostics`。［[参考产品的预览与错误处理](https://help.atoms.dev/en/articles/12129554-app-viewer)］

现有应用的预览页可选中元素并调整文字、颜色、背景、字号、圆角、对齐、排列和阴影。最多暂存五项改动，可以直接保存为版本，也可以加入 Agent 的修改需求。直接保存使用候选浏览器核对目标和计算样式。通过检查的视觉配置随版本、Remix 和项目 ZIP 保留，线上更新仍走原发布和回滚流程。升级前运行 `pnpm migrate`，并按新版 Dockerfile 重建 Runner 镜像。［[参考产品的可视化编辑](https://help.atoms.dev/en/articles/12129553-design-and-preview)］

Agent 任务由 Worker 和 pg-boss 执行。Worker 每三秒检查 PostgreSQL 中已到期的定时任务，使用同一事务写入执行记录和待投递任务。服务中断后会补投已到期的任务。后续需求在启动前持久化，项目空闲后绑定已保存的最新版本。等待上限为 5 分钟。部署前先运行迁移，再重启 API、Worker 和 Runner。部署方通过 `ATOMS_CONNECTORS_FILE` 给 API 和 Worker 配置同一份 MCP 清单，列出已获授权的 Streamable HTTP 服务及可使用的只读工具。配置结构如下。

```json
[{"id":"github","url":"https://mcp.example.internal/github","tools":["get_file_contents"],"tokenEnv":"ATOMS_CONNECTOR_GITHUB_TOKEN"}]
```

服务凭据模式由部署方提供令牌。OAuth 模式使用预注册客户端，用户从工作台跳转外部服务授权。以下是 OAuth 配置形状。

```json
[{"id":"work-tools","name":"工作资料","url":"https://mcp.example.internal/mcp","tools":["read_work"],"oauth":{"issuer":"https://auth.example.internal","authorizationUrl":"https://auth.example.internal/oauth/authorize","tokenUrl":"https://auth.example.internal/oauth/token","revocationUrl":"https://auth.example.internal/oauth/revoke","clientId":"atoms-workspace","clientSecretEnv":"ATOMS_CONNECTOR_WORK_SECRET","scopes":["work:read"]}}]
```

授权、令牌和可选撤销端点与发行方同源。注册回调为 `SITE_ORIGIN/connectors/oauth/callback/<id>`。API 和 Worker 使用相同的 32 字节 Base64URL 编码 `ATOMS_CONNECTOR_ENCRYPTION_KEY`，以及必要的客户端凭据变量。管理员应通过现有的受控密钥流程保存备份恢复所需的加密密钥。上游完成授权且提供至少一项已配置的工具后，连接器可在任务中选择。外部服务提供撤销端点时，断开同时请求撤销上游令牌。

资源页和任务上下文可搜索、筛选并打开连接器详情。详情记录连接时间、最近一次检查和已允许的工具。检查读取 MCP 工具目录，具体工具调用由任务触发。若服务离线、目录没有匹配工具或授权失效，详情会显示对应状态。［[参考产品的连接器排查流程](https://help.atoms.dev/en/articles/12129599-integration-troubleshooting)］

直接任务、后续队列、定时任务和竞赛在受理时保存所选的授权实例和配置。连接器重新授权或部署配置变化后，旧任务会在调用前停下，普通重试沿用原绑定。可通过「编辑并重试」重新确认连接器，定时任务可在编辑后重新保存。升级前使用新版数据库迁移，旧版已排队或已定时的请求需重新确认其连接器。

连接器清单可增加独立的 `writeTools`，列出允许申请写入的 MCP 工具。已有 `tools` 仍提供已批准的读取操作。

```json
[{"id":"checklists","name":"工作清单","url":"https://mcp.example.internal/checklists","tools":["read_checklist"],"writeTools":["append_checklist_item"],"tokenEnv":"ATOMS_CONNECTOR_CHECKLIST_TOKEN"}]
```

工作台展示连接器、目标服务和本次参数。确认绑定任务、工具和当前授权实例，三十分钟后过期。断开或重新授权后，原确认失效。Worker 在写入前记录尝试，取得明确结果后继续任务。写入已发出但结果未知时，任务停止并提示核对外部记录，原任务的重试入口停用。［[MCP 工具调用与用户确认](https://modelcontextprotocol.io/specification/2025-11-25/server/tools#security-considerations)］

### 定时任务与站内提醒

「定时任务」支持一次、每天、工作日和自定义五段 Cron，周期任务使用所选时区。定时构建、问答和研究选择目标项目，并在运行记录中打开对应的对话。站内提醒直接送到工作台收件箱，可在空工作区创建。提醒内容、实际送达时间和已读状态保存在 PostgreSQL。

暂停只影响后续触发。Worker 恢复后补送仍启用的到期提醒。同一周期只送达一次，下一周期按数据库当前时间和所选时区计算。修改任务内容后，已送达提醒保留原文。升级时先运行迁移，再重启 API 和 Worker。

### 应用后台任务

在项目对话中描述后台工作的频率、时区、要使用的数据和预期结果。Agent 在 `workspace.jobs` 保存计划，引用同一版本中的业务路由。例如 `{id:"daily-rollup",name:"每日汇总",cron:"0 9 * * *",timeZone:"Asia/Shanghai",method:"POST",path:"/rollup",input:{}}`。构建会检查时间表达式、路由参数及后端返回。任务计划随版本封存并保留在导出清单中。

项目的「后台任务」页签显示工作台计划、已发布任务和执行历史。发布版任务由 Worker 按计划执行，任务使用线上数据。暂停会停止未来触发，仍可从工作台发起手动运行。下线会停止调度并保留历史。恢复时每个到期任务最多补一次，随后的时间按数据库时钟计算。更新或回滚会保留任务的暂停状态，对旧发布代次的写入进行隔离。升级时先迁移数据库，按新版 Dockerfile 重建隔离镜像，再重启 API、Worker 和 Runner。［[Atoms Jobs 参考](https://help.atoms.dev/en/articles/12129619-jobs)］

### 应用数据管理

在项目的「数据」页签选择开发或线上环境，查看数据表、字段类型及记录，或搜索、添加、编辑和删除记录。每次写入经过所选版本的隔离后端。新的数据修订或发布代次会使先前打开的编辑失效。重新发布使用原有的线上数据。工作台会话和项目归属用于管理端鉴权。

CSV 导出包含当前环境的整张数据表。活动预算使用 `id,name,category,quantity,unitPrice` 列，金额按十进制文本保存。通用记录使用 `id,data` 列，`data` 为 JSON 对象。导入以 UTF-8 追加记录，空 ID 由平台分配，重复 ID 或应用校验失败时整批拒绝。单个文件上限 210 KB，应用数据继续遵循现有行数和大小契约。导出时仅在 CSV 中为危险公式前缀加转义，数据库原值保留。［[参考产品的数据面板](https://help.atoms.dev/zh/articles/12129562-database) · [Node.js CSV 的公式转义](https://csv.js.org/stringify/options/escape_formulas/)］

通用全栈应用可在开发环境新增数据表或编辑字段。字段类型、默认值、必填和唯一约束随版本封存。已声明的数据表向应用公开该版本的字段，旧集合沿用原有数据契约。改名保留底层键，移除字段只影响该版本的可见范围。切换工作台或线上版本时会检查各自的现存数据，冲突会阻止切换。应用代码仍需与所选版本的字段名一致。

新版本同时包含代码和结构，ZIP 导入及独立运行会读取同一清单。升级时重新构建隔离镜像、执行数据库迁移并重启 API、Worker 和 Runner。

### 应用文件存储

项目「存储」页签提供私有文件桶、文件夹、上传、下载、重命名和删除。默认文件桶为 `uploads`。同一项目共享桶定义，开发和线上分别保存文件及目录。历史与竞赛预览使用临时文件，租约关闭或到期后清理。版本更新和回滚沿用线上文件。普通项目 ZIP 导出包含源码和发布产物，业务附件通过工作台下载或 PostgreSQL 备份读取。分块元数据和文件内容均纳入数据库备份。

生成应用使用 `Atoms.storage.put(bucket,key,file)`、`list(bucket,folder)`、`get(bucket,key)`。读取返回 Blob。应用用 `download(bucket,key)` 请求下载，用户在外层应用页面点击下载入口。存储访问绑定现有项目会话、预览租约或线上发布代次。

项目 ZIP 携带文件桶定义。解压后运行 `node run.mjs`，沿用相同的应用存储接口。本机运行器将目录和文件摘要记录在 `.atoms-data/application.sqlite`，附件字节放在 `.atoms-data/objects/`。保留整个 `.atoms-data` 可在重启后继续使用。静态项目使用本机文件存储时无需 Docker。复导生成的新工作台项目会恢复文件桶定义并从空文件夹开始。

单文件上传上限 100 MiB，每项目最多 10 个文件桶。开发和线上环境各有 512 MiB 和 600 个文件或文件夹的上限。每个临时会话上限为 100 MiB。上传先暂存和计算 SHA-256，随后在 PostgreSQL 中提交元数据与文件分块。相同内容重试可复用原记录，同路径不同内容会提示冲突。部署升级先运行迁移，再重启 API 和 Worker。［[参考产品的 App 存储](https://help.atoms.dev/zh/articles/12129565-app-storage)］

### 工作台需求草稿

同一浏览器标签页为首页和各项目分别保留未提交的需求。刷新后恢复正文、构建方式、资料引用、连接器，以及已选的重试任务或竞赛模型。提交响应丢失时，相同需求再次提交沿用原请求标识。收到成功响应后清理对应草稿，退出工作台后清理当前标签页内的草稿。

服务端确认会话过期后，页面回到验收登录。使用原账号登录后，工作台恢复原项目地址和未提交的草稿，发布应用返回原 HTTPS 地址并读取已保存数据。

### Agent 参考附件

首页、项目对话和定时任务表单支持 UTF-8 的 TXT、Markdown、CSV、JSON，含文字的 PDF、DOCX、XLSX、PPTX，及 PNG、JPEG、WebP 截图。输入框可以粘贴截图，也可以将文件夹作为一份资料上传。每个文件夹最多包含 24 份支持的文本或文档，浏览器会显示跳过的文件数。每个任务最多选择三份资料。单份纯文本最多 16000 字，单次文件上传最多 6 MiB，工作区附件总量最多 128 MiB。同名且字节相同的文件复用已有资料。可在资料库搜索和预览，也可从当次请求移除引用。

截图在服务端校验并转码为 WebP，通过工作台会话访问。任务保存引用和文本快照，截图字节保存在 PostgreSQL 的资料记录。Worker 使用 OpenAI 兼容请求的 `image_url` 部分发送图像，配置的模型需要支持图像输入。升级时先运行 `pnpm migrate`，再重启 API 和 Worker。［[参考产品的输入框说明](https://help.atoms.dev/en/articles/12129552-input-chat) · [Sharp 输入限制](https://sharp.pixelplumbing.com/security/)］

文档由 Runner 在断网容器内解析。每份资料最多提取 64000 字，PDF 最多读取前 64 页，达到上限时资料库会标记。Agent 可依据页码、工作表、幻灯片和目录路径分段读取。原始文档及安全重建的目录 ZIP 需要工作台会话才能下载。支持此功能的部署需用新版 Dockerfile 构建并更新 Runner 镜像。扫描件 OCR、受密码保护的文件和旧式 `.doc`、`.xls`、`.ppt` 不在当前解析范围。［[OfficeParser](https://github.com/harshankur/officeParser)］

## 一次性数据库恢复演练

本机需已具备 `postgres:17-bookworm`、`atoms-sandbox:local` 和上节的前端产物。命令使用本机 Docker 套接字，不自动拉取镜像。它创建单独的 Docker 网络和仅绑定回环端口的临时 PostgreSQL，在运行结束后清理实例、网络、两个测试库与备份文件。本轮不读取既有测试库连接串或部署凭据。

```sh
pnpm acceptance:recover-local
```

演练先完成 fixture 发布和回滚，停止 Worker 后在浏览器新增预算并刷新读回。同时使用同一私有 HTTPS 入口测量 20 个并行读取。然后令 `pg_dump` 使用导出的 PostgreSQL 一致快照，在源库再写入一条快照之后的预算，停止原 API，用 `pg_restore` 恢复到新库。新 API 通过同一 HTTPS 地址提供服务。验收核对保存的发布代次、版本指针、预算 revision 和数据摘要，并验证恢复后能写入新库、源库不受影响。［[PostgreSQL 一致快照备份](https://www.postgresql.org/docs/17/app-pgdump.html) · [PostgreSQL 恢复工具](https://www.postgresql.org/docs/17/app-pgrestore.html)］

报告分别记录快照时间、备份与恢复命令耗时，以及从停止 API 到浏览器确认读回的时间。恢复演练通过且容量未达标时，退出码仍为 0，报告状态为 `passed-with-capacity-gap`。容量放行使用独立的 `pnpm acceptance:capacity`，该命令会在请求失败或超过时延目标时返回非零状态。

加上 `ATOMS_LOCAL_CAPACITY_STRESS=1` 可同时验收两个构建期间的线上读取、跨项目数据区分和过载后的 HTTPS 恢复。本机容量未达标时，压力模式返回非零状态。报告按请求区分 PG 查询、Runner 等待、容器预备、来宾启动和执行耗时。

## 生成部署包

仓库执行 `ATOMS_SANDBOX_IMAGE=<本机已准备的镜像> pnpm release:bundle`。命令在独立目录构建 Web，将服务源码、锁文件、部署模板和入口文件写入 `.data/releases`。包名包含版本及清单摘要。`release-manifest.json` 记录沙箱镜像 ID、运行平台和数据库结构摘要，Docker 镜像单独保留和分发。

在目标机的新目录解压发布包，运行 `sha256sum -c SHA256SUMS` 和 `pnpm install --prod --frozen-lockfile`。目标机需加载清单中对应架构和 ID 的沙箱镜像。按下面步骤迁移并启动服务，就绪后将部署目录用于 `/opt/atoms`。回退时使用上一版部署目录和对应镜像，数据库沿用兼容的迁移结果。

## Linux、runsc 和 HTTPS

在专用 Linux 验收机准备 PostgreSQL、Docker Engine、gVisor 和 Caddy。由运维将工作台域和应用域解析到私有入口。为工作台域及应用通配域准备受信任的 PEM 证书。工作台和应用使用不同的站点后缀。生产仅允许 Runner 账号接入 Docker Engine。API 与 Worker 使用不同的 Unix 账号，与 Runner 共用专用套接字组。［[gVisor Docker 配置](https://gvisor.dev/docs/user_guide/quick_start/docker/) · [Caddy TLS 配置](https://caddyserver.com/docs/caddyfile/directives/tls)］

在 Mac 的专用 Linux VM 内可运行以下定向检查。来宾 Docker 已注册 `runsc`，并已准备 `postgres:17-bookworm`、`atoms-sandbox:local`、构建产物及 Chromium。`--caddy` 需要 Caddy、`certutil`、空闲的回环端口 443 和 3000，以及绑定 443 的权限。它使用仓库 Caddyfile、一次性信任库和数据库。脚本检查三个域、应用登录边界，以及空闲和两个候选检查重叠时的四会话读取。

```sh
sh deploy/check-runsc.sh
ATOMS_ACCEPTANCE_SANDBOX=runsc node tests/acceptance/runsc-smoke.mjs --caddy
```

1. 在专用机器上按 gVisor 指南配置 Docker 的 `runsc` runtime，并执行 `sh deploy/check-runsc.sh`。探针校验真实运行时、容器身份、网络接口、只读根文件系统及 Docker 限额。
2. 把已校验的部署目录用于 `/opt/atoms`。按 [systemd 模板](../deploy/systemd/atoms-api.service) 创建 `atoms-api`、`atoms-worker`、`atoms-runner` 系统用户和 `atoms-ipc` 组。确认 API 与 Worker 不在 Docker 组。Node 路径与模板不同时修改 ExecStart。
3. 用权限 0600 的环境文件配置各服务。初始化服务先迁移数据库并生成验收凭据。

| 文件 | 配置 |
| --- | --- |
| `/etc/atoms/atoms.env` | 共用的 `NODE_ENV=production`、`DATABASE_URL`、`SITE_ORIGIN`、`APP_BASE_DOMAIN`、`HOST=127.0.0.1`、`PORT=3000`、`ATOMS_RUNNER_SOCKET=/run/atoms-runner/runner.sock`，以及单模型配置、`ATOMS_MODEL_CALLS_PER_HOUR` 和可选的 `ATOMS_ACCEPTANCE_USERNAME` |
| `/etc/atoms/init.env`（可选） | 使用独立迁移账号时覆盖 `DATABASE_URL`，也可单独设置 `ATOMS_ACCEPTANCE_USERNAME` |
| `/etc/atoms/runner.env` | `NODE_ENV=production`、`SANDBOX_PROVIDER=runsc`、`ATOMS_SANDBOX_IMAGE`、`SITE_ORIGIN`、`APP_BASE_DOMAIN`、`ATOMS_RUNNER_SOCKET=/run/atoms-runner/runner.sock`、`ATOMS_RUNNER_SOCKET_SHARED=1` |

`NODE_ENV=production` 的工作台与 Runner 都需要 HTTPS `SITE_ORIGIN` 和独立 `APP_BASE_DOMAIN`。首次部署可先使用专用空数据库，迁移账号需能够建业务表，Worker 账号需能够初始化 pg-boss schema。验收凭据只通过部署方已有的受控渠道交付。

首次建号默认把固定凭据以 0600 权限保存在 `/var/lib/atoms-api/acceptance.json`。若凭据已写入且数据库事务回滚，再次启动时使用原凭据完成初始化。重试使用由初始化服务账号持有、账号名相符的私有凭据文件。

原 `/etc/atoms/api.env` 和 `/etc/atoms/worker.env` 可继续使用。unit 先读取旧文件，再读取 `/etc/atoms/atoms.env`，同名配置以共用文件为准。使用不同数据库身份时，可将对应 `DATABASE_URL` 保留在各自的旧文件。

4. 将四个 service 文件放到 systemd 配置目录。执行 `systemctl daemon-reload`、`systemctl enable --now atoms-runner atoms-api atoms-worker`。API 与 Worker 会拉起初始化服务。
5. 使用 [Caddyfile](../deploy/Caddyfile)。将 `ATOMS_STUDIO_HOST`、`ATOMS_APP_DOMAIN`、证书路径 `ATOMS_TLS_CERT` 与 `ATOMS_TLS_KEY` 注入 Caddy。默认只监听回环地址。需要从验收网访问时，将 `ATOMS_PROXY_BIND` 设为受控私有接口地址。以 `caddy validate --config deploy/Caddyfile --adapter caddyfile` 检查，再由运维启动。确保代理保留请求 Host。
6. 用受信任证书打开工作台和上线地址。执行 `curl --fail --silent "$SITE_ORIGIN/health/ready"` 检查当前数据库迁移、验收账号、Web 入口资源和 Runner。实际部署的 HTTPS 使用系统信任链检查。

升级时先以部署版本执行 `pnpm migrate`。数据库结构和该版本的迁移记录在同一事务提交，已应用的旧版本记录保留。新 Worker 只在迁移和验收账号均就绪后领取任务。发布流量的就绪检查依赖 PostgreSQL、Web 资源和 Runner，已发布应用可以在 Worker 停机期间继续服务。

Runner 启动时解析镜像 ID，并用同一个 ID 执行后续构建、检查和运行。启动时校验部署包清单中的镜像 ID。镜像标签改指后，运行中的 Runner 仍使用原镜像。切换版本时启动对应目录的 Runner，并保留在用镜像直至其退出。

### 公网 IP 验收入口

在 `atoms.env` 和 Runner 配置里填写同一个公网 IP 的三个 HTTPS 地址。设置 `SITE_ORIGIN=https://192.0.2.10:18443`、`PREVIEW_ORIGIN=https://192.0.2.10:18444` 和 `APP_RELEASE_ORIGIN=https://192.0.2.10:18445`。反向代理在三个端口终止 TLS，将对应的 IP 与端口传给回环 API。

发布链接使用 `https://192.0.2.10:18445/app/<项目地址名>`。每个应用使用自己的登录 Cookie 路径，工作台维持独立会话。验收机使用临时证书时，在专用浏览器配置中信任该证书。API、Runner 套接字及 PostgreSQL 仅在服务器内部访问。

### 自定义发布域名

在 API 环境设置 `ATOMS_CUSTOM_DOMAIN_INGRESS` 指向可达的 HTTPS 网关 IP。使用 `ATOMS_CUSTOM_DOMAIN_CNAME` 设定 CNAME 目标，或使用 `ATOMS_CUSTOM_DOMAIN_ADDRESSES` 配置逗号分隔的 A/AAAA 地址。`ATOMS_CUSTOM_DOMAIN_ALLOWLIST` 可以限制域名范围，`ATOMS_CUSTOM_DOMAIN_DNS_SERVERS` 可以指定部署信任的解析器。执行 `pnpm migrate` 后部署 API。

自建 Caddy 可以使用 [自定义域名配置](../deploy/Caddyfile.custom-domains)。证书授权端点只批准已经发布并通过 DNS 核验的域名，代理保留原始 Host。私有 CA 的信任链通过 `NODE_EXTRA_CA_CERTS` 注入 API。［[Caddy 按需 TLS 与证书授权](https://caddyserver.com/docs/automatic-https#on-demand-tls)］

首次发布后，在发布页添加域名，按页面配置归属 TXT 和路由记录，再验证 DNS 与 HTTPS。网关证书就绪后可以重新验证。设为首选地址会更新工作台的发布链接，平台地址仍可用。每个域名各自登录，连接后使用同一项目的线上版本与数据。后台复核 DNS，归属或路由失效时撤销域名访问及相关会话。

### 平台发布地址

从发布页选择「设置平台地址」，可在平台域下预留一个 6 至 30 字符的名称。预留名称会在首次成功发布时生效。同一项目之后可以切换首选平台地址，已生效的旧链接继续打开该项目，系统生成的地址也可使用。平台地址沿用 `APP_BASE_DOMAIN` 的通配 DNS 和 TLS 配置。已验证的首选自定义域名优先用于工作台中的发布链接。升级时执行 `pnpm migrate` 并更新 API、Worker 和 Web 构建产物。［[Atoms 发布地址设置](https://help.atoms.dev/zh/articles/12129577-publish-your-project)］

### 项目与文件夹整理

项目列表的操作入口支持重命名、归档、恢复和下线。归档项目在「已归档」中管理，已有发布继续使用原地址。移除文件夹时，项目回到全部项目列表。确认删除时需要输入当前项目名称，正在运行或等待核对的任务会阻止删除。删除完成后，预览和发布链接失效，项目的版本、文件和业务数据由系统内部保留。升级需要执行 `pnpm migrate` 并更新 API、Worker 和 Web 构建产物。［[Atoms 项目操作](https://help.atoms.dev/zh/articles/12129585-project-settings)］

项目列表按更新时间分页，归档按归档时间分页。搜索、文件夹与收藏筛选由 API 在整个工作区范围内执行。定时任务表单可以搜索目标项目或加载更多项目，搜索时保留当前选择。

### 首次发布迁移开发数据

首次发布当前工作台版本时，可以从发布页打开「迁移开发数据」，核对业务记录、文件和目录数量，再选择要复制到线上的内容。普通发布继续使用独立的线上数据空间。确认后，任务入队和最终发布事务都会核对选中的开发快照。快照变化时，重新查看迁移内容并确认发布。

业务记录按待发布版本可见的数据结构复制。文件保留目录、类型和内容，每个环境独立存储。发布版本指针、迁移结果和发布记录在同一 PostgreSQL 事务完成。升级时执行 `pnpm migrate` 并更新 API、Worker 和 Web 构建产物。［[Atoms 首次发布的数据设置](https://help.atoms.dev/en/articles/12129577-publish-your-project#3-review-available-settings)］

### 线上运行诊断

工作台「运行状态」显示当前版本的 Worker 调度、工作区任务等待时间、到期待派发数和 Runner 执行位。Worker 成功推进派发循环后更新心跳，超过 12 秒的记录退出可调度计数。该状态需要工作台会话，发布应用的就绪与读写继续独立于 Worker。

发布页的「线上运行诊断」显示最近 60 分钟已完成的应用页面与业务请求，以及最近 7 天的故障样本。按发布代次查看版本、状态、耗时和请求 ID。统计按分钟异步写入 PostgreSQL，故障样本采用有界记录，字段限于发布版本、已声明路由、状态及结构化错误代码。对应故障可直接填入工作台的修复需求草稿。升级时执行 `pnpm migrate` 并重启 API。

### 暂停和恢复已发布应用

发布更新或回滚后，已打开的应用会提示版本已切换。点击「加载线上版本」后才替换当前页面，加载失败时保留已有页面。下线后显示未发布状态，应用重新发布时，同一地址可继续使用。

在发布页选择「暂停应用」后，发布版本、访问地址、线上数据和任务启用设置继续保留。线上页面、业务接口和文件接口停止提供应用内容。暂停会推进发布代次，已开始的业务写入和旧代次的后台任务无法提交结果。开发预览仍可使用，也可以更新暂停中的发布版本。

点击「恢复运行」后，原地址运行当前线上版本。已经启用的后台任务从恢复后的下一次计划时间继续。暂停、恢复和下线分别进入发布历史。升级时执行 `pnpm migrate`，再更新 API、Worker 和 Web 构建产物。［[Atoms 发布状态](https://help.atoms.dev/en/articles/12129577-publish-your-project#pause-or-resume-an-atoms-cloud-app)］

## 生产放行检查

| 检查 | 证据与操作 |
| --- | --- |
| runsc 与隔离 | 运行 `sh deploy/check-runsc.sh`，再在 Linux 执行 `ATOMS_ACCEPTANCE_SANDBOX=runsc pnpm acceptance:fixture`。保留探针输出、镜像 ID、浏览器报告 |
| 固定 HTTPS 与会话 | 通过真实验收域名访问工作台和已发布应用。检查可信证书、未登录拒绝、登录 cookie 的 Secure 和 HttpOnly、同一地址更新及回滚 |
| 模型与产物 | 显式配置模型后运行 `ATOMS_ACCEPTANCE_SANDBOX=runsc pnpm acceptance:real`，核对任务、模型调用记录和两个版本。按 [PRD](atoms-demo-prd.md#8-演示脚本与验收) 检查预算编辑、金额舍入、手机删除与第二个应用 |
| 容量 | 使用下方容量命令测 20 路线上业务读取。在两项并行的构建与检查期间重复运行，收集应用和 API 受理 p95、429/503、Runner 资源占用 |
| 灾难恢复 | 用本机逻辑恢复演练检查回归，再在专用环境从异机备份和 WAL 恢复到空 PostgreSQL，核对测试记录、版本和发布指针，记录实际 RPO 与 RTO |
| 结果登记 | 对照 [验收矩阵](atoms-acceptance-status.md)。仅勾选已取得对应环境证据的条目 |

容量探针在已经发布预算应用的私有站点运行。通过环境提供 `ATOMS_CAPACITY_URL`、`ATOMS_CAPACITY_CREDENTIAL_FILE` 和可选的 `NODE_EXTRA_CA_CERTS`。凭据文件使用初始化时的 JSON 结构。探针默认独立登录 4 次并交替分配 20 路读取，`ATOMS_CAPACITY_SESSIONS` 可设为 2 至 10。重复会话、非生产会话、关闭证书验证、读取失败或 p95 超过一秒均返回非零状态。报告的起止时间可与并行构建状态核对。

```sh
pnpm acceptance:capacity
```

## 异机备份与时间点恢复

PostgreSQL 主机需要独立的异机备份仓库。以下配置使用后端在其他机器的受控 POSIX 挂载，并在挂载中断时停止归档，以免备份落到主机的本地目录。配置和访问授权由部署方提供。［[pgBackRest 用户指南](https://pgbackrest.org/user-guide.html) · [PostgreSQL 持续归档](https://www.postgresql.org/docs/17/continuous-archiving.html)］

1. 用 [pgBackRest 样例](../deploy/backup/pgbackrest.conf.example) 配置主库实际数据目录与异机仓库。确认 `postgres` 只持有要求的备份目录权限。在专用备份目录初始化 stanza，启用 [归档配置](../deploy/backup/postgresql.conf.example)，再运行 `pgbackrest --stanza=atoms check`。
2. 在 PostgreSQL 主机安装 [备份服务](../deploy/systemd/atoms-postgres-backup.service)与[每日定时器](../deploy/systemd/atoms-postgres-backup.timer)。先执行一次完整备份，用 `pgbackrest --stanza=atoms info` 查看备份时间、仓库和 WAL。监控连续归档失败、归档延迟和基础备份时间。
3. 在源端的目标时间状态下，用 `ATOMS_RESTORE_PROJECT` 指定测试项目并执行 `pnpm verify:restored capture /path/to/expected.json`。快照保存工作台版本、线上版本、发布代次、产物摘要和业务行摘要。目标时间来自 PostgreSQL，带明确时区。演练用另一台隔离的 Linux 主机挂载同一异机仓库，从空恢复目录执行 [恢复脚本](../deploy/backup/restore-new-cluster.sh)，让新集群在目标点暂停。

```sh
export ATOMS_RESTORE_PGDATA=/var/lib/postgresql/atoms-recovery/drill
export ATOMS_RESTORE_TARGET='2026-12-02 08:00:00+00:00'
sh deploy/backup/restore-new-cluster.sh
```

4. 独立启动恢复实例，用恢复库连接配置运行 `ATOMS_RESTORE_EXPECT_PAUSED=1 pnpm verify:restored verify /path/to/expected.json`。校验通过后可复核窗口内的版本、业务行摘要和回放状态。已有的四个 `ATOMS_RESTORE_` 期望值仍支持版本、代次和 revision 核对。
5. 由部署方确认旧写入入口已隔离后，再让恢复库离开恢复模式，并切换私有验收入口。使用原验收账号检查固定地址上的版本、预算读回与新写入，同时核对 Worker 的任务恢复、预览过期与旧发布代次拒写。依据演练记录计算实际 RPO 与 RTO。生产放行目标分别是 15 分钟和 60 分钟。

工作台预览默认使用 `preview.APP_BASE_DOMAIN`，可通过 `PREVIEW_ORIGIN` 指定其他私有 HTTPS 来源。若指定不同域名，在反向代理和证书中增加该域。短效预览默认 900 秒。应用域、工作台与预览域均按固定 Host 路由，访问日志排除预览租约地址。需要轮换验收账号时，将命令的 `DATABASE_URL` 指向已确认的运行库，执行 `pnpm rotate:account`。新密码只写入权限为 0600 的文件，会话和预览租约随轮换撤销。
