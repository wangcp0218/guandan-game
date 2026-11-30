# OOWSP 部署运维手册（Runbook）

> 适用：生产服务器 `192.168.150.34`，systemd 服务 `oowsp`，程序目录 `/home/fes/oowsp`。
> 原则：**部署会重启服务，内存中的房间与进行中的牌局全部消失**。发布前确认没有进行中的牌局。

## 0. 服务器事实（2026-11-30 核对）

| 项 | 值 |
|---|---|
| 系统 | Debian 13 (trixie), x86_64 |
| 部署用户 | `fes`（在 `sudo` 组，**sudo 需密码**，无密码免密 `sudo -n` 不可用） |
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
SUDO_PASSWORD='Fes.123$' \
SSH_KEY_PATH="$HOME/.ssh/id_ed25519_oowsp_deploy" \
./deploy/deploy.sh
```

`deploy.sh` 会依次：
1. Preflight：`git diff --check` + 工作区干净校验；
2. **写 `.build-version` = 当前 git 短哈希**（修复版本号失真）；
3. 本地 `build -w server/client`（仅类型检查，产物不打包）；
4. 打包源码（排除 `node_modules/dist/.git/.env*/data`）并上传；
5. 服务器：清理 `._*` macOS 残留 → **备份 `data/` 到 `/home/fes/oowsp-data-backup-<ts>.tar.gz`** → 解包 → `npm install` → 真机 x86 构建；
6. `sudo -S systemctl restart oowsp`（`SUDO_PASSWORD` 经 stdin 传给 sudo，**不落盘、不进命令行**）；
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

- **服务器非 git 仓库**：无法保证"线上=某提交"。彻底方案是安装 git、把 `/home/fes/oowsp` 改为干净 clone + 部署时 `git fetch && git reset --hard`；本阶段未做（改造成本/风险较高）。
- **`fes` 无免密 sudo**：通过 `SUDO_PASSWORD` 解决；若要免交互 CI，可加 `/etc/sudoers.d/oowsp-deploy` 限定 `NOPASSWD: /usr/bin/systemctl restart oowsp`（需 root 谨慎操作并 `visudo -c` 校验）。
- **纯内存房间**：重启即丢进行中的牌局，属当前架构限制。
