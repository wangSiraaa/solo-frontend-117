# 枢纽机场值机岛时段排布看板

大型航空枢纽的值机岛运行中心看板：数十座值机岛、数百架次航班的全天开放时段一览，自由适配拼接巨幕 / 常规宽屏 / 竖屏平板；点选航班即可发起柜台改派。附带一个独立的柜台调配后端，负责排班代次、皮带检修封锁与人手核验。

单机独立运行，**仓库仅留源码与依赖清单**（`package.json` + `package-lock.json`），无打包、无构建产物、无数据库、无框架。

## 快速开始

```bash
npm install          # 只装一个 devDependency：playwright（用于验收测试）
npm start            # 启动服务，默认 http://127.0.0.1:8787
```

- `http://127.0.0.1:8787/` — 值机岛导览（冷启动首屏）→ 点「进入时段看板」异步载入排布核心。
- `http://127.0.0.1:8787/legacy` — 旧版故障复现页（定长 px 死宽 + 交替读写），仅供验收对照。

测试（需先安装 Chromium，见下）：

```bash
npm run test:backend   # node:test，纯逻辑，无需浏览器
npm run test:e2e       # 启动真实服务 + Chromium 跑通三条验收通道
```

首次跑 e2e 需要浏览器：

```bash
npx playwright install chromium
```

> 若在无 root 的精简容器里 Chromium 缺少系统库，可参照 `tests/e2e.spec.mjs` 顶部的说明，把所需 `lib*.so` 解包到任意目录并用 `LD_LIBRARY_PATH` 指向它，再运行 `npm run test:e2e`。这是运行环境准备，不进入仓库。

## 架构

```
server/          纯 node:http 服务：静态托管 + 柜台调配 JSON API
  index.js       路由、静态文件、API、启动入口
  store.js       柜台调配后端（代次/皮带/人手/只读锁存）
shared/          前后端与测试共用的纯逻辑
  seed.js        可复现随机流（xmur3 + mulberry32）
  schedule.js    全天航班/值机岛/皮带生成（固定种子 ⇒ 完全相同）
  placement.js   区间着色泳道解算（防压盖核心）
src/             前端（原生 ES Modules，无构建）
  app.js         冷启动 shell：导览卡 + 懒加载看板
  board/board.js 时段看板核心（动态 import，首屏不加载）
  legacy.*       旧版故障复现页
  shared/viewmodel.js  纯展示辅助（配色/时间轴/格式化）
tests/
  backend.test.js  后端与共用逻辑单测（node --test）
  e2e.spec.mjs     三条验收通道 + 非功能指标
```

## 折行防撞方案：声明式网格 + 数据泳道

需求给了两条路线，本项目选取并组合落地：

1. **声明式自适应网格负责“折行”**：`grid-template-columns: repeat(auto-fill, minmax(min(100%, var(--island-min)), 1fr))`。视口越宽同屏值机岛越多，视口收窄自动单列换行，**永远不横向溢出**。没有 ResizeObserver、没有逐元素几何量测。
2. **数据泳道负责“防压盖”**：每个值机岛的航班开放窗口在渲染前用**区间图着色**（贪心取最低空闲泳道）一次性算出泳道号；色条用 `%` 定位、按泳道号错行。窗口重叠的航班必然落在不同泳道，因此**任何视口宽度下都不压盖**。泳道解算是纯数据运算，与几何、视口无关。

这一组合兼顾了两种候选方案：网格给出最薄代码与最快出图（弱项是巨幕密度略低，已用「紧凑」模式与更小泳道缓解）；泳道解算把“零压盖”做成结构性保证，而非事后修补。重排时浏览器只做一次 CSS 折行重算——**没有“读几何→写样式”交替循环**，也就不存在强制同步重排风暴。

为进一步压低重排开销：色条颜色在 JS 预混成纯 hex（不用 `color-mix`），热点路径去掉逐条过渡动画，`contain: layout paint` 把看板画布与外壳隔离，尺寸变化只重算看板区域。

## 柜台调配后端

`POST /api/reassign`，请求体 `{ flightNumber, counterSegment, generation? }`。逐项复审：

| 校验 | 结果 |
| --- | --- |
| 代次不是当前代次 | `410 STALE_GENERATION`（过期底表晚写拒签） |
| 航班号不在当前代次底表 | `404 FLIGHT_NOT_FOUND`（过期底表晚读） |
| 行李分拣主皮带检修封锁 | `422 BELT_MAINTENANCE` |
| 当班值机员人手用尽 | `422 NO_AGENTS` |
| 同代次同航班重复 | `409 DUPLICATE` |
| 柜台段非法 / 越界 | `400 BAD_COUNTER_SEGMENT` |
| 通过 | `201`，消耗 1 名人手，落一张**冻结只读**调柜单 |

- 健康邻岛（06 号，B03 畅通、人手充足）在隔壁 09 号（B05 检修）拒签时**照常批出**。
- 排班换版（`POST /api/schedule/publish`）后，同一值机岛可在新代次**再开新单**；旧代次的单子以 `Object.freeze` + 只读查询永久锁存，`GET /api/records/:id` 返回的字节与批出当时完全一致。
- 过期底表读取：`GET /api/schedule?generation=<旧代次>` → `410`。

其余接口：`GET /api/islands`（导览精简）、`GET /api/state`（人手/代次）、`GET /api/records`（台账）、`GET /api/schedule`（当前底表）。

## 验收（三条独立通道）

`tests/e2e.spec.mjs` 启动真实服务并驱动 Chromium：

- **通道一 · 旧版复现**：`/legacy` 用定长 px + 单泳道 + 交替读写循环，实测产生**横向溢出（>0px）、色条压盖（>0 对）、逐帧窜动（>0 帧）、上万次交替布局读写**。
- **通道二 · 改版达标**：拼接巨幕 / 常规宽屏 / 竖屏平板 / 便携竖屏四种视口，均 **零压盖、零横向滚动**；横竖屏连转 8 趟 **CLS≈0**；空闲 1 秒**零漂移**；换屏重排的 layout/style 工作量 p90 压在很小档位（无头软件渲染下实测个位到十几毫秒，我们只对本项目可控的 layout/style 设阈值）。
- **通道三 · 后端**：排班换版、过期底表晚读、皮带检修挡单、人手清零、邻岛正常批出、首笔旧账分毫未改，附 UI 端改派全流程。
- **非功能**：冷启动仅拉导览（**看板核心未请求**），首屏传量实测 ~39 KB（≤124 KB）；连转 8 趟后堆增长 0 MB（≤13 MB）。

> 说明：无头软件渲染的合成 / 掉帧不计入“版面偏移量”；本项目以 `LayoutDuration`、`RecalcStyleDuration`、`layout-shift`（CLS）与空闲漂移作为可控的版面抖动指标，均远低于阈值。

## 可复现性

服务启动即以固定种子 `HUB-CHECKIN-2026` 生成约 24 座值机岛、三百余架次航班的全天时刻表；同一份源码两次冷启动得到**逐字节相同**的排班（e2e 有专门用例校验）。
