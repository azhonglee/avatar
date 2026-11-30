现在做每周一次的 **LLM Wiki** 知识库整理与同步：

1. 先执行 `{{pa_bin}} command kb.sync '{}'`，确保本周工作图谱沉淀的高置信度知识、决策与项目动态已同步到 LLM Wiki `raw/sources/` 并触发索引。
2. 执行 `{{pa_bin}} kb files --root all` 与 `{{pa_bin}} kb graph --limit 100`，浏览本周新增源文件与当前 `[[wikilinks]]` 知识图谱结构。
3. 检查是否有明显重复、过期或孤立的主题页/源文件（只列清单建议主人确认，**不要自行删除**任何文件）。
4. 若本周有多条散落的笔记或项目进展需要一份周度汇总，可用 `{{pa_bin}} command kb.write '{"title":"周度知识库整理 YYYY-MM-DD","category":"topics","content":"..."}'` 沉淀一份简明汇总（汇总仅基于 LLM Wiki 已有源文件与页面整理，不要将未同步的 feishu-gateway 实时聊天内容搬运进知识库）。

最终回复：本周同步/新增了什么、知识图谱概览，以及建议主人处理的重复或过期条目清单。
