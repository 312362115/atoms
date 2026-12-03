# Atoms Demo 技术方案

版本 0.3 · 2026 年 12 月 2 日

首版交付应用构建工作台和发布服务。部署时生成一组专用验收账号和随机密码。用户提交自然语言需求，真实模型生成前端与可选后端。工作台支持预览、源码、改版和历史恢复。用户可以将选定版本发布到稳定的 HTTPS 地址，更新或回滚已发布版本。活动预算台覆盖全栈与持久化，温度换算器覆盖纯前端应用。

## 1. 核心设计

| 部分 | 选型与职责 |
| --- | --- |
| 工作台 | React、TypeScript、Vite、Radix UI。项目、对话、任务、预览、源码、版本和发布共用同一套服务端状态 |
| API 和数据 | NestJS、PostgreSQL、Drizzle、pg。维护工作区归属、版本、发布、业务数据与事务 |
| 任务 | pg-boss 分发，独立 Worker 消费。LangGraph.js 编排构建节点，检查点存 PostgreSQL |
| 模型 | 通过服务端调用 OpenAI 兼容 Chat Completions API，使用完整响应和请求时限 |
| 同机沙箱 | 前后端使用统一 SandboxRunner。生产 Linux 使用 gVisor runsc，本地开发使用 sandbox-runtime |
| Web 网关 | HTTPS、工作台与应用站点分离、版本路由、预览会话和受限数据桥 |

