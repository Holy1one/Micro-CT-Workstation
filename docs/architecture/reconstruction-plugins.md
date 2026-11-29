# 重构算法插件

## Windows 目录

插件根目录为 `%LOCALAPPDATA%\Micro-CT Workstation\reconstruction-plugins\`。每个算法占用一个直接子目录，以插件 ID 命名。入口程序和依赖文件放在该目录内。

```text
reconstruction-plugins/
└── sirt/
    ├── manifest.json
    └── plugin.exe
```

桌面版方法条的 `+` 使用现有桌面接口打开插件根目录。该接口要求目录已存在，缺失时界面显示错误。浏览器预览禁用该按钮。

## Manifest

每个插件目录的根必须有 UTF-8 编码的 `manifest.json`。版本 1 的示例：

```json
{
  "schemaVersion": 1,
  "id": "sirt",
  "name": "SIRT",
  "version": "1.0.0",
  "entry": { "kind": "executable", "path": "plugin.exe" },
  "parameters": [
    { "key": "iterations", "type": "integer", "min": 1, "max": 200, "default": 50 }
  ]
}
```

- `schemaVersion` 为整数 `1`。 `id` 使用小写英文字母、数字和连字符，必须与目录名一致并在引擎注册表中唯一。 `name` 为非空显示名称，`version` 为语义版本。
- `entry.kind` 为 `executable`。 `entry.path` 为相对于插件目录的可执行文件路径。校验须确认入口存在，且解析后的路径位于该插件目录内。
- `parameters` 为数组，可为空。版本 1 定义 `integer` 参数，`key` 在同一插件内唯一，`min`、`max` 和 `default` 都是整数且满足 `min ≤ default ≤ max`。

## 发现与注册约定

启用加载器后，将完整文件放进插件根目录下的新 ID 目录，引擎将在下次发现时识别该算法。保留 ID 和目录名，替换目录内的文件并更新 `version` 即可升级，生效前须重新校验。校验失败的插件不得注册或出现在方法列表。

本轮交付目录入口与格式约定，加载器留待后续实现。方法列表仍从引擎快照的 `reconstruction.methods` 读取，插件仅在引擎校验并注册后才由相同快照呈现。
