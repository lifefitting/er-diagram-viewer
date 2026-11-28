# ELK 布局内核迁移与 Layer-1 升级记录

日期：2026-11-28 · 目标版本：`v0.4.0`（基线：`V0.3.6` / `981df66`）

## 目标与兼容约束

以 `elkjs`（`layered` + `ORTHOGONAL` + `FIXED_POS` 端口感知）替换默认自动布局引擎，同时保证**零破坏性更新**：

- 持久化与存档 schema 零改动：`PERSIST_VERSION === 2`、`ARCHIVE_VERSION === 1`。
- 既有 `.erreview` 存档（明文 / 加密 / 多工作区合并）、`sessionStorage` 刷新恢复、增量 SQL 追加与 FK 决策切换全程保持同步、不触发重排。
- 保留 `@dagrejs/dagre`（`arrangeForPublication.ts`）作为 ELK 异常时的运行时自动兜底与量化对比基准。
- 标准 HTTP 构建保持首屏空画布零增量；离线单文件 `er-diagram-viewer.html` 支持 `file://` 直接打开（选用 worker-free `elkjs/lib/elk.bundled.js`）。

## 架构变更摘要

### 1. ELK 纯函数内核与 Layer-1 算法升级

- **`src/diagram/layout/arrangeWithElk.ts`**：
  - 按卡片真实 `boxWidth` / `boxHeight` 建模并启用 `portConstraints: 'FIXED_POS'`；按 `columnRowOffsets(table, display)` 为每条跨表 FK 在主表侧（`EAST`）与外键表侧（`WEST`）挂接字段行端口（折叠或隐藏列退回表头/中心），保留 `parent → child` 从左到右语义流向与 `layoutEdgeWeight` 权重优先级。
  - **原生复合模块分块**：对多表非 Hub 业务模块建立原生复合容器 `mod::<moduleKey>`（`elk.hierarchyHandling: 'INCLUDE_CHILDREN'`、`padding: 20`、`hierarchicalSweepiness: 0.9`、`greedySwitchHierarchical.type: 'TWO_SIDED'`），单模块图保持扁平零开销；`extractElkLayout` 递归累加容器偏移，将复合子节点坐标与容器相对边路径（`edge.container ?? ownerNode.id`）准确变换到全局 Cytoscape 坐标系。
  - **共享列端口排序与 2-Cycle 优化**：对含共享列端口的中小图（`<= 120` 表、`<= 200` 边、`maxGroupSize <= 40`）执行无偏两阶段端口细化，提取后通过 `reorderSharedPortSlots` 消除端口外剪刀叉；对直接双向 2-Cycle（`A <-> B`）将较弱反向边切至相对内侧端口直连；大图/稠密图保持单阶段并按规模自适应调整 `thoroughness` 与 `nodePlacement`。
- **`src/diagram/layout/hubDetection.ts`**：
  - 无依赖纯函数 `detectHubTables(nodes, edges, options?)`（默认独立引用表数 `inDegree >= 6` 且跨非空来源模块数 `distinctSourceModules >= 3`，忽略自环与平行外键膨胀，排除单模块星型）。
  - 识别出的跨模块 Hub 表（如 `demo_app` 中的 `Zone` / `Service` / `Icon`）置顶层布局且降低跨模块 `shortness` / `straightness` 拉力，避免拉裂普通业务模块。
- **`src/diagram/layout/placeIsolatedGrid.ts`**：
  - 保持既有 3 参调用兼容，新增可选 `mainMaxX?: number` 参数；孤立表按 `moduleKey`（命名模块优先）与表名稳定排序后货架式流式排布，宽度对齐主图 `[mainMinX, mainMaxX]` 同时保留 `sqrt(n)` 下限以防主图极窄时退化为单列高塔。

### 2. 布线直通与异步生命周期

- **`src/diagram/routing/elkRoute.ts` & `src/diagram/routing/updateEdgeEndpoints.ts`**：在 `!liveRoute` 且边携带有效 `elkRoute` 时直通复用 ELK 全局正交折线与端口偏移；交互拖动、调宽、折叠、显示项切换、手改路线 `manualRoutes`、自环与旧存档恢复均自动回退既有布线管线。
- **`src/diagram/layout/runLayout.ts` & `src/diagram/DiagramCanvas.tsx`**：`runLayout` 异步化并接入单调取消令牌 `layoutRunIdRef`，卸载或并发 rebuild 时安全废弃过期 Promise；异常时静默降级 `arrangeForPublication`（`dagre`）。
- **`vite.config.ts`**：将 `elkjs` 拆出独立异步 chunk `elk`，标准构建首屏无增长。

