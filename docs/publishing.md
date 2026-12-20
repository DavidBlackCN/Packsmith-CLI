# 发布 Packsmith CLI

在 CLI 仓库中操作。整合包的发布标签不受这里的规则影响。

1. 更新 `package.json` 的 `version`，提交到 `main`。在 Actions 的 **Stage Packsmith CLI → preview** 检查版本、分发标签和打包文件。手动运行这个工作流也只会预览。
2. 确认测试通过后，在对应提交上创建并推送 `v` 加版本号的标签。例如版本为 `3.0.0-dev.7` 时，运行 `git tag v3.0.0-dev.7` 和 `git push origin v3.0.0-dev.7`。
3. 工作流核对标签，重新在 Linux 和 Windows 上测试并构建。全部通过后，GitHub Actions 使用 OIDC 把包暂存到 npm。
4. 登录 npm，在 [Staged Packages](https://docs.npmjs.com/staged-publishing/) 中核对 `@packsmith/cli` 的版本和文件。通过双重验证并批准后，版本才会公开。发现错误时拒绝这次暂存。

`-dev.N` 版本使用 `dev`，其他预发布版本使用 `next`，正式版本使用 `latest`。模板锁定了具体版本，升级时一并提交 `package.json` 和 `pnpm-lock.yaml`。

npm 的[可信发布者](https://docs.npmjs.com/trusted-publishers/)绑定 `DavidBlackCN/Packsmith-CLI` 的 `publish.yml`，只授予 `npm stage publish` 权限。无需配置 `NPM_TOKEN`。

新建或重建授权后，须在[两天内完成首次发布](https://docs.npmjs.com/trusted-publishers/#trusted-publisher-configuration-expiry)。如果首次暂存报 `ENEEDAUTH`，先在 npm 的包设置中核对授权状态。若已过期，删除过期项，按上述设置重新授权，再在 GitHub Actions 重跑失败的任务即可。无需改版本号或移动标签。
