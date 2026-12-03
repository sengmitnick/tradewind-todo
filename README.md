# 信风提醒

说「打开信风提醒」或「进入信风提醒」会进入同一个全屏首页，启动时也兼容「信封提醒」的转写。首页默认显示「待提醒」，从服务端读取当前账号的记录，等待时在页脚显示公司署名。预约成功后可以退出应用，到点仍会收到通知。

这是灵珠插件市场「信风推送」的接入示例。眼镜负责听懂事项和时间、展示提醒、让用户确认取消。灵珠工作流取得当前账号，再调用市场插件的工具。预约完成后，由信风服务按时投递。

## 用镜腿操作

打开应用时，首页标题下的进度线随首次读取显示。这时就可以滑动镜腿，每滑一次切换一个分类。读完后，首页显示所选分类的总数和第一条提醒。单击展开后，每滑一次翻一条。展开分类和返回时都使用本次已经读取的记录。

| 想做什么 | 镜腿操作 |
| --- | --- |
| 回看提醒 | 滑到「待提醒」「提醒记录」「已到点」或「全部提醒」，单击进入逐条浏览，再滑动翻看。 |
| 取消一条提醒 | 在「待提醒」中翻到目标，单击后页脚默认选中「保留提醒」。滑到「确认取消」再单击才会取消。 |
| 逐层返回 | 双击先收起语音面板。在取消确认时双击保留提醒，回到刚才那一条；在列表中双击回到原分类。 |
| 退出应用 | 在首页双击直接退出，首次读取期间也可以退出。 |

## 用语音操作

| 可以这样说 | 眼镜上的结果 |
| --- | --- |
| 「提醒我发资料」→「两分钟后」 | 屏幕询问时间，直接接着说即可。信息齐全后预约并显示回执。相对时间按当次输入换算为具体时刻。 |
| 「我今天还有哪些提醒？」 | 读取当前账号的待提醒事项，按预约时间排列。语音读出条数和第一条，可继续说「下一条」「读第三条」，或滑动镜腿逐条查看。 |
| 「看看所有提醒」「哪些已经到点了？」 | 可分别查看全部记录、已经到点的记录。每条保留真实投递状态，包括到点仍在排队的提醒。 |
| 「取消发资料的提醒」→「第二条」→「确认取消」 | 如有同名记录，先按时间区分。确认后仅取消选中的一条。也可在眼镜上选中并单击确认，或说「保留」。 |
| 「看看提醒记录」 | 可回看到了预约时间的记录和已经结束的预约，包括提前取消的提醒。云端已受理、投递失败和已取消会分开显示。 |

从眼镜桌面打开应用后，长按镜腿或说「乐奇」唤醒语音，再说事项和时间。首页变暗，前景面板随识别结果显示刚说出的文字。说完可以停顿或单击镜腿收音，双击可以取消；理解指令时保留最后一句。新建提醒全程使用语音。首次录音按眼镜提示授权。也可以先说「打开信风提醒」，看到首页后唤醒并说「十分钟后提醒我喝水」。

分享时可现场设置两条提醒，一条约两分钟后、一条约十分钟后。查询两条记录，取消较晚的一条，退出应用等待第一条实际通知。重新打开后查询提醒记录，即可看见两条各自的结果。

## 配置工作流与演示包

示例包含两部分。[眼镜应用包](tradewind-todo.aix) 可导入 AIUI Studio。[灵珠画布模板](workflow/blueprint.json) 提供节点、工具引用、参数和连线，供在自己的灵珠空间复建。模板里的 `YOUR_AIUI_AGENT_ID` 和 `YOUR_ROKID_DEVELOPER_SK` 由接入方在自己的工作流中填写。

需要两个不同的 ID。**AIUI 智能体 ID** 决定提醒以哪个眼镜应用的名义发送，填在灵珠工具的 `agentId`。**灵珠 Bot ID** 决定眼镜调用哪个后端，填在 AIUI 的 `workflowAgentId`。这两个字段都使用字符串。

