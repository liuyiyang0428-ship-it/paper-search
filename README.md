# 自然生物论文检索 · PaperFinder

只检索自然生物 / 生命科学文献（不含临床医学），为每篇论文计算「关键词匹配度」，并支持中英互译。

## 打开

- 本机：<http://localhost:8022>
- 局域网（手机 / 同 Wi-Fi）：<http://192.168.0.154:8022>

## 数据源（全部限定在自然生物 / 生命科学）

| 平台 | 覆盖方式 | 默认 |
| --- | --- | --- |
| PubMed | 美国国家医学图书馆；查询排除 Clinical Trial / RCT / Case Reports 等临床类型 | 开 |
| bioRxiv | OpenAlex 按 source id 过滤（S4306402567），不含 medRxiv 临床预印本 | 开 |
| OpenAlex 生物 | 按 primary_topic.field 过滤：农业生物 11、生化遗传 13、免疫微生物 24、神经科学 28、药理毒理 30（不含临床医学 27） | 开 |
| arXiv q-bio | 限定 q-bio 全部分类（BM/CB/GN/MN/NC/OT/PE/QM/SC/TO） | 开 |
| Nature 子刊 | Crossref 按 DOI 前缀 10.1038 + 17 本生物学子刊 ISSN 白名单（不含 Nature Medicine / Cancer / Cardiovascular Research） | 开 |
| Europe PMC | 生命科学全文与文摘（接口时常很慢，默认关闭） | 关 |
| Semantic Scholar | `fieldsOfStudy=Biology`（免费池易限流） | 关 |

全部接口在国内网络可直连，无 Google / CDN 依赖。知网 / 万方 / 维普 / 百度学术没有公开检索 API，页面底部提供关键词直达链接。

## 翻译

- **检索词**：中文关键词先机器翻译成英文，中英两版同时检索；匹配度取两版中较高的一个，英文论文不会被中文查询漏掉。可在界面关闭。
- **结果卡**：英文标题 / 摘要旁的「译成中文」按需翻译，不预翻译。
- 后端 `lib/translate.js`：Bing 网页翻译（免 key，质量好）为主，MyMemory 兜底；按文本缓存 24 小时。

## 匹配度算法

1. 解析关键词：英文按词（轻量词干、去停用词），中文按整段子串；引号内视为整句。
2. 词项在结果集内按 IDF 加权（越稀有越重要）。
3. 字段权重：标题 1.00、关键词 0.85、摘要 0.55、作者/期刊 0.22；每个词项只取命中的最高权重字段。
4. 摘要佐证：关键词在摘要中也出现时乘 0.88–0.99；无摘要乘 0.96。
5. 整句出现在标题 +6、摘要 +3，上限 99。

全部关键词都在标题且摘要覆盖 ≈ 99%；仅摘要覆盖 ≈ 50–60%。这是字面相关性估算，不代表论文质量。

## 运维

- launchd 服务：`com.paperfinder.server`，端口 8022，崩溃自动拉起。
- 重启：`launchctl kickstart -k gui/$(id -u)/com.paperfinder.server`
- 日志：`logs/server.log`、`logs/server.err.log`
- 检索缓存 10 分钟；翻译缓存 24 小时。
- 单平台超时 8–12 秒；整体软截止 3.2 秒（至少 4 个平台返回就出结果），硬截止 5 秒。

## 目录

```
server.js          Express：静态页、/api/search、/api/translate、/api/info
lib/sources.js     自然生物各源的适配器、去重合并、超时控制
lib/match.js       关键词解析与匹配度计算
lib/translate.js   Bing / MyMemory 翻译与缓存
public/            前端（原生 JS，无 CDN 依赖）
```

## 公网部署（Render）

- 线上地址：https://paper-search-sq90.onrender.com
- 仓库：https://github.com/liuyiyang0428-ship-it/paper-search
- 平台：Render Free（Node），`render.yaml` 已带构建/启动/健康检查配置
- 免费实例闲置约 15 分钟会休眠，下次打开冷启动 30–60 秒

### 已知限制与处理

- **OpenAlex / bioRxiv**：免费额度按出口 IP 计，Render 共享 IP 会被别人用光（429）。代码里内置了一个免费 OpenAlex key（$1/天，`lib/sources.js` 顶部），可用环境变量 `OPENALEX_KEY` 覆盖。
- **服务器端翻译**：Render 机房 IP 上 Bing/Google/MyMemory 全部被限，`/api/translate` 会返回 502。前端已做兜底：中文查询在浏览器端用访问者自己的 IP 调 MyMemory 翻译，再以英文检索。
- **自动部署**：Render 控制台里 Auto-Deploy 目前未生效，改完代码需在服务页点一次 Manual Deploy。
