# 0.3.2 特性展示

[← 特性展示](../README.md)

0.3.2 把启动页改得更开阔（决策 BR2），并修了两处会往主目录写文件的命令。

![Paco 0.3.2 启动页：无外框，鹦鹉、名字和关键信息](../../assets/paco-welcome.png)

## 启动页

- 去掉外框：左边是鹦鹉，旁边是名字、一句介绍和几条关键信息（model、config、project、loaded）；更多细节在 `/paco` 里。
- 下一步提示只在需要时出现，例如还没选模型、配置文件还没建、项目还没信任时。
- 去掉 Welcome back、ASSEMBLY/COMPOSITION/CONFIGURE 小标题、Rules + Skills + Extensions 示意图、身份行、重复的版本号、Tip 行和呼吸动效。
- 设计稿在 `scripts/probes/welcome-redesign-prototype.html`。

## 不再乱写主目录

- `paco --help` 在全新机器上不再建出 `~/.paco/state/auth.json` 和 `models-store.json`。
- 没设 `$VISUAL`/`$EDITOR` 时，`paco config` 直接报错，不再先建出 `~/.paco/paco.json`。
- `test/read-only-commands.test.mjs` 守着这两条：命令跑完，临时 HOME 里必须什么都没有。
