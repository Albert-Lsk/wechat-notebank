# 发布 wechat-notebank

本项目通过 GitHub Release 附件与 npm registry 双通道发布（决策留档 `docs/adr/0001-npm-dual-channel-release.md`）。两个通道用同一份由 CI 产出的 `.tgz`，不在本机打包或发布；也不要使用 GitHub 自动生成的 `Source code (zip)` 或 `Source code (tar.gz)` 作为安装源。

`.github/workflows/release.yml` 在推送 `vX.Y.Z` 标签后执行：

1. 重跑 CI 的全部门禁，确认标签等于包版本、提交已在 `main` 上。
2. 打包，把 `.tgz` 和 `.sha256` 存成这次运行的唯一资产。
3. **停下来等维护者批准。**
4. 创建预发布，用 `scripts/verify-release.sh` 从真实地址下载，校验 SHA-256 并做隔离安装验收，通过后转为正式 Release。
5. 从 GitHub Release 取同一份资产发到 npm。

## 一次性设置

**GitHub 批准人**：仓库 Settings → Environments → `release` → Required reviewers 填维护者。没有这一步，标签一推就会直接发布。

**npm Trusted Publisher**：npmjs.com → `wechat-notebank` → Settings → Trusted Publisher → GitHub Actions。

| 字段 | 填什么 |
| --- | --- |
| Organization or user | `Albert-Lsk` |
| Repository | `wechat-notebank` |
| Workflow filename | `release.yml` |
| Environment name | 留空 |
| Allowed actions | 勾上 `npm publish`（默认只允许 `npm stage publish`） |

配好后不需要令牌，也不用每次过 2FA。新配置必须在 2 天内完成第一次发布，否则会过期，只能删掉重建，所以等准备推标签时再配。

## 每次发布

1. **对齐版本**：从 `main` 开分支，运行 `npm version X.Y.Z --no-git-tag-version`，把 README 里的固定版本号改成新版本，开 PR，CI 全绿后合入。测试会检查 README 和包版本是否一致。
2. **真实网络手工验证**：做完下一节的检查。
3. **打标签**：只有维护者明确授权发布后才执行。标签说明就是 Release 正文。

   ```bash
   git switch main && git pull --ff-only
   git tag -a vX.Y.Z
   git push origin vX.Y.Z
   ```

4. **批准**：Actions 里这次 Release 运行会停在 `github-release`，点 Review deployments → Approve。
5. **核对**：`npm view wechat-notebank version` 输出新版本，和 GitHub Release 一致。

## 真实网络手工验证

CI 只用固定 fixture，不访问真实微信页面。以下检查在打标签前手工跑，`--output` 用临时目录，不要写进正式归档。

1. **带图文章**：选一篇能打开的普通图文，运行 `alskai-notebank fetch "<URL>" --output "<临时目录>" --json`。确认标题、作者、发布日期正确，`.assets/` 目录落盘，正文用 `./<文章名>.assets/imgN.<ext>` 相对路径，失败的图片保留远程 URL。
2. **合集**：对同一篇运行 `alskai-notebank search "<URL>" --limit 5 --json`，确认返回公众号信息和合集条目。
3. **图片模式**：选一篇图片模式文章运行 `fetch`，确认报 `ARTICLE_UNSUPPORTED`，临时目录里没有新文件。
4. **搜狗与今天看啥**：各跑一次 `search`。两个源从 2026-12 起都返回 `SEARCH_UNAVAILABLE`；如果恢复了，更新 README、`--help` 和 Skill 的 `references/discover.md`。遇到验证码立即停止，不重试。

记录日期、命令和结果。任何一项解释不了就停止发布。

## 失败时

- **批准之前失败**：没有任何公开资产。修复合入 `main` 后，删掉标签重新打。
- **下载复验失败**：Release 停在预发布状态，不要手工转正。网络抖动就点 Re-run failed jobs；产品问题修复后换一个补丁版本号发布。
- **只有 npm 失败**：多半是 Trusted Publisher 没配好或已过期。配好后在同一次运行里点 Re-run failed jobs。
