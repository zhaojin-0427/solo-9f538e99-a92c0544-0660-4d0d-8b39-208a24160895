# 风铃工坊 · 管状风铃调音页

Flask + SQLite 的风铃调音小工具。工匠录入一组（至多 8 根）管的实测长度
（mm）、基频（Hz）、允许再截的毫米数，以及等量声部相对基准管的频率比与容差
（Hz），页面给出「各声部都在容差内、且总截量最小的整毫米截管方案」。两个页面
（A / B）可以同时各自报不同的管。

## 快速启动（Docker Compose）

```bash
docker compose up --build
# 打开 http://localhost:8000/         （页 A）
#            http://localhost:8000/bench/B  （页 B）
#            http://localhost:8000/suggestions  （两页对照）
#            http://localhost:8000/decay  （余音对照：软吊 vs 实挂）
```

SQLite 文件落在 compose 命名卷 `windchime-data` 内（容器内
`/data/windchime.sqlite3`），重建容器不丢数据。

## 不用 Docker（本机）

```bash
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements-dev.txt
FLASK_APP=run.py flask run          # 或 WINDCHIME_DB=/tmp/wc.sqlite3 gunicorn wsgi:app
python3 -m pytest -q
```

环境变量：`WINDCHIME_DB`（SQLite 路径）、`WINDCHIME_SECRET`（Flask secret）。

## 物理与算法

- 截后估计频率：`f(cut) = 实测基频 × (原长 / (原长 - cut))²`，cut 取整毫米，
  范围 `0 .. 可再截毫米数`。
- 目标频率：`基准管实测基频 × 声部频率比`，声部容差为 ±Hz。
- 每个声部分到一根不同的管；基准声部（频率比 1）由基准管占据，基准管不截短。
- 在各声部都进容差的配对方案里取总截量最小者；每对（声部, 管）只取「能进容差
  的最小截量」，再用带剪枝的穷举（n ≤ 8）求全局最小。
- 换基准管 = 重新选参考频率并整表重算；页面上的「试算（不保存）」可以即时对比。

## 锁定

- 锁定按「实测长度 + 基频」认定某根管，绑定到一个声部；每个声部至多锁一根，
  同一根管不能被两个声部锁。
- 锁定管不得再截（截量固定 0），也不得换到别的声部。
- 锁定行保存锁定当代的实测值；之后若实测被改动、管被删、声部被删，锁定即视为
  **失效**：页面保留最新实测与锁定，报「没法配齐」并**撤下原截管建议**，不猜测。
- 「按最新实测与锁定重排」始终使用最新实测与全部锁定求新方案；无解时同样保留
  实测与锁定、撤下建议，不作部分截管。

## 余音对照（软吊 vs 实挂）

顶栏「余音对照」进入 `/decay`，帮师傅核实**实挂是否让风铃管更早没声**。
选一根管，分别载入它的软吊、实挂单敲录音，在波形上点出敲击时刻。
**录音全程留在本页内存**（`URL.createObjectURL` + 解码样本），不上传、不落库；
刷新或离开页面即清空。服务端只出静态页，没有任何接收音频的 POST 路由。

### 录音约束与分析口径

- 每段限 **30 秒内的 16 位单声道 PCM WAV**；非 PCM、立体声、非 16 位、超时长
  一律在载入时拒收并提示重录（`decay-core.js` 的 `parseWav`）。
- **底噪**：击前 200 ms 的 RMS；**衰减线**：击后首 40 ms 的 RMS ÷ 10。
- 击前不足 200 ms、击后不足 40 ms（缺段），或衰减线不高于底噪三倍
  （弱敲/底噪过高），该段不出证据、提示重录。
- 自敲击起每 **20 ms 一窗**（只数完整窗，末端不足一窗的零头不计）；
  **五个连续完整窗** RMS 均低于衰减线，才以首窗起点为余音结束，计时从敲击开始。
- 片尾未证实结束时只报**时长下界**：末尾不足五窗的连续低声只算到其起点；
  末窗仍高于线时，下界算到最后完整窗之后（下一窗起点）。

### 判定与交互

- 师傅填「实挂至少短多少 ms 才算压短」。两段都证实结束就直接比时长；
  只有下界时按保守口径：下界差仍达阈值才敢判压短，否则报「证据不足」并
  **点名哪一段要补录**（软吊/实挂/两段）。完整矩阵见 `compareVerdict`。
