# 冬日雪景（Snow Scene）

macOS 上的桌面级动效：雪花落在所有窗口的顶边和屏幕底边并积雪，雪够了铲雪车出来清，
圣诞老人在窗口屋顶上散步、铲车一到就跳下去，鼠标划过能推雪。默认关闭，在「设置 › 外观 › 冬日雪景」打开。

实现 inspiration 来自 Monocode v2 的圣诞场景，以及 AliSnow / Snowhush / ChillDesk 三个开源项目（见文末）。

## 分层

| 层 | 位置 | 职责 |
|---|---|---|
| 模拟核心 | `crates/snow-scene-core` | 纯 Rust、零依赖、确定性。积雪（列高场，面积守恒）、雪花/雪块/雪雾粒子、窗沿运动分析、铲雪车与圣诞老人状态机、鼠标推雪、焦点变暗。同时产出**统一的三角形列表**（`frame::Vertex`，20 个 f32）和软件参考光栅器。 |
| macOS 宿主 | `crates/snow-scene-macos` | 透明点击穿透面板（每显示器一个，层级 = Dock − 1）、Metal 渲染器、CoreGraphics 窗口跟踪、省电策略、系统状态观察者、主循环线程。可脱离 Tauri 运行（`examples/live_demo.rs`）。 |
| Orbit 接入 | `src-tauri/src/snow_scene.rs` | 设置读写（Pi `settings.json` 的 `snowScene`）、开机按设置自启、6 个 Tauri 命令。其它平台是空实现。 |
| 前端 | `src/features/settings/SnowSceneSection.tsx` | 外观设置里的开关、雪量、录屏可见、召唤按钮、实时状态。 |

### 为什么这样分

- **模拟与渲染解耦，且共用一份顶点格式。** 核心每帧只产出三角形列表；Metal 端原样上传到顶点缓冲，
  单管线、单 draw call。软件光栅器解释同一份数据，所以「GPU 画出来的」和「测试里算出来的」是同一个片元模型
  （`frame::shade` 与 `renderer.rs` 里的 MSL 逐行对应）。`tests/metal_parity.rs` 用离屏渲染证明两条路径逐像素一致。
- **确定性。** 所有随机走 `rng::Rng`（SplitMix64），模拟路径只用自己的 `math::sin/cos/exp`
  （系统 libm 的超越函数跨平台最后几位不同，几千步阈值判断后同一颗种子会分叉）。
  `Simulation::state_hash` 让「同种子同输入 = 逐位相同」可被测试。
- **面积守恒。** 每一片落地、滑落、铲除、融化都记账（`Stats`），行为测试据此核对「雪不会凭空消失或增多」。
- **所有 AppKit 对象只在主线程。** 线程间只传纯数据与 `CAMetalLayer` 句柄。宿主通过 `MainThreadExecutor`
  抽象「把闭包送到主线程」，Tauri 侧用 `run_on_main_thread`，独立示例用 dispatch 主队列。

## 行为规则

- **积雪**：地面与每个窗口顶边各一条列高场（2pt 一列）。落地摊成 5 列核，休止角松弛，融化只融到保底厚度。
- **窗口运动**：`ledge::Ledge` 把窗口位移翻译成「雪帽滑落比例」：慢拖全带着走，快拖滑掉一部分，连续抖动滑更多，
  一步跳变（最大化、切 Space）当瞬移不滑雪。关窗 / 最小化 → 整条雪帽雪崩成雪块掉到下方。
- **遮挡**：被更靠前窗口盖住的列不接雪也不画。
- **铲雪车**：地面平均厚度达到 30% 自动出车（冷却 60 秒），或手动召唤；屋顶上的铲车开到屋檐就栽下去，
  推着的雪倒在落点的雪堆上。也可手动召唤。
