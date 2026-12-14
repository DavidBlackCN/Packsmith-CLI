# Packsmith CLI

`@packsmith/cli` 提供 Minecraft 整合包的命令行和交互式工作台。请在含有 `workspace.json`、`toolchain.json` 和 `packs/` 的整合包工程根目录运行命令。工具从当前目录读取工程，采集记录、缓存和产物也保存在该目录。

## 在模板中使用

当前预览版随 [Packsmith 模板](https://github.com/DavidBlackCN/Packsmith)提供本地 npm 包。准备 Node.js 24、pnpm 10.28.2 和 Git 后，在模板中运行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm exec packsmith --version
pnpm menu
```

实机是启动器运行 Minecraft 的游戏目录。实例是整合包工程中登记的一个版本，对应 `workspace.json` 的一条 `targets` 记录。

工作台可从实机采集文件，对照实例、预览改动并在批准后写入。**管理工程**用于切换、新建、导入和登记实例，也可设置默认实例。**管理当前实例**支持按名称、项目链接或 ID 添加 Mod、资源包和光影，指定文件版本，以及勾选要更新或移除的项目。查询 CurseForge 需要环境变量 `CURSEFORGE_API_KEY`。

依赖解析与构建需要 Java 21。用 `pnpm bootstrap` 下载并校验工程指定的 Pakku。提交助手使用工程自身安装的 `czg`，只处理已经暂存的改动。

脚本和 CI 可直接调用 `pnpm exec packsmith <命令>`，或使用模板中的同名脚本。用 `pnpm mp help` 查看参数。多实例工程可用 `--target <ID>` 指定审查或构建对象。应用前请核对预览编号、目标路径和依赖变更。

## 从实机挑选改动

在工作台按 `Tab` 切换实例，选**从实机采集**，输入直接包含 `mods/` 或 `config/` 的游戏目录。下次可以沿用这个实例上次的目录和存档，也可以更换目录或清除记录。确认页用 ↑ ↓ 移动，默认选「否」。

同样的操作也可以从命令行开始。

```sh
pnpm intake "D:\Minecraft\.minecraft\versions\我的整合包" --target fabric-1.21.1
pnpm review --target fabric-1.21.1
```

采集时先做离线对照。`.intake/current/report.md` 分开列出实机自上次采集以来的变化、实机与所选实例的差异。联网对照后，在**对照与应用 → 从实机采纳依赖**中勾选来源已核实且兼容的 Mod，核对 Pakku 实际解析的变更，再决定是否写入并构建。

要用同一批文件对照其他实例，只需换一个 `--target` 再运行 `pnpm review`。各实例的报告、审查和提案放在 `.intake/current/targets/<id>/`。**新的采集成功后会替换整个批次及其审查和提案**，需要留档时先备份 `.intake/current/`。实机目录和上次采集的文件索引仅保存在本机。

## 维护多个版本

- **管理工程 → 多实例依赖**（至少两个实例）先勾选要比较的实例。按平台项目 ID 对照 Mod、资源包和光影，可给缺少某项目的实例补装，也可以批量添加、更新或移除。Pakku 在各自的副本中解析，最后只勾选需要写入的实例。某个实例失败时，其他实例已经写入的变更会保留。
- **管理工程 → 从旧实例创建新版**沿用原包名称、整合包版本和产物格式。输入新实例 ID、Minecraft 版本、加载器及其版本。按新组合重新查询兼容稳定版，缺少适配的依赖和需要手动处理的设置会单列。配置、脚本和本地资源默认不勾选。确认后，新实例登记到 `workspace.json`，旧实例继续保留。

在**检查与构建**中导出新版供实机测试。决定停止维护旧版后，选**管理工程 → 停止维护实例**移除登记，旧目录仍可重新登记。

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
- `pnpm pack` 生成可安装的压缩包。更新模板时给新包分配独立版本，将压缩包放到模板的 `vendor/`，更新项目依赖和锁文件，再验证冻结安装、菜单和构建。

`tools/mp.mjs` 分发命令，`tools/menu*.mjs` 处理交互。两者通过 `tools/lib/` 共用工程读写、预览、校验和构建逻辑。模板工作流从已安装的包调用 `tools/ci.mjs` 和 `tools/release.mjs`。测试、临时工程和本地缓存均不随包分发。
