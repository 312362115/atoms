# 技术方案图源

九张图对应 [Demo 技术方案](../atoms-demo-technical-design.md)。

| 图源 | 内容 |
| --- | --- |
| [architecture-system.html](architecture-system.html) | 工作台、稳定应用地址、可信服务、同机沙箱与 PostgreSQL |
| [sequence-build.html](sequence-build.html) | 受理、队列、隔离执行和版本提交 |
| [state-build-task.html](state-build-task.html) | 构建各阶段、失败和取消 |
| [er-project-model.html](er-project-model.html) | 项目、版本、线上发布与数据集 |
| [dataflow-preview-isolation.html](dataflow-preview-isolation.html) | 工作台预览、线上应用与分离的数据空间 |
| [flow-version-restore.html](flow-version-restore.html) | V1 至 V4 的来源与独立应用数据 |
| [architecture-sandbox.html](architecture-sandbox.html) | 前后端共用的 Runner、gVisor 与本地适配 |
| [flow-sandbox-lifecycle.html](flow-sandbox-lifecycle.html) | 创建、运行、撤权、终止和回收 |
| [sequence-release.html](sequence-release.html) | 候选运行、发布切换、同地址回滚与线上数据 |

HTML 内联 SVG 与样式，可离线打开和修改，不依赖 CDN。ER 图和任务状态图使用全局 diagram 技能的 ELK 引擎布局后固化为静态图源。ER 图省略发布路由、验收账号与会话、任务事件与框架内部表，其字段和约束见正文。

修改图源后，用全局 diagram 技能重新生成对应的 2 倍清晰度 PNG：

~~~bash
python3 "$HOME/.agents/skills/diagram/scripts/capture.py" \
  docs/diagrams/architecture-system.html \
  docs/assets/technical/architecture-system.png
~~~

渲染后核对文字、连线、基数与正文一致。PNG 位于 ../assets/technical/，修改时同步两种格式。