- **圣诞老人**：定时在雪最多的窗口屋顶（优先 Orbit 主窗口）散步、停下跺脚；主角屋顶雪帽够深时先出场，
  铲车随后赶到。铲车靠近或窗口被猛拽 → 沿屋顶逃窜，冲出屋檐腾空翻转、撒礼物，扎进下方雪堆只剩靴子。
- **鼠标**：划过雪面挖出一条沟，雪被推到两侧或扬起；挖开的列保持 2.5 秒再被新雪填平。
- **焦点变暗**：最前面窗口范围内的雪花不透明度降到 60%。

## 省电与打扰策略（`policy.rs`，纯函数）

| 情形 | 行为 |
|---|---|
| 关闭 / 锁屏 / 显示器休眠 / 会话不活动 / 显示器被全屏窗口盖住 | 暂停，面板隐藏，线程降到 10Hz 轮询 |
| 低电量模式 或 热状态 Serious | 24 fps，雪花密度 75% |
| 热状态 Critical | 15 fps，密度 60% |
| 用电池 | 30 fps |
| 「减弱动态效果」 | 下落速度与摆幅减半 |
| 渲染分辨率 | Auto：原生分辨率但每屏 ≤ 约 650 万像素（5K 外接屏自动降到 1.33×） |

其它硬规则：

- 面板 `sharingType = None`，对截屏 / 屏幕共享隐身，桌面操控的截图里不会出现雪；设置里可改。
- 不加 `fullScreenAuxiliary`：原生全屏 Space 自然盖住它。
- 窗口列表只读几何（`CGWindowListCopyWindowInfo` 的 bounds / layer / pid / alpha），不需要任何权限；空闲 200ms 轮询一次，窗口在动时 50ms。
- 空闲时（无窗口变化）不读窗口列表；线程 QoS 提到 USER_INTERACTIVE 让 `sleep` 不被定时器合并拖到 20ms+。

## 测试

| 套件 | 命令 | 覆盖 |
|---|---|---|
| 核心单元测试（50） | `cargo test -p snow-scene-core --lib` | 列高场守恒、松弛、融化、铲除、挖沟、移动/改宽、确定性数学函数、顶点布局与片元模型、策略函数 |
| 行为测试（27） | `cargo test -p snow-scene-core --test behavior` | 同种子同状态、积雪增长/融化、雪帽容量、关窗雪崩、慢拖/快拖、改宽、瞬移、铲车清雪与冲出屋檐、圣诞老人状态机、推雪与愈合、焦点变暗、混沌长跑无 NaN |
| 快照金图（16 张） | `cargo test -p snow-scene-core --test snapshots` | 16 个脚本化场景渲染成 PNG 与 `tests/snapshots/*.png` 逐像素比对（最大通道差 ≤ 3），联系表写到 `/tmp/orbit-snow-snapshots/` |
| Metal 一致性 | `cargo test -p snow-scene-macos --test metal_parity` | 同一份三角形列表用 Metal 离屏渲染，与软件光栅器逐像素比对（实测最大差 ≤ 5/255，平均 0.004） |
| 宿主单元测试 | `cargo test -p snow-scene-macos --lib` | 策略优先级、分辨率策略、全屏覆盖判定、局部坐标裁剪 |
| 接入层单元测试 | `cargo test --lib snow_scene` | 设置解析与校验、默认值 |
| 前端 | `bunx vitest run src/features/settings/SnowSceneSection.test.tsx` | 不支持时隐藏、读取持久化设置、开关/档位/录屏/召唤全部到达后端、错误可见 |
| 真机 | `cargo run --release -p snow-scene-macos --example live_demo -- --seconds 15 --capture-visible --verbose` | 两块显示器上实际运行：面板层级与几何、帧率、暂停原因、截屏取证 |

改了视觉之后用 `SNOW_UPDATE_SNAPSHOTS=1 cargo test -p snow-scene-core --test snapshots` 重新生成金图。

## 验证记录（2026-12-25）

机器：MacBook Pro（Apple Silicon），macOS 14.5，内置 3024×1964 + 外接 5K（按 2560×1440 点）双显示器。