## 验收结果

1. **静态检查与单元测试**：`tsc -b --noEmit` 0 错误；`eslint "src/**/*.{ts,tsx}"` 0 错误；`vitest run` 59/59 文件、438/438 用例全部通过（含 `hubDetection`、`placeIsolatedGrid`、`arrangeWithElk`、`runLayout`、`updateEdgeEndpoints` 及 `demo/*.erreview` 兼容性校验）。
2. **双模式构建与离线 `file://`**：
   - `vite build`：`dist/assets/elk-*.js` 独立懒加载（gzip 449.03 kB），`index`（70.85 kB gzip）与 `react-vendor`（45.24 kB gzip）零增长。
   - `vite build --mode singlefile`：产出 `dist-single/er-diagram-viewer.html`（2.4 MB，gzip 757.66 kB），Playwright 直接 `file://` 运行通过。
3. **端到端回归**：Playwright 45/45 用例全部通过（含 `tests/e2e/elk-layout.spec.ts`）。
4. **7 场景性能门禁**：`perf/benchmark.mjs` + `perf/check.mjs` 全量 7 场景通过（`Performance gate passed: 7 result(s)`，`idleAnimations === 0`，所有场景 `pan` / `table-drag` 中位 `p95 <= 26.2 ms < 34 ms`，`incrementalUpdateMs = 78.6 ms`）。

### 量化布局对比（Dagre → ELK Layer-1）

所有场景均满足 **0 卡片重叠、0 连线穿卡、100% 严格正交**：

| 场景 | 表 / 边 | Dagre 交叉 | ELK (S1-4) 交叉 | ELK Layer-1 交叉 | 模块框互叠 (S1-4 → Layer-1) | 均边距离 (Dagre → Layer-1) | Layer-1 宽高比 | Layer-1 耗时 |
| --- | --- | ---: | ---: | ---: | --- | --- | ---: | ---: |
| `sample_ecommerce` | 14 / 14 | 15 | 2 | **0**（-100%） | `1/4 → 0/4` | 782 → **605 px** | 2.73 | 82.5 ms |
| `sample_blog` | 5 / 5 | 3 | 1 | **1**（-66.7%） | `0/1 → 0/1` | 585 → **472 px** | 3.52 | 24.6 ms |
| `demo_api`（原 SQL / 存档态） | 20 / 11~14 | 6 / 8 | 3 / 3 | **3 / 3** | `1/2 → 0/2` | 896 → **586** / 983 → **566 px** | 0.62 | 23.3 ms |
| `demo_app`（原 SQL，49 连+37 孤） | 86 / 53 | 119 | 39 | **37**（-68.9%） | `22/10 → 0/10` 非 Hub（全含 `2/10`） | 1735 → **1338 px** | 0.32 | 65.5 ms |
| `demo_app`（存档态，61 连+25 孤） | 86 / 63 | 96 | 71 | **32**（-66.7%） | `19/10 → 0/10` 非 Hub（全含 `5/10`） | 1424 → **1308 px** | 0.45 | 90.2 ms |
| `perf_medium_80_chain` | 80 / 79 | 0 | 0 | **0** | `0/1 → 0/1` | 460 → **329 px** | 13.76 | 20.2 ms |
| `perf_large_160_chain` | 160 / 159 | 0 | 0 | **0** | `0/1 → 0/1` | 460 → **329 px** | 14.46 | 31.5 ms |
| `perf_wide_80x28` | 80 / 79 | 0 | 0 | **0** | `0/1 → 0/1` | 460 → **329 px** | 11.48 | 16.9 ms |
| `perf_hub_100_star` | 100 / 99 | 480 | 0 | **0**（重叠 2605→807） | `0/1 → 0/1` | 8001 → **7288 px** | 0.04 | 86.1 ms |
| `perf_dense_80_234e` | 80 / 234 | 354 | 279 | **250**（-29.4%） | `0/1 → 0/1` | 2119 → **676 px** | 5.49 | 42.1 ms |
