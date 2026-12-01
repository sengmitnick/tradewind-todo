# 信风待办

打开眼镜上的「信风待办」，单击预约「30 秒后把分享资料发给大家」，看到「提醒已预约」后退出应用。到点会收到来自该智能体的纯文本通知。滑动镜腿可以切换待办。语音打开页面时也可传自定义事项和时间。

## 分享前配置

1. 在 AIUI Studio 导入 [tradewind-todo.aix](tradewind-todo.aix)，创建或使用自己的「信风待办」项目，记下该 AIUI 智能体的正式 ID。
2. 在灵珠配置好[信风推送插件和工作流](https://github.com/sengmitnick/Tradewind/tree/main/plugins/lingzhu)。在领取请求 ID 和预约两个插件节点，将步骤 1 的 AIUI 智能体 ID 固定填入 `agentId`。仅在预约节点的服务端私密参数中配置所属开发者的 `developerSk`。发布绑定工作流的灵珠智能体并记下其 ID。
3. 在 Studio 编辑导入包中的 `lib/service-config.local.js`，将 `workflowAgentId` 填为步骤 2 的外层灵珠智能体 Bot ID，保留字符串引号。灵珠工作流页面地址中的 `bot_id` 对应该值。在本地开发时，按下方命令初始化配置并打包。
4. 在 Studio 打包并保存。信风待办使用当前账号 ID，保持「Rokid 账号信息」未勾选即可。Studio 仅在获取手机号时要求勾选。
5. 打开展示页，选中「把分享资料发给大家」，单击「同意并预约」。预约结果来自灵珠返回的提醒记录。返回眼镜主页，等到约定时间检查通知。勾选完成只更新本机的待办状态，已经预约的通知仍会投递。

## 本地配置与打包

在仓库根目录执行以下命令。初始化会从[空值模板](config/service-config.example.js)生成 `src/lib/service-config.local.js`，并保留已有的本地配置。

```sh
npm run config:init
# 在 src/lib/service-config.local.js 中填写 workflowAgentId，再打包
npm run pack
```

将 `output/tradewind-todo.aix` 导入 AIUI Studio，即可使用自己配置的后端。Git 会忽略本地配置和整个 `output/` 目录。发布到 GitHub 时运行 `npm run pack:public`，它使用 Git 跟踪的应用源码和空值模板生成仓库根目录的分享包。

在仓库根目录运行 `npm test` 可验证预约重试和工作流回包处理。测试使用 Node.js 24，无需安装依赖。

## 应用如何调用插件

调试当前眼镜账号时，可以在待办的 `lib/service-config.local.js` 中设置 `export const debugProfile = true`。重新运行，在「模拟调试」点镜腿「单击」，下方「日志」会打印本次的 `accountId`、`userName`、`code` 和 `notification`。该模式只打印账号信息，调试结束后将开关改回默认的 `false` 即可预约。

领取请求 ID 可以在用户确认前调用。信风待办示例在用户单击确认后，通过 `api.agent.invokeAgentApi` 依次调用两个节点。预约时，`getProfile()` 返回的 `accountId` 指定收件人，`code` 为空也能预约。本地待办按工作流智能体和当前 Rokid 账号分别保存。

| 灵珠工作流输入字段 `op` | 页面传入 | 需要工作流返回 |
| --- | --- | --- |
| `prepare` | `operationId` | `requestId` |
| `schedule` | `requestId, accountId, content, sendAt` | `id, status, sendAt, requestId` |

`body.question` 是上述字段组成的扁平 JSON 字符串。结束节点以一行 `TRADEWIND_RESULT`、一个实际换行和序列化后的插件结果返回文本。

`operationId` 是这次新建待办的本地标识，首次联网前和绝对提醒时间一起保存。第一次响应丢失时可用原 `operationId` 重新领取同一个 `requestId`。待办先保存 `requestId`，再提交通知，重试时沿用原编号、文案和时间。升级前已提交但尚未收到回执的旧版预约会显示「旧版预约待核对」。

直接打开 `pages/index/index` 时默认提供 30 秒、1 分钟、5 分钟三条示例。用页面工具传 `{"content":"提醒我喝水","delaySeconds":45}` 可预约自定义事项，也可将 `delaySeconds` 换成带时区的 `sendAt`。
