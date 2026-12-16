# 配置操作页

在 rpx 现有管理服务下，通过 `/config` 页面和 `path` URL 参数展示指定配置的服务操作界面。
不需要先调用 CLI，不需要登记项目、项目票据、目录白名单或临时链接。

## 直接打开

默认管理端口是 7777，项目路径是 `/config`：

```text
https://127.0.0.1:7777/config?path=%2Fworkspace%2Fexample%2Frpx.config.ts
```

`path` 是服务所在机器上的**绝对配置文件路径**，用标准 URL 参数编码一次。
空格、`+`、中文、`&`、`#`、`%` 等都必须正确编码；服务器不会再次手动 URL 解码。
配置参数不是浏览器本地文件路径，也不是远程下载 URL。

编辑器或 DevKit 只需要构造 iframe 的 src：

```js
const url = new URL('/config', actualManagementUrl)
url.searchParams.set('path', absoluteConfigPath)
url.searchParams.set('embed', '1')
url.searchParams.set('theme', 'light')
```

`actualManagementUrl` 使用当前 rpx 发布的地址。7777 被占用时端口会顺延，
不应在集成端假定任何时候都恰好绑定 7777。

项目页面只使用管理监听器，不会为项目另起一个端口或进入应用代理的唤醒路径。
URL 没有过期时间，不带访问密钥。必须运行含此路由的新 daemon；
仅替换 CLI 不会给已运行的旧 daemon 自动添加路由。

## 表格与操作

- 四列为服务、相对目录、状态和操作。路径以当前 checkout 仓库根为基准，同根显示 `.`。
- 配置中的 `ref` 是稳定名称；登记后不会改成难读的 UID。
- 本项目的配置外登记记录仍会显示，不把无法证明曾在配置内的记录称为“已移除”。
- 未登记配置项可单独启动，包含其必要依赖；不需要先登记全部服务。
- 停止和重启采用行内确认，进度和失败提示显示在对应服务行。
- 预览与服务面板优先用当前 daemon 给出的实时地址，不拼固定服务端口；服务未登记、未启动时还没有监听地址，这两个入口回落到 `/open`（面板带上站点内 `target`），点击后才登记并跳到真实地址。
- 打开链接跟随当前页面的来源地址：用 `localhost` / `127.0.0.1` 打开项目页时，预览与面板落到该 listener 的 loopback 地址（LAN listener 是 `http://localhost:<port>`，免证书；只绑 loopback 或通配地址的 listener 保持它自己的协议）；用局域网 IP 打开时落到 `https://<lan-ip>:<port>`。listener 没有 loopback 别名（例如它本身只绑 loopback，或别名端口被占用）时自动回落到发布地址。页面在生成 `/open` 链接时会带上自己的来源判断（`local=1`），服务端据此选择地址，因此即使 console 前面挂了会重写 `Host` 的反向代理也不会选错；直接用 `path`/`ref` 打开 `/open`（没有 `local` 参数）时按请求的 `Host` 判断，从手机访问不会被跳到手机自己的 `localhost`。
- 已登记但缺失实时状态的项显示“未知”，不是“已停止”，并暂不开放操作。
- 只缓存配置定义，不缓存持久服务的 UID 或登记解析结果。普通轮询用当前 registry 统一定位服务并读取运行态；首次加载、显式刷新和操作才重新读取配置文件。终端中登记、删除或重新登记持久服务后，下次轮询即可反映，无需手动刷新。
- 没有持久定位的临时服务，仅保留当前页面发起启动后产生的受限 UID 绑定；配置定位信息改变时，该绑定失效。
- 操作失败或超时后仍核对实际状态；请求超时不代表 daemon 中的服务已停止。
- 窄屏将相对目录放在服务名下；长列表仅滚动表体，上下文、刷新和 footer 保持可见。

缺失或无效配置会提供读取失败反馈，合法的本项目登记记录仍可显示。
默认从配置位置发现 Git checkout 根；非 Git 项目使用配置所在目录。
可选 `root` 参数明确相对路径和操作范围，但该目录必须包含配置。

## 嵌入与主题

```text
https://127.0.0.1:7777/config?path=%2Fworkspace%2Fexample%2Frpx.config.ts&embed=1&theme=dark
```

- `embed=1` 隐藏多余全局页头和导航，保留项目上下文、表格、操作和刷新。
- `theme=light|dark|system`，默认浅色；`lang=zh|en`，默认中文。
- 不需要 `--embed-origin`、额外授权参数、Cookie 或项目注册流程。
- iframe 需允许脚本和 rpx 自身同源请求；不同端口仍受浏览器同源策略隔离。

