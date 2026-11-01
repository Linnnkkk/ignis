# 1.4.5 v64 预读目录索引

2026-11-01，基线源码 fc243fd（v63），应用基线 cea9eb3。两者已本地提交、未推送。

MetadataCache 增加 parent -> ordered Set<path> 索引。populate 清空重建，set 仅新路径加入索引，更新保持顺序；delete/deleteSubtree/rename 统一通过 mutator 维护，重命名目标覆盖仍按原语义清除。索引只记路径，不缓存类型、大小、正文缓存或在途状态；每次选取仍实时判断 eligibility。

readAhead 先遍历当前文件夹，最多选四篇；不足时按全局原始插入顺序补其他文件夹路径。候选结果顺序与 v63 相同。metadata.keys() 快照接口保留，已有 watcher 不变。未改 readFile 网络行为、并发、容量或 stale-response pathUpdates。

## 合成测量

Node v22 arm64，五轮交错运行，每轮100次稀疏目录选择：全局 other/N.md 在前，local/one.md 最后，错过 local/missed.md。测量仅隔离候选枚举，不含网络/缓存填充/完整 Obsidian 启动。所有结果断言为 local/one.md,other/0.md,other/1.md,other/2.md。

| 条目 | 原先100次中位数 | 索引100次中位数 | 每次访问条目 |
| --- | ---: | ---: | --- |
| 10001 | 31.444 ms | 0.027 ms | 10001 -> 4 |
| 100001 | 309.569 ms | 0.060 ms | 100001 -> 4 |

取舍：额外 O(N) 路径引用及 O(目录数) Set/Map，并增加元数据写入维护。一次 populate 测量10001条4.97->6.75ms，100001条77.61->81.19ms；非重复中位数，仅参考，未测真实内存字节，不推断真实大库启动速度。无可用候选时全局 fallback 仍可能 O(N)。

## 正确性与构建

- 首轮 fs 276/276。
- 补充稀疏目录和重命名后真实 createReadAhead 选择测试后，完整 shim 425/425，45文件通过。
- 索引测试核对 populate、normalized set、同路径类型更新、delete、deleteSubtree、rename覆盖、重新populate，与 keys 按父目录过滤的结果逐项一致。
- 内嵌 ZIP 只替换 shim；其余成员逐字节一致，Request body / proxy 补丁检查通过。
- PC clean 构建 signed、artifact_source=metadata、errors=[]，25.12秒。未安装、推送。最终HAP核对记录在会话。
