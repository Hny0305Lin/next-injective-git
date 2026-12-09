# igit Suite v5 本地原型

## 版本、隐私和读取授权

单独配置链 ID、SuiteDirectory 和版本 5。合约实验包含不可升级的 SuiteDirectory、绑定的 RepositoryCore、代码哈希及模式 1 ref 承诺的 revision CAS。模式 1 的 Go CLI、原生 Git 和独立 Web 会检查 RPC 链 ID，并在同一固定区块校验版本、活动状态、模块 ID、运行时代码哈希和反向绑定。下面的 Node 付款与隐私边界原型读取固定的本地实验配置和发布签名，合约在 Foundry 进程里独立验证。v3/v4 的公开赞赏继续由原 EconomicModule 负责。v5 公开路径如接入赞赏，保留独立的记账、分账和审核，订单无需写入 EconomicModule。

| 模式 | 公众 | 桶与对象存储方 | 授权服务 |
| --- | --- | --- | --- |
| 1 | 可见仓库名、分支、提交哈希、成员和更新者，以及链上发布或更新的时间和交易关联。本地目录公开示例元数据。 | 私有 Git pack 和清单均为密文。存储方可见桶账户、对象大小、时间、请求和随机对象名。 | 看得到钱包、加密公钥、资源和授权关系、对象映射及密钥信封。 |
| 2 | 可选公开独立源码快照及独立 Release 标题和介绍。无仓库级链上调用、状态、事件或公开索引条目。公开快照本身暴露内容、可用时间与发布端点。 | 可见公开快照明文及私有清单密文。桶复用或时序接近仍可能形成关联。 | 看得到读取者和授权关系，敏感字段在加密清单内。凡与订单签发或资源管理直接交互的服务仍能观察该关系。 |
| 3 | 没有仓库级交易或索引记录，除非作者单独公开独立 Release 介绍。公共基础设施与流量仍可能提供旁路线索。 | 仅存密文，可见大小、对象数、时间、账户与流量。 | 看得到钱包与不透明资源之间的授权关系。不能对服务隐藏这层关系。 |

模式 2/3 的签名发布记录和访问目录在链下分发。需要公共时间锚时，可单独评估固定周期、共有提交账户和随机盐的批量根。批次更新时间可见，批次稀疏、授权方与存储方串联也能增加关联风险。原型采用仓库级不上链的设计。公开标题、介绍、源码内容、对象上传时序和域名均须纳入检查。隐藏信息也不能经过公开奖励、fork、活动、搜索、日志或可猜测的 key 出现。授权服务能通过运营数据和公钥登记识别钱包，不能承诺对它匿名。

模式 2 已用不同于公开模式 1 的虚构仓库做边界夹具。从 Git tree 导出，归档时间固定，不打包 .git、原始 commit/PAX 标识或历史，检查路径、源码和归档字节的已知身份标识。正式公开快照需逐版本审查源码署名、版权、链接、内嵌文件、资源元数据和与公开 Git 历史比对的风险。仅通过模式 2 发布经过审查的文件。

### BYOS 和访问协议

- 复用 Go 的 packstore 摘要与大小验证、S3/R2 provider/profile 认证、上传重试及写后全量回读原则。Git 侧复用 pack-objects、index-pack --strict、fsck 或 gitio 的闭包检查，以及 Web isomorphic-git 的索引方式。现有 v4 schema 1/2、公开 bootstrapLocator、公有 reader 和增量链携带明文 Git 上下文，因此 v5 用独立格式与授权读取。原型磁盘对象存储和回环链接复现这一边界。
- v5 密文包外层提交随机资源 ID、密文清单 SHA-256 与长度、发布签名。模式 1 合约同时承诺明确公开的 ref 名及 commit，附 revision CAS。后续客户端要基于 Directory 验证这个承诺。v5 内层加密清单独立版本化，含类型、Git tip、作用域和私有元数据，以及 payload 密文与明文的字节数和 SHA-256。浏览器和 CLI 校验密文后才解密，接着校验明文摘要，Git 导出再进行对象和闭包检查。每个版本独立随机 256 位内容密钥，每个对象独立 96 位 AES-GCM nonce。AAD 绑定链、Directory、资源和用途。
- 读者用 EVM 钱包签 EIP-191 挑战，绑定同源服务、Suite、动作、资源、钱包、RSA-OAEP-3072 公钥指纹、单次 nonce 与有效期。由发布者客户端使用订阅者登记的公钥封装密钥。服务持有信封，能决定是否发放，也能看到授权关系。服务只有签发下载链接所需的权限，设计上没有原仓库明文、内容密钥和解密私钥。正式部署应将服务所在环境与发布者、本地私钥及可信 Web 静态发布隔离。若服务可替换 Web JS，它可能获得进入页面的秘密。原型的 loopback 静态代码和文件钱包由本机用户信任。
- 正式服务用作者桶的最小权限凭证对单个 S3/R2 对象使用短期 GET 预签名。原型用服务 HMAC 的 30 秒回环链接。禁止公共桶与长期 URL，下载时按允许的来源取对象。授权服务应能拒绝签发，但已发出链接在有效期内可能继续下载，已解出的旧密钥和已下载副本可保留。撤权更新权限记录，后续每次发布使用新密钥，禁止跨撤权边界复用增量 pack 密钥。原型用下一版本的独立内容密钥和不同信封验证。
- 购买与邀请走相同的读取入口。首版购买只针对一个固定 Release，输出历史外的 tar。原型订单固定加密清单摘要，后者承诺该版本的明文摘要与内容。购买可重复读取同一版本，不受邀请撤销影响，且无后续版本权限。将来若单独提供 clone SKU，要披露所选 tip 可达的所有提交、作者、时间、文件和历史。支持任意买家时，卖方授权的包装进程持有逐 Release 内容密钥，在核销后为已绑定公钥发放信封。该进程属于发布者信任域，权限服务与发包作业以事务性出站队列协调。原型只为两位预登记的测试买家预先封装，SQLite 在同一事务内核销和发放。

