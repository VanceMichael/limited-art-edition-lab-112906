# 临展定制品序列号的有限版发售与返工

本项目的资料台提供演练使用的合成记录。源记录按各提供方原样保留。

使用 Node.js 22，无 npm 第三方依赖。执行 `npm test` 检查记录结构和资料接口，执行 `npm start` 在本地启动资料台。
默认监听本机 8090 端口，可用环境变量 `PORT` 改端口。向根路径或 `/records` 发送 GET 可查可用资料名称，`/records/<名称>` 返回该类原始记录的 JSON 数组。

## 来源记录

- `data/editions.json`。原作授权按 family 共用实体版额，eligible 为可用材料，limit 是最大正式件数。字段为 `id`, `family`, `format`, `limit`, `eligible`, `channel`。
- `data/impressions.json`。加工报单，serial 为可印在实物的编号，mark 是真实物理标记。字段为 `id`, `edition`, `serial`, `mark`, `material`, `kind`。`edition` 引用 `editions` 的记录标识。
- `data/sales.json`。卖出与修理送回的原始凭据。字段为 `id`, `print`, `channel`, `buyer`, `at`, `kind`。`print` 引用 `impressions` 的记录标识。
- `data/disposals.json`。负责方对所持旧物作废的证明与收件观察独立。字段为 `id`, `print`, `facility`, `event`, `at`。`print` 引用 `impressions` 的记录标识。

`id` 是资料台记录标识。业务系统的编号和回执序号按各来源声明的范围解释。
