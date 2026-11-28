# ER Diagram Viewer

> 把 `CREATE TABLE` / `ALTER TABLE` 脚本贴进浏览器，秒级生成可交互的 ER 图。即使脚本没写 `FOREIGN KEY`，也会按命名 + 类型 + 索引启发式推断外键关系，并允许人工确认。

当前稳定基线：**v0.4.0**（发布标签 `v0.4.0`；ELK 分层正交布局内核、原生复合模块分块、跨模块 Hub 治理与离线单文件零破坏升级）。

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![CI](https://github.com/lifefitting/er-diagram-viewer/actions/workflows/ci.yml/badge.svg)](https://github.com/lifefitting/er-diagram-viewer/actions/workflows/ci.yml)
[![Pages](https://github.com/lifefitting/er-diagram-viewer/actions/workflows/pages.yml/badge.svg)](https://github.com/lifefitting/er-diagram-viewer/actions/workflows/pages.yml)
[![Built with Bun](https://img.shields.io/badge/built%20with-Bun-fbf0df?logo=bun&logoColor=black)](https://bun.sh)

🌐 **[Live Demo](https://lifefitting.github.io/er-diagram-viewer/app/)** &nbsp;·&nbsp;
📥 **[Download standalone HTML](https://github.com/lifefitting/er-diagram-viewer/releases/latest)** &nbsp;·&nbsp;
📖 **[Landing page](https://lifefitting.github.io/er-diagram-viewer/)** &nbsp;·&nbsp;
🐛 **[Issues](https://github.com/lifefitting/er-diagram-viewer/issues)**

![Screenshot](docs/assets/screenshot.png)

---

## 一句话定位

**专攻"读懂存量 schema"——不是又一个 ER 设计工具。** 评审、onboarding、迁移前评估场景里，常常拿到的就是一份 DDL 脚本，里面 FK 缺胳膊少腿。本工具把这种现实里的脏 DDL 直接吃进去、把推断出来的关系画出来、让你逐条确认，再把补全后的 `ALTER TABLE` 脚本导出回工程仓库。

## 功能一览

- **零后端纯前端**：单页应用，构建产物可静态托管或离线打开；导入的 SQL 不出本地
- **轻量 SQL 解析**：手写词法器，覆盖 MySQL / PostgreSQL / SQLite 的 DDL 公共子集；不支持的语句会显式产出 warning，不再静默丢失
- **隐式 FK 推断**：命名后缀（`_id` / `Id` 及 `_ref` / `Ref`）+ 类型一致 + 索引优先 + 同命名空间前缀匹配（`credential_ref` → `iam_credential`）+ 复合前缀兜底，分高 / 中 / 低三档置信度，每条都附"推断理由"
- **分片表自动合并**：识别 `orders_0..orders_31` 这类按尾号水平分片的同构表，合并为单一逻辑表，避免推断阶段产生分片之间的噪声边；若同时存在同名同构基表（如 `orders` + `orders_202401…` 的分区表形态），基表一并吸收，节点保留基表原名
- **模块与配色定制**：按 FK 邻接 + 表名前缀聚类业务模块，八套配色（沉稳 / 青瓷 / 暮光 / 高辨识 / 明快 / 柔和 / 大地 / 单色）可切换；多选表可创建自定义模块，模块色块支持预设、自选颜色及 HEX 输入，并标明色板来源
- **出版级自动布局**：默认采用异步 ELK（`elkjs`）分层正交布局引擎，支持原生复合模块分块、跨模块 Hub 超级表隔离、按字段行精准挂接端口并直通输出正交折线（含共享端口排序、双向 2-Cycle 内侧直连与按模块对齐的孤立表网格），运行异常时自动降级到 `dagre` 兜底；节点用 React HTML 覆盖层渲染（表名、注释副标题、PK / Unique / Index / FK 徽标、列类型）
- **可编辑画布**：框选多选 + 成组拖动、手型平移模式（`Space` 拖拽 / 中键）、六档缩放（15%→100%）、画布右键快控、撤销 / 重做（位置 / 宽度 / 连线，`⌘Z`），手工布局跨刷新自动保存
- **大图流畅交互**：画布平移、缩放和拖表时只更新必要的覆盖层几何与受影响连线，避免整棵字段树重复渲染；拖动、滚动、缩放、搜索跳转和模块定位期间在底部中央实时显示当前 FPS，停止后自动收起
- **连线可微调**：外键连线走正交折线、自动绕开表体，穿同一间隙的多条连线自动分道（各占一条车道、不叠成一条线）；可拖拽线段中点手动微调走线，手改后持久保存
- **表卡片精细控制**：单击折叠到仅 PK 行、右侧把手手动调宽、双击宽度把手还原自动测算
- **字段顺序与布局精调**：编辑模式下拖动字段三杠握手调整顺序；`Alt` 仅水平移动，
  `Shift` 纵向微调；多选表支持对齐、均匀分布和按最宽表等宽
- **隐藏 / 回收站**：`Delete` 把表移出视图（不改 SQL），左下角回收站逐个或一键还原；导出同步排除
- **三态搜索 + 命中高亮 + 匹配导航**：命中（amber ring）/ FK 邻居（正常）/ 其余（淡化），同时匹配表名、列名、表注释、列注释，并像 Chrome 查找一样给命中文本加黄色底色；搜索框旁显示「当前/总数」，`回车` / `Shift+回车` 在匹配间前后跳转，画布平移跟随当前命中
- **搜索范围与工作模式**：搜索可限定为全部、表名或字段；阅读模式锁定布局，编辑模式开放布局、连线、评审和字段排序
- **手动连线（连完即所得）**：悬停字段两侧的呼吸触点，拖一条正交折线到目标字段即建立关系——落在主键/唯一列记为物理外键，否则记为逻辑关联；点选 / `Shift` 批选后 `Delete` 批量删除，「手动连线」面板可逐行切换物理/逻辑类型（方向 = 绘制方向），同表关系走同侧折线回环
- **逻辑关联（业务键）**：分库分表没有物理外键？「扫描业务键」列出 `out_trade_no` 这类跨表共享列簇，由你勾选用哪些字段推断，生成无向点状关联线——不参与模块聚类、低布局权重，DDL 导出中以 `-- LOGICAL:` 注释留痕；「逻辑关联」「手动连线」区块均可一键隐藏/显示整类连线
- **字段评审批注**：点击字段弹出批注气泡（自动记录时间），字段旁琥珀圆点标记，画布右侧「评审建议」浮层实时汇总（最新在前、点击定位、可折叠）
- **导出**：PNG 图像；SVG 矢量图（与画布走线一致）；含已确认推断 FK 的补全 DDL；**评审报告**（决策状态 + 逻辑关联 + 带时间戳的字段意见）；**数据库设计说明文档**（标准表结构格式，仅已确认关系）—— 均只导出当前可见（未隐藏）的内容
- **手动确认**：每条推断 FK 都能在面板上接受 / 拒绝，决策实时反映在图上
- **工作区存档**：导出完整评审现场（SQL、决策、批注、布局、视口和回收站）；支持密码加密、旧版未加密存档和多个存档合并导入
- **明暗主题**：跟随系统 / 强制亮色 / 强制暗色
- **按需加载与性能门禁**：Cytoscape 与 ELK 布局内核（~449 KB gzip）均经懒加载与 `manualChunks` 拆出独立异步 chunk，首屏空画布零额外负担；仓库内置可复现性能基准、Playwright 交互 E2E 与 CI 性能预算

## 三种用法

| 场景                   | 怎么用                                                                                                                  |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| **临时看一眼**         | 打开 [Live Demo](https://lifefitting.github.io/er-diagram-viewer/app/)，把 DDL 粘进对话框                               |
| **离线 / 内网 / U 盘** | 从 [Releases](https://github.com/lifefitting/er-diagram-viewer/releases/latest) 下载 `er-diagram-viewer.html`，双击即用 |
| **自托管 / 二次开发**  | 见下方 [快速启动](#快速启动)                                                                                            |

## 环境要求

- **Bun ≥ 1.1**（`packageManager: bun@1.3.10`；Vite + Vitest 仍是底层工具，Bun 只做包管理与脚本执行）
- 现代浏览器（Chrome / Edge / Safari / Firefox 最新两个大版本）

> CI 与本地脚本统一走 `bun run …`。**不要用裸 `bun test`**——那会触发 Bun 自带的原生测试运行器，跳过 Vitest。

## 快速启动

```bash
# 1. 安装依赖（从 bun.lock 严格还原）
bun install

# 2. 启动开发服务器（带 HMR）
bun run dev
# → http://localhost:5173 （端口被占则自动顺延，留意终端输出）

# 3. 生产构建 + 本地预览（用于交付前的最终验证）
bun run build           # 标准构建 → dist/   （HTTP 部署用）
bun run build:single    # 单文件构建 → dist-single/er-diagram-viewer.html（双击即用）
bun run preview
```

首次打开新的会话不会自动创建工作区。空画布会提供三个直接入口：点击 **查看示例 ER 图**
加载内置电商样例、拖入 SQL/DDL 文件（也支持直接拖入 SQL 文本），或拖入 `.erreview`
恢复已有评审现场。当前标签页已有 `sessionStorage` 工作区时仍会直接恢复，不显示或闪现新手引导。

### 两种构建产物

| 产物       | 命令                   | 输出                                                          | 适用场景                                                            |
| ---------- | ---------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------- |
| **标准**   | `bun run build`        | `dist/`（多个 chunk + HTML + CSS）                            | HTTP 部署（GitHub Pages / Vercel / nginx / 内网 / 子路径托管均可）  |
| **单文件** | `bun run build:single` | `dist-single/er-diagram-viewer.html`（~2.4 MB，gzip ~760 KB） | **双击即用、邮件 / U 盘分发、`file://` 离线打开**——零依赖、零服务器 |

单文件模式把所有 JS / CSS / 小图标（含无 Worker 的 ELK 布局引擎）内联进一个 HTML，代价是失去 Cytoscape 与 ELK 的按需懒加载（产物体积更大、首次解析慢一些），换来"发一个文件就能让对方用"的便利。

> 单文件产物可以直接拷给只想看 schema 的非技术同事，他们无需安装任何东西，浏览器双击就行。

### 其他常用命令

```bash
bun run test                                 # vitest run（一次性）
bun run test:watch                           # watch 模式
bun run typecheck                            # tsc -b --noEmit
bun run lint                                 # eslint src/**/*.{ts,tsx}
bun run format                               # prettier --write

# 单文件 / 单 case：
bunx vitest run src/parser/parser.test.ts
bunx vitest run -t "matches user_id"
```

## 使用流程

1. 新会话可直接点击 **查看示例 ER 图**，或把 `.sql` / `.ddl` / `.txt` 拖到空画布；顶部
   **导入** 仍可打开完整编辑器，支持粘贴脚本，`⌘/Ctrl + Enter` 解析、`Esc` 关闭。
2. 需要继续已有评审时，切换到 **导入工作区存档**，上传一个或多个 `.erreview`；加密存档会要求密码，旧版未加密存档仍可打开。
3. 左侧 **推断的外键** 面板按置信度（高 / 中 / 低）分组列出候选 FK，每条可"接受 / 拒绝"，结果立即反映在画布上。
4. 顶栏 **搜索** 同时匹配表名、列名以及它们的注释，命中文本会加黄色高亮底色；搜索框旁显示匹配「当前/总数」，按 `回车` 跳到下一个匹配、`Shift+回车` 上一个，画布会平移到当前命中的表。
5. 左侧 **模块** 面板按业务模块给表分组着色，单击模块名定位画布。
6. 左侧 **字段显示** 控制每个节点显示的密度：是否折叠、是否显示类型、是否显示列注释、是否显示索引徽标。
7. 顶部 **导出** 菜单：
   - `PNG 图像` —— 2 倍清晰度截图
   - `SVG 矢量图` —— 适合后续编辑或打印
   - `含 FK 的 DDL` —— 在原脚本末尾追加 `ALTER TABLE ... ADD CONSTRAINT` 语句（只输出已接受 / 默认显示的推断 FK）
   - `评审报告` —— 表删除决策、字段评审意见、关系决策和回收站排除说明，以 Markdown 表格记录
   - `数据库说明文档` —— 按标准数据库文档结构输出数据字典、主键、索引、关系和术语
   - `工作区存档` —— 保存可继续编辑的完整评审现场，可选密码保护
8. 顶栏右侧切换 **主题**（亮色 / 暗色 / 跟随系统）与 **模块配色**。

### 画布交互

右下角悬浮控件含 撤销 / 重做、手型工具、缩放（−/百分比/＋）与视图菜单（缩放至 100% / 全览 / 缩放到选中 / 重置布局 / 全屏）。在画布上单击右键，可就地放大、缩小、恢复 100%、全览或显示 / 隐藏网格；`⌘/Ctrl+0` 恢复 100%，`Shift+1` 全览。

- 拖拽节点 → 调整位置（多选时整组移动）；手工布局自动保存，刷新不丢
- 编辑模式下拖动字段旁三杠 → 调整字段显示顺序；排序提示与连线触点保持一致的呼吸反馈
- 空白处拖拽 → 框选多张表；`Shift` / `⌘` / `Ctrl` 叠加选择
- 手型模式 / 按住 `Space` 拖拽 / 中键拖拽 → 平移画布
- 拖拽连线线段中点（蓝点）→ 微调外键走线
- 拖拽节点右边缘 → 手动调宽（双击该把手还原自动测算宽度）
- 单击节点表头折叠 → 仅显示主键行
- 滚轮 / 触控板 → 连续缩放；缩放按钮按 `15% → 20% → 33% → 50% → 75% → 100%` 六档吸附，画布全览仍按内容自适应
- 单击节点 → 高亮该表及其 FK 邻居；`Delete` / `Backspace` → 把选中表移入回收站；`Esc` → 清空选择
- 单击空白 → 取消高亮
- 撤销 / 重做 → `⌘Z` / `⌘⇧Z`（仅当前会话有效）
- hover 边 → tooltip 显示 FK 详情、置信度、推断理由

## 支持的 SQL 语法

| 语法                                                              | 状态                              |
| ----------------------------------------------------------------- | --------------------------------- |
| `CREATE TABLE [IF NOT EXISTS] [schema.]name (...)`                | ✅                                |
| 反引号 / 双引号 / 方括号包裹的标识符                              | ✅                                |
| 内联 / 表级 `PRIMARY KEY`、`UNIQUE`、`KEY` / `INDEX`              | ✅                                |
| 内联 / 表级 `FOREIGN KEY ... REFERENCES`                          | ✅                                |
| 内联列 `REFERENCES table(col)`                                    | ✅                                |
| `ALTER TABLE ... ADD CONSTRAINT ... FOREIGN KEY`                  | ✅                                |
| `ALTER TABLE ... ADD UNIQUE / INDEX`                              | ✅                                |
| `CREATE [UNIQUE] INDEX ... ON ...`                                | ✅                                |
| MySQL 表级 `COMMENT='...'`、列内联 `COMMENT '...'`                | ✅                                |
| PostgreSQL `SERIAL` / `BIGSERIAL` 自增检测                        | ✅                                |
| 字符串（含 `''` 双引号转义）/ 单行 (`--`) / 块 (`/* */`) 注释跳过 | ✅                                |
| 多词类型（`DOUBLE PRECISION`、`TIMESTAMP WITH TIME ZONE` 等）     | ✅                                |
| 分片表合并（`orders_0..orders_N` → `orders`）                     | ✅                                |
| PostgreSQL `COMMENT ON TABLE/COLUMN ... IS '...'`                 | ⚠️ 暂未解析，但会显式产生 warning |
| `CREATE VIEW / TRIGGER / FUNCTION / PROCEDURE / SEQUENCE / TYPE`  | ⚠️ 跳过，但会显式产生 warning     |
| `INSERT / SET / GRANT / COMMIT` 等运行时语句                      | ⏭️ 静默跳过                       |

左下角 / 推断面板顶部的告警条会列出 warning 行号便于排查。

## 状态持久化

- 当前会话的导入 SQL、FK 决策、显示偏好与主题，以及**手工布局**（节点位置、列宽、字段顺序、手改连线走线、回收站里隐藏的表、画布平移/缩放视口）都保存在 **`sessionStorage`**（key: `er-viewer:state:v1`），刷新页面不会丢（连画面的相机位置都还原），**关闭标签页后清空**。
- 派生数据（schema / 推断结果 / 模块）与瞬时状态（搜索词、手型/选择模式、撤销重做栈）不写盘：刷新后由启动副作用从 `rawSql` 重新解析，搜索清空、模式回到「选择」。
- 这是有意权衡：导入的 DDL 可能包含真实的生产 schema，落到 `localStorage` 会无限期停留在磁盘上。
- 导入与当前 schema 有重叠的新 SQL 会保留已有布局、字段顺序和评审状态，只增量放置新增表；完全无关的 SQL 才作为新工作区重新布局。想跨会话保存请用 **工作区存档**，可选密码加密。

## 项目结构

```
.
├── index.html                    # SPA 入口（含 SEO meta、JSON-LD、首屏 skeleton）
├── landing/
│   └── index.html                # 产品宣传页（纯内联 CSS，GitHub Pages 根路径）
├── Agent.md                      # 架构总览、不变量、协作约定与踩坑记录
├── CHANGELOG.md                  # 版本变更记录
├── docs/
│   ├── SQL_PARSER.md             # 解析器规则与边界
│   ├── elk-layout-upgrade.md     # ELK 布局内核迁移、Layer-1 升级与量化验收记录
│   ├── palette-professional.md   # 沉稳配色设计与验证记录
│   ├── roadmap.md                # 下一阶段产品与工程计划
│   └── release-readiness.md      # 中期发版证据与准入清单
├── src/
│   ├── App.tsx                   # 顶层 shell（启动副作用 + 布局骨架）
│   ├── main.tsx                  # React 根挂载（StrictMode 故意关闭）
│   ├── samples.ts                # 内置样例 SQL（电商 / 博客）
│   ├── parser/                   # SQL → Schema（手写 lexer + 规则解析）
│   │   ├── tokenize.ts           # 字符串/标识符/注释感知的语句切分
│   │   ├── parseCreateTable.ts   # CREATE TABLE 主体
│   │   ├── parseAlterTable.ts    # ALTER TABLE + CREATE INDEX
│   │   ├── normalizeType.ts      # 类型归一（int/float/string/...）
│   │   ├── utils.ts              # canonicalFkKey / applyIndexFlags 等共享逻辑
│   │   └── index.ts              # 入口：parseSql
│   ├── infer/                    # Schema → InferredFK[] + 模块
│   │   ├── inferForeignKeys.ts   # FK 推断引擎
│   │   ├── nameMatching.ts       # 单/复数 + 前缀归一候选生成
│   │   ├── inferModules.ts       # 模块聚类 + 调色板
│   │   └── mergeShardedTables.ts # 水平分片表合并
│   ├── diagram/                  # Cytoscape 图引擎 + React 覆盖层
│   │   ├── DiagramCanvas.tsx     # 组件骨架 + cy 生命周期 + 框选/平移/拖动/快捷键
│   │   ├── buildGraph.ts         # Schema → cy elements + 尺寸测算 + 稳定 fkKey
│   │   ├── style.ts              # cytoscape stylesheet
│   │   ├── cyHandle.ts           # 模块级 cy 句柄 + 命令式视图 API + 撤销/重做栈
│   │   ├── layout/               # runLayout / arrangeWithElk / hubDetection / placeIsolatedGrid / arrangeForPublication（dagre 兜底）
│   │   ├── routing/              # elkRoute / channelRoute / updateEdgeEndpoints / computeEndpointOffset
│   │   ├── selection/            # closedNeighborhood / deriveSelection / marquee / dragGroup
│   │   └── overlay/              # TableOverlay / TableHeader / ColumnRow / RouteHandles / highlight
│   ├── store/                    # Zustand 分片
│   │   ├── index.ts              # 装配 + persist 中间件（sessionStorage，denylist）
│   │   ├── schemaSlice.ts        # rawSql / schema / inferred / modules
│   │   ├── decisionsSlice.ts     # 每条 FK 的 accept/reject 决策
│   │   ├── displaySlice.ts       # 字段显示 / 搜索 / 主题
│   │   ├── canvasSlice.ts        # 折叠 / 列宽 / 节点位置 / 手改走线 / 回收站 / 画布模式
│   │   ├── historySlice.ts       # 撤销/重做的可用性标记
│   │   ├── selectors.ts          # effectiveForeignKeys / visibleSchema
│   │   └── pipeline.ts           # parseSql → mergeSharded → inferFK → inferModules
│   ├── ui/                       # 按"画布上方浮层 / 左侧控制面板"两层组织
│   │   ├── overlays/             # Toolbar / CanvasControls / RecycleBin / ExportMenu / SqlInputDialog
│   │   ├── sidebar/              # 左侧控制面板（推断 / 模块 / 字段显示）
│   │   └── theme/                # 主题切换 hook
│   └── exports/
│       ├── toDdl.ts              # InferredFK → ALTER TABLE DDL
│       └── toSvg.ts              # 画布 → SVG 字符串
└── .github/workflows/
    ├── ci.yml                    # PR + main：typecheck / lint / test / build
    └── pages.yml                 # main 推送：构建 SPA + 拷 landing → 部署 Pages
```

技术栈：**Vite 7 + React 18 + TypeScript 5 + Tailwind 3 + Cytoscape.js 3**（默认布局用 `elkjs` 分层正交 + 原生复合模块分块，保留 `@dagrejs/dagre` 运行时兜底与自研实时避障布线）**+ Zustand 4**。Vitest 3 单元测试 + Playwright E2E。生产构建按 chunk 切分：

| chunk           | 大小（gzip） | 加载时机                       |
| --------------- | ------------ | ------------------------------ |
| `index` (app)   | ~71 KB       | 首屏                           |
| `react-vendor`  | ~45 KB       | 首屏（与 app 并行下载）        |
| `cytoscape`     | ~150 KB      | 首次有 schema 渲染时按需加载   |
| `DiagramCanvas` | ~31 KB       | 同上                           |
| `elk`           | ~449 KB      | 首次自动布局 / 重置布局时加载  |

## 测试

```bash
bun run test
```

测试覆盖解析、推断、布线、布局、选择、持久化、存档、报告与说明书导出等纯逻辑层：

| 模块                                            | 覆盖点                                                         |
| ----------------------------------------------- | -------------------------------------------------------------- |
| `parser/tokenize.test.ts`                       | 字符串 / 注释 / `''` 双引号转义、嵌套括号匹配                  |
| `parser/parser.test.ts`                         | CREATE/ALTER/CREATE INDEX 解析、多词类型、未支持语句的 warning |
| `parser/utils.test.ts`                          | `canonicalFkKey`、`splitQualified`、`applyIndexFlags`          |
| `infer/infer.test.ts`                           | 命名+类型+索引启发式、置信度档位                               |
| `infer/inferModules.test.ts`                    | 模块聚类与调色板分配                                           |
| `infer/mergeShardedTables.test.ts`              | 分片识别（数字尾号 / 哈希 / hex） + FK 重写                    |
| `diagram/routing/channelRoute.test.ts`          | 正交布线：直连 / 绕行 / 侧向括号 / 线段编码                    |
| `diagram/routing/assignTracks.test.ts`          | 连线分道：重合聚簇、内部段分车道、越表回退、批外边不动         |
| `diagram/routing/routeMetrics.test.ts`          | 布线质量度量：交叉数 / 重合数                                  |
| `diagram/routing/updateEdgeEndpoints.test.ts`   | `elkRoute` 静态直通、端点入坞、分道护栏与实时回退              |
| `diagram/routing/computeEndpointOffset.test.ts` | 端点坐标计算                                                   |
| `diagram/layout/arrangeWithElk.test.ts`         | ELK 端口挂接、原生模块分块、Hub 隔离、2-Cycle 直连与 0 穿卡校验 |
| `diagram/layout/hubDetection.test.ts`           | 跨模块 Hub 识别、单模块星型排除与平行 FK 计数去重              |
| `diagram/layout/placeIsolatedGrid.test.ts`      | 孤立表按模块分组排序与主图宽度对齐                             |
| `diagram/layout/runLayout.test.ts`              | 异步布局生命周期、防竞态取消与真实 `.erreview` 存档兼容        |
| `diagram/layout/arrangeForPublication.test.ts`  | dagre 兜底分层、边方向归一与权重整数缩放                       |
| `diagram/selection/closedNeighborhood.test.ts`  | FK 闭邻域                                                      |
| `diagram/selection/marquee.test.ts`             | 框选命中判定与修饰键求并                                       |
| `diagram/selection/dragGroup.test.ts`           | 成组拖动的成员解析                                             |
| `diagram/cyHandle.test.ts`                      | 撤销/重做快照栈                                                |

改解析、推断、布线或布局规则时请同步加 / 改 Vitest 单元测试；交互主链路与单文件 `file://` 回归由 `tests/e2e/` 下的 Playwright E2E（`bun run test:e2e`）覆盖。单元测试文件与源码 colocate（同目录）。

## 部署

仓库已配置两条 GitHub Actions：

- **`ci.yml`** — PR 与 main 推送时跑 typecheck / lint / test / build，验证可发布性。
- **`pages.yml`** — main 推送时把 `landing/` 部署到 Pages 根，把 `dist/`（SPA 构建产物）部署到 `/app/`。

首次启用 Pages：仓库 **Settings → Pages → Source 选 "GitHub Actions"**，然后随便 push 一次 main 触发 workflow。

部署完成后：

- 🌐 SPA：`https://lifefitting.github.io/er-diagram-viewer/app/`
- 📖 Landing：`https://lifefitting.github.io/er-diagram-viewer/`

## 文档

| 文档                                                         | 主题                                             |
| ------------------------------------------------------------ | ------------------------------------------------ |
| [docs/SQL_PARSER.md](docs/SQL_PARSER.md)                     | 解析器规则、支持/不支持的语法边界                |
| [docs/elk-layout-upgrade.md](docs/elk-layout-upgrade.md)     | ELK 布局内核迁移、Layer-1 升级与量化验收记录     |
| [docs/release-readiness.md](docs/release-readiness.md)       | 中期发版证据、冒烟场景与准入条件                 |
| [docs/roadmap.md](docs/roadmap.md)                           | 下一阶段产品与工程计划                           |
| [docs/palette-professional.md](docs/palette-professional.md) | 沉稳模块配色的设计约束与验证数据                 |
| [CHANGELOG.md](CHANGELOG.md)                                 | 版本变更记录                                     |
| [Agent.md](Agent.md)                                         | 架构总览、协作约定、踩坑记录、设计权衡           |

## 已知限制 / 后续

- PG `COMMENT ON` 解析（有 warning，但不进入 schema）
- 复合主键 / 复合外键：解析层支持，但推断引擎只处理单列主键的目标表
- UI 组件层暂无细粒度组件单测（主链路与交互回归依赖 Playwright E2E 与性能门禁）
- 超大 schema（数百张表）初次异步 ELK 布局仍在主线程执行（已按节点/边规模自适应降级搜索深度以控制耗时）

架构总览、踩坑记录与设计权衡参见 [Agent.md](Agent.md)，历史变更参见 [CHANGELOG.md](CHANGELOG.md)。

## 协议

[MIT](LICENSE) © 2026 lifefitting
