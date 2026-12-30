# dgng-sources

**DGNG-TV 的采集源监控 + 订阅生成服务**：定时从公开社区清单抓取苹果 CMS 采集站 → 逐个探测可用性 → 输出一份订阅 JSON 和一个监控看板。

- 纯 Node.js（20+，零第三方依赖）+ GitHub Actions + GitHub Pages，**不需要服务器**
- 每 2 天自动检测一次（03:17 UTC / 北京时间 11:17，当月 1、3、5…31 日）
- 输出：
  - `docs/sources.json` — 给 DGNG 后台填的订阅地址
  - `docs/index.html` — 监控看板（在线 / 禁搜 / 离线、延迟、最近在线时间）
  - `docs/data/health.json` — 看板数据（完整明细）

## 部署（3 步）

1. 在 GitHub 新建一个 **public** 仓库（例如 `dgng-sources`），把本仓库内容推上去：

   ```bash
   git remote add origin https://github.com/<你的用户名>/dgng-sources.git
   git push -u origin main
   ```

   > 建议 public：GitHub Pages 免费版只支持 public 仓库，Actions 公开仓也不计分钟数。

2. **开启 Pages**：仓库 `Settings` → `Pages` → Source 选 `Deploy from a branch` → 分支 `main`、目录 `/docs` → Save。
   稍等 1–2 分钟，访问 `https://<你的用户名>.github.io/dgng-sources/` 查看看板。

3. **开启 Actions 写入权限**：`Settings` → `Actions` → `General` → `Workflow permissions` 选 `Read and write permissions` → Save。
   然后到 `Actions` → `Monitor sources` → `Run workflow` 手动跑一次（之后每 2 天自动跑一次）。

> 仓库刚推送时 `docs/data/health.json` 可能还是初始数据，手动跑一次后就是实时探测结果。

## 订阅地址

任选其一（内容相同，前两个国内更稳）：

```
https://<用户名>.github.io/dgng-sources/sources.json
https://cdn.jsdelivr.net/gh/<用户名>/dgng-sources@main/docs/sources.json
https://raw.githubusercontent.com/<用户名>/dgng-sources/main/docs/sources.json
```

填到 DGNG 后台「源订阅」即可（需要对应版本的 DGNG 支持；同步逻辑见 DGNG 项目）。

### 订阅 JSON 格式

```json
{
  "version": 1,
  "updatedAt": "2026-12-21T08:17:00.000Z",
  "stats": { "total": 78, "online": 42, "nosearch": 3, "offline": 33 },
  "sources": [
    {
      "key": "liangzi",
      "name": "量子资源",
      "api": "https://cj.lzcaiji.com/api.php/provide/vod",
      "detail": "https://cj.lzcaiji.com",
      "latencyMs": 210
    }
  ]
}
```

- `key`：稳定短标识（同一 API 地址不变则不变），DGNG 后台用它做源 ID
- 只收录「在线可搜」的源；按延迟优先，已订阅过的源有保留加权（延迟差 250ms 内不会被新源顶掉），最多 **24** 个
- 域名更换后 `api` 变化、`key` 会变成新值，DGNG 同步时会新增新源并自动禁用旧的

## 判定规则

探测请求：`{api}?ac=videolist&wd=三体&pg=1`（与 DGNG 搜索走同一个接口、同样的 UA 和参数）。

| 状态 | 条件 |
| --- | --- |
| `online` | HTTP 200，JSON 可解析，`list` 非空，且至少一条 `vod_play_url` 含 `.m3u8` |
| `nosearch` | 返回「暂不支持搜索」，但 `?ac=detail&pg=1` 仍能拿到列表（接口活着但搜不了，不进订阅） |
| `offline` | 超时 / 连不上 / 非 200 / 非 JSON / 空列表 / 无 m3u8（`error` 字段写明原因） |

单源超时 9 秒，探测并发 8。

## 候选源从哪来

每轮运行会合并两部分，并按 API 地址去重：

1. **`candidates.json`** — 手工维护的保底清单，加源/删源直接改这个文件
2. **社区清单**（自动抓取，失败自动回退到镜像）：
   - <https://zoe.im/tvbox/tvbox.json>（TVBox 配置，取 `type=1` 的苹果 CMS 源）
   - `WDXwang/maccms-source-checker` 的 `output/tvbox.json`
   - `mylazily/ziyuanzhan` 的 `docs/data/online.json`

## 本地运行

```bash
node scripts/monitor.mjs
```

生成/更新 `docs/sources.json`、`docs/data/health.json`、`data/state.json`（Keys 映射、连续失败次数、上次订阅列表）。`state.json` 需要随仓库提交，用来保持 key 稳定和连续失败计数。

看板本地预览：

```bash
python3 -m http.server 8080 -d docs
# 打开 http://localhost:8080/
```

## 目录结构

```
dgng-sources/
├── candidates.json              # 手工维护的候选源
├── data/state.json              # 运行状态（key 映射 / 连败 / 上次订阅）
├── scripts/monitor.mjs          # 抓取 + 探测 + 生成
├── docs/                        # GitHub Pages 根目录
│   ├── index.html               # 监控看板
│   ├── sources.json             # 订阅文件
│   └── data/health.json         # 看板数据
└── .github/workflows/monitor.yml
```

## 注意

- 只检测「接口能搜、结果里有 m3u8」，不检测具体 m3u8 的播放流畅度（DGNG 播放页自己会测速优选）。
- 社区清单可能失效或改路径（改了 `COMMUNITY_LISTS` 即可），`candidates.json` 永远兜底。
- 源站域名被污染/换域名时，健康探测只能帮你剔除失效项；恢复要靠新域名出现在社区清单或手工加入。
