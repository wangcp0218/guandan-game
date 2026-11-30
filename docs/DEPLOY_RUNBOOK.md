# OOWSP 部署运维手册（Runbook）

> 适用：生产服务器 `192.168.150.34`，systemd 服务 `oowsp`，程序目录 `/home/fes/oowsp`。
> 原则：**部署会重启服务，内存中的房间与进行中的牌局全部消失**。发布前确认没有进行中的牌局。

## 0. 服务器事实（2026-11-30 核对）

| 项 | 值 |
|---|---|
| 系统 | Debian 13 (trixie), x86_64 |
| 部署用户 | `fes`（`sudo` 组；**已配置限定免密**：`/etc/sudoers.d/oowsp-deploy` 仅允许 oowsp 的 `systemctl restart/start/stop/is-active/status` 免密，`sudo -n systemctl is-active oowsp` 已验证） |
| Node / npm | v24.21.0 / 11.19.0 |
| git | **未安装**（服务器端只能源码 tar 部署，不能 git checkout） |
| 程序目录 | `/home/fes/oowsp`（**不是 git 仓库**，为解包目录） |
| 服务 | `oowsp.service` → `/usr/bin/node server/dist/server/src/index.js`，端口 3000 |
| 反代 | nginx 80 → 静态 `client/dist` + `/socket.io` → 127.0.0.1:3000 |
| 数据 | `/home/fes/oowsp/data/{users,records}.json`（部署包排除，不被覆盖） |

## 1. 部署前置：SSH 免密 key

`deploy/deploy.sh` 走 `BatchMode`（只认 SSH key）。本项目已为 `fes` 安装部署专用公钥：

- 本地私钥：`~/.ssh/id_ed25519_oowsp_deploy`
- 服务器：`/home/fes/.ssh/authorized_keys`（对应公钥）
- 验证：`ssh -i ~/.ssh/id_ed25519_oowsp_deploy -o BatchMode=yes fes@192.168.150.34 whoami`

> 该 key 可随时从服务器 `authorized_keys` 删除以撤销。

## 2. 一键部署（推荐）

```bash
cd /Users/wangcp/Downloads/game-gd
# 必须在 main（或要发布的分支）且工作区干净
git status --short --branch
SSH_KEY_PATH="$HOME/.ssh/id_ed25519_oowsp_deploy" \
./deploy/deploy.sh
```

> `fes` 已配置 oowsp 相关 systemctl 的免密 sudo，故无需 `SUDO_PASSWORD`。若换到没有免密 sudo 的账户，可再加 `SUDO_PASSWORD='...'`（经 stdin 传给 `sudo -S`，不落盘/不进命令行）。

`deploy.sh` 会依次：
1. Preflight：`git diff --check` + 工作区干净校验；
2. **写 `.build-version` = 当前 git 短哈希**（修复版本号失真）；
3. 本地 `build -w server/client`（仅类型检查，产物不打包）；
4. 打包源码（排除 `node_modules/dist/.git/.env*/data`）并上传；
5. 服务器：清理 `._*` macOS 残留 → **备份 `data/` 到 `/home/fes/oowsp-data-backup-<ts>.tar.gz`** → 解包 → `npm install` → 真机 x86 构建；
6. `sudo -n systemctl restart oowsp`（`fes` 已免密；无免密时可用 `SUDO_PASSWORD` 经 stdin 传给 `sudo -S`，**不落盘、不进命令行**）；
7. 验证 `systemctl is-active` + `HTTP 200` + 打印部署版本。

> 注意：第 5 步在真机重建 dist；本机构建只是为了提前 type-check（本地 arm64 与服务器 x86 不能互用产物）。

## 3. 手工部署（脚本不可用时）

见 `DEPLOYMENT_GUIDE.md` 第 10 节；关键点：
- `tar` 必须排除 `node_modules dist .git .env .env.* data`；
- 服务器 `npm install && npm run build -w server && npm run build -w client`；
- `echo 'Fes.123$' | sudo -S systemctl restart oowsp`。

## 4. 部署后检查

```bash
ssh -i ~/.ssh/id_ed25519_oowsp_deploy fes@192.168.150.34 \
  "systemctl is-active oowsp; cat /home/fes/oowsp/.build-version; curl -s -o /dev/null -w 'HTTP %{http_code}\n' http://127.0.0.1/"
```

浏览器强刷（`Cmd+Shift+R`）后：
- 大厅「版本」应与 `.build-version` 一致（此前长期显示 `f262529`，实际代码是 `e321d28`——本次已修复）；
- 登录、建房（自动补 AI）、出牌/过牌轮转、观战、复盘正常；
- **打一局到结算后**：`/home/fes/oowsp/data/records.json` 应新增一条；`users.json` 对应用户 `level` 上升（只升不降）。

## 5. 数据保护

- 部署包**排除 `data/`**，正常部署不覆盖用户与战绩。
- 部署脚本重启前会自动 `tar czf /home/fes/oowsp-data-backup-<ts>.tar.gz data`。
- 手动额外备份：
  ```bash
  ssh -i ~/.ssh/id_ed25519_oowsp_deploy fes@192.168.150.34 \
    'cd /home/fes/oowsp && tar czf /home/fes/oowsp-data-backup-manual-$(date +%Y%m%d-%H%M%S).tar.gz data'
  ```