## CypherOS 验款观察

本节记录真实订单实验前的只读观察。其后的测试网结果见[同额订单实验](#2026-12-07-cypheros-同额订单测试网实验)、[固定 Release 解锁](#2026-12-07-真实到账解锁固定-release)和 [pUSDC 赞赏](#2026-12-07-pusdc-真实测试网验收)。公开 v5 Directory 和真实私有 S3/R2 联调仍待验收。

2026-12-07，读取官方测试网配置和实际下发的浏览器代码。官方公告称私密转账地址与常规公开钱包地址分离。参见 [官方测试网](https://testnet.cypheros.injective.tech/)及[发布公告](https://injective.com/blog/introducing-the-cypher-os-testnet-privacy-for-internet-capital-markets)。示例运行时链 ID 为 1439，检查的 pool 为 0xf20176d743eA59b550219C4221A23820D3508297。前端以 Zeto 私密收款公钥与输出金额、随机盐生成输出承诺，以 Groth16 证明提交给 relayer。收款端用自己的密钥识别并解密输出。浏览器 relayer 载荷含 contract、nullifiers、outputs、proof、data，默认 transfer 的 data 为 0x。data 字段可被记录的迹象本身不足以证明订单关系，需另证稳定的生产接口、隐私字段语义与强制绑定机制。

对实际 pool 发起的只读 GET 请求中，/v1/commitments、/v1/spends、/v1/identities 和 /v1/relayer 均返回 200。输出记录包括承诺、pool、区块、日志位置、输出位置、交易哈希、事件类型和可见的提交者等。查验公共样本 0xdb6193544b718990005d1565ace1eb1d6d05301bdae3eb00e568bf99600c8e9f 的 RPC 收据，状态 1 并有 pool 日志 17。该收据能够独立确认一次 Zeto 交易的存在和公开事件。没有在检查的接口里找到可由第三方把指定输出绑定到 igit 订单、购买钱包、正确收款密钥和原子金额的完整证据。

可验证的订单绑定候选是收款方为每个订单签发一个独享的 Zeto 收款公钥，前提是 CypherOS 确认目标 pool 支持此工作流及收款方能安全操作对应密钥。买家先用购买钱包签订单，收款方用该订单唯一密钥开出 note，核对可信 pool/底层资产、收款公钥、金额、成功 receipt 与最终性，并用同一输出承诺交叉核对。多个订单共享收款公钥时，需要协议保证的私密订单标签，或额外提交由购买钱包事先签署并交收款方验证的订单与输出承诺绑定，同时需要解决认领他人付款的风险。仅有全局交易哈希、公开 data、金额或时间不足以核销。

在收款方验款模型下，凭证应有版本和发行者身份与密钥标识，签名绑定链 ID、pool、资产地址或 denom、收款公钥指纹、原子单位金额、唯一订单 ID 和引用、购买钱包、固定 Release 内容承诺、输出承诺以及最终性证据（tx、log、output 和区块）。去重键为链 ID、pool、输出承诺，另设订单唯一约束。第三方可独立验凭证签名及公开回执，需要信任发行者正确识别私密到账、订单归属和防重放。即使发给合约验证签名，也仍由收款方背书。若需要真正独立验证，先向 CypherOS 确认选择性披露的开值证明、可复用验证器及订单绑定。只有存在隐藏关系下的合约独立验权要求，并确认现有证明不足，再评估 igit 自建 ZKP。

| 证据 | 结果 |
| --- | --- |
| 本地模拟 | 独立模拟验款签名和固定版本授权已接通。错误绑定被拒绝，并发重试返回同一 grant。 |
| 真实测试网到账 | 初次观察只核对了第三方的公开历史记录。后续真实订单和付款见本节开头链接。 |
| 第三方或合约独立验款 | 成功收据和公开事件可独立读取。私密到账金额、收款人及订单归属的独立证明未验证。 |

## 模式 1 的 Go CLI、原生 Git 与独立 Web

在 Anvil 链 31337 上，作者用 `igit v5 create` 创建仓库，用 `igit v5 publish` 发布当前 Git 仓库默认分支的完整历史。Git URL 使用 `igit://<directory>/<repository-id>`，只公布链上的 ref 并提供 clone 和 fetch。Web 在独立回环来源读取同一个默认分支，检查注入式 EVM 钱包的链 ID 并通过 `personal_sign` 证明控制权。作者通过 `igit v5 invite` 和 `igit v5 revoke` 管理该仓库的邀请。

### 一键验收

从 v5 工作树根目录运行。需要 Go、Git、Node 24、Anvil 和 Chromium。测试部署两个临时 Directory，包括两个具有相同仓库 ID 的仓库。钱包、授权状态、密文和 Git 副本在独立临时路径。

~~~powershell
.\cli.ps1
npm.cmd ci --prefix web
npm.cmd ci --prefix contracts/evm-v4-byos
$env:IGIT_V5_BIN = (Resolve-Path 'out/windows-amd64/bin').Path
$env:IGIT_V5_ANVIL = (Get-Command anvil).Source
$env:IGIT_V5_CHROMIUM = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
node --test web/experiments/suite-v5/mode1.test.mjs
~~~

Chromium 路径可省略并使用 Playwright 安装的浏览器。Linux 可用 `go -C cli build -o <bin-directory>/ ./cmd/igit ./cmd/git-remote-igit ./cmd/evm-key-import-demo` 生成测试用二进制，再设置相同环境变量。

### 手动运行

在本机用 `anvil --host 127.0.0.1 --chain-id 31337` 启动测试链，用本地钱包部署 `contracts/evm-v5-private/src/SuiteDirectory.sol:SuiteDirectory`，构造参数为本地审核钱包。作者、读者和服务各用一个新目录作为 `IGIT_HOME`，每个目录中的 `suite-v5.json` 设置同一链和 Directory。例如作者配置如下，地址替换为本地部署返回的地址。

~~~json
{
  "version": 5,
  "chainId": 31337,
  "directory": "0x0000000000000000000000000000000000000000",
  "rpc": "http://127.0.0.1:8545",
  "origin": "http://127.0.0.1:47389",
  "keyName": "author",
  "objectDir": "C:/path/to/v5-ciphertext"
}
~~~

服务配置省略 `keyName`，与作者共用已创建的 `objectDir`。读者配置使用其自己的 `keyName` 并省略 `objectDir`。用 `igit key new` 或 `igit key import` 建立本机加密 EVM keystore，作者钱包需有 Anvil 测试余额。每个角色在自己的终端设置相应的 `IGIT_HOME`。将新构建的 `igit` 和 `git-remote-igit` 放在 PATH 上。

~~~powershell
# 服务终端，在工作树根目录
node web/node_modules/esbuild/bin/esbuild web/experiments/suite-v5/mode1.mjs --bundle --minify --platform=browser --format=esm --outfile=out/suite-v5-mode1.mjs
igit v5 serve out/suite-v5-mode1.mjs

# 作者终端，在虚构的 SHA-1 Git 仓库内
igit v5 key
igit v5 register
$repo = igit v5 create fictional-repo main
igit v5 publish $repo

# 读者终端
igit v5 key
igit v5 register

# 作者终端，填入已登记的读者地址
igit v5 invite $repo <reader-wallet>

# 读者终端，填入部署返回的 Directory 和创建返回的仓库 ID
git clone igit://<directory>/<repository-id> copy
git -C copy fetch origin

# 作者终端，提交新版本后运行
igit v5 publish $repo
igit v5 revoke $repo <reader-wallet>
~~~

Web 打开 `http://127.0.0.1:47389/?directory=<directory>&repository=<repository-id>`。连接同一测试钱包，选择 `igit v5 key` 输出路径中的读取密钥文件，点击「用钱包签名读取」。仅用 Web 的读者也可点击「生成并登记读取密钥」。同一服务按钱包固定首次登记的 RSA-3072 公钥。Web 和 CLI 共用同一份读取密钥文件。加密 EVM keystore 和受本机文件权限保护的 RSA 私钥分别保存，RSA 私钥文件可由浏览器读取。

发布为每个版本生成独立内容密钥，先加密、写入并回读 Git pack 和私有清单，再保存密钥信封，最后提交链上 CAS。授权服务根据链上当前清单摘要和 revision 发放凭证。撤权阻止新凭证，已签发的链接最多还可用 30 秒，已有的文件和此前解出的内容密钥可保留。已上传但未提交的对象保持为孤立密文。现阶段原生 Git 和 Web 支持单个默认分支、SHA-1 完整历史及 Git pack 大小上限。浏览器可浏览当前提交的文件。

### Injective EVM 公共测试网

作者、读者、托管页面和授权服务使用独立的 Suite v5 配置。各入口使用同一个链 ID `1439` 和已部署的 Directory。保留各角色自己的 `IGIT_HOME`。公共配置中的 `rpc`、`origin`、`webOrigin` 和 `objectOrigin` 采用 HTTPS Origin，分别对应测试网 RPC、授权服务、静态前端与私有对象存储。静态前端与授权服务使用不同的 Origin。

在服务配置中增加 `listen`，例如 `127.0.0.1:47389`，以及带单独只读凭证引用的 `storage`。运行 `igit v5 serve`，由 HTTPS 代理将请求转发到该监听端口，并保留 `origin` 对应的 HTTP Host。服务的 `IGIT_HOME` 保存签名公钥、授权及发布状态。作者使用同一桶和对象前缀，以及自己的写入凭证。R2 或 S3 的 GET CORS 应包含配置中的 `webOrigin`。

从仅含公共字段的配置运行 `igit v5 web`，将标准输出以 UTF-8 保存为 `index.html`。用上面的 esbuild 命令将浏览器 bundle 输出到同一目录，文件名为 `mode1.mjs`。把这两个文件部署到 `webOrigin`。仓库入口为 `/?repository=<repository-id>`，Web 会独立核对链上 RepositoryCore。作者与读者沿用上面的 key、register、publish、invite、revoke 和 Git 命令。

### S3/R2 接口

将作者与服务的 `objectDir` 换成 v4 `storageconfig.Profile` 同结构的 `storage`。使用 `aws-s3` 或 `cloudflare-r2`、与 v4 分开的 `.../suite-v5` 前缀以及显式的环境凭证引用。配置 `objectOrigin` 为该 profile 生成的 HTTPS endpoint，读者也使用该来源。密文使用随机 nonce，存储路径取密文摘要。作者的凭证需要同前缀的写入和写后回读权限。签发端使用单独的同前缀 GET 凭证，并仅按对象签发 30 秒的 GET。浏览器的真实桶联调还需验证 CORS。

本地验收使用磁盘密文和回环签名链接。Go 测试通过模拟 S3/R2 验证条件写入、重试、摘要和大小回读验证、签名端点与签名有效期。真实 S3/R2 权限、浏览器跨域及公共 v5 Directory 待单独联调。


### 2026-12-07 模式 1 本地验收

- Windows 和 WSL Ubuntu 24.04 的原生 Git 二进制均通过 Anvil 与 Chromium 端到端测试。受邀钱包通过 Web 和 clone 读取首版，fetch 获取更新。未受邀钱包已登记自己的读取公钥，申请凭证仍被拒绝。
- 拒绝错误网络、错误 Directory、同钱包的错误读取密钥、过期链接和被篡改的密文。两个 Directory 下相同名称和仓库 ID 的记录未串线。上传失败或密文上传后授权状态落盘失败时，旧版仍可读。
- 撤权后服务停止发放读取凭证，重新启动后仍拒绝旧成员。后续版本的密文无法用旧内容密钥解开。已下载副本仍可使用。
- Go 检查、Web API 240 项、Web 类型检查和构建、v3/v4 编译与 ABI 检查、Foundry v3 37 项、v4 43 项、v5 2 项，以及现有 Node 原型 7 项均通过。Windows 构建生成 17 个 amd64 可执行文件。

## Node 原型的代码入口和复跑

| 层 | 本地代码 | 后续集成点 |
| --- | --- | --- |
| 合约 | contracts/evm-v5-private | v5 Directory、Core、公开 Release、后续公开赞赏模块、固定区块验证与 checked ABI。 |
| CLI | cli.mjs，原生 Git 校验并导出裸仓库 | cli/internal/chain 的显式 v5 校验和独立 ABI，cli/cmd/git-remote-igit 与 cli/internal/remote 的只读 v5 分派，独立 IGIT_HOME 与加密密钥存储。 |
| Web | main.mjs、reader.mjs，独立回环来源 | 只对 v5 专用前端配置执行独立 Reader，精确绑定 Directory 与资源。旧版 transport 明确拒绝 suiteVersion 5，公开索引不接收私有记录。 |
| 存储 | publisher.mjs、service.mjs，随机对象名和磁盘写后回读 | cli/internal/packstore/s3store 与 storageconfig 新增 v5 私有读配置和仅签发 GET 的服务凭证，独立 S3/R2 前缀。 |
| 订单 | orders.mjs | CypherOS 收款核验适配器与凭证发行者配置，独立订单与支付去重表。 |

从独立工作树根目录运行以下命令。将 igit-v5-fixture 设为一个新目录。用另一个终端执行下方的 invite 后，在浏览器打开回环预览，点击「读取」即可用默认的受邀测试钱包试读。切换到「未受邀测试钱包」能验证访问被拒绝。也可以手动导入测试钱包文件。

~~~powershell
npm.cmd ci --prefix web
$cli = 'web/experiments/suite-v5/cli.mjs'
$state = Join-Path $env:TEMP 'igit-v5-fixture'
node $cli init $state 47385
node $cli serve (Join-Path $state "service") --demo-wallets
~~~

~~~powershell
$cli = 'web/experiments/suite-v5/cli.mjs'
$state = Join-Path $env:TEMP 'igit-v5-fixture'
$ids = Get-Content (Join-Path $state 'resources.json') -Raw | ConvertFrom-Json
$member = Get-Content (Join-Path $state 'invited.json') -Raw | ConvertFrom-Json
node $cli invite (Join-Path $state 'owner.json') $ids.invited $member.identity.address
node $cli read (Join-Path $state 'invited.json') $ids.invited (Join-Path $state 'invite.git')
node $cli order (Join-Path $state 'other.json') $ids.release (Join-Path $state 'order.json')
node $cli simulate $state (Join-Path $state 'order.json')
node $cli read (Join-Path $state 'other.json') $ids.release (Join-Path $state 'source.tar')
node $cli revoke (Join-Path $state 'owner.json') $ids.invited $member.identity.address
~~~

~~~powershell
$env:IGIT_V5_CHROMIUM = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
node --test web/experiments/suite-v5/acceptance.test.mjs
forge test --root contracts/evm-v5-private
~~~

不用 IGIT_V5_CHROMIUM 时，Playwright 默认使用它已安装的 Chromium。测试使用 Node 24、Git 和回环源。服务目录只包含配置、密文、公开快照和 SQLite 状态。发布者、买家和模拟器的文件密钥保存在服务目录之外，用于虚构数据。命令里的 state 目录可以放在独立 IGIT_HOME 下，本原型显式接收路径，这里的 Node 付款与隐私边界演示使用独立的 cli.mjs。

`--demo-wallets` 显式启用回环页面的测试钱包选择。预览服务会读取并交付这两个虚构读者的钱包和解密私钥，浏览器仍执行签名、校验与解密。用普通 `serve` 启动时，通过页面手动导入钱包文件。

### 2026-12-07 回归复跑

- Suite v5 的 Node 验收通过 6 项，覆盖 Web 与 CLI 邀请读取、未授权拒绝、撤权后新版本隔离、模拟到账幂等发放和模式 2/3 公开输出边界。Foundry 通过 2 项。用已核销的演示订单验证了预览进程重启后仍可下载该 Release。
- v3/v4 的 Go 检查、Web API 240 项、Web 类型检查和构建、Solidity ABI 与编译检查通过。Foundry v3 通过 37 项，v4 通过 43 项，含赞赏、分账和审核相关回归。切换证据门禁脚本在 WSL 的 Linux 文件系统通过。公共网络上的 v3/v4 浏览、clone、fetch、push 和赞赏端到端结果待单独记录。
- 只读复查 CypherOS 官方测试网，四个索引请求仍返回 HTTP 200，上文公共样本的 RPC receipt 仍为成功，日志索引 `0x11` 由对应 pool 发出。公开记录可以定位输出和交易。仍需验证私密收款人、原子金额和 igit 订单的绑定，以及第三方或合约能否独立验证。

后续真实付款实验见下文。公开 v5 套件联调仍需独立 Directory、测试钱包、IGIT_HOME、CLI/helper 构建、Web 来源和 S3/R2 测试空间。继续记录可独立复核的字段，并从链上交易输入、状态、日志、公开索引与桶访问记录检查模式 2/3 的暴露面。

### 2026-12-07 CypherOS 同额订单测试网实验

用独立付款钱包和两个独立收款身份，经官方 CypherOS 测试网页面向同一个 WINJ 隐私池支付两笔同额转账。付款钱包签署两笔订单。两单共用同一份本地加密 Release 和买家钱包，每单指定独享的 Private Transfer Address。Injective EVM 链 ID 为 1439，pool 为 0xf20176d743eA59b550219C4221A23820D3508297，底层资产 WINJ 为 0x0000000088827d2d103ee2d9A6b781773AE03FfB，精度 18。两笔金额均为 0.01 WINJ，即 10000000000000000 原子单位。入池交易 0x98b4a1c32bf29e82194dcead557b74662a1fb1420fe27b420c3c7a4514534bdc 成功，WINJ 的 Transfer 日志确认入池 0.025 WINJ。

| 订单 | 私密转账哈希 | 区块、日志索引、输出索引 | 收款输出承诺 |
| --- | --- | --- | --- |
| 2642c1f3-9fb1-4a62-915d-c0874aed2a95 | 0xde5ce3d146140faca3d819aae72006a6d74a2fe950a5fc21264ef1b73cce50e6 | 152057487 / 8 / 0 | 2388140307929382518136721453999199187085162703526003958101374176910202111314 |
| 1119d716-1b53-4591-bafc-e8fb06e06288 | 0x3cfaae4188bc84171f29a930662e77f420a4926bcc1d8d79bd3cd01a95a10000 | 152057543 / 14 / 0 | 16195014564382559987854033773187076382565321615940680579679390457546799944916 |

两笔回执均成功，均由同一个官方 relayer 提交。RPC 的 finalized 区块达到 152057760，按区块高度查得的哈希分别与两笔回执一致。两条池事件都含两个输出，公开索引中的承诺、位置、密文、临时公钥和 nonce 与 RPC 日志一致。事件 data 均为 0x。第一次提交 A 时连接重置，随后搜索到 finalized 区块，未发现第一次请求的输出承诺。用浏览器原生请求路径提交后得到上表回执。证明文件用官方 URL 下载后从本地缓存提供给实验浏览器，证明和转账仍由页面生成并提交。

收款验款加载两组独立收款凭证，使用 CypherOS 官方页面的解密 worker 对两笔链上事件逐输出检查。A 的密钥只解出 A 的收款输出，B 的密钥只解出 B 的收款输出。付款钱包只解出两笔找零输出。实验用独立的 Poseidon 实现重算 Poseidon(amount, salt, recipientPubX, recipientPubY)，与对应链上承诺一致。交叉配对、错误金额、资产、链和池均被拒绝。用不同钱包验买家签名失败，改写固定 Release 摘要后原签名也无法通过。隔离 SQLite 核销夹具以 (chain ID, pool, output commitment) 去重，重复提交同一输出给其他订单被拒绝。

| 证据 | 本次结果 |
| --- | --- |
| 本地模拟 | 已验证固定 Release 授权的发放、失败回滚和重试幂等性。 |
| 真实测试网到账 | 两笔实际付款均经各自收款方解密，并以每单专属收款公钥和金额匹配到同额订单。真实付款核销检查运行在隔离夹具中。正式授权服务的真实验款输入、密钥发放、v5 Directory 及 S3/R2 交付仍待联调。 |
| 第三方独立复核 | 公开数据足以复核成功、最终区块、池和输出承诺。独立核验进程只接收签名订单、对应金额及该输出的盐和位置，从 RPC 取回回执并重算两笔承诺，错误盐和对调输出均被拒绝。核验者无需收款私钥，但会看到订单字段、金额和收款公钥。公开事件和现有证明不提供订单 ID 或 EVM 购买钱包归属。 |
| 合约独立验款 | 未验证保密条件下的合约独立验款。CypherOS 池已验证转账证明。igit 合约若只验证收款方签名，私密到账和订单归属仍由签发方背书。 |

买家钱包签名绑定订单、固定 Release 和授权钱包。专属收款公钥绑定到账输出。两项证据合在一起可支持向订单指定钱包发放固定 Release 权限。它们无法证明提供隐私池输入的实际付款人与签订单的 EVM 钱包是同一身份。只向授权服务发送验款凭证时，授权服务须信任收款核验者正确分配专属地址、核对到账、签发和去重。生产核销应在访问授权路径中保留订单和输出的双唯一约束，并使授权发放可重试。


### 2026-12-07 真实到账解锁固定 Release

第二次测试使用一份新加密快照，保留与购买钱包相配的解密私钥。前一轮快照只保留了买家公钥，两笔同额付款作为独立证据保留。新测试沿用独立的付款钱包和隐私池，使用 0.002 WINJ 测试资产。

| 项目 | 本次记录 |
| --- | --- |
| 网页创建的订单 | fba8feeb-8cfa-484d-b53d-d374e7852668 |
| 固定 Release 密文清单 SHA-256 | fbf728ef27abeef56a4fe34b2afef5c60bab15496590affc29d17a71dc1c4d4b |
| CypherOS 交易 | 0xd31d4683b71757ea8f051caf01e94c45dd237b5819d910581a5bb59d25f7c496 |
| 区块、日志索引、输出索引 | 152098975 / 26 / 0 |
| 只读授权 ID | c26816c3-4165-4084-b315-5038ff9827b4 |
| Web 与 CLI 下载的源码归档 SHA-256 | 19652c25d3a3229d1ea867b36193c829ae72b4bd3d4a97405e91be83a87db412 |

独立回环服务以 SQLite 事务为订单分配一次性私密收款地址。买家通过钱包挑战创建订单。卖家运行 settle-cypheros，提供订单文件、交易哈希和输出索引。卖方工具从固定 RPC 读取最终确认的回执，核对链、池、区块哈希和收款输出。工具用订单收款私钥解密并重算输出承诺，校验 WINJ 原子单位金额，再签发绑定订单、买家、版本摘要与链上输出位置的凭证。授权服务验证发行者签名和自身订单记录，在同一事务中核销输出并落下授权。发行者私钥和收款私钥仅由卖方工具使用。当前由卖家提交交易哈希触发验款，网页与 CLI 共用既有的钱包签名、密钥信封与短期链接流程。

付款前网页和 CLI 均拒绝访问。错误钱包、同钱包的错误加密密钥、后续版本、错误收款输出、错误金额或资产、错误发行者均被拒绝。人为触发一次数据库写入失败后，付款仍可核销。两次并发提交返回同一个 grant，同一输出跨订单复用被拒绝。在另一个进程重新打开 SQLite 后，授权和重试结果一致。网页与 CLI 解密下载的 tar 字节完全一致，归档仅含 README.md。

本次交付使用本地授权服务和磁盘对象存储，支付使用 Injective EVM 测试网 1439。公开索引与合约独立验款的验证范围见上节。公开 v5 Directory、正式 S3/R2 读链路和后台自动验款仍待单独联调。

## 固定 Release 授权服务切换与恢复

GitHub Pages 静态站点继续使用 `https://suite-v5.igit.xyz/`，对应配置字段为 `profile.webOrigin`。在 Cloudflare 中为授权服务另选并先行配置固定 HTTPS API 主机名，填入 `IGIT_V5_RELEASE_ORIGIN`。本地构建与服务启动共用这个显式配置。把命名隧道的公开主机名指向 `http://127.0.0.1:<listenPort>`，将 HTTP Host Header 设为 API 主机名。以系统服务运行 `cloudflared` 和 Node 24，设置进程退出后自动重启。Node 保持监听回环地址。Cloudflare 在边缘提供 HTTPS。

### 切换现有 Release

1. 暂停旧实例。备份现有状态，核对订单和核销记录数，再把 `service/` 和同级 `seller.json` 恢复到常驻主机的受限目录。`service/service.json` 和 `seller.json` 中的原始 `profile.origin` 用于验证迁移前的订单签名。保留原始版本承诺、R2 配置和订单库。`init-release` 用于创建新商品。
2. 给服务进程注入 `IGIT_V5_R2_READER_ID`、`IGIT_V5_R2_READER_SECRET` 和选定的 `IGIT_V5_RELEASE_ORIGIN`，然后运行 `node cli.mjs serve <状态目录>/service`。保管 `seller.json`，其中含兑付和封装私钥。写入凭证用于卖方发布。授权服务只使用读取凭证查询和发放 R2 下载链接。
3. 用 `$apiOrigin/health` 检查实时状态。健康时返回 HTTP 200，订单库写入、两项密文对象读取检查或测试网最终区块查询失败时返回 HTTP 503。响应含 `orders`、`storage`、`rpc` 三项布尔值。由外部监控每分钟访问该地址，接入团队值班通知和公开状态页。
4. 在临时目录放入线上 `/release/` 的 `index.html`，将 `$apiOrigin` 设置为与服务一致的 API 主机名，然后运行 `node build-release-site.mjs <临时-release-目录> <已校验证明文件目录> $apiOrigin`。发布生成的静态文件前，核对 `/profile` 和 `/catalog` 与构建信息一致，再用预先已结算的测试订单验证钱包签名、两个 R2 下载及解密。确认首次创建的旧域名待核验测试订单仍可提交原交易哈希。核对 Pages 发布目录只包含静态文件和公开证明文件。

### 备份与恢复

每天通过 SQLite 在线备份接口取得一致快照，连同原始配置和卖方状态一起加密，存到与服务主机分离的位置。部署记录应注明期望的固定 API 地址及 R2 对象保留位置。以下命令在 Linux 常驻主机运行，`state` 是含 `service/` 和 `seller.json` 的目录。把 `age` 接收者公钥和备份目录交给定时任务，离线保管解密密钥。

```bash
set -euo pipefail
umask 077
stage=$(mktemp -d)
trap 'rm -r -- "$stage"' EXIT
mkdir "$stage/service"
cp "$state/service/service.json" "$stage/service/"
cp "$state/seller.json" "$stage/"
sqlite3 "$state/service/orders.sqlite" ".backup '$stage/service/orders.sqlite'"
test "$(sqlite3 "$stage/service/orders.sqlite" 'PRAGMA integrity_check')" = ok
archive="$backup_dir/fixed-release-$(date -u +%Y%m%dT%H%M%SZ).tar.age"
tar -C "$stage" -cf - . | age -r "$backup_recipient" -o "$archive.partial"
mv -- "$archive.partial" "$archive"
```

备份示例适用于私有 R2 固定 Release。定期演练时，将备份解密到独立受限目录并核对订单数、核销数和密文清单摘要。R2 私有密文对象需要与订单状态保留相同的恢复周期。发生故障时先根据 `/health` 确定是数据库、R2 或 RPC 问题。若隧道入口不可达，检查常驻主机上的 Node、`cloudflared` 进程、DNS 和 Host 配置。恢复后先验证一笔已有订单可解密，再更新状态页。若必须回滚，保持一个写入实例，并使用恢复后的最新数据库，避免回退已发放的授权或换钥记录。

买家通知模板

> 固定 Release 授权服务暂时不可用。请保留读取密钥、订单文件和原付款交易哈希。请勿重复付款。我们将在状态页更新恢复进度。服务恢复后可用原钱包重新签名下载。若读取密钥丢失，可在页面签名查询订单并登记新读取密钥。待核验订单需要原付款交易哈希。

已核验订单最多允许三次换钥。服务使用同一笔订单和原 grant，原读取公钥失去该订单的下载权限。新密钥须先下载并重新载入。保留原读取密钥仍是恢复原 CypherOS 私密池余额的必要条件。

## 个人主页的私密付款解锁

独立 Node 实验提供 `/<inj1-address>` 地址形式的个人主页。作者先准备一份 JSON，包含个人显示名称、简介和可选的私有仓库列表、徽章列表（每个列表由字符串组成），以及原子单位字符串价格。下面使用虚构账号和本地模拟支付，个人主页地址由初始化时生成的独立作者测试钱包确定。

~~~powershell
$cli = 'web/experiments/suite-v5/cli.mjs'
$state = Join-Path $env:TEMP ('igit-private-profile-' + [guid]::NewGuid())
$content = $state + '.json'
'{"displayName":"Fictional developer","bio":"Private profile","repositories":["Private project"],"badges":["Private badge"],"amount":"1000000000000000000"}' | Set-Content $content -Encoding utf8
node $cli init-profile $state 47386 $content
node $cli serve (Join-Path $state 'service')
~~~

在浏览器打开初始化输出的主页地址，连接本地测试链 31337 的 EVM 钱包。生成并保存读取密钥文件，签名创建订单并下载订单 JSON。另一个终端可执行 `node $cli simulate $state <order.json>` 模拟经作者确认的付款。使用下单钱包及原读取密钥文件点击「签名读取主页」。重复访问无需重复支付，权益绑定固定主页摘要和读取公钥。主页资料全部加密，公开端点只给出地址、价格、密文承诺等发布信息。作者保存的 `seller.json` 包含内容密钥及签发密钥，须与服务目录隔离。服务在核销付款的同一 SQLite 事务内保存作者为买家公钥签发的密钥信封。

`init-profile` 可接收可选的第四个参数 `payment-config.json`，结构为已有 CypherOS 实验的 `{ payment, issuerKey, recipientScalars }`。订单使用独享的私密收款地址，卖家沿用 `settle-cypheros <seller.json> <order.json> <tx-hash> <output-index>` 核对真实到账后签发内容密钥信封。该配置只能用于独立测试，真实付款运行待单独验收。服务端的 CypherOS 签发凭证核销使用本地测试数据验证。

个人主页和仓库读取分别授权。主页地址和付款提示对访客可见。旧版链上的作者地址、仓库、徽章以及已有公开索引仍可查询。因此敏感个人资料应先在作者端加密并仅发布到私密资源。当前实验不接入默认 v3/v4 主页，也没有对公开数据迁移或对实际用户账号启用付费。

~~~powershell
$env:IGIT_V5_CHROMIUM = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
node --test web/experiments/suite-v5/paid-profile.test.mjs
~~~

在本机复看已经完成的订单时，打开 http://127.0.0.1:47388/，导入下列路径下的 buyer.json，然后点击「读取」和「下载」。该订单已付款，可重复下载。seller.json 仅供卖方工具读取。

~~~powershell
$lab = Join-Path $env:LOCALAPPDATA 'igit-v5-cypheros-testnet'
$run = (Get-Content -LiteralPath (Join-Path $lab 'active-delivery.txt') -Raw).Trim()
Join-Path $run 'buyer.json'
~~~

在隔离工作树根目录复读和复核。

~~~powershell
$cli = 'web/experiments/suite-v5/cli.mjs'
$order = Get-Content -LiteralPath (Join-Path $run 'order.json') -Raw | ConvertFrom-Json
$proof = Get-Content -LiteralPath (Join-Path $run 'delivery-evidence.json') -Raw | ConvertFrom-Json
node $cli settle-cypheros (Join-Path $run 'seller.json') (Join-Path $run 'order.json') $proof.transaction 0
node $cli read (Join-Path $run 'buyer.json') $order.resource (Join-Path $env:TEMP ('igit-v5-source-' + [guid]::NewGuid() + '.tar'))
node --test web/experiments/suite-v5/acceptance.test.mjs web/experiments/suite-v5/cypheros.test.mjs
~~~

## 私密订阅及仓库协作

订阅和协作使用独立回环实验配置及虚构数据。订阅买家签名下单，支付订单绑定作者签名的计划摘要（含价格、周期和资源）与购买钱包的 RSA 读取公钥。SQLite 在核销事务内延长有效期，重复凭证返回同一个 grant，不重复延长。未到期的续费从原到期时刻续算，过期后的续费从核销时间起算。到期停止发放读取凭证，新发布的更新使用独立内容密钥及当前有效读者的信封。旧版本只保留已下载副本，服务仅交付当前版本。

从工作树根目录运行，以下使用本地模拟付款。

~~~powershell
$cli = 'web/experiments/suite-v5/cli.mjs'
$state = Join-Path $env:TEMP ('igit-subscription-' + [guid]::NewGuid())
$terms = $state + '.terms.json'
$update = $state + '.update.json'
'{"title":"Fictional updates","amount":"1000000000000000000","durationMs":2592000000}' | Set-Content $terms -Encoding utf8
'{"title":"First update","text":"Private fictional update"}' | Set-Content $update -Encoding utf8
node $cli init-subscription $state 47390 $terms
node $cli serve (Join-Path $state 'service')
~~~

另一个终端执行 `node $cli publish-update $state $update` 发布更新。打开初始化给出的 /subscription 页面，连接链 31337 的本地测试钱包，生成并保存读取密钥并创建订单。下载订单文件后运行 `node $cli simulate $state <order.json>` 和 `node $cli fulfill-subscription $state`，再用同一钱包及读取密钥点击读取。新购买的授权与发布者封装分两步，可重试。发布更新时同时提交当前有效读者的信封，经密文读回校验、作者签名和版本冲突检查后原子替换当前版本。可选的 CypherOS 测试网配置与个人主页相同，付款确认后用原有 `settle-cypheros` 再运行 `fulfill-subscription`。

仓库协作实验采用独立的签名仓库标识。作者以钱包签名邀请和撤销已登记成员。每条记录在提交端使用独立 AES-GCM 密钥加密，由接收者签名绑定的 RSA 公钥分别封装。服务根据成员版本核对接收范围，防止撤权与提交同时发生时误发旧成员。

- 私密 Issue 与 PR 记录包含加密标题、正文、关联讨论和审查意见。成员只可读取有其信封且仍具团队权限的记录。
- 私密漏洞报告可由团队外的报告者提交给维护者并在同一私密会话回复，团队成员无法读取其他人的报告。
- 私密贡献奖励包含奖励金额、收款人提供的 CypherOS 私密收款地址、付款登记和收款人确认。只有维护者与对应贡献者可读，离开团队后仍可访问自己的奖励记录。

~~~powershell
$cli = 'web/experiments/suite-v5/cli.mjs'
$team = Join-Path $env:TEMP ('igit-workspace-' + [guid]::NewGuid())
node $cli init-workspace $team 47391 fictional-private
node $cli serve (Join-Path $team 'service')
~~~

打开返回的 /workspace/fictional-private 页面，使用本地测试链 31337 的 EVM 钱包登记。维护者账号和其读取密钥为 `$team/owner.json` 中的测试身份，仅在本机保存。维护者在页面或 CLI 通过 `workspace-member <owner.json> <resource> <wallet> invite|revoke` 管理团队。记录通过页面签名、加密后提交及读取。

原型的协作记录保存在 SQLite 中。链上及公共目录没有成员、讨论、报告或奖励记录，独立服务仍可看到成员与通信双方、记录类型和关联关系、时序与密文大小。已解密的副本无法追回。PR 当前验证讨论与审查记录的权限，代码分支引用、差异渲染、原生 Git 合并及仓库链上身份绑定待集成。贡献奖励中的交易登记和收款确认由当事人签名声明，真实付款及独立验款待联调。漏洞报告测试使用虚构的无害内容。订阅真实到账与真实浏览器钱包扩展、S3/R2 与公共 v5 Directory 也待独立联调。

~~~powershell
$env:IGIT_V5_CHROMIUM = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
node --test web/experiments/suite-v5/subscription-workspace.test.mjs
~~~

## pUSDC 私密赞赏

Suite v5 的独立回环页面按仓库发出赞赏订单。作者配置固定发布者和仓库，赞赏者在链 ID 1439 上签名确认订单金额，可用同一钱包签名查询自己的订单。服务为每单分配专属私密收款地址。卖家使用订单文件、交易哈希和输出索引验款，随后在 SQLite 核销。赞赏订单授予付款凭证，访问仓库仍走各自的只读授权流程。该页面仅供独立实验，订单和付款证据在服务端可见。

| 币种 | 测试网池 | 底层资产 | 底层资产精度 | 池报告精度 |
| --- | --- | --- | --- | --- |
| pUSDC | `0x27df839b6758cb657aedc6553f08c4f181040093` | `0x0c382e685bbeefe5d3d9c29e29e341fee8e84c5d` | 6 | 4 |
| WINJ | `0xf20176d743ea59b550219c4221a23820d3508297` | `0x0000000088827d2d103ee2d9a6b781773ae03ffb` | 18 | 4 |

两种精度都绑定在币种配置和新凭证里。订单和 UTXO 承诺用底层原子单位，pUSDC 的 `0.000001 USDC` 对应 `1`，`0.0001 USDC` 对应 `100`。现有 WINJ 凭证兼容原签名格式。核销按链、池和承诺去重，并限制每个订单只核销一次。相同订单重试返回同一凭证 ID。

2026-12-07 首轮检查核对了 CypherOS 池目录的资产映射，以及 Injective EVM 最终确认区块 `152116836` 中的两个精度。实验默认最低金额为 1 个 USDC 原子单位，首轮使用模拟回执和实际输出解密算法验证。

~~~powershell
$cli = 'web/experiments/suite-v5/cli.mjs'
$lab = Join-Path $env:LOCALAPPDATA 'igit-v5-cypheros-testnet'
$state = Join-Path $lab ('sponsor-' + [guid]::NewGuid())
# 用当前测试网最终确认区块替换 152116836，限定本次验款窗口。
node $cli init-sponsor $state 47392 fictional-repo 152116836 0.000001
node $cli serve (Join-Path $state 'service')
~~~

打开初始化输出的页面，用 Injective 测试网钱包签名创建订单并下载 JSON。在 CypherOS 测试网选择 pUSDC，向订单收款地址支付对应金额。交易最终确认后，在另一个终端运行以下命令，再回页面点击「查看我的订单」。`seller.json` 含发行者私钥和收款标量，只存放于回环服务目录之外。

~~~powershell
node $cli settle-cypheros (Join-Path $state 'seller.json') <order.json> <tx-hash> <output-index>
~~~

### 2026-12-07 pUSDC 真实测试网验收

隔离付款钱包收到 Circle Faucet 发放的 20 USDC。测试使用虚构仓库 `fictional-repo`，通过回环 Web 签名创建赞赏单，在 CypherOS 测试网存入并私密发送 `0.000001 USDC`。这是 6 位底层精度可表示的最小正金额，对应 1 个原子单位。入池和私密转账均成功。

| 项目 | 结果 |
| --- | --- |
| 网络 | Injective EVM 测试网，链 ID `1439` |
| Faucet 到账 | 区块 `152117339`，交易 `0x4626f76d58206aeee6b95be6076aaa7f7bb9db8db30b7147725ae465b8a2da90` |
| USDC 入池 | 区块 `152117968`，交易 `0x7c77f40eec76a39ce96b052b832afc499cbd4ef142f4fbdbe0d34a932eece819` |
| 私密赞赏 | 区块 `152118771`，交易 `0xff2facd9a5672003e697e356dace3fd9ce1a9b92810d6d2ea1f2e937e1f6bc2a` |
| 收款输出 | 日志索引 `32`，输出索引 `0`，承诺 `0x2c4555c690ec9aa5c291fdd8f7673d9f2a8a748ae0fc06c6a36b712d14cfcd6c` |

卖家验款程序读取最终确认的链上回执，解密 0 号输出并重算承诺，确认收款地址与 1 个原子单位均匹配订单。1 号输出验款被拒绝。CypherOS 公开索引返回相同的输出承诺。重复运行 `settle-cypheros` 返回同一凭证 ID。独立打开 SQLite 后确认该订单只有一条核销记录，使用付款钱包签名查询时，Web 显示「已核销」。

本次验收使用专用测试钱包和回环服务。正式仓库赞赏入口、自动核销、合约独立验款和收款方出池仍待验收。
