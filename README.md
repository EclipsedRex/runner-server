# 跑腿小程序 · 登录示例后端

零依赖 Node 服务，配合前端小程序跑通「小程序 ⇄ 后端 ⇄ 微信服务器」的完整登录链路。

## 快速开始

```bash
# 默认开发模式：不校验微信 code，直接生成模拟 openid
npm start

# 真实微信登录：用 AppID / AppSecret 换取 openid
APPID=wx你的AppID APPSECRET=你的AppSecret npm start
```

Windows PowerShell 设置环境变量：

```powershell
$env:APPID='wx...'
$env:APPSECRET='...'
npm start
```

默认端口 `3000`，可用 `PORT` 修改。启动后访问 <http://localhost:3000/health> 检查状态。

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `PORT` | 服务端口，默认 `3000` |
| `APPID` | 小程序 AppID |
| `APPSECRET` | 小程序 AppSecret，只能放服务端 |
| `DEV_FAKE_LOGIN` | 设为 `1` 时不校验微信 code，使用模拟 openid |

未设置 `APPSECRET` 时自动进入开发模拟模式，方便本地联调。

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `POST` | `/auth/login` | `{ code }` → `{ token, expireAt, user }` |
| `GET` | `/auth/profile` | 查询当前用户 |
| `POST` | `/auth/profile` | 更新昵称、头像 |
| `POST` | `/auth/avatar` | 上传头像（multipart，字段 `file`） |
| `POST` | `/auth/logout` | 注销当前 token |
| `GET` | `/uploads/<file>` | 访问已上传头像 |

所有响应统一为：

```json
{ "code": 0, "message": "ok", "data": {} }
```

`code` 非 0 表示业务失败；`401` 表示登录态失效。

## 小程序端接入

1. 在小程序 `config/index.js` 中设置 `useMock: false`
2. `apiBaseUrl` 指向本服务，例如 `http://localhost:3000`
3. 开发者工具勾选「不校验合法域名」；真机使用已备案的 HTTPS 域名

完整的登录流程、接口契约、数据表设计和上线注意事项见前端仓库：

- 前端仓库：<https://github.com/EclipsedRex/runner-miniprogram>
- 接入文档：<https://github.com/EclipsedRex/runner-miniprogram/blob/main/docs/wechat-login.md>

## 说明

示例使用内存存储（Map），重启后用户和登录态会丢失；头像保存在 `uploads/`（已加入 `.gitignore`）。生产环境请替换为数据库 + Redis，并接入内容安全检测、限流与日志。

> 本项目仅用于课程演示，请勿将 AppSecret 提交到仓库。
