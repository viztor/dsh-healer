---
description: '在 DSH 会话中预防并修复畸变的工具调用，避免一次坏生成让会话永久不可用。'
kind: 'package-bundle'
---

# dsh-healer

[English](README.md) | 中文

[npm](https://www.npmjs.com/package/dsh-healer) · [GitHub](https://github.com/viztor/dsh-healer)

## 概述

Heal 分三层保持会话的模型可见历史始终有效：阻止 `BlockAssembler` 伪造出从未收到名称的工具调用（病因），在每一步请求生成之前修复会话的消息投影（症状），并保留一个范围很窄的出站接缝补丁，用于投影无法表达的整条消息删除。第四层作用于流：让**自动评审器**（auto-review reviewer）不再因一次连接中断而让工具调用失败——这个辅助调用是宿主唯一不做重试的模型请求，Heal 会在宿主已为主循环重试的那几类瞬时故障上重试它，其余辅助调用与主循环请求一律保持原样。正常请求原样透传。默认的 `fail-safe` 模式只在服务商拒绝请求后介入：在内存中修复当前会话的模型可见历史，再交由智能体主循环重试。磁盘上的会话日志始终不被改写。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与暂缓工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

---

<a id="use-this-package"></a>

## 使用此包

在**插件 → 添加插件**中输入 `dsh-healer`，选择**安装**，再选择**立即启用**。开启 HMR 时即时生效；否则请重启应用。命令行下，`dsh plugin --profile web add dsh-healer` 会一步写入依赖与 bundle 条目。手工管理 profile 时，需要把该包列为依赖，并把 `dsh-healer` 加入 `dsh.profile.bundles`；真正挂载插件的是它自带的 bundle 补丁。`dsh-healer` 从自己的 `cordis.patch.yml` 行读取配置；profile 的补丁层后应用、优先级更高，因此宿主拥有最终决定权：

```yaml
- id: dsh-healer
  config:
    mode: fail-safe # off | check | heal | fail-safe（默认）
    onFindings: log # silent | log（默认）| throw
    reviewerRetry: true # 自动评审器遇到瞬时故障时重试（默认开启）
    rules: { tool-call-order: { enabled: false } } # 每条规则均可单独开关
```

`fail-safe` 原样转发每个请求，只在请求被拒绝后修复；`heal` 在每次外发请求前完成清洗；`check` 主动检查并报告发现的问题，请求本身原样转发——此模式不做自动修复、不重试，但显式执行 `/heal` 仍会写入内存修复；`off` 不安装接缝补丁、不自动运行任何逻辑，但仍可用 `/heal` 手工修复。`onFindings` 决定主动检查发现问题时怎么做：`silent`、`log` 或 `throw`（适合 CI）。`strictRuleIds`（默认开启）会在启动时拒绝拼错的规则 id，而不是静默关闭一项保护。`reviewerRetry`（默认开启）在自动评审器的调用以宿主已为主循环重试的瞬时错误码结束时重试该调用；仅在 `fail-safe` 与 `heal` 模式下生效，`check` 与 `off` 不会发出这次额外请求。

`/heal` 检查当前会话并在内存中修复发现的问题。它是显式指令而非策略，因此在所有模式下都会执行，包括 `check` 与 `off`；修复写入内存投影，下一个请求已是干净的，该命令不会改变运行模式；`/heal auto on` 恢复启动时的模式——`fail-safe` 或 `heal`（若启动时 `mode: off`，没有可启用的补丁，命令会拒绝）；`/heal auto off` 关闭自动恢复；`/heal status` 显示当前模式与生效的规则 id；`/heal doctor` 报告接缝、组装器补丁、`agent/request-error` 钩子、`agent/pre-step` 投影钩子、会话投影与评审重试层是 `OK` 还是 `MISSING`（调用未携带会话时显示 `—`；评审重试显示 `ON`/`OFF`，不会被计为接线故障）；`/heal help` 列出全部命令。命令输出为中英双语、一行一条事实：宿主的命令调用不携带 locale。在 Web 端，客户端 bundle 会在插件页注册一张 Heal 设置卡片：运行模式、评审重试开关与两个修复开关，后两者分别是 `tool-call-name` 与 `orphan-tool-result` 规则的别名。保存后即刻作用于运行中的插件、无需重启，只有以 `mode: off` 启动的宿主没有可启用的补丁。

---

<a id="understand-the-implementation"></a>

## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

三层按介入的早晚排序。**病因：** 给 `BlockAssembler.prototype.assembled` 打补丁，丢弃从未收到名称的工具调用块，而不是发出 `name: ""` —— 被伪造的块才是污染会话的根源，而不存在的块永远不需要修复。**症状：** `agent/pre-step` 在每一步请求生成之前运行 `repairSessionSurface`；`dsh-agent-loop` 从 `session.deriveMessages()` 生成请求，而它会应用投影，因此请求天然有效。**删除兜底：** `LlmRuntime` 原型上的 `streamWithRegistration`，即运行时生成线上请求体之前的最后一站，只在修复需要删除整条消息时改写请求 —— 投影映射可以替换消息内容，却无法删除消息。无需修复时，同一对象被原样转发，服务商返回的流按原对象交回，不包装、不缓冲、不重放——只有一个明确的例外：自动评审器的流会被缓冲并在瞬时故障时重试，因为评审失败会直接让工具调用失败，而宿主对辅助请求没有任何重试。请求被改写时会重新打上 harness 的 `markAgentLoopRequest` 标记，因为该标记按对象身份识别。

恢复有两条路径。主动路径在 `heal` 与 `check` 模式下把消息列表交给规则流水线。反应路径在 `fail-safe` 与 `heal` 模式下监听 harness 的 `agent/request-error` 瀑布：先确认失败是可恢复的无效请求拒绝，再修复会话中模型可见的消息，用 harness 自身的 `deriveEventMessage` 把每条被修复的消息映射回表面序列，并把内容级修复写入 `surfaceManager._state.projectedMessages`。只有投影真正落地时才返回 `{ kind: 'retry' }`；没有可投影的修复时，不会重发一个字节完全相同的请求。

规则流水线先执行内容规则，再执行消息规则。默认开启：`tool-call-name`（丢弃名称缺失或为空的调用）、`tool-call-order`（把回合内的工具调用移到末尾的连续区段，位于文本与推理之后，保留全部内容块）、`orphan-tool-call`（丢弃下一条消息中没有结果应答的调用，仍停在历史末尾的调用除外）、`orphan-tool-result`（丢弃工具调用已被移除的 `role: "tool"` 结果）。默认关闭：`tool-call-arguments`（把无法解析为 JSON 对象的参数规范为 `{}`）、`empty-assistant-message`（丢弃内容块被清空的 assistant 消息）。磁盘上的会话日志始终不被改写，因此事件序列号与界面投影缓存保持一致。两种被修复的形状都来自真实故障：一是组装器凭空拼出的空名称调用（拒绝信息为 `Field required: messages.N.content.M.tool_use.name`），二是交错的回合（拒绝信息为 `tool_use ids were found without tool_result blocks immediately after`）。线上请求的重建过程与日志扫描结果见 [DECISIONS.md](DECISIONS.md) 与 [TESTPLAN.md](TESTPLAN.md)。

</details>

---

<a id="further-exploration"></a>

## 进一步探索

- [HOW-IT-WORKS.md](HOW-IT-WORKS.md)——逐条谓词说明机制。
- [DECISIONS.md](DECISIONS.md)——证据、备选方案与决策记录。
- [SPEC.md](SPEC.md)——最初的问题陈述及其审校修正。
- [SPEC-DURABLE-REPAIR.md](SPEC-DURABLE-REPAIR.md)——为什么修复无法在重新加载后保留，以及让它持久化的几种方案。
- [TESTPLAN.md](TESTPLAN.md)——覆盖率审计与证据的边界。
- [WORKFLOW.md](WORKFLOW.md)——实施计划与节点门禁。
- [upstream/REPORT.md](upstream/REPORT.md)——`@deepseek-ai/dsh-llm` 中的根因与建议修复。

---

<a id="model-experience"></a>

## 模型体验

无，本包不添加系统提示、工具或任何属于自己的模型可见文本；它只删除或重排请求中已有的内容块。

#### KV Cache 影响

一次修复只改变被修复的那条消息及其之后的位置；它之前的每条消息都逐字节相同，因此按前缀缓存的服务商仍能复用该前缀。修复写入投影后，后续请求都以修好的历史为基础，前缀从此保持稳定。`fail-safe` 先发送原始请求，因此健康的会话不会为变化的前缀付出代价；`check` 则原样转发请求。缓存是否可用、何时淘汰由服务商决定。

## 已知限制与暂缓工作

<a id="known-limitations-and-deferred-work"></a>

- **整条消息的删除无法投影。** 投影存储可以替换节点的消息，但不能删除节点，因此丢弃孤立工具结果只会被报告而不会生效；当这一轮没有其他可投影的修复时，反应路径不会重发一个字节完全相同的请求。块级修复可以投影，整条消息的删除不能。
- **没有事件总线就没有反应式恢复。** 宿主上下文不提供 `on()` 时不会注册 `agent/request-error` 监听；插件会记录警告，此时只有 `heal` 或 `/heal` 能修复历史。
- **标记桥接对副本敏感。** 若安装了两份 `@deepseek-ai/dsh-llm`，`heal` 模式下被改写的请求可能丢失 agent-loop 标记；插件会警告而不是拒绝加载，反应式恢复与 `/heal` 不受影响。
- **会话表面修复依赖宿主内部结构。** 反应路径需要 `surfaceManager._state.projectedMessages` 和可遍历的表面；缺少任一项时不写入投影，也不重试。
- **修复只在进程存活期间有效。** 它写入已加载会话的投影存储，而不是日志。重新打开会话会重建记录，缺陷会再次出现、并在下一次被拒时再次修复——插件修复的是每一次发作，而不是文件。
- **设置卡片显示的是开关值，而非生效的规则。** 通过 `rules.<id>.enabled: false` 关闭某条规则时插件会照做，但卡片上的开关读的仍是旧布尔值、会显示为开启。行为正确，显示不正确。

---

<a id="dev-note"></a>

### 开发备注

<details>
<summary>维护者上下文 — 点击展开</summary>

本包没有运行时依赖，Node ≥24 可直接执行 TypeScript 源码；只有对外入口需要打包，因为 DSH 通过 `package.json` 加载它。设置卡片是例外：`lib/client.js` 为手写并原样发布，`src/client.ts` 镜像其数据，`test/client.test.ts` 会加载实际发布的 bundle 并校验两者一致。发布由 release-please 与 npm 可信发布完成，配置位于 `.github/workflows/`；提交遵循 Conventional Commits，由 `commit-msg` 钩子上的 commitlint 校验。

- `./node_modules/.bin/vp run ci`——`vp check`、三项类型检查、测试套件与上游沙箱校验。
- `./node_modules/.bin/vp run test:upstream`——运行 `scripts/verify-upstream-fix.ts`，确保记录在案的上游修复不偏离已验证的内容。
- `./node_modules/.bin/vp run test:mutation`——突变测试门禁；必须捕获 54/54 个变异体。
- `./node_modules/.bin/vp test`——只跑测试套件。`vp` 不在 `PATH` 上，请使用仓库内的二进制。

</details>

---

## 开源协议

MIT，详见 [LICENSE](LICENSE)。
