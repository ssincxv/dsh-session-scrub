# dsh-session-scrub-rc2

DeepSeek Harness 会话清理插件，基于 [zhangyuantong/dsh-session-scrub](https://github.com/zhangyuantong/dsh-session-scrub)，沿用 MIT 许可。1.5.0 支持 DSH 0.3.0-rc.2 至 rc.5 的默认 JSONL 存储。SQLite 和无法确认独立日志位置的会话会被拒绝。

## 安装与使用

在插件管理中选择 npm 官方源，输入 `dsh-session-scrub-rc2`。使用 rc.5 时如果仍显示旧版，请指定 `dsh-session-scrub-rc2@1.5.0`。原版 `dsh-session-scrub` 与本插件使用相同路由，不能同时启用。也可以下载 GitHub Release 的安装包，在本地安装。

```sh
dsh plugin --profile web add file:/path/to/dsh-session-scrub-rc2-1.5.0.tgz
```

桌面版请完全退出应用，再使用安装目录里的 `resources/runtime/cli/bin/dsh.cmd` 执行相同命令，将 profile 换成 `desktop`。重启后刷新页面。独立 CLI 需要 Node.js `^24.22.3 || >=26.13.1`。

1. 在侧边栏右键会话，选择「清理此会话…」和「预览范围」。
2. 核对会话 ID、子代理和专属定时任务。预览两分钟内有效。范围变化时重新预览。
3. 确认后，插件按父子顺序移动日志。父会话移动失败会保留其后代。缓存或工作区清理失败会单独提示。

插件只处理当前目标和预览中列出的子代理。登记在工作区、已归档、已置顶或已加载的子代理会保留。工作区登记无法确认时只处理直接选择的目标。插件检查发起请求的页面当前打开的会话以及本宿主的运行状态，无法检测所有其他进程中的操作。请先关闭同时使用相同数据目录的其他实例。

## 恢复与隐私

**清理会将日志移到本地恢复目录，仍会占用磁盘空间。** 恢复目录不会自动过期，可能含敏感会话内容和任务信息。插件仅清理本机，云端副本不受影响。

等附件处理结束，完全退出使用该目录的 Harness 实例。在源码或已解包的插件根目录执行以下命令，参数使用结果弹窗中的实际恢复目录。

```sh
node lib/restore.js "D:/example/scrub-recovery/<操作 ID>"
```

工具只移回本次实际备份的附件和会话目录。发现同名目标或链接时停止，不覆盖现有内容。多文件恢复不具备事务性。中断后检查已恢复文件，再处理剩余项。重启后可能需要重新登记工作区。工作区归属、置顶、归档、专属定时任务、浏览器草稿、投影缓存和临时文件不会自动恢复。可参考恢复目录的 `plan.json` 手动重建任务，该文件记录的是计划范围。

## 配置

在 profile 的 `cordis.patch.yml` 中覆盖以下默认值。升级后请检查旧配置，显式启用的附件回收仍会生效。

```yaml
- id: dsh-session-scrub
  config:
    attachmentSweep: false
    orphanSweep: false
    orphanMinimumAgeHours: 24
    draftGraceMinutes: 60
    sweepBudgetSeconds: 90
    diagnostics: false
```

- `orphanSweep` 开启后仅预览未登记候选数量。年龄从创建时间计算。缺少创建时间的会话不会入选。
- `attachmentSweep` 开启后仅检查被移走会话的结构化附件引用。保留其他会话引用的对象和保护期内的新对象。发现未知文件、缺失路径、读取失败或清单变化时停止回收。附件进入同一恢复目录。图片变体缓存由多个会话共享，插件保留该缓存。
- 时间预算覆盖读取、核对和移动阶段。同步系统调用无法强制中断，超时会在下一检查点停止，已移走的对象可从恢复目录取回。
- 暂存文件仅清理宿主提供的当前 spill 根目录内对应的子目录。工作区解绑依赖 Harness 的 `detachSession` 方法。

## 测试

运行 `npm test`。真实宿主测试需设置 `SCRUB_TEST_CLI` 为 DSH 的 JS 入口、`SCRUB_TEST_PACKAGE` 为本地 tgz 路径，可选 `SCRUB_TEST_NODE` 指定运行时。测试使用独立临时目录。

## English

Version 1.5.0 supports the default JSONL backend of DeepSeek Harness 0.3.0-rc.2 through rc.5. Install `dsh-session-scrub-rc2@1.5.0`, restart Harness, right-click a session and preview the IDs and exclusive tasks before confirming. Disable the upstream package first. Orphan detection is advisory only. Attachment reclaim defaults to off. Shared image caches are retained.

Logs and eligible attachments remain on disk under `scrub-recovery` until you manage them manually. Stop Harness and run `node lib/restore.js "<recovery directory>"` from the package directory. Restore refuses collisions. Workspace registration, task scheduling, browser drafts, cache and spill cleanup are not reversed. Avoid concurrent access by other instances.

## License

[MIT](LICENSE)
