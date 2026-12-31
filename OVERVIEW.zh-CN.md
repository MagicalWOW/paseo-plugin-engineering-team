# Paseo Engineers

## 插件功能

此插件定义可复用的专业角色，即工程师，并将其分配到 Paseo 项目，附带本地说明和持久记忆。已命名的角色可以在多个工作区中承担重复性工作。

每位工程师只定义一次，包括目标、说明，以及独立的 Agent Profile 或 provider、model、mode 和 thinking 设置。同一个角色在不同项目中可以表现不同，因为每个项目会补充自己的说明。例如，同一个检查角色可以在网页应用中检查无障碍问题，在 API 项目中关注破坏性变更，共用一份定义。

## 工作原理

### 角色与项目分配

打开“工程团队”，进入“项目”，为项目启用所需的工程师。展开一行可以添加针对该项目的说明，并选择该分配可以使用哪些持久记忆和技能。可以为单个项目关闭全局持久记忆，也可以将一位工程师标星，使其成为新工作区的默认角色。

### 跨会话的持久记忆

每位工程师保留两个范围的记录。全局范围保存适用于本机所有项目的通用方法。项目范围保存某一个代码库的本地约定和决策。新会话会收到该角色已启用的记录和决策，当两者不一致时，以项目记录为准。

每个范围都有一个 `memory.md` 文件记录事实，一个 `decisions.md` 文件记录选择及其原因。每个文件的上限是 200 行或 24,000 字节。文件超出上限时，可以请辅助代理进行记忆整理（dreaming）：在项目中使用 `/dream`，在全局范围使用 `/dream global`，也可以由系统自动整理。整理记录可以在日志（journal）中查看，也可以撤销。整理过程可能产生 provider 费用。

全局定义、持久记忆和技能存放在 `~/.paseo/paseo-engineers/`。记忆整理（dreaming）设置、状态和历史存放在 `~/.paseo/plugin-data/paseo-engineers/`。可以用 `PASEO_HOME`、`PASEO_ENGINEERS_DIR` 和 `PASEO_ENGINEERS_DATA_DIR` 更改这些位置。项目分配存放在 `.paseo/engineers.json`，项目持久记忆、决策和技能存放在 `.paseo/engineers/`。

### 技能

用 `/learn` 把重复性工作流存为技能。项目技能优先于全局工程师技能，全局工程师技能优先于共享技能。代理创建的共享技能需要先在“技能与整理”中审核并启用，其他工程师才能使用。插件自带一个可编辑的共享技能 `skill-creator`，对它的本地修改会被保留。

### 启动工程师并向其发送消息

在工作区中，打开撰写框上方的“工程师”，可以按公会筛选、切换到已打开的标签页，也可以在不发送消息的情况下启动一位工程师。工作区团队面板也支持直接发送消息。输入 `@reviewer Check the staged changes` 可以把任务发给该角色。首条消息会打开一个标签页，后续消息会发往该工作区中的活动标签页。

`/engineer` 按名称启动角色，例如 `/engineer reviewer`。只有当某个名称未被占用时，才能用 `/<slug>` 形式的短命令启动对应角色，例如 `/reviewer`。公会消息可以同时发给多位已启动的工程师，例如 `/guild qa Check the release candidate`，公会筛选可以限制显示的角色。

代理之间通过 `engineers_call` 互相调用。双方工作区必须属于已注册的 Paseo 项目，而且双方项目必须分配了同一位工程师。调用默认发送到活动标签页。只有需要单独的并行标签页时，才使用 `forceNew`。

在手机上，先在 New Workspace 中选择项目，再点按 What to launch 上方的“工程师”，选择已分配的工程师或“无（标准会话）”。该字段只在已分配工程师的项目中显示。

### 示例流程

1. 创建一位 Developer 和一位 Reviewer，分别设置各自的 Agent Profile 或 provider 和 model。
2. 在“工程团队”的“项目”下把两者分配到同一个项目，并为该代码库添加本地说明。
3. 将 Developer 标星，设为新工作区的默认角色，然后保存团队设置。
4. 为该项目打开工作区，发送 `@developer` 并写出修复需求。
5. 发送 `@reviewer` 并写出检查需求。
6. 在时间线中查看路由结果，并在已有标签页中继续工作。

## 设置

需要 Paseo 0.21.2 或更高版本，且已启用插件并配置好 agent provider 或 Agent Profile。插件不需要额外的服务、API 密钥或构建步骤，已在网页客户端和 Linux daemon 下测试。安装命令和评审示例见 [GitHub 上的 README](https://github.com/PressWOW/paseo-plugin-engineering-team)。插件界面跟随 Paseo 的应用语言设置，提供英文和简体中文。

更改说明、持久记忆或技能后，请打开新标签页，让新会话加载更改。不支持 system instruction 的 provider 会在首个请求开始后才收到角色设定；如果请求正在排队，provider 可能会在角色设定生效前先回复。

## 功能、设置、数据访问、权限和限制

- 插件读取 projects、workspaces、agent sessions、providers 和 profiles，可以在已连接的 daemon 上启动代理并向其发送消息。调用和记忆整理（dreaming）可能产生 provider 费用。
- Daemon 把全局角色、持久记忆和技能存放在 `~/.paseo/paseo-engineers/`。设置和变更历史存放在 `~/.paseo/plugin-data/paseo-engineers/`。全局角色不在多台主机之间同步。
- 项目分配和说明存放在 `.paseo/engineers.json`；项目持久记忆、决策和技能存放在 `.paseo/engineers/`。分享或提交前请先检查，这些内容可以引导代理行为。
- Paseo 把提示词和工具结果发送给已配置的 provider，其中可能包括角色和项目说明、团队名单、已启用的持久记忆和决策、技能描述和路径、代理读取的文件以及消息内容。请勿写入密钥或其他敏感信息。
- 可以按工程师和项目分别控制持久记忆和技能。重命名或删除可能留下旧名称的引用。
