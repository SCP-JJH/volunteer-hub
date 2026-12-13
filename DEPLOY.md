# 同心志愿 · 上线部署方案

适用版本：`volunteer-hub`（Node ≥ 22.5，零第三方依赖，SQLite 单文件存储）

---

## 一、部署形态

| 项 | 说明 |
|---|---|
| 运行方式 | 单进程 Node 服务，默认监听 `3000` |
| 依赖 | 无需 `npm install`，只用 Node 内置模块（`node:http`、`node:sqlite`、`node:crypto`） |
| 静态资源 | 由同一进程从 `public/` 目录提供，不需要单独配置 |
| 数据 | `data/volunteer.db`（含 `-wal`、`-shm` 两个伴随文件），全部业务数据都在这一个库里 |
| 会话 | 存在 `sessions` 表，Cookie 名 `sid`，HttpOnly + SameSite=Lax |
| 资源建议 | 1 万志愿者以内、日活几百：2 核 2G 单机足够 |

> `node:sqlite` 是 Node 22.5 起内置的模块。Node 版本低于 22.5 会直接启动失败，部署前先 `node -v` 确认。

---

## 二、上线前必须处理的安全项

演示数据里有三个写死的账号（`volunteer@demo.com`、`org@demo.com`，密码均 `123456`）。正式上线前必须处理：

```bash
# 1. 备份后清空演示库，从零开始
cd /srv/volunteer-hub
systemctl stop volunteer-hub
mv data data.demo.bak          # 保留一份演示数据做展示用
mkdir data                     # 空目录，首次启动会自动建表，且不写入演示数据
systemctl start volunteer-hub
```

注意：`db.js` 的演示数据只在 `users` 表为空时写入。生产环境如果想保留演示账号做体验入口，务必改密码：

```bash
# 用项目自带的 hashPassword 生成新口令（输出 salt:hash）
node -e "const {hashPassword}=require('./db.js');console.log(hashPassword('你的新密码'))"
```

拿到结果后更新账号：

```sql
UPDATE users SET password_hash = '粘贴上一步的输出' WHERE email = 'org@demo.com';
```

另外两条硬性要求：

- **不要把 `data/` 目录放进静态资源目录**，当前 `public/` 与 `data/` 是同级隔离的，不要合并。
- **必须走 HTTPS**。会话 Cookie 目前未设置 `Secure`；如果站点上了 HTTPS，建议在 `server.js` 的 `createSession` 里给 Cookie 追加 `; Secure`，同时把 `SameSite=Lax` 保持不变。

---

## 三、Linux 部署（推荐，systemd + Nginx）

### 1. 准备运行环境

```bash
# Debian/Ubuntu 安装 Node 22 LTS
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v          # 需 >= 22.5
```

### 2. 放置代码

```bash
sudo mkdir -p /srv/volunteer-hub
sudo cp -r ./volunteer-hub/* /srv/volunteer-hub/
sudo useradd -r -s /usr/sbin/nologin volunteer || true
sudo chown -R volunteer:volunteer /srv/volunteer-hub
```

### 3. 注册系统服务

`/etc/systemd/system/volunteer-hub.service`：

```ini
[Unit]
Description=Volunteer Hub
After=network.target

[Service]
Type=simple
User=volunteer
WorkingDirectory=/srv/volunteer-hub
Environment=NODE_ENV=production
Environment=PORT=3000
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=3
# 只允许写 data 目录
ReadWritePaths=/srv/volunteer-hub/data
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now volunteer-hub
sudo systemctl status volunteer-hub
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:3000/api/meta   # 期望 200
```

### 4. Nginx 反向代理 + 证书

`/etc/nginx/sites-available/volunteer-hub`：

```nginx
server {
    listen 80;
    server_name volunteer.example.com;

    client_max_body_size 2m;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 60s;
    }

    # 静态资源单独加缓存，Node 进程不必反复读盘
    location ~* \.(css|js|svg|png|ico)$ {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_cache_valid 200 7d;
        expires 7d;
        add_header Cache-Control "public, max-age=604800";
    }

    add_header X-Content-Type-Options nosniff always;
    add_header X-Frame-Options SAMEORIGIN always;
    add_header Referrer-Policy strict-origin-when-cross-origin always;
}
```

