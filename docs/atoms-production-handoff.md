# Atoms 生产验收交接

本机收尾候选为 `atoms-0.1.0-8459743149a2.tar.gz`，配套本机 Linux/arm64 沙箱镜像。部署包已完成文件校验。[打包与服务器部署](atoms-deployment.md#生成部署包)

上一轮集中验收覆盖 19 项本机 PRD 用例和 22 项 Agent 检查，真实模型用例 AC-02、AC-18 及生产门槛仍需目标环境证据。[集中验收报告](acceptance/concentrated-candidate-2026-12-03.json)

本机浏览器 fixture 的 19 项通过记录继续有效。剩余门槛需要不同的输入和证据。［[本机集中验收](acceptance/concentrated-local-2026-12-02.json) · [生产环境探查](acceptance/production-preflight-2026-12-02.json)］

Mac 上用 Apple Virtualization 启动专用 Ubuntu VM，实际通过 `runsc` 容器探针、预算台浏览器定向验收、Caddy 三域私有 CA 检查和四会话容量测试。两项候选检查重叠期间，20 路读取全部返回 200，p95 为 373 ms。［[本机 Linux/runsc 证据](acceptance/runsc-mac-linux-2026-12-02.json)］

## A. 真实模型

**最小输入**是获准可用的 OpenAI 兼容模型、模型标识、接口地址和一个已授权的调用配额。凭据由环境负责人注入进程配置。还需一个供脚本创建临时数据库的专用回环 PostgreSQL。可在已有本机 Docker 沙箱内独立完成这一组。

1. 通过受控配置提供 `OPENAI_MODEL`、`OPENAI_API_KEY`、可选的 `OPENAI_BASE_URL` 和专用的 `ATOMS_TEST_DATABASE_URL`。如现有配额无法免费使用，由出资方在本轮之外决定是否授权。
2. 在构建完成并已备好沙箱镜像的工作区执行 `pnpm acceptance:real`。核对报告中的 `modelRequests` 与预算台、温度换算器的构建任务和版本 ID，再验证预算台 V1/V2/V3/V4 的版本来源。
3. 对照 [验收矩阵](atoms-acceptance-status.md)审核报告中的手机删除、逐行舍入、分类对账、线上新增编辑删除及 PostgreSQL 刷新读回。保留版本与模型调用关联，用于判定 AC-02、AC-03、AC-17 和 AC-18。本机真实模型报告按测试域环境登记。

## B. Linux/runsc 与受信私有 HTTPS

**最小输入**是可启动 `runsc` 的专用 Linux 主机或 VM、专用 PostgreSQL、验收镜像和可访问的私有入口。私有域需覆盖工作台、预览和发布通配域。证书需与域名匹配，验收客户端需要相应的信任链。域名和证书材料由环境负责人配置。

1. 在专用 Linux 主机执行 `sh deploy/check-runsc.sh`。只有容器实际启动、隔离与资源断言全部成功且来宾退出码为 0，才登记运行时证据。
2. 用 `ATOMS_ACCEPTANCE_SANDBOX=runsc node tests/acceptance/runsc-smoke.mjs --caddy` 在专用 Linux 环境复跑预算台的构建、发布和数据读写。脚本使用同机 fixture 模型、一次性 PostgreSQL 和临时私有 CA。［[本机复跑依赖](atoms-deployment.md#linuxrunsc-和-https)］
3. 按 [私有部署步骤](atoms-deployment.md#linuxrunsc-和-https)配置专用 Atoms 服务。确认系统信任链校验通过后，对三个实际域分别核对证书、路由和会话边界。可用 `curl --fail --silent --show-error --output /dev/null "$SITE_ORIGIN/health/ready"` 检查工作台就绪，使用浏览器检查固定发布地址。发布验证需要一个已在这个私有环境预置的预算应用，使用专用 fixture 或 A 组验证过的生成应用均可。保存证书验证、实际域名角色、未登录拒绝及固定地址的更新与回滚证据。

## C. 多会话与并行构建容量

**最小输入**是 B 组的同一私有部署、已发布的专用预算应用地址、一组可创建独立会话的验收账号，以及两个可并行构建的测试项目。账号凭据保持在验收机的受控文件，由运营人配置 `ATOMS_CAPACITY_CREDENTIAL_FILE`。私有 CA 可通过批准的 `NODE_EXTRA_CA_CERTS` 引用。

1. 配置 `ATOMS_CAPACITY_URL` 为预算应用的受信 HTTPS 地址，运行 `pnpm acceptance:capacity`。默认建立 4 个独立会话，共发起 20 路读取。按验收计划可用 `ATOMS_CAPACITY_SESSIONS` 明确会话数。
2. 在两个测试项目同时进入实际构建和候选检查期间再运行一次。保留两个任务对应的时间窗口、探针的 `startedAt` 与 `finishedAt`、HTTP 状态和 p95。并行任务可使用获准的本地 fixture 模型服务。工作台的构建受理时延须单独从这两次实际提交测量。
3. 核对线上读取全部成功且 p95 ≤ 1 秒，并核对 API 受理、构建重叠和超载后的恢复。上轮本机同会话报告保留原范围。新的多会话命令验证独立应用会话，结果也需结合 runsc 和实测构建窗口才能用于生产放行。

## D. 异机备份与 WAL 时间点恢复

**最小输入**是专用源 PostgreSQL、实际位于另一台机器的备份仓库、包含目标时间点的基础备份和连续 WAL，以及一个隔离的恢复主机或实例。准备源端记录的测试项目、版本、发布代次、预算 revision 与时间标记。

1. 按 [异机恢复步骤](atoms-deployment.md#异机备份与时间点恢复)检查仓库和 WAL 连续性。测试写入应有目标点前后的可识别标记。
2. 在空恢复目录运行 [restore-new-cluster.sh](../deploy/backup/restore-new-cluster.sh)。确认恢复日志显示预期目标时间与暂停状态，再用 `pnpm verify:restored` 核对发布指针及预算数据。依据已批准的切换流程让专用恢复实例接受写入。
3. 通过原私有应用入口验证目标点前数据和发布版本、目标点后标记被排除，以及可再次保存预算。记录 RPO 和 RTO，生产目标为 15 分钟和 60 分钟。单独的就绪检查、逻辑备份和同机恢复不能作为本组证据。

A、B、D 可并行。C 依赖 B 的私有发布环境和专用已发布预算应用。每组只有取得对应环境的实际证据后，才更新生产放行状态。
