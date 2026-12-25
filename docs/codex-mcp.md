# Codex MCP 接入与运维

cf-blog 在 CMS Worker 的 `/mcp` 提供无状态 Streamable HTTP MCP。它直接复用现有 D1、文章服务、Cloudflare Access 鉴权和版本冲突控制，不需要额外数据库或同步任务。

## 1. 创建专用 Service Token

1. 打开 **Cloudflare Zero Trust > Access controls > Service credentials > Service Tokens**。
2. 创建一个只供 MCP 客户端使用的 Token，将 Client ID 与 Client Secret 保存到密码管理器；Secret 通常只展示一次。
3. 打开保护 CMS 的 Access Application。
4. 新增一条 policy：
   - Action：`Service Auth`
   - Include：`Service Token`
   - Value：只选择刚创建的 Token
5. 保留供浏览器登录使用的原有 `Allow` policy。

不要给 Service Token 配置 `Everyone` 或其他宽泛 selector，也不要与浏览器登录凭证混用。

Cloudflare 参考：[Service tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/) 与 [Authenticate agents](https://developers.cloudflare.com/cloudflare-one/access-controls/authenticate-agents/)。

## 2. 配置 MCP 客户端

MCP endpoint 是受 Access 保护的 CMS 域名加 `/mcp`：

```text
https://admin.example.com/mcp
```

客户端需要在每次请求中发送：

```text
CF-Access-Client-Id: <client-id>
CF-Access-Client-Secret: <client-secret>
```

以 Codex 项目配置为例，可把凭证值留在环境变量中，只在配置里引用变量名：

```toml
[mcp_servers.cf_blog]
url = "https://admin.example.com/mcp"
env_http_headers = { "CF-Access-Client-Id" = "CF_BLOG_ACCESS_CLIENT_ID", "CF-Access-Client-Secret" = "CF_BLOG_ACCESS_CLIENT_SECRET" }
startup_timeout_sec = 20
tool_timeout_sec = 60
```

启动 Codex 的环境中提供值：

```bash
export CF_BLOG_ACCESS_CLIENT_ID='...'
export CF_BLOG_ACCESS_CLIENT_SECRET='...'
```

不要把真实 Token 写进 TOML、仓库、终端截图或日志。修改环境变量后需要重启客户端，使其重新加载配置。

## 3. 工具与边界

当前 MCP 按写作任务收敛为 14 个工具，覆盖概览、文章、系列与碎念：

概览工具：

- `get_overview`：单次 D1 批量查询返回文章与碎念状态计数、全部系列列表，以及紧凑的最近文章和碎念预览（可选附带已发布标签统计）。

文章工具：

- `search_posts`：按关键词、状态、标签或系列过滤文章，默认返回紧凑摘要（不含正文与摘要，传 `includeExcerpt: true` 可带截断摘要；默认 `limit=10`，支持 `offset` 与 `hasMore`/`nextOffset` 分页）。返回的 `id` 与 `version` 可直接用于修改状态或删除，无需再调 `get_post`。
- `get_post`：按 UUID 或 slug 读取文章元数据、状态、版本与 Markdown 正文；仅查元数据时可传 `includeContent: false`（跳过 D1 正文列读取）；长文可先传 `outlineOnly: true` 查标题大纲与 `contentLength`，再用 `contentOffset`/`maxContentChars` 分段读取。
- `create_post`：创建文章，默认保存为草稿（`status: "draft"`）；显式传 `status: "published"` 可一步校验并发布（可选同时传 `groupId` 加入系列），返回新建摘要与版本号 `0`。
- `update_post`：扁平局部更新文章字段（`title`/`slug`/`excerpt`/`contentMarkdown`/`tags`），并可同时传入 `status`（`published`/`draft`/`archived`）一步完成修改与状态切换；省略字段与原有封面保持不变。
- `delete_post`：确认标题后永久删除文章。

系列（专题）工具：

- `get_series`：按 UUID 或 slug 单次批量读取单个系列详情及其按顺序排列的已发布文章列表（紧凑条目，默认 `limit=20`，支持 `offset` 与 `hasMore`/`nextOffset` 分页）。
- `create_series`：创建系列（`slug` 省略时由名称自动生成），可选同时传入 `postIds` 一步加入多篇已发布文章。
- `update_series`：局部更新系列名称、slug、简介，或通过 `postIds` 替换/重排系列文章顺序。
- `delete_series`：确认系列名称后删除系列并解除旗下文章关联（不删除文章本身）。

碎念工具（需在站点设置中开启碎念功能）：

- `list_memos`：按关键词、标签和状态单次批量查询碎念列表（默认 `limit=10`，支持 `offset` 与 `hasMore`/`nextOffset` 分页；正文默认截断至 500 字，媒体默认仅返回 `imageCount`/`videoCount`，传 `includeMedia: true` 获取附件详情）。
- `create_memo`：发布碎念（默认 `published`，也可传 `status: "draft"` 保存草稿），正文支持 `#标签`、视频链接与可选位置。
- `update_memo`：按 `expectedVersion` 局部更新碎念正文、状态、置顶、附件或位置。
- `delete_memo`：按 `expectedVersion` 原子永久删除碎念（保留媒体库原图）。

媒体上传、封面更换、系列首页排序、站点设置和版本恢复仍通过网页后台操作。

安全约束：

- 所有请求都复用 CMS 的 Access JWT 验证。
- 已有文章的修改要求最近读取到的 `expectedVersion`；新建文章版本从 `0` 开始。
- 版本过期会返回 `VERSION_CONFLICT`，客户端应重新读取，不应盲目覆盖。
- 已发布文章只有在显式执行更新后才改变公开内容，写作过程中的本地修改不会自动发布。
- 删除要求 `confirmTitle` 与当前标题完全一致。
- 服务端结构化日志不会记录文章正文、Client ID 或 Client Secret。

MCP tool annotations 只用于向客户端描述只读、幂等或破坏性意图，不替代服务端鉴权与版本检查。

## 4. 验证

未认证请求应被 Access 或 Worker 拒绝：

```bash
curl -i https://admin.example.com/mcp
```

建议先在 MCP 客户端中执行 `get_overview`、`search_posts` 与 `get_post` 验证只读访问，再测试写入：

1. 使用 `create_post` 创建一篇临时草稿（或直接 `status: "published"` 一步发布）。
2. 读取文章并记录版本。
3. 使用 `update_post` 局部更新正文并一步切换 `status: "published"` 发布。
4. 再次读取并确认状态、Markdown 和版本；按需使用 `create_series`/`update_series` 验证系列编排。
5. 按需用 `update_post(status: "archived")` 归档，或用完全匹配的标题确认删除测试文章。

## 5. 轮换与撤销

轮换时：

1. 创建新的 Service Token。
2. 将 Access `Service Auth` policy 精确切换到新 Token。
3. 更新本机环境变量并重启 MCP 客户端。
4. 验证新 Token 后撤销旧 Token。

怀疑 Secret 泄露时应立即撤销旧 Token，从 policy 中移除它，并清除本机与密码管理器中的旧值。不要删除浏览器登录所需的 `Allow` policy。
