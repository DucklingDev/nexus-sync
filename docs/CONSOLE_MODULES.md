# 为插件添加后台页面

在独立插件目录开发页面，参考 nexus-ribbon。将以下字段合并到根目录 manifest.json。

```json
{
  "nexus": {
    "console": {
      "enabled": true,
      "title": "工具栏管理",
      "icon": "panel-left",
      "entry": "console/index.html"
    }
  }
}
```

将 console/index.html 和可选的 console/index.js、console/styles.css 随 Obsidian 插件文件一起打包。每个页面文件最多 2 MiB。把依赖打进同一个 JS 文件，在 HTML 中使用以下写法以便服务器内嵌资源。

```html
<link rel="stylesheet" href="styles.css">
<div id="root"></div>
<script src="index.js"></script>
```

在插件仓库上传可信 ZIP 并启用对应版本。菜单跟随当前生效版本，优先稳定版。停用插件后入口隐藏。仅提交 Git、发布 BRAT 文件或上传没有页面声明的插件不会创建新入口。

## 页面接口

页面在隔离的 iframe 内运行。使用 window.NexusConsole 访问数据，页面无法直接读取后台令牌。请勿依赖外部网络或 CDN。

- await context() 返回 vault、theme 和 devices。设备字段包括 id、name、platform、online。
- await list() 按键返回当前仓库中本插件的配置，每项包含 value 和 version。
- await set(key, value, version) 保存 JSON 并返回更新后的记录。新建传 0，修改传读取时的版本。遇到版本冲突时保留草稿，让用户重新加载并确认。
- onChange(callback) 返回取消订阅函数。收到通知后重新读取需要的数据，保留未保存的编辑。

客户端使用插件 ID 作为 Nexus 数据命名空间，与网页约定一致的键和 JSON 格式。只保存可由服务器读取的普通配置，勿存放密钥。设备行为由客户端插件实现。

后台通过 SSE 获取变更通知。反向代理应关闭事件流缓冲。断线期间可见页面每 10 秒检查一次，切回标签页也会更新。

## 折叠菜单

需要「面板」和「设置」子入口时，将 `<meta name="nexus-navigation" content="panel-settings">` 放在 console/index.html 的最开头。通过 context() 返回的 section 读取 panel 或 settings。onChange 时重新读取 section，切换子页面时保留未保存的编辑。没有该标记的插件仍使用单个入口。