| 项目 | 结果 |
|---|---|
| `cargo test -p snow-scene-core`（单元 50 / 行为 27 / 快照 16 张） | 全部通过 |
| `cargo test -p snow-scene-macos`（策略等 7 项 + Metal 一致性） | 全部通过；16 个场景 Metal 对软件光栅器最大通道差 ≤ 5/255、平均 0.004 |
| `cargo fmt --check`、`cargo clippy --all-targets -- -D warnings`（两个 crate） | 零告警 |
| `cargo test --lib snow_scene`（接入层） | 4 项通过 |
| `bun run check` | 通过 |
| `bun run test:unit` / `bun run test:ui` | 1344 通过 / 682 通过 |
| `node scripts/check-intel.mjs` | 通过（x86_64-apple-darwin） |
| `live_demo` 独立实机运行（5K 屏，Auto 分辨率 1.33×） | 57 fps，每帧 CPU ≈ 1 ms；主屏被全屏 IDE 盖住 → `display_covered` 暂停、0 帧 |
| Orbit 开发实例（独立 HOME + 独立 agent 目录） | 设置 `snowScene.enabled=true` 时启动即自启：面板属主 `Orbit`、层级 19、范围 2560×1440、`onscreen=true`；截屏可见窗口顶边雪帽与雪花 |

无法在本机完成的：Windows / Linux / Android 的交叉编译检查（`ring`、`aws-lc-sys` 需要各自的工具链），交给 CI 的 Native desktop 与 Android job。

## 调试工具

- `cargo run -p snow-scene-core --example zoom -- <场景> <x> <y> <w> <h> <放大> <比例>`：放大某张快照的一个区域。
- `cargo run -p snow-scene-macos --example winlist`：按前后顺序打印屏幕上所有窗口的层级、属主、范围。
- `cargo run -p snow-scene-macos --example live_demo -- --help`：独立实机运行，支持 `--intensity`、`--plow`、`--santa`、`--quality`、`--max-fps`。

## 踩过的坑

1. `CAMetalLayer` 会把内部呈现调度挂到**创建它的那条线程**的 run loop 上。在没有 run loop 的渲染线程上建图层，
   `nextDrawable` / 编码 / `commit` 全部成功但画面永远不上屏。图层必须在主线程创建（`MetalRenderer::make_layer`）。
2. MSL 结构体里 `float2` / `float4` 默认按 8 / 16 字节对齐，会把 80 字节的顶点撑到 88 字节；必须用 `packed_float2/4`。
3. 颜色已是 sRGB 分量：像素格式要用 `BGRA8Unorm` 而不是 `_sRGB`，否则 GPU 再做一次线性→sRGB 转换，画面发白。
4. `CGWindowLevelForKey` 的参数是层级**键**（Dock 的键是 7），不是层级值（20）。
5. `setLayer` 必须在 `setWantsLayer(true)` 之前：反过来的话视图是「层支持」而不是「层托管」，AppKit 会用空的 drawRect 盖掉 Metal 内容。
6. 面积放进列时要除以列宽才是高度；重心插值的权重之和可能是 0.99999994，图元类型要四舍五入再分支，不能截断。
7. 窗口每移动一点就重采样会把雪磨掉：纯移动时雪原样跟着走，只有改宽度时才按整列平移。

## 参考项目

- [AliSnow](https://github.com/Alizhan-T/AliSnow)（Apache-2.0）：窗沿雪帽、关窗雪崩、Santa 铲车、活动策略纯函数、Metal 管线。
- [Snowhush](https://github.com/mbezruchko/Snowhush)（PolyForm Noncommercial，只学设计）：列高场 + 面积守恒、窗沿摩擦/滑落、鼠标划雪、帧率分级。
- [ChillDesk](https://chilldesk.app/)（闭源，作者公开了两篇工程文章）：两窗口层级、`CGWindowList` 免权限、休止角、静止 0 帧。
