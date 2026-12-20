# Packsmith CLI

Packsmith 是一款 Minecraft 整合包开发工具。你可以从本地游戏目录挑选测试过的 Mod、配置和配方，在终端预览改动，再为不同 Minecraft 版本构建客户端包和服务端 ZIP。

## 第一次使用

从 [Packsmith 模板](https://github.com/DavidBlackCN/Packsmith) 创建工程并克隆到本地。准备 Node.js 24、pnpm 10、Git 和 Java 21，在包含 `workspace.json`、`toolchain.json` 和 `packs/` 的工程根目录运行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm menu
```

模板已声明 CLI 依赖。选 **检查与构建 → 构建当前实例**，按提示下载并校验 Pakku，即可在 `dist/` 下找到示例整合包。

只做客户端包时，在 `workspace.json` 中将该实例的 `artifacts` 设为 `["modrinth"]`。如果没有服务端专用依赖或覆盖文件，构建会跳过服务端 ZIP 和相应的下载，保留两端共用的 Mod。若 MRPACK 需要服务端专用内容，Pakku 1.5.0 会同时导出服务端包。菜单显示当前阶段和已用时间，按 Esc 可取消本次检查或构建。

## 在已有工程中安装开发版

在已有的 Packsmith v3 工程中，使用 `dev` 标签安装开发版。`--save-exact` 会把这次安装的版本固定在工程中。

```sh
pnpm add -D --save-exact @packsmith/cli@dev
pnpm exec packsmith --version
pnpm exec packsmith targets
```

以下示例使用模板中的命令别名。运行 `pnpm mp help` 查看参数。多实例工程可用 `--target <ID>` 指明要操作的实例。

在工作台的 **管理当前实例** 中可以添加、更新或移除 Mod、资源包、光影和数据包。查询 CurseForge 需要设置环境变量 `CURSEFORGE_API_KEY`。

## 从实机挑选改动

在工作台按 `Tab` 切换实例，选**从实机采集**，输入直接包含 `mods/` 或 `config/` 的游戏目录。下次可以沿用这个实例上次的目录和存档，也可以更换目录或清除记录。确认页用 ↑ ↓ 移动，默认选「否」。

同样的操作也可以从命令行开始。

```sh
pnpm intake "D:\Minecraft\.minecraft\versions\我的整合包" --target fabric-1.21.1
pnpm review --target fabric-1.21.1
```

采集时先做离线对照。在编辑器中预览 `.intake/current/report.md`。首次采集展示实机现状。再次采集同一游戏目录和存档范围时，先看本轮变化和需要核对的内容，再展开分类清单。解压的资源包和光影按整包汇总。采集跳过以 `.old`、`.bak`、`.backup` 结尾的文件和目录，保留标为 `.jar.disabled` 或 `.jar.disable` 的 Mod。

用 `pnpm review --target <id>` 对照所选实例，结果见 `.intake/current/targets/<id>/report.md`。联网对照后，在**对照与应用 → 从实机采纳依赖**中勾选来源已核实且兼容的 Mod，核对 Pakku 实际解析的变更，再决定是否写入并构建。

要用同一批文件对照其他实例，只需换一个 `--target` 再运行 `pnpm review`。各实例的报告、审查和提案放在 `.intake/current/targets/<id>/`。**新的采集成功后会替换整个批次及其审查和提案**，需要留档时先备份 `.intake/current/`。实机目录和上次采集的文件索引仅保存在本机。

### 挑选配置

报告只列实例已托管的配置。Packsmith 按实际分发的游戏相对路径核对 `config/` 和 `defaultconfigs/`。两个目录下的同名文件分别管理。其余配置只保留本地索引，不在日常报告中列出或计数。

打开**管理当前实例 → 配置管理**。在**已托管配置**中核对各侧正式文件与实机的差异。要加入新的配置，选**导入配置**，输入目录或文件名筛选。刚在游戏里改过设置但不清楚对应的文件时，选**近期变化的未托管配置**，查看与上次同范围采集相比新增或发生变化的文件。

勾选同一分发范围的配置，核对差异和写入位置后再批准。请留意个人数据提示，避免把玩家缓存或设备指纹随包分发。菜单支持 256 KiB 以内的 UTF-8 文本配置。配置没有历史正文快照，请保持实机目录可访问。

### 按功能预览

维护者或 AI 助手可以在 `proposal.json` 里按功能填写 `description`（说明）、`evidence`（依据列表）和 `alternatives`（备选方案列表）。工作台和命令行都会显示这些说明，只有 `operations` 会生成实际改动。用 `pnpm --silent preview --feature plate --target fabric-1.21.1 --json` 读取预览编号和计划，再核对预览目录里的 `changes.diff`。如果只想保留脚本里的一条配方，修改该功能的合并文本并重新预览。所选功能发生变化后，旧编号无法写入。用 `pnpm apply --prepared <编号> --target <id>` 写入获批内容并构建。

## 维护多个版本

- **管理工程 → 多实例依赖**（至少两个实例）先勾选要比较的实例。按平台项目 ID 和类型对照依赖，可给缺少某项目的实例补装，也可以批量添加、更新或移除。Pakku 在各自的副本中解析，最后只勾选需要写入的实例。某个实例失败时，其他实例已经写入的变更会保留。
- **管理工程 → 从旧实例创建新版**沿用原包名称、整合包版本和产物格式。输入新实例 ID、Minecraft 版本、加载器及其版本。按新组合重新查询兼容稳定版，缺少适配的依赖和需要手动处理的设置会单列。配置、脚本和本地资源默认不勾选。确认后，新实例登记到 `workspace.json`，旧实例继续保留。

在**检查与构建**中导出新版供实机测试。决定停止维护旧版后，选**管理工程 → 停止维护实例**移除登记，旧目录仍可重新登记。

## 在脚本和 Harness 中使用

以下查询只读工程。对照按平台和项目 ID 区分同名项目。搜索时不指定实例可按名称找项目，指定实例后用精确项目 ID、slug 或项目主页链接查询适配的发布文件。迁移评估列出兼容版本、暂无适配和待核对项，以及自有 JAR、资源包、配置和脚本的来源、游戏路径、分发侧别与哈希。去掉 `--offline` 可联网查询迁移后的兼容稳定版。

```sh
pnpm --silent mp deps compare --json
pnpm --silent mp deps search lithium --json
pnpm --silent mp deps search gvQqBUqZ --target fabric-1.21.1 --json
pnpm --silent mp migration --from fabric-1.21.1 --mc 1.21.4 --loader fabric --loader-version 0.16.14 --offline --json
```

依赖命令默认用 Modrinth，查询 CurseForge 时加 `--platform curseforge`。以下命令分别生成独立预览。只指定一个项目时，添加和更新可附带 `--release <Modrinth 版本 ID 或 CurseForge 文件 ID>`。未指定发布文件时优先选兼容稳定版。用 `pnpm mp deps --help` 查看参数。

```sh
pnpm mp deps add --project lithium --target fabric-1.21.1
pnpm mp deps update --project gvQqBUqZ --target fabric-1.21.1
pnpm mp deps update --all --target fabric-1.21.1 --target fabric-1.21.4
pnpm mp deps remove --project gvQqBUqZ --target fabric-1.21.1
```

可重复指定 `--project` 和 `--target`。省略目标时，变更只针对默认或唯一实例。`--json` 在 `results` 中分别给出各实例的 `ready`、`skipped` 或 `failed` 状态。部分项目查询失败时命令返回非零退出码，检查每个实例的 `issues` 和已有的预览。核对 `preview.diffPath` 及直接、连带依赖，按批准的 `preview.id` 运行 `pnpm mp deps apply --prepared <编号>`。一次只写入对应实例的 `pakku-lock.json`，构建另行执行。

同一项目可以同时提供 Mod 和数据包。例如在 26.3 实例中，用 `pnpm mp deps search neXxXU3U --type datapack --target client-26.3` 查 Higher Heights 的 ZIP，再用 `pnpm mp deps add --project neXxXU3U --type datapack --release b4hOE2mV --target client-26.3` 预览 4064 版本。更新和迁移沿用锁中的类型。检查文件名，避免误选其他高度。要预置到客户端，在 `pakku.json` 的 `projects` 下合并 `"neXxXU3U": { "side": "CLIENT" }`。安装包会下载到 `datapacks/`，玩家仍需按实例的加载方式启用它。

Fabric 实例遇到 Modrinth 依赖声明冲突时，预览会下载相关 JAR，校验哈希并读取 `fabric.mod.json`。在 `preview.reviews` 中，`skip-loader` 说明为什么跳过其他加载器的前置，`confirm-version` 列出平台指定版本、候选版本和 JAR 允许的范围。核对并同意本次预览里的所有版本差异后，运行 `pnpm mp deps apply --prepared <编号> --accept-runtime`。锁文件或配置变动后需重新预览。缺失适用前置、版本不兼容或证据不足时无法确认写入。

增删或更新依赖时，Pakku 也可能把已有项目的侧别同步到 `pakku.json` 指定的值。预览会列出项目、原侧别、新侧别和配置键，JSON 结果见 `preview.changes[].sideSync`。核对后再批准这一批变更。

## 开发与验证

在工具源码目录运行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm verify:build
pnpm pack
```

- `pnpm test` 覆盖命令行、键盘交互、写入保护、CI 选包和发布校验。
- `pnpm verify:build` 将本地打包文件安装到临时工程，用 Java 21 和真实 Pakku 构建并解包验证。首次运行需要联网获取缺少的依赖和 Pakku。也可复用工具目录下的 `.cache/pakku-1.5.0.jar`，校验值取自 `tests/fixtures/toolchain.json`。
- `pnpm pack` 生成可安装的压缩包，供本地试用。

`tools/mp.mjs` 分发命令，`tools/menu*.mjs` 处理交互。两者通过 `tools/lib/` 共用工程读写、预览、校验和构建逻辑。模板工作流从已安装的包调用 `tools/ci.mjs` 和 `tools/release.mjs`。测试、临时工程和本地缓存均不随包分发。
