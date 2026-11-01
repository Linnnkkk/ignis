# Vitreus 1.4.5 v63 CPU 优化验证

2026-11-01。用户反馈 v62 真实库明显更快后，继续做范围小的缓存/预读 CPU 优化。未访问真实笔记或账号。

## 实现

- ContentCache 成功 get 用 Map delete/set 更新访问顺序，淘汰时从最旧开始遇到首个未保留条目即停止。动态 retainWhile 每次重新判断，不移动被保护条目，保护解除后恢复原有年龄。has 不触碰顺序；pathUpdates、超预算条目行为和字节计数保留。
- 同毫秒内的访问现在按真实操作顺序判断 LRU，修正原时间戳相同会淘汰刚读取条目的边界。新增回归。
- MetadataCache 新增 iterateKeys，read-ahead 同步选择按需遍历；既有 keys() 快照 API 保留。该迭代内部没有 await 或元数据变更。最多选四篇、候选顺序、容量门槛、后台并发限制保留。
- 尚未处理稀疏文件夹必须全表搜索的问题；本轮没有引入目录索引。
- 暂不移除远程读取前 stat：它是当前可靠的目录类型检查，普通 GET 无法区分真实 HTML 文件和目录 HTML 索引。

## 基准

命令：node tools/webdav-cpu-performance-145.mjs。Node v22.20.0 arm64，5 轮交错 before/after，表内中位数。基线 git HEAD 56af8df 的 content-cache 源码与 v62 缓存实现一致；当前源码通过 data URL 加载执行。容量使用一字节条目隔离算法成本，填充时间不计入；不代表真实文件大小。

| 场景 | before | after |
| --- | ---: | ---: |
| 1 万缓存条目，500 次淘汰写入 | 50.411 ms | 0.225 ms |
| 5 万缓存条目，500 次淘汰写入 | 185.067 ms | 0.179 ms |
| 5 万缓存条目，前 100 条受保护，500 次淘汰 | 180.102 ms | 0.370 ms |
| 10 万元数据路径，1000 次取前四条的枚举 | 232.442 ms | 0.232 ms |

最后一行仅隔离 keys 数组复制与 Map 迭代，不是完整 readAhead 调用；完整候选顺序/提前停止由真实 createReadAhead 测试覆盖。retentionChecks 仅计 predicate 调用，基线短路比较使其不能代表完整 Map 遍历次数。时间含运行抖动；不推断真实启动整体提速比例。

## 验证

- 首轮 fs 274/275：旧扫描抑制测试监听 keys，而实现改用 iterateKeys。调整测试监听点后完整 shim 423/423、45 个文件通过，退出 0。
- 同毫秒 LRU、保留解除、淘汰不增加 pathUpdates、新预读不调用 snapshot keys、最多访问五个路径的回归均通过。
- v63 内嵌 ZIP 仅替换 shim，其他成员逐字节相同；Request body 与 proxy 补丁检查通过。
- clean 签名构建完成，artifact_source=metadata、sign_status=signed、errors=[]；HAP 内嵌 ZIP 与磁盘逐字节一致；modules.abc 包含 v63，内嵌 shim 对应模块含 ordered LRU 和 iterateKeys。HAP SHA256：06953cc16eac516e8dafa23aba23b4c4e61844348b9afca5eb95e20abfe9ed1f。
- 本轮没有修改服务端网络行为。未提交、推送或安装。
