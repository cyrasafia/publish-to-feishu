# publish-to-feishu

**当前版本：0.9.0**（与 `package.json` 中 `version` 字段一致。）

将本地 Markdown（含相对路径图片）发布到飞书文档：支持新建与覆盖、图片占位与上传、OAuth 授权、UAT 自动刷新与缓存。支持发布到云盘文件夹、Wiki 根目录、Wiki 指定页面下。支持 [GitHub Alerts](https://docs.github.com/en/get-started/writing-on-github/getting-started-with-writing-and-formatting-on-github/basic-writing-and-formatting-syntax#alerts) 与飞书高亮块互转。支持飞书画板与 JSON 代码块双向同步，及仅含单个思维导图的画板与 Mermaid 脑图代码块双向同步。

## 0.9.0 相对 0.8.0 的变更摘要

- **Mermaid 脑图导出**：`export` 时若画板仅包含**一个**思维导图（整体由 Mermaid/PlantUML 语法生成，或仅由 `mind_map` 节点构成的单一节点树），默认导出为 ` ```mermaid ` 脑图代码块，而非 JSON 节点。
- **Mermaid 脑图导入**：发布时 Markdown 中的 ` ```mermaid ` 代码块若首行为 `mindmap`，会自动创建飞书画板并通过画板语法 API 导入为原生思维导图；其余 Mermaid 图（流程图等）仍作为普通代码块。
- **禁用转换**：`export` 与主命令均新增 `--no-mermaid` 参数——导出侧画板一律导出为 JSON 节点（与 0.8.0 行为一致）；发布侧 Mermaid 代码块原样保留、不转换为画板。

## 0.8.0 相对 0.7.1 的变更摘要

- **HTML 图片**：发布时支持解析 HTML `<img>` 标签（`<img src="..." width="525">`），自动提取 `src` 路径并上传；`width` 属性会被保留为飞书图片块的显示宽度上限。与标准 Markdown `![](path)`、Obsidian `![[path]]` 并列支持。

## 0.7.1 相对 0.7.0 的变更摘要

- **画板导入**：带 `syntax` 的 Mermaid/PlantUML 块改走 `/nodes/plantuml` API；排除其展开子树后，其余节点以 raw API 追加写入。
- **就绪重试**：新建画板块后等待并重试，缓解 `doc data is not ready`。
- **导入顺序**：raw 节点按父子依赖排序，连线（`connector`）置后提交。

## 0.7.0 相对 0.6.0 的变更摘要

- **飞书画板**：`export` 将文档中所有画板块导出为带 `feishu_whiteboard: "1.0"` 标记的 ` ```json ` 代码块（含节点原始 JSON）；发布时识别该 JSON 并还原为飞书画板。
- **OAuth**：新增画板权限 scope，需重新执行 `publish-to-feishu auth` 授权。

## 0.6.0 相对 0.5.0 的变更摘要

- **GitHub Alert**：本地 `> [!NOTE|TIP|…]` 发布为飞书高亮块；`export` 将高亮块还原为同一语法的 Alert（颜色手改后类型反推可能略有偏差，见下文）。
- **`export` 输出路径**：第二个参数可为**目录**（含尚不存在、将自动创建的路径）；此时仍使用飞书文档标题作为 `.md` 文件名。传入以 `.md` 结尾或指向已有文件的路径时，行为与此前一致。
- 其余能力（`--publish-path`、OAuth、`config` 等）未变；详见下文各章节。

## GitHub Alert 与飞书高亮块

- **发布**：连续引用块的首行若为 `[!NOTE]`、`[!TIP]`、`[!IMPORTANT]`、`[!WARNING]`、`[!CAUTION]`（不区分大小写），会转为飞书文档中的**高亮块**（callout），正文支持常见 Markdown（含列表、图片等）。
- **标题**：可使用 `> [!NOTE] 可选标题` 与后续 `>` 正文行。
- **导出**：`export` 子命令会把高亮块写回为上述 GitHub Alert 语法。
- **限制**：若在飞书中手动修改高亮块颜色，导出时按背景色反推类型，可能与原始 `TIP`/`NOTE` 等不完全一致；无法匹配时按 `NOTE` 输出。

## 飞书画板、JSON 代码块与 Mermaid 脑图

- **导出**：文档中的飞书画板（画板块）默认按以下规则导出：
  - 画板**仅包含一个思维导图**时，导出为 ` ```mermaid ` 脑图代码块：

    ````markdown
    ```mermaid
    mindmap
      root((根节点))
        分支A
          叶子
        分支B
    ```
    ````

  - 其余情况导出为 JSON 代码块：

    ````markdown
    ```json
    {
      "feishu_whiteboard": "1.0",
      "board": { "align": 2, "width": 800, "height": 600 },
      "nodes": [ /* GET 画板节点 API 返回的原始数组 */ ]
    }
    ```
    ````

- **Mermaid 脑图判定**（满足其一即视为"仅一个思维导图"）：
  - 画板整体由一个带 `syntax` 的语法节点生成，且其余节点均在其展开子树内 —— 直接导出其 Mermaid 源码；
  - 画板仅由 `mind_map` 类型节点构成的单一节点树 —— 按节点层级重建 Mermaid 脑图文本（根节点导出为 `root((…))`，圆角分支导出为 `(…)`，纯文本分支不带形状；节点文本中的换行导出为 `<br/>`，`<>{}[]()` 等形状定界符转全角以避免语法冲突）。
- **禁用转换**：`publish-to-feishu export <doc-id> [output] --no-mermaid` 可禁用 Mermaid 脑图导出，所有画板一律导出为 JSON 节点；`publish-to-feishu <md> --no-mermaid` 则在发布时保留 Mermaid 代码块原样、不转换为画板。
- **发布（JSON）**：Markdown 中含上述 schema（`feishu_whiteboard` 必须为 `"1.0"` 且含 `nodes` 数组）的 ` ```json ` 块会创建飞书画板并写入节点；普通 JSON 代码块不受影响。
- **发布（Mermaid）**：` ```mermaid ` 块首行为 `mindmap` 时，会创建飞书画板并通过画板语法 API（`/nodes/plantuml`）导入为原生思维导图；其余 Mermaid 图（`flowchart`、`sequenceDiagram` 等）仍按普通代码块处理。
- **权限**：需应用具备 `board:whiteboard:node:read` 与 `board:whiteboard:node:create`，并在 OAuth scope 中开启；升级后请重新授权：

  ```bash
  publish-to-feishu auth
  ```

- **导入策略**：发布时若 envelope 含 `syntax` 节点，先用 plantuml API 导入源码，再追加其余 raw 节点（自动排除 syntax 展开的 mind_map 子树，避免重复）。
- **限制**：
  - 画板内 **image 节点** 的图片 token 跨文档还原时可能失效，需手动重传。
  - 节点数量很大时会分批写入 API（每批最多 50 个）。
  - 经 plantuml 导入的思维导图，再导出时通常**不会**带回 `syntax` 包裹节点（API 行为差异），此时走 `mind_map` 节点树重建路径；与首次导出的文本/JSON 字节级不完全一致属预期。
  - 由 `mind_map` 节点树重建的 Mermaid 脑图仅保留**层级与文本**，不保留配色、图标、左右布局等样式信息；重建后再发布会按飞书默认样式重新生成思维导图。
  - Mermaid 代码块无法承载画板级元数据：导出为 Mermaid 的画板，其 `align`/`width`/`height` 设置在再次发布后不保留（统一按默认对齐还原）。
  - 混合画板（思维导图 + 其他图形/便签等）不满足"仅一个思维导图"条件，仍导出为 JSON。
  - 复杂 raw 节点（分区、连线、独立 mind_map 等）roundtrip 后可能有字段漂移，飞书侧会规范化部分属性。

## 环境要求

- Node.js **18+**

## 安装方式

### 方式一：在本仓库内使用（开发 / 克隆后）

```bash
cd /path/to/publish-to-feishu
npm install
```

执行：

```bash
node publish-to-feishu.js "path/to/doc.md"
```

### 方式二：全局命令（npm link，推荐本机开发）

在仓库根目录：

```bash
npm install
npm link
```

之后在任意目录一般可用：
- 如果当前目录有 `publish-config.json`，会优先使用它
- 否则会默认从 `~/.config/publish-to-feishu/` 读取/写入配置与缓存（见下配置说明）

```bash
publish-to-feishu "path/to/doc.md"
```

取消全局链接：`npm unlink -g publish-to-feishu`。

### 方式三：从 Git 仓库全局安装

若仓库已可被 `npm` 访问（例如已配置 SSH/HTTPS）：

```bash
npm install -g git+ssh://git@codeup.aliyun.com:zlxt/zl-product/publish-to-feishu.git
# 或按你实际的 clone URL 调整
```

安装后命令名为 **`publish-to-feishu`**。

### 方式四：发布到 npm 后安装（若你自行发布）

```bash
npm install -g publish-to-feishu
```

## 配置

1. 配置默认发布位置（可选，推荐）：

   - `default_publish_path`：默认发布路径（优先级高于 `default_folder_token`）
     - `drive:<folder_token>`：发布到云盘文件夹
     - `wiki-root:<space_id>`：发布到指定 Wiki 空间根目录
     - `wiki-under:<node_token>`：发布到指定 Wiki 页面下
   - `default_folder_token`：**已废弃**，仅兼容旧逻辑；未设置 `default_publish_path` 时才会使用
   - `app_id`、`app_secret`：已内置公司共享应用凭证，**无需配置**即可使用；如需使用自定义应用，可在配置文件或通过 `config --app-id/--app-secret` 覆盖。

2. 如需使用配置文件（例如设置默认发布位置或自定义应用凭证），可创建 `publish-config.json`：

   ```bash
   cp publish-config.example.json publish-config.json
   ```

   如果你使用的是**全局命令**，可以把它放到默认目录：

   ```bash
   mkdir -p ~/.config/publish-to-feishu
   cp publish-config.example.json ~/.config/publish-to-feishu/publish-config.json
   ```

3. 首次使用前完成 OAuth 授权（获取并缓存 `user_access_token`）：

   ```bash
   # 方式1（默认，推荐）：自动拉起浏览器 + 本地回调自动获取 code
   publish-to-feishu auth

   # 方式2（备用）：手动粘贴跳转后的回调 URL，自动提取 code
   publish-to-feishu auth --manual-url "<callback_url>"

   # 方式3（兼容）：直接传 code
   publish-to-feishu auth --code <oauth_code>

   # 可选：自定义本次授权的 redirect_uri 或 scope
   publish-to-feishu auth --oauth-redirect-uri "https://myapp.com/callback" --oauth-scopes "docx:document offline_access"
   ```

   `--oauth-redirect-uri` 和 `--oauth-scopes` 仅对当次授权生效，不会持久化到配置文件。

4. 配置文件默认位置：
   - 当你在**仓库目录内**运行（例如 `node publish-to-feishu.js ...`），会优先读取当前目录下的 `publish-config.json`
   - 当你在**任意目录**运行全局命令（例如 `publish-to-feishu ...` 且当前目录没有 `publish-config.json`），默认读取/写入：
     - `~/.config/publish-to-feishu/publish-config.json`
    - （缓存）`~/.config/publish-to-feishu/.uat-cache.json`
   - 也可以通过环境变量 `XDG_CONFIG_HOME` 改变 `~/.config` 的基准目录

5. 敏感文件已列入 `.gitignore`，请勿提交 `publish-config.json`、`.uat-cache.json`（以及全局配置目录下的同名文件）。

## 常用命令

```bash
# 主流程：发布 Markdown
publish-to-feishu "sample/酒店详情页.md"

# 导出飞书文档为本地 Markdown（图片下载到同目录 assets/）
publish-to-feishu export <doc_id> "./exports/酒店详情页.md"

# 导出时禁用 mermaid 脑图转换（画板一律导出为 JSON 节点）
publish-to-feishu export <doc_id> "./exports/酒店详情页.md" --no-mermaid

# 不传输出路径时，默认使用“飞书文档标题.md”
publish-to-feishu export <doc_id>

# 只指定导出目录时，仍使用「飞书文档标题.md」作为文件名（目录可不存在，会自动创建）
publish-to-feishu export <doc_id> "./exports"
# OAuth 授权（首次必做）
publish-to-feishu auth
publish-to-feishu auth --manual-url "http://localhost:3000/callback?code=xxx&state=yyy"
publish-to-feishu auth --code <oauth_code>
publish-to-feishu auth --oauth-redirect-uri "https://myapp.com/callback" --oauth-scopes "docx:document offline_access"

# 仅校验、不写入飞书
publish-to-feishu --dry-run "sample/酒店详情页.md"

# 发布时保留 mermaid 代码块原样（不转换为飞书画板）
publish-to-feishu "sample/酒店详情页.md" --no-mermaid

# 指定目标文档（覆盖）
publish-to-feishu --doc-id <doc_id> "sample/酒店详情页.md"

# 指定发布路径（新建时，优先于 --folder-token）
publish-to-feishu --publish-path "drive:<folder_token>" "sample/酒店详情页.md"
publish-to-feishu --publish-path "wiki-root:<space_id>" "sample/酒店详情页.md"
publish-to-feishu --publish-path "wiki-under:<node_token>" "sample/酒店详情页.md"

# 兼容旧用法（已废弃）
publish-to-feishu --folder-token <folder_token> "sample/酒店详情页.md"

# 初始化/查看配置
publish-to-feishu config
publish-to-feishu config --default-publish-path "wiki-under:<node_token>"
publish-to-feishu config --app-id <id> --app-secret <secret> --default-publish-path "drive:<folder_token>"

# 兼容旧用法（已废弃）
publish-to-feishu config --default-folder-token <token>
```

子命令 `config` 的专用参数见：`publish-to-feishu config --help`。

## 导出飞书文档到本地 Markdown

执行：

```bash
publish-to-feishu export <doc_id> [output.md | output-dir] [--no-mermaid]
```

- 不传第二参数时：在当前工作目录下写入「飞书文档标题.md」。
- 第二参数为**目录**时：在该目录下写入「飞书文档标题.md」（与省略第二参数时同名规则一致）；目录不存在时会自动创建。判定为目录的情形包括：路径已存在且为文件夹、参数以 `/` 或 `\\` 结尾、或路径尚不存在且**不以** `.md` 结尾（例如 `./exports`）。
- 第二参数为 **`.md` 文件路径**时：写入该文件（路径已存在且为普通文件时亦按文件处理）。若需导出为**无扩展名**的文件，请先自行创建该文件再导出；否则不带 `.md` 的新路径会按「目录」处理。
- 支持基础 Markdown 结构：标题、超链接、有序/无序列表、引用、加粗、表格。
- 飞书**高亮块**会导出为 GitHub 风格 `> [!NOTE]` 等 Alert 语法（见上文「GitHub Alert 与飞书高亮块」）。
- 飞书**画板块**会导出为 ` ```mermaid ` 脑图代码块（仅含单个思维导图时）或 ` ```json ` 节点块（见上文「飞书画板、JSON 代码块与 Mermaid 脑图」）。
- 文档中的图片会下载到输出 Markdown 同目录下的 `assets/` 目录。
- Markdown 内图片引用使用相对路径：`![](assets/xxx.png)`。
- 文件末尾会追加注释备注：`<!-- feishu-doc-id: <doc_id> -->`。
- 空 block 与段落间距会自动按 Markdown 规则规范化。

## 支持的图片语法

发布时，脚本会识别以下三种图片引用（路径均为相对 Markdown 文件的本地路径）：

| 语法 | 示例 | 说明 |
| --- | --- | --- |
| 标准 Markdown | `![alt](assets/xxx.png)` | 最常用 |
| Obsidian | `![[assets/xxx.png]]` | 自动转换为标准语法 |
| HTML `<img>` | `<img src="assets/xxx.jpg" width="525">` | `width` 属性会作为飞书图片块显示宽度上限 |

- 三种语法可混用，均会被提取、上传为飞书图片块。
- HTML `<img>` 的 `width` 属性可选；未指定时按默认上限（600px）等比缩放。
- 导出时统一写回标准 Markdown `![](assets/xxx.png)` 语法。

## doc-id 自动绑定（避免重复创建）

脚本会在**发布成功后**把文档 ID 写回源 Markdown 文件末尾，使用注释格式：

`<!-- feishu-doc-id: <doc_id> -->`

下次再发布时：
- 若你未显式传 `--doc-id`，会优先从该注释读取 `doc_id`（因此即使文件被移动/复制也能正确覆盖同一飞书文档）。
- 在实际发布（convert）前会自动移除这条尾部注释，避免它进入飞书正文。

## 发布路径与优先级

- 新增 `--publish-path` 参数，支持：
  - `drive:<folder_token>`
  - `wiki-root:<space_id>`
  - `wiki-under:<node_token>`
- `--folder-token` 已废弃，仅保留兼容；推荐统一使用 `--publish-path`
- 参数优先级：
  1. `--publish-path`
  2. `publish-config.json` 中 `default_publish_path`
  3. 兼容旧逻辑（已废弃）：`--folder-token` / `default_folder_token`
- 覆盖发布优先级更高：
  - 当传入 `--doc-id`，或 Markdown 文末存在 `<!-- feishu-doc-id: ... -->` 时，执行覆盖发布
  - 覆盖发布会忽略发布路径相关配置：`--publish-path`、`--folder-token`、`default_publish_path`、`default_folder_token`
  - 仅在新建发布时，发布路径/位置参数才会生效
- 默认行为（兼容）：
  - 当既未指定 `publish-path`，也未指定 `folder_token`，且配置里无默认值时，自动发布到「我的文档库（Wiki）根目录」。
  - 实现上直接调用 `space_id=my_library` 创建 Wiki 节点，无需额外配置空间 ID。
- 返回链接：
  - 发布完成后优先通过接口查询可访问分享地址；
  - 若查询失败，自动回退为 `https://www.feishu.cn/docx/<doc_id>`。

## Cursor Rule 配置

在 Cursor 里可以让 AI 根据自然语言（例如「把 `xxx.md` 发布到飞书」）自动执行本工具。

1. **规则文件位置**（本仓库已包含示例）  
   - 路径：`.cursor/rules/publish-to-feishu-tool.mdc`  
   - Cursor 会读取项目下 `.cursor/rules/` 中的规则；`alwaysApply: true` 表示在该工作区内默认生效。

2. **复制到其他项目**  
   - 将 `publish-to-feishu-tool.mdc` 复制到目标仓库的 `.cursor/rules/`。  
   - 若目标项目未安装全局命令，规则里应使用 **`node publish-to-feishu.js`** 且工作目录为**含有脚本的仓库根目录**；若已 `npm link` 或全局安装，可把规则中的命令改为 **`publish-to-feishu`**。

3. **与 CLI 对齐**  
   - 全局安装后，可把规则中的执行行从  
     `node publish-to-feishu.js "<markdown_path>"`  
     改为  
     `publish-to-feishu "<markdown_path>"`  
   一般不再需要切换到仓库目录；只有当规则回退到 `node publish-to-feishu.js` 时才需要当前工作目录能访问 `publish-config.json`。

4. **用户级规则（可选）**  
   - 也可在 Cursor 设置里添加用户规则，内容与本 `.mdc` 类似；注意路径与命令需与你本机安装方式一致。

## 许可证

MIT