- 改一段的敲击点会**立即撤下该段证据与总判定**，另一段结果保留、照常回听。
- 可「标记后立即重算」（默认），也可关掉自动、确认新标记后点「立即重算」。
- 每段提供「跳到敲击点」「跳到结束点/下界」，便于跳听核对。

### 前端结构与演示数据

- `app/static/js/decay-core.js`：无 DOM 依赖的纯分析核心（UMD，浏览器挂
  `window.DecayCore`，Node 可直接 require），WAV 解析/RMS/滑窗/判定都在这里。
- `app/static/js/decay-app.js`：页面状态机、波形绘制、标记与跳听。
- `scripts/make_demo_wavs.py`：只用标准库生成四段演示 WAV 到指定目录——
  `soft.wav`（长余音）、`hard.wav`（短余音）、`hard_truncated.wav`（试截尾，
  只能给下界）、`weak_strike.wav`（底噪过高，过不了三倍门限）。

  ```bash
  python3 -I scripts/make_demo_wavs.py /tmp/decay-demo
  ```

## 页面与接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/bench/<A\|B>` | 录入表 + 当前建议 |
| POST | `/bench/<A\|B>/solve` | 保存最新实测，按锁定求解并存档 |
| POST | `/bench/<A\|B>/action` | `solve` / `lock:<行>` / `unlock:<行>` |
| POST | `/bench/<A\|B>/preview` | 试算（JSON，不落库） |
| POST | `/bench/<A\|B>/reset` | 清空该页 |
| GET | `/suggestions` | 两页对照 |
| GET | `/decay` | 余音对照页（录音在浏览器本地分析，无对应 POST） |
| GET | `/api/pages/<A\|B>` | 该页实测、声部、锁定、最新建议（JSON） |
| GET | `/healthz` | 健康检查 |

## 测试

```bash
python3 -m pytest -q                                   # 35 个 Python 用例
node --test tests/decay/test-decay-core.mjs \
            tests/decay/test-decay-app-dom.mjs         # 17 个 JS 用例（无需浏览器）
```

- `tests/test_solver.py`：公式、最小总截量、换基准、锁定冻结/越界、无解空方案、
  输入校验，以及 200 组随机数据与暴力穷举对照。
- `tests/test_routes.py`：两页独立、锁定只能一格一管/一管一处、失效锁定撤建议、
  无解保留数据、换基准重算、试算不落库、清页不波及他页、超 8 根拒绝等。
- `tests/test_decay_routes.py`：`/decay` 渲染、顶栏入口、静态 JS 可达、
  无服务端 POST 分析路由（405）。
- `tests/decay/test-decay-core.mjs`：WAV 合规校验、缺段/弱敲门限、五窗结束、
  下界（含末尾连续低窗与零头不计）、判定矩阵全覆盖，并直接消费演示 WAV 做端到端。
- `tests/decay/test-decay-app-dom.mjs`：手写最小 DOM 桩跑页面状态机——
  载入→标定→自动重算→压短判定、改标记撤证据、手动重算、高底噪报错、
  畸形 WAV 拒收、跳听定位。

## 已知待补

- 演示用 gunicorn 起 2 worker；SQLite 无并发写入锁优化，仅适合作坊内小规模演示。
  生产前建议换 Postgres 或给写入加串行化。
- 没有用户/权限体系，两页共享同一实例，谁都能改；`run` 表只存每次求解的存档
  （含失败记录），但界面上没有历史浏览/审计页。
- 频率规律只按平方反比估算，不建模管径、壁厚、端部效应；靠容差吸收这部分误差。
- 未做导出（CSV/打印）；浏览器端只做了「试算」即时反馈，重试算仍靠服务端校验。
- 余音对照的分析全在浏览器：换浏览器/刷新即清空，不存证据、不做跨会话留档；
  目前只收 16 位单声道 PCM WAV，未接麦克风直录（需先在外部录好再载入）。
  前端 JS 用 Node 测试与 DOM 桩覆盖，未在真实浏览器/触屏上人工点测；
  波形用峰值包络简绘，未做缩放/拖动，长录音靠「跳到敲击点/结束点」核对。
- 未在本环境实际执行 `docker compose up`（此环境无 Docker），但同一镜像命令
  （gunicorn + `/data` 卷路径）已用本机 gunicorn 实测跑通，`/decay` 与静态 JS
  均返回 200。