## 6. 回滚

**代码回滚（推荐 git revert）**：`git revert <提交>` → 重新部署。

**快速回滚到部署前源码**（部署前先做一次源码快照更稳）：
```bash
# 部署前（root 或 fes 均可）
cd /home/fes && tar czf /home/fes/oowsp-backups/pre-deploy-$(date +%Y%m%d-%H%M%S).tar.gz \
  --exclude='oowsp/node_modules' --exclude='oowsp/data' oowsp
# 回滚时解回并重建
```

## 7. 一次性清理：线上残留旧源文件

> 状态：**已于 2026-11-30 执行完成**——3 个文件已备份到 `/home/fes/oowsp-backups/stale-src-20261130-133352.tar.gz` 后删除，`npm run build -w server` 原地重建通过，**未重启服务**（运行中的 dist 本就不含这些文件，无功能变化），数据完好。以下命令保留备查。

服务器 `/home/fes/oowsp` 曾经历多次 tar 覆盖部署，`server/src` 里残留了 main 分支没有的旧文件（当前可编译、属惰性，但建议清理）：
- `server/src/db/replays.ts`
- `server/src/env.ts`
- `server/src/engine/replays.test.ts`

清理（先备份再删，避免误伤）：
```bash
ssh -i ~/.ssh/id_ed25519_oowsp_deploy fes@192.168.150.34 'set -e
  cd /home/fes/oowsp
  tar czf /home/fes/oowsp-backups/stale-src-$(date +%Y%m%d-%H%M%S).tar.gz \
    server/src/db/replays.ts server/src/env.ts server/src/engine/replays.test.ts 2>/dev/null || true
  find server/src shared client/src -type f -name "._*" -delete
  rm -f server/src/db/replays.ts server/src/env.ts server/src/engine/replays.test.ts
  echo cleaned'
```
删除后需重新 `npm run build -w server` 并重启（或合并到下次部署，`deploy.sh` 已自动清理 `._*`）。

## 8. 已知边界 / 后续改进（P1+）

- **`fes` 免密 sudo**：已解决。`/etc/sudoers.d/oowsp-deploy` 仅授权 oowsp 的 systemctl 命令（`visudo -c` 校验通过），`deploy.sh` 无需再传 `SUDO_PASSWORD`。
- **纯内存房间**：重启即丢进行中的牌局，属当前架构限制。

## 9. AI 教练（服务器端页面）

大厅右上「AI 教练」入口 → `/coach` 页面。点击后由**服务器**读取最近对局汇总（`data/records.json`）与 AI 决策明细（`data/ai-decisions.jsonl`），发给云端模型（HWCloud）分析，结果显示在页面并可下载；同时存档到 `data/coach-reports/`。**开发机不参与运行。**

`.env.production` 配置：
- `COACH_TOKEN`：访问口令（**必填，未设置则功能禁用**）。
- `COACH_MODEL`：默认取 `HWCLOUD_MODEL`（否则 `HW_AI_MODEL`）。
- `COACH_MAX_GAMES`(默认 30) / `COACH_MAX_DECISIONS`(默认 120)：单次取样上限。
- `COACH_COOLDOWN_SEC`(默认 60)：同一用户调用冷却。
- `COACH_TIMEOUT_MS`(默认 60000) / `COACH_MAX_OUTPUT_TOKENS`(默认 4096)。
- 复用 `HWCLOUD_BASE_URL` / `HWCLOUD_API_KEY`（或 `COACH_BASE_URL` / `COACH_API_KEY` 覆盖）。
- 教练页也可**按次指定** 模型 URL / API Key / 模型名（默认 HW 那套；API Key 留空=用服务器默认，避免把服务器密钥下发到浏览器）。

依赖 `data/ai-decisions.jsonl`（由「AI 难度+数据记录」PR 引入）。注意此功能会产生云端调用费用，已内置口令 + 限流。

### 8.1 「服务器改 git 干净部署」评估（P1，结论：暂缓）

目标：让"线上 = 某提交"可证明、消除 tar 覆盖残留。评估结果：

| 维度 | 现状（源码 tar + 版本戳） | 改为 git clone 部署 |
|---|---|---|
| 可追溯性 | 依赖 `.build-version` 戳（已修复不再失真） | 可直接 `git rev-parse`，强一致 |
| 残留文件 | tar 覆盖不删旧文件（本次已手工清理，脚本清 `._*`） | `git reset --hard` 自动清理 |
| 前置改造 | 无 | 服务器需 **安装 git**（当前未装）、`/home/fes/oowsp` 迁移为 clone、分离 `data/` 与 `.env.production`、调整 systemd 与部署脚本 |
| 风险 | 低 | 中：迁移/权限/环境文件分离若处理不当会影响现网 |
| 结论 | **保留** | **暂缓**，建议作为独立任务、单独维护窗口实施 |

建议实施方案（未来）：`apt-get install -y git` → 将 `/home/fes/oowsp` 数据(`data/`)与环境(`.env.production`)移到仓库外 → `git clone <repo> /home/fes/oowsp-app` 软链或改 systemd `WorkingDirectory` → 部署改为 `git fetch && git reset --hard && npm ci && build && restart`。完成后可删除 `deploy.sh` 的 tar 逻辑。