```bash
sudo ln -s /etc/nginx/sites-available/volunteer-hub /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx

# 签发证书（自动改写上面的 80 配置为 443）
sudo apt-get install -y certbot python3-certbot-nginx
sudo certbot --nginx -d volunteer.example.com
```

---

## 四、Windows 部署（本机 / 内网）

当前开发机就是 Windows，如果只是内网演示，用「任务计划程序」最省事。

### 方案 A：任务计划程序

1. 打开「任务计划程序」→ 创建任务
2. 常规：勾选「不管用户是否登录都要运行」
3. 触发器：新建 →「登录时」或「启动时」
4. 操作：启动程序
   - 程序：`C:\Program Files\nodejs\node.exe`
   - 参数：`server.js`
   - 起始于：`C:\Users\27122\Documents\Trae-CN\default\volunteer-hub`
5. 打开防火墙入站规则，放行 TCP 3000：

```powershell
New-NetFirewallRule -DisplayName "Volunteer Hub 3000" -Direction Inbound -Protocol TCP -LocalPort 3000 -Action Allow
```

### 方案 B：NSSM 注册为 Windows 服务（更稳，带自动重启）

```powershell
# 下载 nssm 后执行
nssm install VolunteerHub "C:\Program Files\nodejs\node.exe" "server.js"
nssm set VolunteerHub AppDirectory "C:\Users\27122\Documents\Trae-CN\default\volunteer-hub"
nssm set VolunteerHub AppEnvironmentExtra PORT=3000
nssm set VolunteerHub Start SERVICE_AUTO_START
nssm start VolunteerHub
```

### 内网 HTTPS

内网可跳过证书，但要让浏览器不报错，建议用 Caddy 反代（自动生成内部 CA 证书）：

```
volunteer.example.internal {
    reverse_proxy 127.0.0.1:3000
}
```

---

## 五、数据备份与恢复

SQLite 开了 WAL 模式，**不能直接复制 `.db` 文件**（可能漏掉未 checkpoint 的 WAL 数据），要用官方 backup 通道。

### Linux / 有 sqlite3 CLI

```bash
sqlite3 /srv/volunteer-hub/data/volunteer.db ".backup '/var/backups/volunteer-$(date +%F-%H%M).db'"
```

### 没有 sqlite3 时用 Node 自带 API

```bash
node -e "
const { DatabaseSync } = require('node:sqlite');
const src = new DatabaseSync('data/volunteer.db', { readOnly: true });
require('fs').mkdirSync('../backups', { recursive: true });
src.exec(\"VACUUM INTO '../backups/volunteer-' + new Date().toISOString().slice(0,10) + '.db'\");
console.log('backup done');
"
```

### 定时任务

```bash
# 每天 03:10 备份，保留 14 天
10 3 * * * cd /srv/volunteer-hub && sqlite3 data/volunteer.db ".backup '/var/backups/volunteer-$(date +\%F).db'" && find /var/backups -name 'volunteer-*.db' -mtime +14 -delete
```

Windows：

```powershell
schtasks /create /tn "VolunteerHubBackup" /tr "powershell -c \"node -e `\"...`\"\"" /sc daily /st 03:10
```

### 恢复

```bash
systemctl stop volunteer-hub
cp /var/backups/volunteer-2026-12-01.db data/volunteer.db
rm -f data/volunteer.db-wal data/volunteer.db-shm   # 旧 WAL 必须清掉
systemctl start volunteer-hub
```

---

## 六、发布新版本

```bash
cd /srv/volunteer-hub
systemctl stop volunteer-hub
sqlite3 data/volunteer.db ".backup '/var/backups/pre-release-$(date +%F-%H%M).db'"
# 覆盖 server.js / db.js / matching.js / public/
systemctl start volunteer-hub
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:3000/api/meta
```

表结构变更都是 `CREATE TABLE IF NOT EXISTS`，服务启动时自动补齐，不需要单独跑迁移脚本。但涉及**字段改名或新增列**时，仍然要先备份再改，SQLite 的 `ALTER TABLE` 能力有限。

---

## 七、健康检查与日志

```bash
# 存活探针（未登录也返回 200）
curl -s http://127.0.0.1:3000/api/meta

