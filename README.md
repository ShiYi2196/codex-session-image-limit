# Codex 单图压缩 · Magpie 插件 1.2.1

当供应商提示单张图片超过 1 MiB 时，可以用这个插件压缩发给模型的图片。它只处理请求副本，原图文件和本地会话记录都保留。适用于通过 Magpie 发送的 Codex Responses 请求。

## 安装

1. 先在 Magpie 中接入 Codex。将 ZIP 解压到长期保留的目录，打开含有 `package.json` 的那层文件夹。
2. 在这个文件夹里打开 PowerShell，依次执行以下命令。

```powershell
magpie plugin add (Get-Location).Path
magpie plugin list
```

列表里 `codex-session-image-limit` 所在行显示 `on` 即已启用。若找不到 `magpie` 命令，先在 Magpie 的「设置 → 关于 → 命令行」中添加到 PATH，重新打开终端。Magpie 按本地路径加载插件，安装后请保留解压目录。使用 Magpie 提供的 Bun 图像处理能力，无需运行 npm install。

默认使用请求钩子，沿用现有供应商设置。可以用之前报错的静态截图重试。临时停用和重新启用分别执行 `magpie plugin off codex-session-image-limit` 和 `magpie plugin on codex-session-image-limit`。若用过下方的转发模式，请先按下方步骤恢复供应商地址。

## 哪些图片会被处理

- 逐张计算 Base64 解码后的图片文件字节数。小于或等于 **1,048,576 字节**的图片原样发送。多张图片分别判断，整个请求仍可能超过供应商的总量限制。
- 支持消息和工具输出中的静态 PNG、JPEG、WebP，包括内嵌截图。先尝试原分辨率无损 WebP，再尝试原分辨率有损编码，仍超限时才按比例缩小。透明图片使用 WebP 保留透明通道。小字或细节可能因有损压缩或缩放而变模糊。
- 只处理内嵌的 Base64 图片。远程图片链接和文件 ID 原样传递。单个源文件处理上限为 32 MiB、33,554,432 像素。超出处理范围、动画、格式不支持或编码失败时，普通钩子跳过该图。钩子超时时 Magpie 可能发送原请求。
- 插件在本机内存中处理，最多缓存 8 张压缩结果，每张最多保留 5 分钟。

## 可选 · 会话自动摘要和 Chat Completions

Magpie 的内部摘要请求可能跳过普通钩子。仅在摘要也遇到单图超限，或需要处理 Chat Completions 图片时，才需考虑以下本机转发模式。它默认关闭，包内没有预设上游。此模式适用于原地址为 `https://供应商域名/v1` 的兼容接口。

1. 记下目标供应商的原始地址。打开本插件的 Options，填入以下 JSON，把 `https://api.example.com` 换成**你自己的供应商**的 HTTPS 源地址，仅含协议、主机及可选端口，省略 `/v1`。API 密钥仍由 Magpie 管理。

```json
{
  "gatewayTimeoutMs": 30000,
  "transport": {
    "enabled": true,
    "port": 3426,
    "upstream": "https://api.example.com"
  }
}
```

2. 保存后在浏览器打开 `http://127.0.0.1:3426/healthz`，确认 `service` 是 `codex-session-image-limit`，`upstream` 是刚才填写的供应商地址。若端口已占用，选用空闲端口并同步修改以下地址。
3. 仅将该供应商要处理的 Responses 或 Chat 接口基址改为 `http://127.0.0.1:3426/v1`。该地址接收的所有请求（含其他客户端的请求）及其鉴权头都会转发给同一个上游。不同上游请使用各自原来的地址。
4. 重试后可在健康页查看 `fittedImages` 计数。转发模式遇到无法处理的超限内嵌图片会返回 HTTP 422。要退出此模式，**先恢复供应商原始地址**，再将 `transport.enabled` 改为 `false` 或停用插件。