本示例用当前 Rokid 账号标识来投递和查询本人的提醒。在 AIUI Studio 的应用资料里打开「权限依赖」，勾选「Rokid 账号信息」，用途可填「用于将提醒发送给当前账号，并查询和取消本人创建的提醒」。填写适用于该开发者服务的用户协议与隐私政策，保存后重新打包。Studio 会将协议保存到开发者账号的共用授权资料。手机提示三方服务授权时，由使用者在自己的 Rokid AI App 中确认。[Rokid 账号信息授权说明](https://open.rokid.com/aiui/guide/account/authorization?lang=zh-CN&version=0.20.0)

1. 在 AIUI Studio 创建自己的「信风提醒」项目，记下这个 AIUI 智能体 ID。通知以它的名义发到眼镜。在 Studio 项目设置的「意图描述」填写「用户说打开、进入或启动信风提醒（也可能转写为信封提醒）时，直接启动信风提醒智能体，进入全屏首页」。导入分享包时也要在新项目里设置此项。
2. 在自己的灵珠空间创建工作流，从插件市场选择张润胜发布的「信风推送」。按下方接线配置四个工具。通知来源使用上一步的 AIUI 智能体 ID，开发者 SK 填在私有节点中。发布工作流，在灵珠智能体编辑器中绑定它。回到「项目开发」，将鼠标移到智能体卡片上，点击插头图标「发布为 API」，记下这个智能体的 **灵珠 Bot ID**。[打开灵珠插件市场](https://rizon.rokid.com/explore/plugin)
3. 导入[公开分享包](tradewind-todo.aix)后，在 Studio 的 `lib/service-config.local.js` 填入灵珠 Bot ID 字符串。确认该智能体已绑定新版工作流后，将 `reminderWorkflowReady` 设为 `true`，然后打包保存。旧演示工作流可能将无法识别的输入走到预约分支，因此升级前保持开关关闭。
4. 用自己的 Rokid 账号打开应用，先问「我有哪些提醒」，确认显示提醒或真实空列表，再开始现场预约。SK 只保存在灵珠的私有参数中，眼镜用户无需微信登录。

只验证工作流可运行 `python3 -B -m unittest discover -s workflow`。开发眼镜应用还需要 Node.js 24 和 AIUI 的 `aix` 命令。在仓库根目录运行以下命令。

```sh
npm run config:init
# 在 src/lib/service-config.local.js 配置自己的工作流
npm test
npm run pack
npm run pack:public
```

`output/tradewind-todo.aix` 使用本地私有配置，适合自己导入 Studio。仓库根目录的 `tradewind-todo.aix` 从 Git 跟踪的应用源文件和空配置模板构建，适合分享。Git 会忽略本地配置和 `output/`。仓库及包文件沿用原英文名。

## 页面与工作流如何配合

```mermaid
flowchart TD
    A[开始 · USER_INPUT] --> B[get_account_info · 当前账号]
    B --> C[配置 agentId 和开发者 SK]
    C --> D[校验账号与解析提醒操作]
    D --> E{选择操作}
    E -->|prepare| P[prepareReminder · 领取编号]
    E -->|schedule| S[scheduleReminder · 预约]
    E -->|list| L[listReminders · 首次查询]
    E -->|listPage| N[listReminders · 带游标续页]
    E -->|cancel| X[cancelReminder · 取消选中提醒]
    P & S & L & N & X --> R[格式化工具结果]
    R --> F[汇总当前分支并返回文本]
    E -->|协议探针或无效输入| F
```

搭建时从「插件 → 信风推送」选择图中的工具。`listReminders` 放两次，首页查询省略 `cursor`，续页使用上一次返回的 `nextCursor`。两个节点都绑定当前账号；开发者 SK 填在这个工具的请求头参数。预约和取消节点同样绑定当前账号，并引用工作流私有配置里的开发者 SK。

在代码节点中分别使用[指令解析代码](workflow/dispatch.py)和[结果格式化代码](workflow/format_reply.py)。解析节点的 `question` 引用开始节点的 `USER_INPUT`，`accountId` 引用账号工具输出。选择器按解析节点的 `route` 分支，只有命中 `schedule` 和 `cancel` 才能分别进入预约和取消节点。探针和错误走默认分支，返回解析节点生成的 `reply`。

<details>
<summary>在自己的画布上逐个绑定工具参数</summary>

下表中的业务字段默认引用解析节点同名输出。`agentId` 和 `developerSk` 引用私有配置，`accountId` 是解析节点校验后的当前账号。

| 分支 | 市场工具的输入 | 结果格式化节点的输入 |
| --- | --- | --- |
| `prepare` | `agentId, operationId` | 设 `op=prepare`，绑定工具输出的 `requestId`。 |
| `schedule` | `agentId, developerSk, accountId, requestId, content, sendAt` | 设 `op=schedule`，绑定工具输出的 `id, status, sendAt, requestId`；`expectedRequestId` 绑定解析节点的原编号。 |
| `list` / `listPage` | `agentId, developerSk, accountId, limit, status`，仅续页绑定 `cursor` | 绑定工具输出的 `items, nextCursor`。把 `currentAccountId` 绑定到解析节点的 `accountId`，防止展示其他收件人的记录。 |
| `cancel` | `agentId, developerSk, accountId, id` | 设 `op=cancel`，绑定工具输出的 `id, status, sendAt`；`expectedId` 绑定原选中记录的 `id`。 |

各分支的 `reply` 接到「汇总当前分支的结果」。结束节点选择「返回文本」，绑定汇总结果到 `output`，正文填 `{{output}}`，开启流式输出。画布模板中的 `inputParameters` 保留了各引用的来源和类型。

</details>

在灵珠「试运行」里先输入 `查询`，检查返回协议标识。再输入 `{"op":"list","limit":1}`，打开执行记录，检查实际执行了市场的 `listReminders` 节点。即使当前账号没有提醒，也会返回 `items: []` 和空的 `nextCursor`。

接着在已绑定工作流的灵珠智能体「预览与调试」里发送同一条列表指令。最后在 AIUI Studio 模拟器打开应用，说「查看全部提醒」。用同一个 Rokid 账号核对一条已知提醒的内容和时间。首页提示「暂时读不到提醒」表示查询失败，只有工作流成功返回空列表时才能确认当前没有记录。

`pages/index/index` 是智能体全屏入口。系统语音负责打开应用；进入后，首页的语音识别通过内部 `action` 区分创建、查询和取消。语音使用 `content` 传事项，使用 `delaySeconds` 或带时区的 `sendAt` 传时间。「第二条」中的 `index` 从 1 开始，只对刚展示给当前用户的列表生效。确认取消前会重查同一条记录，已进入投递的提醒会显示最新状态。

应用通过 `invokeAgentApi` 调用灵珠。先以纯文本「查询」校验工作流版本，收到 `tradewind-reminders-v1` 后才发送 JSON 命令。工作流解析指令，校验当前账号，按 `op` 选择对应的市场工具。收件人以灵珠 `get_account_info` 取得的账号为准。协议探针在画布内返回。结束节点输出一行 `TRADEWIND_RESULT`，换行后接该分支的 JSON 结果。

| 命令 | 市场工具 | 应用传入 | 成功结果 |
| --- | --- | --- | --- |
| `prepare` | `prepareReminder` | 本次创建的 `operationId` | 插件签发的 `requestId` |
| `schedule` | `scheduleReminder` | `requestId, accountId, content, sendAt` | `id, status, sendAt, requestId` |
| `list` | `listReminders` | `accountId, limit`，翻页时附 `cursor` | `items, nextCursor` |
| `cancel` | `cancelReminder` | `accountId`、选中记录的 `id` | `id, status, sendAt` |

以「两分钟后提醒我喝水」为例，AIUI 先把相对时间换成带时区的发送时间，再分两次调用同一工作流。第一次走 `prepare`，取回并记住插件签发的 `requestId`；第二次走 `schedule`，带上这个编号、文案和原定时间。「我有哪些提醒」只走 `list`。取消则先定位原记录，等用户确认，再把它的 `id` 交给 `cancel`。

本次打开期间，应用在内存中按账号保留 `operationId`、插件签发的 `requestId` 和原定时间，切换页面或网络重试会沿用原预约。应用完全退出后会清空未完成的草稿。若上次提交时没有收到回执，重新打开后先查「全部提醒」核对，应用不会自动重发。列表和投递状态来自信风服务；工作流连接失败时页面显示错误。只有服务端返回 `cancelled` 才显示取消成功。
