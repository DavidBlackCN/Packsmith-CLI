# Packsmith CLI

`@packsmith/cli` 提供 Minecraft 整合包的命令行和交互式工作台。请在含有 `workspace.json`、`toolchain.json` 和 `packs/` 的整合包工程根目录运行命令。工具从当前目录读取工程，采集记录、缓存和产物也保存在该目录。

## 在模板中使用

首版随模板提供本地 npm 包。准备 Node.js 24、pnpm 10.28.2 和 Git 后，在模板中运行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm exec packsmith --version
pnpm menu
```

工作台提供实例采集、审查与应用、检查与构建、提交暂存改动、Target 管理和 Mod 管理。提交助手使用工程自身安装的 `czg`。如需构建，准备 Java 21，再运行 `pnpm bootstrap` 下载并校验工程指定的 Pakku。

脚本和 CI 可直接调用 `pnpm exec packsmith <命令>`，或使用模板中的同名脚本。用 `pnpm mp help` 查看参数。采集和审查只读实例与工程，应用前请核对预览编号、目标路径和依赖变更。多 Target 工程可用 `--target <ID>` 指定审查或构建对象。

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