```html
<iframe
  src="<management URL>/config?path=<encoded absolute path>&amp;embed=1"
  sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
  referrerpolicy="no-referrer"
></iframe>
```

浏览器仍可能限制 public 网站访问本地网络，自签证书也可能需要用户信任。
此功能不绕过这些浏览器策略。

## 固定跳转链接 `/open`

端口会在 daemon 重启后变化，所以不要保存端口链接。`/open` 是一个只依赖配置路径和
站点 `ref` 的固定入口：访问它就登记那个站点，然后 302 到该站点当前的公开地址。

```text
https://127.0.0.1:7777/open?path=%2Fworkspace%2Fexample%2Frpx.config.ts&ref=web
https://127.0.0.1:7777/open?path=%2Fworkspace%2Fexample%2Frpx.config.ts&ref=web&target=%2Forders%3Fstatus%3Dopen
```

- `path`：服务所在机器上的绝对配置文件路径，编码规则与 `/config?path=` 相同。
- `ref`：配置里的站点 `ref`，与 `rpx register --config --ref` 同一个选择器（依赖一起带上）。
- `target`：可选，落地路径（含查询、`%23` 编码的 fragment）。必须以单个 `/` 开头，
  其他形式（`//host`、绝对 URL）一律 400，避免这个入口变成开放重定向。

它只做两件事：**写一条持久登记**、**发一个 302**。启动不在这里：

- 已登记未运行：302 到公开地址后由既有隐式唤醒拉起，启动期间返回带日志的 boot 面板，
  就绪后自动落到 `target`。
- 首次访问：先 `register` 写入定义。有 `to` 的站点面板立即在 `https://<to>/` 可用；
  没有 `to` 的站点在这一步拿到专用监听器端口（默认从 8443 起扫），地址随之确定。
- 超过 `daemon.maxAutoStartServices` 时仍然是既有的 paused 页面，需要手动启动。

配置页每一行都渲染这个链接，所以**未登记、未启动的服务也有链接**。未启动的行还用它
顶替预览和服务面板两个入口（面板把 `target` 设成站点面板路径），所以这三列在启动前
也都能点，落地后由 daemon 决定真实地址。链接以 `ref` 为键，
所以改 `ref`、移动配置路径之后旧链接失效，需要重新从页面复制。

## 可选 CLI 便利入口

CLI 不是打开项目页面的前置条件，只帮助读取实际管理地址并拼接同样的 URL：

```sh
rpx dashboard --config ./rpx.config.ts --json
rpx dashboard --config ./rpx.config.ts --open
rpx dashboard --config ./rpx.config.ts --embed --json
```

`--project-root /absolute/checkout` 可选。CLI 不创建票据、不登记项目、不加载 TS，
不会为查看页面启动、升级或重启 daemon。

## 网络信任与执行边界

**本入口沿用当前管理控制台的网络信任范围，没有额外登录、目录白名单或访问票据。
任何能访问管理端口的人都能指定本机配置路径。加载 TypeScript 配置会执行其中代码，
因此管理端口只能提供给可信访问者，不能无保护地暴露到公网或不可信网络。**

当前配置定义通过进程内加载读取 TypeScript，不是执行沙箱，也不能保证任意配置代码的超时或隔离。
登记与启停命令使用有超时和输出预算的独立 CLI 子进程；sudo 提权的 daemon 会把这些子进程降回原调用者 uid/gid。
`/config` 的查看流程不主动登记或启停服务；`/open` 会写一条持久登记（不启动进程），
因此同样只能提供给可信访问者。两者都不能承诺任意用户配置代码没有自身副作用。
页面不展示命令、环境值或每行重复的绝对 cwd；配置绝对路径本身已明确存在 URL 参数中。

单项动作仍需 JSON POST、`x-rpx-action: 1` 与同源 Origin，检查白名单动词和目标。
模型与 CLI 控制/提交前复核所选配置的 cwd、身份及依赖范围，避免误操作其他项目。
这属于项目操作范围校验，不是对既有全局控制台重新定义身份权限。

库消费者使用 `runDaemon({ projectViewCommand: [...] })` 显式提供正确的 rpx CLI 命令。
未提供命令时不猜测宿主应用入口，也不开放需要执行配置的项目功能。
