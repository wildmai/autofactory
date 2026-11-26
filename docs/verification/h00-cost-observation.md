# H00 验收记录

日期：2026-11-26。
实施前源码基线：`8385014`。
范围：当前详细迭代 H00，后续 H01 至 H16 未实施。
政策与兼容决定见 [ADR 0108](../decisions/0108-observe-cost-without-limiting-work.md)。

## 复现与实现

变更前通过隔离 PostgreSQL、临时 Git 远端、真实 orchestrator 与队列、fake tracker 和 CLI 复现。
项目与日参考设为零、角色参考设为 0.0001 美元时，工作项从 received、triaging、planning 进入 budget.exceeded 升级，未进入 worker 调用。
另一旧场景观察到主管 argv 带 0.2 美元上限，worker 带 0.19 美元上限，累计 0.52 美元后出现 R1，重试要求先提高预算。
这些是当时工具输出的观察转录；早期原始日志被 Playwright 清理测试输出目录时删除，不能将它们作为仍存在的原始日志引用。
后续日志保存在本地忽略目录 `.h00/`，避免测试框架再次清理。

实现移除了日额度调度、工作项和角色额度准入、零费用终止、缺失用量终止、规划估时比例和报告修复费用准入。
既有字段保留为参考，数值、零、null 和 unlimited 均兼容。
`/factory budget` 可向上或向下修改参考，`/factory retry` 无需先提高预算。
真实供应商拒绝、调用故障、无效报告、权限、held、暂停、停止和必要检查继续各自处理。
启动恢复在持有工作项锁的事务中核对原费用事件、最新运行、当前任务和授权状态，原子提交状态、来源记录与后续工作。
混合故障保留证据并请求具体决定，不猜测授权。

回归 E2E 还暴露了无效循环和反馈丢失。
重复 findings 的决策现在保存进展证据，主管恢复也经过既有 NP/NP2 检查。
子步骤保留主管返工意见与上轮被拒绝工具的信息。
重复相同 checker 崩溃按具体失败升级，费用未知和零价格本身不再决定循环。

## 验收映射

| 案例 | 证据 |
| --- | --- |
| B01 | budget-observation E2E 将项目、工作项参考设为零，所有角色参考设为 0.0001，完整 worker、检查和 checker 到 awaiting_approval；真实 Claude 任务超过参考仍成功 |
| B02 | 同一 E2E 顺序提交两项工作，两项均完成，metrics.spendToday 逐次增加 |
| B03 | 同一 E2E 实际调用 supervisor、无 taskId 的 tester 调查、backend、tester、reviewer、checker；返工 E2E 使用主管具体反馈完成下一轮 |
| B04 | Codex 无价格运行失败后重试成功，两次均 cost_known=false；单元覆盖部分回执、已知零价格和缺失记录；UI 展示未知或部分统计 |
| B05 | 两种 harness 参数和修复续接单元回归均无 Factory max-budget-usd；真实 Claude 保存实际 argv |
| B06 | registry 兼容测试及启动恢复数据库测试覆盖旧数值与来源，保留候选重决策；无当前周期运行时重新尝试 |
| B07 | 恢复数据库测试排除 paused、cancelled、held、pending approval、拒绝权限、无效报告和人类决定；审批与停止 E2E 另行验证 |
| B08 | 规划校验单元覆盖估时超过旧比例；零参考 E2E 的规划估时超过项目 1 分钟参考 |
| B09 | harness 单元与 E2E 覆盖供应商限流重置、故障重试、真实 CLI 故障及用户停止，未转换为预算不足 |
| B10 | 两个恢复调用并发核对相同工作项，只恢复一次，每个任务只排入一次有效后续工作 |

## 验证环境与结果

Windows，Node 24.15.0，pnpm 9.15.9，PostgreSQL 16.14，Vitest 3.2.7。
测试数据库名称以 factory_test_h00 开头，使用专用 55426 端口；没有重置用户项目数据库。
控制台 13 项 Playwright 测试通过，另有费用参考项目和角色页面的截图检查通过。
截图保存在本地 `.h00/settings-reference.png` 和 `.h00/role-reference.png`。
自动化已完成的结果与用户取消后的验证范围记录于 [progress](../progress.md)。

验证期间修复了实际暴露的 Windows 测试执行问题，包括脚本 CLI、PATH、换行、便携 Node 命令、npm 安装入口与关闭信号。
这些修改使测试真实执行原断言，没有跳过失败用例或降低产品权限与证据要求。
测试夹具原先使用“blocked 但所有验收均已通过”的矛盾报告，现提供真实未满足的条件，并验证后续恢复。
双工作项场景使用独立的 180 秒测试总期限，避免并行回归时误用每项 40 秒的偶然性能作为行为要求。

## 真实 Claude Code

Claude Code 2.1.325，模型 sonnet，在临时 Git 仓库完成 `src/clamp.js` 和 `tests/clamp.test.js`。
独立重跑 `node --test tests/clamp.test.js`，6 项全部通过，退出码为零。
角色费用参考为 0.0001 美元，实际记录 0.3517 美元，运行状态 succeeded，实际 argv 没有 `--max-budget-usd`。
保存的记录包含实际 argv、配置参考、用量、结构化报告、路径和独立测试结果，见 [真实任务回执](h00-live-claude.json)。
输入 token 为 210449，输出 token 为 5280；这些是 CLI 回执，没有独立对账，也不能据此宣称 token 效率提升。
此前 Claude 提供方不可用的尝试，在用户通知就绪后重跑成功。
Codex 0.157.1 的真实尝试仍因账号认证返回 401，没有真实 Codex 成功结果；两种 harness 的确定性控制流另有 fake 和单元覆盖。

## 启用与限制

开发验收与生产启用分开记录。
本次在工作区实现、构建并验证安装包，没有升级用户全局安装。
用户随后要求取消单元测试并直接在 wildcode 实测，因此终止测试及隔离测试数据库，使用当前源码 CLI 启动 `E:/ai/open/wildcode/workspace`。
通过正常控制台命令将 GH #35 的工作项费用参考从 150 改为 0，并执行 retry；没有直接编辑其任务代码、报告或数据库状态。
累计已记录 96.7669 美元时，该工作项仍从 escalated 进入 in_progress，架构任务实际读取并修正了契约和类型。
日志记录 budget_policy=observe_only、item_reference_usd=0，实际新调用未带 max-budget-usd。
22:48 的真实工具回执确认当前候选 typecheck、build、test 的退出码均为 0，7 个测试文件、33 项测试全部通过。
架构任务仍在补充契约的可执行核验；完整工作项的独立审查与最终验收尚未完成。
真实 Claude 结果证明一次有意义任务在极低参考下成功，完整 issue 链路由 fake E2E 验证。
这不能证明长期真实模型收敛、所有项目计价完整性或生产吞吐改善。
H10 的完整价格与会话计量、H06 的目标进展判断及其他后续迭代仍独立待办。
