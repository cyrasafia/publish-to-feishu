# 功能

- 把本地markdown上传到飞书
- 支持带图片（标准格式、obsidian格式）的markdown

# 实现步骤

若要将 Markdown/HTML 格式的内容插入到文档，需依次执行以下操作：

1. 调用创建文档接口创建一篇类型为 docx 的文档（若目标文档已存在，则无需此步骤）。
2. 调用当前接口将 Markdown/HTML 格式的内容转换为文档块。
3. 调用创建嵌套块接口将步骤二中返回的块批量插入到目标文档中。

在上述接口调用过程中需注意以下事项：

1. 将带表格的 Markdown/HTML 格式的内容转换为文档块后，在调用创建嵌套块接口批量插入块到文档前，需先去除表格（Table）块中的 merge_info 字段。由于当前 merge_info 为只读属性，传入该字段会引发报错。

2. 将包含图片的 Markdown/HTML 格式的内容转换为文档块，并调用创建嵌套块接口将图片（Image）块插入到文档后，需调用上传图片素材接口，以 Image BlockID 作为 parent_node 上传素材，接着调用更新块或批量更新块接口，指定 replace_image 操作，将图片素材 ID 设置到对应的 Image Block。

3. 当转换后的块数量过多时，需分批调用创建嵌套块接口，单次调用创建嵌套块接口最多可插入 1000 个块。

# 飞书获取

调用飞书api用到的 uat(user access token), tat(tenant access token) 应该使用`feishu_token.py`脚本获取
但为了简化期间，可以用`feishu-token.json`中的token进行测试

# 参考文件
`ref`目录下为飞书api文档
`sample`目录下为待上传的测试markdown及其图片附件
