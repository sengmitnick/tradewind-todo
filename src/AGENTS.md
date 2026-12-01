# 信风待办

- Name: 信风待办
- Version: 0.1.0
- Description: 在眼镜上确认待办事项和时间，通过灵珠插件为当前用户预约通知。

打开应用进入 pages/index/index。用户说出事项和时间时，使用 content 和 delaySeconds 或 sendAt 打开该页。相对时间换算为秒，绝对时间包含时区。用户在眼镜上单击确认后才预约。插件先签发 requestId，再按当前用户的 accountId、已确认的内容和时间提交通知。
