# AGENTS.md — 根目录速查（Agent 必读）

**开始工作前先读 [CLAUDE.md](CLAUDE.md)。项目规则以该文件为准。**

## GitHub 提交

- 提交或推送改动到 GitHub 时，默认沿用当前分支。仅在用户明确要求时创建新分支。
  详见 [CLAUDE.md 的 GitHub Workflow](CLAUDE.md#github-workflow)。
- 每条 Git commit message 必须遵守 Conventional Commits（Angular）规范，首行格式固定为
  `type: English description`，例如 `feat: add repository migration command`。`type` 使用小写类型，
  如 `build`、`chore`、`ci`、`docs`、`feat`、`fix`、`perf`、`refactor`、`revert`、`style` 或 `test`。
  整条 commit message（包括首行、正文和 footer）必须使用英文。需要较长内容时可在空行后添加正文和
  footer，但首行仍必须符合该格式。详见
  [CLAUDE.md 的 Git Commit Messages](CLAUDE.md#git-commit-messages)。

## Windows 可执行文件

- 修改 `web/` 以外的源码后，交付前从仓库根目录执行 `.\cli.ps1`，核验并报告
  `out/windows-amd64/bin/` 的构建结果。仅修改 Web 或文档时跳过此步骤。
- 可执行文件统一放到 `out/windows-amd64/bin/`。构建成功后替换上一批产物。
  根目录 `out/` 整体由 Git 忽略。详见
  [CLAUDE.md 的 Local Windows Executables](CLAUDE.md#local-windows-executables)。

## 文档站速查

- 主仓库 `next-injective-git` 维护产品代码和项目规范。
- 文档站仓库 [next-injective-git-docs](https://github.com/Hny0305Lin/next-injective-git-docs)
  位于 `D:\inj\next-injective-git-docs`。英文内容在 `docs/`，中文翻译和站点工具链
  在 `docs-site/`。编辑前读该仓库的 `docs/AGENTS.md`。
- 在文档站仓库根目录运行 `npm --prefix docs-site run build` 验证双语构建。
  发布时检查两边的 `git status --short`，核对差异，只暂存本次改动。
  文档站仓库的 `main` 是站点发布分支。
- 文档规则见 [CLAUDE.md 的 Documentation System](CLAUDE.md#documentation-system)。
  文档站仓库的 `docs-site/MAINTENANCE-PROMPT.md` 和 `docs-site/DEPLOYMENT.md`
  分别提供维护流程和部署指引。
