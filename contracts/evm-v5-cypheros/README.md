# igit Suite v5 · CypherOS

测试进展更新于 2026-12-10。本目录是原 `codex/suite-v5` 独立工作树的开发快照，保留 CLI、Web、合约与依赖源码之间的相对路径。所有复跑命令从本目录执行。原工作树保留以便追溯和恢复开发。

## 当前测试进展（2026-12-10）

在 Windows 上复跑提交 `a0651ff` 的本地检查。模式 1 端到端测试使用已有的 Windows amd64 CLI 和 Git helper、Anvil 与 Chromium。

| 检查 | 结果 |
| --- | --- |
| v5 Node / Chromium / 原生 Git 全量回归 | 15 项通过，无跳过。旧版模拟付款解锁固定 Release 的一个子用例失败，Node 同时计入父用例失败，共报告 2 项失败。模式 1 的 Anvil、原生 Git 和 Web 端到端用例通过。 |
| 固定 Release 的 CypherOS 结账 | 专项用例通过。使用模拟 RPC 和隔离服务验证买家签名验款、待确认订单恢复、密钥信封交付、重启后重复下载及读取密钥恢复。选定 Git 提交的文件归档校验用例通过。[结账回归](web/experiments/suite-v5/fixed-release.test.mjs) · [归档回归](web/experiments/suite-v5/release-archive.test.mjs) |
| 私密赞赏、个人主页与订阅 | 本地用例通过，覆盖 pUSDC 原子单位、重复核销、付费主页密钥信封及订阅续期。 |
| v5 合约与 CLI | Foundry 2 项通过，覆盖 Directory 版本和模块绑定、仓库 revision CAS 与审核。v5 CLI 的 `go vet ./...` 和 `go test ./...` 通过。 |
| 主仓库 Web | API 测试 245 项通过，TypeScript 类型检查通过。API 测试覆盖 v5 测试网预览配置、服务包导入、R2 对象代理及加密订单状态。 |

