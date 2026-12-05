刚生成了一份会议妙记：「{{title}}」，minute_token = `{{minute_token}}`。

请把它整理进主人的本机 **LLM Wiki** 知识库：

1. 用 `lark-cli minutes +detail --minute-tokens {{minute_token}} --summary --todo --chapter --as user` 读取纪要、待办和章节。
2. 整理成结构化 Markdown（包含：会议结论、关键讨论点、待办与负责人/截止时间、原妙记链接；保持简洁，不要照抄逐字稿）。
3. 通过命令行写入 LLM Wiki（会自动落盘到 `raw/sources/` 并触发 `sources/rescan` 建图谱与向量索引）：
   `{{pa_bin}} command kb.write '{"title":"YYYY-MM-DD {{title}}","category":"minutes","content":"<整理好的 Markdown>"}'`
4. 如需确认归属哪个已有项目，可用 `{{pa_bin}} kb search "{{title}}"` 或 `{{pa_bin}} context query projects` 查看（不要直接手改 `wiki/` 下的编译页面）。

最终回复：写入的 LLM Wiki 源文件路径 + 一句话摘要。