# 日志
journalctl -u volunteer-hub -f
journalctl -u volunteer-hub --since "1 hour ago" | grep "\[server\]"
```

服务端只把未捕获异常打到 stderr（前缀 `[server]`），业务错误以 JSON 返回给前端。建议接入 UptimeRobot / 自建 cron 探活，5 分钟一次，连续两次失败告警。

关键监控项：

- 进程是否存活、`/api/meta` 是否 200
- `data/` 目录磁盘占用（SQLite 只增不减，需定期 `VACUUM`）
- 登录失败次数（判断是否被撞库）

月度维护：

```bash
sqlite3 data/volunteer.db "VACUUM; ANALYZE;"
```

---

## 八、性能与扩展路径

当前架构的天花板很明确：

| 瓶颈 | 现状 | 何时需要处理 |
|---|---|---|
| 单写者 | SQLite WAL 允许并发读，但写是串行的 | 同时在线写操作 > 50 QPS 时 |
| 单实例 | 会话和 SQLite 都在本地，不能水平扩到多台 | 单机 CPU 持续 > 70% |
| 无缓存 | 每个请求都查库 | 项目列表 QPS 上千时 |
| 无全文索引 | `LIKE %关键词%` 全表扫 | 项目数 > 5 万条时 |

升级到 PostgreSQL 的改动点（约半天工作量）：

1. 替换 `db.js`：`DatabaseSync` → `pg.Pool`，SQL 里的 `?` 占位符改成 `$1, $2`，`INSERT OR IGNORE` 改成 `ON CONFLICT DO NOTHING`
2. `AUTOINCREMENT` → `SERIAL` / `IDENTITY`，`lastInsertRowid` → `RETURNING id`
3. 所有 handler 改成 `async/await` 查询（`node:sqlite` 是同步 API，`pg` 是异步）
4. 会话表可保留，或换成 Redis

按当前数据量，这些都不急，先把 HTTPS、备份和演示账号处理掉。

---

## 九、常见故障

| 现象 | 原因 | 处理 |
|---|---|---|
| 启动报 `Cannot find module 'node:sqlite'` | Node 版本 < 22.5 | 升级到 Node 22 LTS 以上 |
| 端口占用 `EADDRINUSE` | 已有实例在跑 | `netstat -ano \| findstr :3000` 找到 PID 后结束 |
| 写入报 `database is locked` | 有长事务或外部进程占着库 | 确认只有一个服务实例；删掉残留 `-wal` 前先停服 |
| 登录成功但刷新即掉线 | 反向代理没转发 Cookie / 站点协议不一致 | 检查 `proxy_set_header Host` 和 HTTPS 配置 |
| 页面能开但接口全 401 | 反向代理把 `/api` 也当成静态资源缓存了 | 缓存规则排除 `/api` |
| 打印证书是空白页 | 浏览器拦截了打印样式 | 确认走 `@media print`，Chrome 里按 Ctrl+P 预览 |

---

## 十、上线检查清单

- [ ] Node 版本 ≥ 22.5，`/api/meta` 返回 200
- [ ] 演示账号已改密码或已清空演示库
- [ ] `data/` 不在静态资源目录内
- [ ] 已配置 HTTPS，Cookie 追加 `Secure`
- [ ] 进程守护已生效（systemd / NSSM），重启机器能自动拉起
- [ ] 每日备份任务已跑通，并**实际恢复过一次**
- [ ] 防火墙只开放 80/443，3000 不对外
- [ ] 日志可查，保留周期 ≥ 7 天
- [ ] 冒烟路径走通：注册 → 报名 → 审核 → 签到签退 → 证书 → 消息中心