旧版模拟付款用例在核销成功后读取源码。演示夹具生成的归档缺少签名文件清单，浏览器校验失败，随后测试等待成功提示超时。单独复跑复现同一问题。[失败用例](web/experiments/suite-v5/acceptance.test.mjs#L143) · [演示归档夹具](web/experiments/suite-v5/publisher.mjs#L209)

真实付款证据来自 2026-12-07 的测试网实验，覆盖两笔同额 WINJ 订单、一笔固定 Release 购买和一笔 pUSDC 赞赏。12 月 10 日复跑使用本地夹具。主 Web 的真实付款到私有对象交付、后台自动验款和迁入后的 Linux 端到端复跑仍待记录。[测试网实验](web/experiments/suite-v5/README.md#2026-12-07-cypheros-同额订单测试网实验)

## 功能清单

| 功能 | 实现及验收情况 |
| --- | --- |
| SuiteDirectory 和 RepositoryCore v5 | 独立不可升级合约、版本和活动状态、模块代码哈希与绑定校验、revision CAS。本地测试通过。 |
| 私有仓库模式 1 | 发布、更新、邀请、撤权、钱包签名读取。Windows/Linux 原生 Git clone/fetch 与 Web 本地验收通过。 |
| 私有仓库模式 2 | 隐藏仓库元数据，可选择公开独立源码快照或 Release 介绍。本地边界原型。 |
| 私有仓库模式 3 | 加密代码与元数据，链下目录和范围授权。本地边界原型。 |
| 私有 BYOS | AES-GCM 加密清单与 pack、按钱包绑定公钥封装密钥、短期下载链接、摘要和大小校验、上传重试及回读。本地磁盘和模拟 S3/R2 验收。 |
| 付费解锁仓库固定 Release | 每单专属 CypherOS 收款地址、固定摘要、付款核销和重复下载。2026-12-07 完成真实测试网付款和本地授权服务交付。2026-12-10 的买家签名结账及恢复专项回归通过。 |
| 付费解锁个人主页 | 钱包签名下单、加密主页、凭证核销、读取。模拟付款本地验收。 |
| 私密订阅 | 开通、续费、到期、加密更新和有效读者信封。本地验收。 |
| 私密漏洞报告 | 团队外报告者加密提交和与维护者回复。虚构内容本地验收。 |
| 私密 Issue / PR | 加密标题、正文、评论、审查意见及成员读取权限。本地原型。 |
| 私密团队 | 签名邀请、撤权及版本化成员权限。本地原型。 |
| 私密贡献奖励 | 贡献者和维护者之间加密金额、私密收款地址、付款登记和收款确认。本地记录原型。 |
| 私密赞赏 | pUSDC 测试网池配置、仓库订单、输出验款及核销。已完成一笔 `0.000001 USDC` 真实测试网赞赏，回环 Web 显示已核销。 |

## 目录入口

- [实验总说明、Demo 命令及历史验收](web/experiments/suite-v5/README.md)
- [v5 Solidity 源码、Foundry 配置和测试](contracts/evm-v5-private/)
- [Node CLI、Web、订单、订阅与协作 Demo](web/experiments/suite-v5/)
- [Go 原生 Git、发布和授权](cli/internal/suitev5/)
- [合约校验与 ABI](cli/internal/chain/private_suite.go)
- [S3/R2 加密存储](cli/internal/packstore/s3store/private.go)
- [历史日志与接入差异](evidence/)

`cli/`、`web/`、v3/v4 合约和 `scripts/` 包含运行及回归所需的基础项目源码。`evidence/source-files.txt` 记录迁入时的文件列表，`evidence/base-commit.txt` 记录基准提交，`evidence/tracked-integration.patch` 保存原工作树已跟踪文件的接入差异，原项目 README 见 `evidence/base-project-README.md`。生成的二进制位于本目录的 `out/windows-amd64/bin/`。

## Windows 本地复跑

需要 Go、Git、Node 24、Chromium 或 Chrome。已有依赖和构建产物时可直接运行测试。

~~~powershell
Set-Location D:\inj\next-injective-git\contracts\evm-v5-cypheros
npm.cmd ci --prefix web
npm.cmd ci --prefix contracts/evm-v4-byos
npm.cmd ci --prefix tools/foundry-native
.\cli.ps1

$env:IGIT_V5_BIN = (Resolve-Path 'out/windows-amd64/bin').Path
$env:IGIT_V5_ANVIL = (Get-ChildItem 'tools/foundry-native/node_modules/@foundry-rs/anvil-win32-amd64' -Filter anvil.exe -Recurse | Select-Object -First 1).FullName
$env:IGIT_V5_CHROMIUM = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
node --test web/experiments/suite-v5/*.test.mjs

$forge = (Get-ChildItem 'tools/foundry-native/node_modules/@foundry-rs/forge-win32-amd64' -Filter forge.exe -Recurse | Select-Object -First 1).FullName
& $forge test --root contracts/evm-v5-private
~~~

也可使用系统的 Anvil 和 Forge，以及 Playwright 安装的 Chromium。邀请读取、个人主页、订阅、私密 Issue/PR、团队及奖励的手动演示均见[实验说明](web/experiments/suite-v5/README.md)。历史 Linux 脚本保留于 evidence，包含原工作树路径，复跑时按当前目录和环境设置路径。

真实付款实验的私钥、收款密钥、买家身份文件、SQLite 状态和凭证仍保存在原本机独立实验目录，可按实验说明中的 LOCALAPPDATA 路径复核。本地测试会重新生成虚构钱包和隔离状态。

## 后续开发

- 主 Web 已配置 v5 测试网预览。公共 v5 Directory 的正式验收及真实 S3/R2、跨域与不同部署环境的联调待完成。
- 个人主页和订阅的真实付款验收，以及正式仓库赞赏入口。
- PR 代码差异、分支、原生 Git 合并与仓库链上身份绑定。
- 私密贡献奖励的实际付款、独立验款和自动核销。
- 验收任意买家从主 Web 真实付款到获取 Release 密钥信封、下载和恢复订单的完整流程。后台自动验款待联调。
- v3/v4 公共网络端到端回归，生产发布及旧仓库迁移的独立验收。

付款与链上回执可复核范围、授权服务信任模型、隐私边界与合约独立验款的条件均记录在实验说明中。


## 迁入后本地复验（2026-12-07）

- Windows 主仓库与 v5 独立目录各执行一次 `cli.ps1`，均成功生成 17 个 amd64 可执行文件。v5 目录的 CLI 和 helper 用于本次原生 Git 端到端验收。
- v5 Node/Chromium/原生 Git 共 13 项通过，见 [migrated-v5-demo.log](evidence/migrated-v5-demo.log)。
- v5 Foundry 2 项通过，见 [migrated-foundry.log](evidence/migrated-foundry.log)。
- Go vet 和全量 Go 测试通过，见 [migrated-go-tests.log](evidence/migrated-go-tests.log)。
- Web API 240 项通过，TypeScript 检查和 Web 构建通过，见 [migrated-web-api.log](evidence/migrated-web-api.log) 与 [migrated-web-build.log](evidence/migrated-web-build.log)。
- 已产出可供 `igit v5 serve` 使用的 `out/suite-v5-mode1.mjs`。
- 此前验收的三个 Linux 二进制已复制到 `out/linux-amd64/bin/` 并核对 SHA-256，本次迁入后尚未重新运行 Linux 端到端验收。