沿用原版 Atoms 的「对话 → 构建 → 预览 → 发布」流程。构建和历史恢复更新工作台版本，发布和回滚更新线上版本。工作台和已发布应用共用一组验收凭据。已发布应用通过固定地址打开，项目和预算数据可在重新登录后继续使用。［[原版预览](https://help.atoms.dev/en/articles/12129554-app-viewer) · [原版发布](https://help.atoms.dev/en/articles/12129577-publish-your-project) · [原版版本历史](https://help.atoms.dev/en/articles/12129557-project-history)］

## 2. 架构与部署边界

![系统架构：工作台、受保护的应用地址、可信服务、同机沙箱和 PostgreSQL](assets/technical/architecture-system.png)

| 单元 | 职责 |
| --- | --- |
| Web 和 NestJS API | 托管工作台、校验验收会话与工作区、受理构建与发布、读取版本和任务 |
| Worker | 持有模型调用权限，管理预算、任务租约与 LangGraph 节点，调用沙箱监督器 |
| 预览和发布网关 | 可信页面外壳、应用会话、版本路由、请求限额、代理到已登记实例 |
| 沙箱监督器 | 按可信模板准备、运行和回收生成代码实例，按租约发现并重建所需实例 |
| PostgreSQL | 项目与版本、发布指针、产物、业务数据、队列与检查点。业务、队列和检查点按角色授权 |

工作台和应用网关使用不同站点。工作台使用独立主机，应用使用每项目一个固定主机名。预览子文档由独立预览站点交付。开发环境用不同 loopback 主机名与端口模拟隔离。生产首版可部署在一台 Linux 主机，API、网关、Worker、监督器和 PG 分进程运行。网关、数据库和发布实例预留资源，构建和检查在独立配额内调度。备份写入异机存储。

代码按 apps/web、apps/api、apps/worker 和 packages/contracts、db、agent、sandbox、preview、budget 划分。全部生成代码由 Runner 执行，工作台、Worker 与数据代理使用各自的服务身份。gVisor 提供额外的系统调用边界，资源配额和网络策略随实例配置。［[gVisor 安全模型](https://gvisor.dev/docs/architecture_guide/security/) · [sandbox-runtime](https://github.com/anthropics/sandbox-runtime)］

## 3. 构建、检查与保存

![构建时序：事务受理、模型、隔离构建检查、版本提交和预览](assets/technical/sequence-build.png)

1. API 校验工作区、需求、幂等和起始版本。短事务登记请求、占用项目、预留本次模型额度，写入消息、任务与 outbox 后返回 202。首次建项目在同一事务内分配项目 ID。
2. outbox 将 taskId 派到 pg-boss。Worker 幂等认领后取得任务租约和递增的执行令牌，通过 LangGraph 依次准备、生成、构建、检查和提交。重投只携带 taskId。
3. 模型读取需求、产物契约、相关对话及起始版本的源码索引。小型文本随请求提供，其余文本由 Agent 分段读取。增量改动与起始版本合并，候选修复用该候选的源码作快照。Worker 落库模型调用状态、完整候选、哈希和源码读取事件。供应商密钥、业务数据与验收凭据保留在可信服务。
4. Runner 根据平台工具链配置准备文件、构建并封存不可变产物。检查实例使用该产物和合成业务数据验证前端、后端、保存与重读。Playwright 在独立检查实例运行，模型提供的检查描述无法替代平台断言。
5. 提交事务锁定项目和任务，核对执行令牌、起始版本及数据契约，写入版本、成功事件和 currentVersionId 并释放项目占用。版本、源码和预览引用同一个 artifactHash。模型和沙箱操作均在事务外。

首版自动付费修复次数为 0。失败后可由用户重试。同一个重试请求只创建一个新任务，并记录 retryOfTaskId。构建和发布分别显示成功，预览加载失败时可重开该版本。阶段事件用递增序号持久化，前台每秒轮询，空闲或断线时退避。

## 4. 任务状态、取消和恢复

![构建状态：受理、规划、生成、构建、检查、保存、成功、失败和取消](assets/technical/state-build-task.png)

| 状态 | 判定 |
| --- | --- |
| accepted / planning | 已提交任务，随后由 Worker 领取并准备上下文 |
| generating / building / checking | 模型调用、隔离构建、候选检查分别记录开始时间和结果 |
| saving / succeeded | 进入提交，版本事务提交后成功 |
| failed | 保存失败阶段、可安全展示的原因和重试入口 |
| cancelling / cancelled | 取消已落库，Runner 撤销执行能力并回收实例，终止后释放占用 |

租约 30 秒，每 10 秒续租。任务写入、产物认领和提交核对当前执行令牌。取消与成功提交锁定同一任务行。提交先完成时返回已完成状态。取消先完成时，旧执行者无法提交，历史已成版本继续可用。用户取消模型等待时，Worker 尝试中断请求，按供应商实际结算记录费用。取消未认领任务直接持久化终态，领取时按状态跳过。在途取消由监督器或恢复器完成回收与释放。

| 故障点 | 恢复 |
| --- | --- |
| 受理成功但未入队 | 扫描未派发 outbox，重复投递由业务任务去重 |
| Provider 请求未开始 | 从准备的上下文继续 |
| 调用意图已记录且响应未知 | 标记 model_result_unknown，保留已预留额度直至对账，由用户显式重试 |
| 响应已持久化 | 按 taskId、节点和调用序号复用结果 |
| 进程在构建或检查阶段退出 | 终止旧执行实例，以新令牌重建或重检已持久化产物 |
| 已提交但队列未确认 | 根据任务终态和唯一结果确认消息 |

业务表是对外任务状态来源。检查点保存节点状态及引用。旧执行尝试的检查点按令牌隔离，新执行者只从业务表确认的检查点或持久产物恢复。

## 5. PostgreSQL、验收账号和数据作用域

![核心实体关系：工作区、项目、任务、版本、产物、发布和数据集](assets/technical/er-project-model.png)

| 表 | 键与责任 |
| --- | --- |
| accounts / sessions | 单一验收账号、密码哈希与凭据版本。会话保存随机 token 哈希、绑定站点、到期与撤销状态 |
| workspaces | id、验收账号 id、创建时间。验收账号绑定一个工作区 |
| projects | id、workspace_id、唯一域名 slug、current_version_id、active_task_id、next_version_number |
| tasks / task_events / messages | 项目、起始版本、状态、deadline、租约与执行令牌。事件按 task_id、seq 唯一 |
| model_calls / model_reservations | 调用意图、模型和用量、结果哈希、阶段、费用预留与结算 |
| artifacts | 内容哈希、源码和产物字节、固定工具链、依赖摘要、数据契约和检查报告 |
| versions | 项目内递增版本号、artifact_id、来源任务和恢复来源。每个成功任务最多一版 |
| release_routes / releases | 项目唯一稳定路由、当前发布记录、递增 generation。发布记录保存目标版本、来源、状态、操作者工作区和时间 |
| app_datasets | 数据按 project_id、environment 唯一标识，保存 schema、revision 与受限 JSONB |
| preview_sessions / runtime_instances | 项目、版本、模式、数据环境、实例和租约。临时会话保存过期与撤销状态 |
| idempotency_requests / outbox | 业务幂等结果、请求摘要、派发状态与重试时间 |
| pgboss / agent_checkpoints | 队列与工作流框架各自的配置、迁移和清理策略 |

部署初始化生成一个验收账号、一个工作区和强随机密码，通过部署方的凭据渠道交付。数据库保存带盐的 Argon2id 密码哈希。部署重启保留账号 ID 与工作区。密码轮换由运维命令执行，凭据版本递增并撤销旧会话，项目与数据继续归属原账号。

验收员在工作台或应用的可信登录页使用同一组凭据。网关按来源限速，并为密码校验设并发上限。登录成功后签发 256 位随机会话 token，使用各站点的 HttpOnly、Secure、SameSite=Strict 和 __Host- Cookie。服务端保存 token 哈希、到期时间与授权范围，会话最长 8 小时。退出时撤销当前会话。业务写入校验会话与请求来源。工作台会话授权构建、源码和发布，应用会话只授权对应线上应用。开发与线上数据分别按项目持久化，同一账号在不同浏览器登录后可继续使用原记录。

工作台变更统一先锁项目行，再锁任务、发布路由或数据行。首次创建通过工作区作用域的幂等记录预占键。相同请求返回原结果，键相同但摘要不同返回 409。版本与项目、发布与版本使用复合外键或同事务校验。数据保存使用 revision 条件更新。当前预览写入时锁项目并校验版本，线上写入时锁发布路由并校验 generation。两种情况下均在同一事务内提交 revision。

## 6. 生成产物与工具链

| 配置 | 产物与数据契约 |
| --- | --- |
| static-v1 | HTML/CSS/JS 或 React 静态包。支持计算器、展示页等本地交互 |
| node-web-v1 | 生成 HTML、CSS、JavaScript 前端与隔离 Node 后端。通过平台 SDK 接收 JSON 请求，调用受限的数据服务。预算台以此配置生成和发布 |
| python-web-v1 | 使用相同的前端构建流程，后端以 Python 3.12 的 WSGI 应用运行。Runner 把规范化 JSON 请求和项目数据快照传给 `application(environ, start_response)`，接收受数据契约约束的业务结果。 |
| python-asgi-v1 | 使用相同的前端构建流程，后端以 Python 3.12 的 ASGI 应用运行。镜像固定 FastAPI、Starlette 和 Pydantic 依赖。版本摘要包含依赖锁摘要。 |

manifest 包含 profile、前端入口、后端入口（适用时）、路由清单与数据契约版本。后端声明方法和相对路径，网关仅将已登记 JSON 路由传入隔离实例。平台 schema 校验类型、大小和深度。预算行的保存、删除、校验及金额计算由生成后端实际处理。验收通过独立请求观察后端和 PG 写入。

Python 后端使用 `GET /_atoms/records` 和 `PUT /_atoms/records` 实现通用数据快照读写。自定义路由按 HTTP 方法和路径分派。对 ASGI 应用，Runner 每次隔离执行都会处理 lifespan 的启动与关闭，并在该次请求中传递 lifespan state。平台保存解释器版本和 Python 包摘要，Node 与 Python 使用同一 Runner，按语言复用预热实例。［[WSGI 接口规范](https://peps.python.org/pep-3333/) · [ASGI Lifespan 规范](https://asgi.readthedocs.io/en/latest/specs/lifespan.html)］

模型输出文件经规范化，源码上限 2 MiB/100 文件，产物上限 20 MiB。固定工具链和依赖锁文件，预装允许的依赖并保持只读。依赖获取和构建分离。构建读入规范相对路径，产物收集阶段再次检查文件类型、路径、总字节和摘要。产物与工具链按哈希保存，前端、后端、SDK 和依赖摘要一同绑定版本。先持久化产物并从封存内容进行检查，再提交版本引用。线上和回滚从已保存产物启动。

模型调用记录保存模型名、调用标识、起止时间、用量、状态和脱敏摘要。任务和版本保留产物哈希以便核对。模型输出、应用正文和凭据按数据类别设访问和保留策略。日志记录摘要与请求 ID。［[NestJS 模块](https://docs.nestjs.com/modules) · [pg-boss](https://pgboss.io/) · [LangGraph 持久化](https://docs.langchain.com/oss/javascript/langgraph/persistence)］

## 7. 通用沙箱、预览与运行

![同机沙箱：前端构建、后端与检查共用 Runner，生产采用 gVisor](assets/technical/architecture-sandbox.png)

### 7.1 Runner 和资源隔离

Runner 提供 create、writeFiles、exec、start、status、logs、stop、destroy。平台通过工具链配置决定 argv、工作目录、挂载、网络策略和预算。构建、检查、预览、发布各自使用隔离实例。配额由监督器和 OS 执行，超时或超限回收整棵进程树。

- 工具链和已封存产物只读。可写目录限当前实例，且设磁盘配额。模型密钥、PG 账号、宿主目录和管理套接字位于沙箱外。
- 构建和浏览器检查默认无外网。依赖获取只走受控包代理。应用后端只使用该实例的专用端点和数据代理，入口由网关转发。
- gVisor 和 cgroup v2 应用固定资源配置。生产配置缺少隔离能力时停止启动生成实例。本地开发适配用 sandbox-runtime 约束文件和网络。

首版默认构建 1 CPU、1 GiB 内存、64 进程、120 秒，临时产物写入空间 256 MiB。预览与发布实例默认 0.5 CPU、512 MiB、32 进程，应用请求超时 10 秒。每实例日志 1 MiB。工作区同时允许 1 个构建和 2 个预览。全局构建、检查、预览、发布分别设池，发布时预留候选与当前实例并行所需的额度。

工作台和线上预算读取先逐次校验会话、项目、版本及发布代次，再读取 PostgreSQL 快照。同一会话的并发读取只有在项目、环境、版本、发布代次、产物摘要、数据 revision 和数据内容完全一致时，才共享一次正在进行的沙箱执行。沙箱仍运行该版本后端。结果完成或失败后立即清除共享记录，写入独立执行。预算后端的读取操作只依赖传入快照。

Runner 保持 5 个执行位及 2 个检查上限，为读取预留至少 1 个可用执行位。等待队列最多 12 项，普通请求最多等待 1.2 秒，检查最多等待 3.5 秒，队列满或等待超时返回 429。Runner 可用一个普通读取执行位预启动沙箱，等待最多 12 秒。这段时间只运行平台入口并等待一次标准输入，期间没有项目代码或数据。收到读取后执行该请求，进程随容器退出并回收。预启动仅在队列没有待办时创建，容器网络、只读根文件系统、用户、能力、CPU、内存和进程仍使用原限额。

### 7.2 工作台和稳定应用地址

![站点与数据边界：工作台预览和已发布应用分别使用自己的会话、实例与数据空间](assets/technical/dataflow-preview-isolation.png)

工作台在已授权项目下创建临时预览会话。生成页面来自独立站点，在受限 iframe 中运行。首次加载使用绑定会话、版本与父页面的短效兑换凭据，入口响应禁止缓存并关闭 Referrer。网关只返回该版本的首屏和受控资源，后端请求由工作台通过同源 API 转发。

上线地址加载平台管理的外壳，外壳按应用 host 查当前 release 和 generation，使用与预览一致的 iframe 和消息协议运行已封存前端。首次访问由可信登录页完成凭据校验，取得仅绑定该应用 host 的应用会话。前端业务请求通过消息桥调用外壳同源接口，再由网关路由到发布沙箱。应用会话由可信外壳持有。子页面通过受限消息桥提交业务请求。外壳只缓存授权范围内带哈希的静态资源，路由、凭据和数据响应使用 no-store。

iframe 使用 sandbox="allow-scripts"，生成子文档由 HTTP CSP 限制脚本、样式、表单、子框架和网络，connect-src 为 'none'，frame-ancestors 限定绑定宿主。SDK 校验窗口、随机 channel、requestId、payload schema 和频率。网关按当前会话或发布 generation 校验每次请求。浏览器自身导航与资源消耗由浏览器处理。首版应用的数据契约限于预算条目等普通业务记录，凭据、支付与敏感数据处理保留在平台可信服务中。固定后端路由、响应体大小和内容类型，生成服务返回的 Cookie、外部跳转和平台安全头由网关剥离。

### 7.3 数据模式与生命周期

| 模式 | 数据来源和写入 |
| --- | --- |
| current preview | 工作区内该项目的开发数据。自动保存按 currentVersionId 和 revision 校验 |
| history | 空白临时数据。关闭即清理 |
| validation | 合成样例。检查完清理 |
| published | 该项目的线上数据。更新或回滚后使用同一份记录 |

平台数据代理依据网关签发的短期请求能力绑定 project、environment、会话范围、operation 和版本或 generation。生成后端可处理请求和业务校验，数据代理负责范围、schema 和事务。能力与实例和请求绑定，环境与项目由平台绑定。预算 profile 读写结构化记录，由平台执行 PG 语句。

![实例生命周期：记录、运行、撤权、回收和发布实例重建](assets/technical/flow-sandbox-lifecycle.png)

退出或预览超时后先撤销路由和数据能力，再回收进程与目录。发布路由独立于实例寿命。网关检测实例不可用时返回可恢复的 503，由监督器从同一 artifact 重建，再放行流量。回收器对账实例记录与运行进程，处理孤儿和清理失败。临时工作目录可以删除，版本、发布记录和业务数据持久化保留。

## 8. 预算规则与自动保存

### 8.1 稳定数据协议

```ts
type BudgetRow = {
  id: string;
  name: string;
  category: string;
  quantity: string;
  unitPrice: string;
};

type AppData = {
  schema: 1;
  rows: BudgetRow[];
  values: Record<string, unknown>;
};
```

金额与数量以十进制字符串保存，行小计、分类小计和总价实时派生，不落入业务数据。空白分类在汇总时归入「未分类」。行标识在编辑、换版和恢复时保持稳定。

客户端分别保存输入草稿和最近有效值。数量或单价为空时有效值为零；负数、无效字符串或超出允许精度的内容显示字段错误，计算继续使用最近有效值。无历史有效值时使用零。保存只序列化有效值，名称、分类和其他行的有效编辑可以照常保存。

### 8.2 十进制计算

数量和单价转换为整数与十进制位数，再用 `BigInt` 计算行金额到分。首版约束每个值最多 6 位小数，数值不超过 `10^9`；这一限制由界面、共享模块和服务端统一校验，并在字段错误中说明。

对于非负数量与单价，设整数乘积为 `n`，两者小数位数之和为 `s`，则：

```text
denominator = 10^s
rowCents = floor((n × 100 + floor(denominator / 2)) / denominator)
totalCents = Σ rowCents
categoryCents[c] = Σ rowCents（属于分类 c 的行）
```

`denominator = 1` 时同样适用。金额展示由整数分拼接为两位小数，避免先转回不安全的浮点数。`1 × 1.005`、`1 × 2.345`、`1 × 0.105` 分别得到 `101`、`235`、`11` 分，总计 `347` 分。分类汇总累加相同的行金额，因此必须与总价对账一致。

该模块在 V1、V2、恢复版本和检查器间复用。模型生成的预算页面需调用相同工具；检查器将用上述边界值验证，未通过则拒绝提交版本。

### 8.3 保存成功与冲突

有效编辑在 300 ms 防抖后自动保存。前端只保留一个在途保存，其后编辑合并到下一次保存；只有对应 revision 被服务端确认，界面才显示「已保存」。模型改版期间允许当前可用页面继续保存，版本提交只更新代码指针。线上自动保存使用已发布项目的数据集和发布 generation。

保存请求携带 `expectedRevision` 与 `currentVersionId`。工作台预览在事务中核对归属、版本和 revision，成功后 `revision + 1`。同一请求重传采用幂等键，避免网络超时后把已成功写入误判为冲突。

网络或存储失败时保留 iframe 内未保存编辑，显示「未保存」和重试入口；关闭前可以给出浏览器离开提示。重新打开项目仍读取最近一次成功数据。revision 冲突返回 `409`，保留本地草稿并提示已有其他标签的更新，提供重新加载或核对后覆盖的明确操作，不能自动用旧快照覆盖新数据。

## 9. 历史恢复与线上发布

### 9.1 工作台版本

![版本恢复：V3 复用 V1，V4 复用 V2，工作台开发数据继续保留](assets/technical/flow-version-restore.png)

工作台用 selectedVersionId 绑定预览和源码。历史试填在独立临时数据中运行。项目空闲时可恢复旧版，复用原 artifact 创建一条新版本记录，保留来源和现有开发数据。恢复前以合成样例和已登记数据契约检查兼容性。构建、恢复共用项目占用，读取和使用线上应用可同时继续。

### 9.2 首发、更新和下线

![发布与回滚：候选检查通过后切换线上指针，线上数据独立保留](assets/technical/sequence-release.png)

1. 所有者在工作台确认目标版本。API 锁项目和发布路由，校验目标归属、expectedGeneration 和幂等键，登记异步发布任务。同一项目只允许一个路由变更任务。构建完成只更新工作台指针。
2. Worker 依据目标 artifact 启动候选实例。复查哈希、依赖和数据契约，用合成数据执行前后端健康检查和保存/重读。现有 release 继续服务。
3. 事务锁定发布路由，核对任务租约、候选健康记录和 expectedGeneration，将 activeReleaseId、generation 和任务结果一起提交。稳定地址按请求读取 PG 已提交指针，发布路由与应用数据响应禁用 CDN 缓存。首发分配地址，更新沿用同一地址。
4. 新请求路由到新实例。旧页面请求收到 release_changed 后重新加载。旧实例收到的已在途写入与切换按同一行锁排序，旧 generation 的迟到写入被拒绝，客户端凭幂等键重试。只读请求可以完成后回收旧实例。
5. 候选检查、准备或提交失败时，事务前的路由继续服务。下线由所有者确认，原子禁用路由并递增 generation，撤销实例访问能力。再次发布复用原地址和线上数据。

回滚使用同一发布流程，选择已成功发布过的版本并重新启动对应 artifact。提交产生一条新的发布记录并保留回滚来源。线上数据按项目和环境持久化。数据契约允许向后兼容的新增可选字段和默认值。保存采用字段变更并保留未知字段，旧版读取可忽略新增字段。发现破坏性变更或目标版本无法读取现有契约时，拒绝上线切换。平台 PG 的备份恢复是独立运维操作。

## 10. HTTP 接口

工作台接口使用工作台会话 Cookie，应用接口使用该应用 host 的会话 Cookie。请求路由和数据环境由可信服务解析。

| 接口 | 输入与结果 |
| --- | --- |
| POST /api/session、DELETE /api/session（工作台或应用域） | 校验验收凭据并签发本域会话，或撤销当前会话 |
| GET /api/bootstrap | 读取账号绑定的工作区、项目和模型可用性 |
| POST /api/projects、POST /api/projects/:id/builds | 需求、幂等键、起始版本。返回 202 与 taskId |
| GET /api/projects/:id、GET /api/projects/:id/versions/:versionId | 项目摘要、版本、按需源码与哈希 |
| GET /api/projects/:id/tasks/:taskId | 状态、增量事件、结果、失败原因 |
| POST /api/projects/:id/tasks/:taskId/cancel | 请求取消，重复调用返回相同状态 |
| POST /api/projects/:id/tasks/:taskId/retry | 以当前起始版本重试失败或已停止的任务，记录来源与幂等键 |
| POST /api/projects/:id/restores | 源版本、期望工作台版本、幂等键。返回 202 |
| POST /api/projects/:id/previews | 版本、模式、幂等键。返回短效会话和入口 |
| GET /frames/:sessionId（预览域） | 使用短效预览凭据读取受 sandbox/CSP 保护的子文档 |
| POST /api/previews/:sessionId/requests、DELETE /api/previews/:sessionId | 转发当前预览业务请求或撤销预览会话 |
| GET /api/projects/:id/releases | 线上版本、稳定链接、最近发布任务及记录。记录按发布代次倒序，可传 before 读取更早一页，包含动作、时间、目标版本和前一版本 |
| POST /api/projects/:id/releases | publish、rollback 或 unpublish，目标版本或来源 release、expectedGeneration、幂等键。返回 202 与 taskId |
| GET /、POST /api/runtime/:id（应用域） | 可信外壳、应用会话、同源业务代理。业务写入带请求幂等键 |
| GET /health/live、GET /health/ready | 进程存活与服务就绪，绑定各服务端口 |

错误统一返回 code、message 和 requestId。常见情况使用 401（会话无效）、404（项目不可访问）、409（版本或写入冲突）、422（契约和输入不符）、429（速率、额度或积压）、503（服务或实例暂不可用）。已有发布实例继续服务时，构建或模型不可用只影响新构建。用户界面显示失败步骤与可执行动作。

## 11. 容量、交付与故障恢复

服务部署采用固定的镜像、依赖锁文件和工具链版本。数据库迁移先执行向后兼容扩展，待旧服务退出后再清理。应用、网关和 Worker 独立启停。平台版本以镜像摘要部署，通过就绪检查后切换服务，回退使用上一镜像与兼容的数据库结构。Worker 停止领取新任务后释放租约或完成在途执行，沙箱由监督器清理。线上网关就绪依赖 PG、路由读取和监督器心跳，供应商状态单独监控。

| 指标或操作 | 首版生产基线 |
| --- | --- |
| 容量基线 | 支持 20 个并发线上请求、2 个并发构建、2 个并发候选检查和最多 5 个常驻发布实例。资源不足时排队或返回 429 |
| API 与发布 | 在容量基线下，构建请求受理和线上业务 API 的 p95 分别不超过 1 秒。模型生成另行计时。发布切换后下一次路由读取得到新版本，候选失败时原版本继续服务 |
| 队列与费用 | 等待上限 5 分钟，单任务时限 8 分钟。按可信入口 IP、工作区、全局设限。模型调用前事务预留最大 token 和费用，超额拒绝受理。按供应商用量结算，未使用额度释放 |
| 数据恢复 | 每日基础备份、持续归档 WAL 到异机存储。整机故障目标 RPO 15 分钟、RTO 60 分钟，恢复到干净主机并抽查工作区、产物、发布指针和线上记录 |
| 部署与告警 | 监控路由与请求错误、队列等待、模型费用、实例饱和、备份滞后、孤儿进程。每条链路记录 requestId、taskId 或 releaseId、versionId 和实例 ID |

配置包含 DATABASE_URL、SITE_ORIGIN、PREVIEW_ORIGIN、APP_BASE_DOMAIN、SANDBOX_PROVIDER、模型地址/密钥、全局资源池和配额。生产 SANDBOX_PROVIDER 使用 runsc，本地用 srt。密钥由各服务独立读取，生成进程仅接收业务所需的配置。固定线上域名使用 HTTPS，严格路由到登记的 app host，应用证书与工作台证书独立管理。

恢复时先恢复 PG 和工具链，再启动工作台与网关，随后对账 outbox、未知模型请求、release 路由和已消失实例。监督器从已发布 artifact 恢复服务。业务验收同时验证服务重启、整机恢复和旧版本上线。

## 12. 实施与验收

按以下依赖推进。

1. 验收账号、工作区、PG 迁移、项目、任务、版本与路由约束。
2. runsc Runner、固定工具链、artifact 封存、模型调用及检查。
3. 工作台、版本预览和预算数据。打通构建、刷新、改版及历史恢复。
4. 线上网关、应用会话与数据、发布、更新、回滚和下线。
5. 执行 [业务验收](atoms-demo-prd.md#8-演示脚本与验收) 与下列生产验收。

| 用例 | 通过条件 |
| --- | --- |
| S-01 全栈 | 同一 Runner 构建前端并运行生成后端。预算新增、编辑、删除经后端写入 PG，刷新得到相同记录 |
| S-02 隔离 | 生成代码只读写自身允许的目录与数据。宿主文件、凭据、其他实例和 PG 端口不可达。检查使用合成数据 |
| S-03 资源与限流 | 在容量基线下跑构建和线上流量。超限实例整树回收，构建额度满时线上 API 达到基线 |
| S-04 状态恢复 | 覆盖入队前崩溃、重复投递、取消与提交竞争。一次构建最多一版，未知模型结果不会触发重复调用 |
| S-05 发布 | 同一地址 V1 到 V2。候选失败时请求 V1 成功。回滚后继续读写已保存数据 |
| S-06 数据边界 | 未登录请求无法访问工作台和已发布应用。两个浏览器使用验收账号登录后读取同一份线上记录。预览、历史和检查使用各自的数据空间，旧 generation 的迟到写入返回冲突 |
| S-07 灾难恢复 | 从异机备份恢复，达到 RPO 和 RTO，确认路由、产物、预算记录可读，已保存业务数据能够再次写入 |
| S-08 连续使用 | 在模型不可用、Worker 重启、预览过期时使用已发布应用，观察线上服务和请求状态 |

实现和验收使用真实模型完成预算台和换算器构建。故障条件通过受控测试环境注入。每项验收保存任务、版本、发布 ID、请求结果或恢复记录。

## 13. 图源

- [系统架构](diagrams/architecture-system.html)
- [构建时序](diagrams/sequence-build.html)
- [构建状态](diagrams/state-build-task.html)
- [核心数据模型](diagrams/er-project-model.html)
- [预览与发布边界](diagrams/dataflow-preview-isolation.html)
- [工作台版本恢复](diagrams/flow-version-restore.html)
- [同机沙箱](diagrams/architecture-sandbox.html)
- [实例生命周期](diagrams/flow-sandbox-lifecycle.html)
- [发布与回滚](diagrams/sequence-release.html)
