# 翻译检查工具 - 后端版本

## 📋 概述

这是翻译检查工具的**后端处理版本**，使用 Python + openpyxl 处理 Excel 文件，完美保留所有格式并支持字符级颜色标注。

### ✨ 核心特性

1. **完整保留 Excel 格式** ✅
   - 单元格样式（颜色、字体、边框、填充）
   - 合并单元格
   - 公式（不会转为值）
   - 条件格式
   - 数据验证
   - 图片和图表
   - Rich Text 格式
   - VBA 宏

2. **颜色标注功能** 🎨
   - 易混淆字在原文中标红
   - 使用 Rich Text 技术精准标注

3. **多项目支持** 🎯
   - 基于 URL 参数选择项目
   - 每个项目独立术语词典
   - 错误词典按标签过滤

4. **两种检查模式**
   - **检查易错字词**：错误词、警告词、叠字检查
   - **标注统一词**：术语词、易塞翻词提示

---

## 🏗️ 架构说明

### 技术栈

**后端：**
- Python 3.x
- Flask (Web 框架)
- openpyxl (Excel 处理，保留格式)
- gunicorn（生产环境运行，systemd 用户服务管理）

**前端：**
- HTML5 + CSS3 + JavaScript
- 文件上传 + 进度显示

**服务：**
- Nginx (反向代理 + 静态文件服务)

### 目录结构

```
web_py/
├── backend/                # 后端代码
│   ├── app.py             # Flask API
│   ├── checker_core.py    # 核心检查逻辑
│   └── requirements.txt   # Python 依赖
├── frontend/              # 前端代码
│   ├── index.html        # 主页面
│   ├── css/
│   │   └── style.css     # 样式
│   └── js/
│       └── main.js       # 交互逻辑
├── data/                  # 词库数据
│   ├── projects.json     # 项目配置
│   ├── errDict.json      # 错误词典
│   ├── termDict_game1.json
│   ├── termDict_game2.json
│   └── termDict_novel.json
├── logs/                  # 日志目录
├── deploy.env.template   # 部署地址等（复制为 deploy.env，勿提交真实值）
├── nginx.conf.template   # Nginx 模板
├── render_nginx.sh      # 由 template + deploy.env 生成本地 nginx.conf
├── start.sh              # 启动脚本
├── stop.sh               # 停止脚本
├── restart.sh            # 重启脚本
├── status.sh             # 状态检查
└── README.md             # 本文档
```

---

## 🚀 快速开始

### 0. 部署配置（首次 / 新机器）

仓库内**不**包含真实公网地址。请从模板生成本地 `deploy.env`（已加入 `.gitignore`）：

```bash
cd <项目根目录>
cp deploy.env.template deploy.env
# 编辑 deploy.env：至少设置 PUBLIC_ORIGIN、NGINX_SERVER_NAME、FRONTEND_ROOT
chmod +x render_nginx.sh
./render_nginx.sh
```

- `PUBLIC_ORIGIN`：对外访问根地址（无尾斜杠），如 `http://你的服务器` 或 `https://子域名.域名`，供项目列表「打开项目」与脚本提示使用。
- `FRONTEND_ROOT`：本机 `frontend` 目录的**绝对路径**。
- 生成本地 `nginx.conf` 后，再按下面「配置 Nginx」复制到 `sites-available`。
- 可选的 `CHECK_PATH`：检查页、管理页在网址里的那一段路径，默认 `transtool-py`（即 `http://地址/transtool-py/index.html`）。页面里不写这一段，改它只需要重新生成 nginx 配置。

若暂不配置 `deploy.env`，后端仍可启动；项目列表会退化为使用**当前页所在 origin** 拼链接。

### 1. 安装依赖

```bash
cd <项目根目录>

# 安装 Python 依赖
pip3 install -r backend/requirements.txt
```

### 2. 启动后端服务

后端以 systemd **用户服务**运行（名字取 `deploy.env` 里的 `SERVICE_NAME`，默认 `transtool-py`）（gunicorn，1 个 worker），挂掉会自动重启，并限制内存上限。
每次检查在独立子进程中执行、同一时间只处理一个文件，处理完内存全部归还系统。

首次部署需要管理员执行一次（否则退出登录或重启后服务不会自动运行）：

```bash
sudo loginctl enable-linger <你的 Linux 用户>
```

`start.sh` 首次运行时会自动调用 `deploy/install_service.sh` 安装服务；
修改 `deploy/transtool-py.service.template` 或想调整内存上限时，重新执行：

```bash
MEMORY_HIGH=900M MEMORY_MAX=1100M deploy/install_service.sh
systemctl --user restart transtool-py   # 改过 SERVICE_NAME 的，这里写你的服务名
```

```bash
# 启动
./start.sh

# 查看状态
./status.sh

# 停止
./stop.sh

# 重启
./restart.sh
```

### 3. 配置 Nginx

先完成上一节中的 `./render_nginx.sh`，生成本地 `nginx.conf`（该文件不提交到 Git）。

```bash
# 复制配置文件（改过 SERVICE_NAME 的，下面两行的 transtool-py 换成你的服务名；./render_nginx.sh 也会打印出这条命令）
sudo cp nginx.conf /etc/nginx/sites-available/transtool-py
sudo ln -sf /etc/nginx/sites-available/transtool-py /etc/nginx/sites-enabled/

# 测试配置
sudo nginx -t

# 重载 Nginx
sudo systemctl reload nginx
```

#### 管理页密码

管理页 `croky.html` 和管理接口（项目列表、重新加载配置）需要账号密码，检查页不需要。账号保存在 `/etc/nginx/<SERVICE_NAME>.htpasswd`（默认即 `/etc/nginx/transtool-py.htpasswd`，同一台机器上的两份各用各的；只存密码的 SHA-512 哈希，不存原文；只有 root 能改、nginx 能读），用脚本管理：

```bash
sudo deploy/admin_password.sh                 # 设置 / 重设 admin 的密码（忘记密码时用这个）
sudo deploy/admin_password.sh 用户名          # 设置 / 重设指定账号（不存在就新增）
sudo deploy/admin_password.sh --list          # 列出所有账号
sudo deploy/admin_password.sh --delete 用户名 # 删除账号
```

改动立即生效，不用重载 nginx。首次部署时先建好账号，再重载 nginx，否则管理页无法登录。

#### 域名站点（可选）

用一个域名、HTTPS、单独的端口，把译稿台、检查页、管理页放在一起：

| 地址 | 内容 | 谁能进 |
|---|---|---|
| `https://域名:端口/loaf/` | 译稿台（管理页上「发布」的那一份），组员不用下载工具文件 | 共用账号、管理员账号 |
| `https://域名:端口/<CHECK_PATH>/index.html?project=…` | 检查页 | 共用账号、管理员账号 |
| `https://域名:端口/<CHECK_PATH>/croky.html` | 管理页 | 只有管理员账号 |

其余路径一律 404。它是 nginx 上另一个站点，和 80 端口的站点互不影响。两段路径在 `deploy.env` 里用 `LOAF_PATH`、`CHECK_PATH` 改。

必须是 HTTPS：用 `http://域名` 打开的译稿台，浏览器不让它读写本机文件夹，存档文件夹用不了。

1. **域名和端口**：域名解析（A 记录）指到服务器；云厂商的安全组放行所选端口。大陆机房没备案的域名避开 80、443、8080、8443。
2. **证书**：放在一个目录里，文件名是 `fullchain.pem` 和 `privkey.pem`，目录填到 `deploy.env` 的 `LINK_CERT_DIR`（留空是 certbot 的默认位置）。没备案的域名只能用 DNS 验证申请。用 acme.sh 配合域名服务商的接口可以自动续期；用 `certbot certonly --manual --preferred-challenges dns -d 域名` 手动申请的证书 90 天到期，要自己重做。
3. **账号**：

   ```bash
   sudo deploy/admin_password.sh --link 用户名   # 组员共用的账号（--link 要写在最前面）
   sudo deploy/admin_password.sh 管理员名        # 管理员账号
   sudo deploy/admin_password.sh --link 管理员名 # 管理员在共用的那个文件里也建一份，用户名、密码和上一条相同
   ```

   管理员的账号要在两个文件里各有一份：管理页本身只认管理员账号，但它用到的样式、脚本、图片和全站一样认共用的那个文件。只建了上一条的话，管理页能打开但没有样式。两边同名同密码，浏览器登录一次哪里都能进。

   这个地址在公网上只靠账号挡着：密码要长、要随机，共用账号和管理员账号不要用同一个密码。
4. **生成并启用配置**：在 `deploy.env` 里填 `LINK_SERVER_NAME`（域名）和 `LINK_PORT`（端口），`PUBLIC_ORIGIN` 填 `https://域名:端口`，然后

   ```bash
   ./render_nginx.sh
   sudo cp nginx.link.conf /etc/nginx/sites-available/babacat-link
   sudo ln -sf /etc/nginx/sites-available/babacat-link /etc/nginx/sites-enabled/
   sudo nginx -t
   ```

   `nginx -t` 通过了再 `sudo systemctl reload nginx`。**报错就先把刚建的链接删掉**（`sudo rm /etc/nginx/sites-enabled/babacat-link`，再 `sudo nginx -t` 确认恢复正常）：坏配置留在那里，下次 nginx 重载或机器重启时，连 80 端口的站点也会一起起不来。常见原因是证书目录不对。
5. **验证**：先确认管理页上已经发布过工具（没发布过时 `/loaf/` 是 404），再用浏览器打开 `https://域名:端口/loaf/`，弹出登录框、填对后看到译稿台首页就是通了。填对了却是 404 或 403，多半是 nginx 读不到文件，检查：`sudo -u www-data test -r 项目目录/data/tool_release/published.html && echo ok`。

译稿台页面带 `Cache-Control: no-cache`：浏览器每次先问服务器，没变就不重新下载；管理页点了「发布」，组员刷新就是新版。从链接打开要 2.0 及以上的工具才完整可用（更早的版本连不上接口）。

#### 同一台机器上跑两份

比如旧的一份留着不动，新的一份另起在域名站点下。两份各放一个目录，各有自己的 `deploy.env` 和 `data/`，互不相干。新的那一份在 `deploy.env` 里把下面两项填成和旧的不同的值，否则会互相顶掉：

| 配置项 | 含义 | 默认 |
|---|---|---|
| `SERVICE_NAME` | systemd 用户服务的名字 | `transtool-py` |
| `BACKEND_PORT` | 后端在本机监听的端口（只给 nginx 转发用，不对外） | `5000` |

只用域名站点的那一份，不要把它生成的 `nginx.conf`（80 端口站点）启用。域名站点在一台机器上只能启用一个（配置里的限速区、日志格式的名字是固定的）。

### 4. 访问应用

将 `<PUBLIC_ORIGIN>` 换为 `deploy.env` 中的 `PUBLIC_ORIGIN`（无尾斜杠），例如 `http://你的服务器`：

```
<PUBLIC_ORIGIN>/transtool-py/index.html?project=game1
<PUBLIC_ORIGIN>/transtool-py/index.html?project=game2
<PUBLIC_ORIGIN>/transtool-py/index.html?project=novel
```

本机调试可访问（若 Nginx 监听本机 80 端口）：

```
http://127.0.0.1/transtool-py/index.html?project=game1
```

---

## 📝 项目配置

### projects.json 格式

```json
{
  "projects": {
    "game1": {
      "name": "游戏项目1",
      "description": "第一个游戏翻译项目",
      "tags": ["game", "rpg"],
      "termDict": "termDict_game1.json"
    },
    "game2": {
      "name": "游戏项目2",
      "description": "第二个游戏翻译项目",
      "tags": ["game", "action"],
      "termDict": "termDict_game2.json"
    }
  }
}
```

**字段说明：**
- `name`: 项目显示名称
- `description`: 项目描述
- `tags`: 项目标签数组（用于过滤 errDict）
- `termDict`: 术语词典文件名
- `bgImage`（可选）: 背景图文件名，原图放在 `frontend/img/`。管理页用的缩略图自动生成在 `frontend/img/thumbs/`，换图后自动更新，不需手工处理
- `priority`（可选）: `-1` 表示隐藏。可在管理页点「隱藏」/「取消隱藏」修改，会直接写入本文件并立即生效
  - 隐藏的项目对外就当作不存在：检查页面打不开，本机翻译工具用它的项目密钥也取不到术语、错词库和工具更新（返回的结果和「没有这个项目」完全一样）。只有管理页还看得到，取消隐藏后立即恢复。还有人在用的项目先不要隐藏
- `priorityBeforeHide`: 管理页隐藏项目时自动记下的原 `priority`，取消隐藏时还原，不需手工填写

### errDict.json 格式

```json
{
  "version": "2025-10-01 23:00",
  "err": {
    "錯誤詞1": {
      "correct": "正確詞1",
      "tags": ["game", "novel"]
    },
    "錯誤詞2": {
      "correct": "正確詞2",
      "tags": []
    }
  },
  "warn": {
    "易混淆字組1": "說明文字"
  },
  "repeat": ["的", "了", "是"],
  "transhint": {
    "スキル": "技能/技巧"
  }
}
```

**说明：**
- `version`: 错误词典版本号（更新词典时修改）
- `err` 中的词条通过 `tags` 筛选：
  - 如果 `tags` 为空数组 `[]`，则对所有项目生效
  - 如果 `tags` 不为空，则只对包含相应标签的项目生效
- `warn`、`repeat`、`transhint` 对所有项目全局生效

### termDict_xxx.json 格式

```json
{
  "version": "2025-10-01 23:00",
  "word": [
    {
      "ja": "スキル",
      "zh": "技能",
      "note": "游戏术语"
    }
  ]
}
```

**说明：**
- `version`: 术语词典版本号（更新词典时修改）
- `word`: 术语词数组

---

## 🎨 颜色标注功能

### 原理

使用 openpyxl 的 `CellRichText` 功能，对单元格内的特定字符设置红色：

```python
from openpyxl.cell.text import InlineFont
from openpyxl.cell.rich_text import TextBlock, CellRichText

red_font = InlineFont(color='FF0000')
rich_text = CellRichText([
    TextBlock(red_font, char) if char in mark_chars else char
    for char in content
])
sheet['C2'] = rich_text
```

### 应用场景

在**检查易错字词**模式下：
- 检测到易混淆字（如"的地得"）
- 在原文单元格中将这些字标红
- 方便译者快速定位问题

### 效果示例

原文：`这是一个測試的文本`
- "的" 是易混淆字
- 输出：这是一个測試<span style="color:red;">的</span>文本（红色）

---

## 🔍 API 文档

### 1. 健康检查

```
GET /transtool-py/api/health
```

**响应：**
```json
{
  "status": "ok",
  "timestamp": "2025-10-01T23:00:00"
}
```

### 2. 获取项目信息

```
GET /transtool-py/api/project/{project_id}
```

**响应：**
```json
{
  "project": {
    "name": "游戏项目1",
    "description": "...",
    "tags": ["game", "rpg"],
    "termDict": "termDict_game1.json"
  },
  "errDictVersion": "2025-10-01 23:00",
  "termDictVersion": "2025-10-01 23:00"
}
```

### 3. 检查 Excel 文件

```
POST /transtool-py/api/check
Content-Type: multipart/form-data
```

**参数：**
- `file`: Excel 文件 (.xlsx)
- `config`: JSON 配置字符串

**config 格式：**
```json
{
  "project": "game1",
  "mode": "common",           // 或 "spec"
  "inputCol": "C",
  "outputCol1": "E",
  "outputCol2": "F",          // 仅 common 模式
  "checkAllSheets": true,
  "includeTransHint": false   // 仅 spec 模式
}
```

**响应：**
- 返回处理后的 Excel 文件（二进制流）

---

### 4. 供本机翻译工具读取（只读）

本机翻译工具（单文件 HTML）加载稿件时从这里获取词库，之后定期更新。接口都只读、允许跨域读取，都需要项目密钥。

**错词库**（全组共用一份，不对外公开，需要任意一个项目的 ID 和它的密钥）

```
GET /api/tool/project/<项目ID>/<项目密钥>/errdict
```

返回 `errDict.json` 的内容，词条顺序与文件一致。项目不存在或密钥不对一律返回 404。

**一个项目的标签和术语**（需要项目密钥）

```
GET /api/tool/project/<项目ID>/<项目密钥>
```

返回 `{ id, name, tags, terms: { version, word: [...] } }`。项目不存在或密钥不对，一律返回相同的 404。

- 每个项目一段密钥，由服务器上的主密钥和项目 ID 算出。
- 派发表格的 info 页签格式固定，共五行：`項目`、`密鑰`、`單行字數上限`、`單格字數上限`、`行數一致`（五行都要有，值可以空着，空着就是不检查）。A 列必须依次是这五个名称，不多不少，否则工具不予加载。在管理页（需要密码）每个项目卡片上点「複製項目和密鑰」，贴到 info 页签的 A1，前两行就填好了；后三行按文件填写。
- 主密钥保存在 `data/dict_share_secret.json`（不入库，首次启动时自动生成，权限 600）。删除该文件并重启会生成新的主密钥，**所有项目的密钥随之改变**，需要重新复制、重新派发。
- 密钥会出现在 nginx 和后端的访问日志里；站点没有 HTTPS 时，它在网络上是明文传输的。

**组员自己登记的术语（自定义术语）**

组员在本机翻译工具里把遇到的词登记成自己的术语，工具会提交到这里，供负责人查看。这里**只收集，不改统一术语表**：统一术语仍在本地整理后上传。

```
POST /api/tool/project/<项目ID>/<项目密钥>/myterms
```

- 请求体是 JSON，但 Content-Type 用 `text/plain`（这样 file:// 页面不必先发预检请求）：`{ "color": "紅色", "items": [{ "id", "ja", "zh", "by", "t", "row", "src", "del" }] }`。`by` 是登记者（稿件的颜色），`t` 是登记时间（毫秒），`row`、`src` 是出处的行号和原文，`del` 为真表示删除这一条。
- 返回 `{ "ids": [已处理的 id] }`，工具据此把它们标成「已提交」。同一个登记者的同一个 id 再次提交就是更新。
- 上限：每次最多 50 条、请求体 64KB、每个项目最多 3000 条、每个项目每分钟 30 次；原文词和译名各 60 字。超出时返回 413 / 429，或不把该条放进 `ids`（工具会留着下次再试）。
- 数据保存在 `data/myterms_<项目ID>.json`（不入库，**需要的话请自行备份**）。文件损坏时接口返回 500，不会用空内容覆盖它。
- 只有 1 个 gunicorn worker 时进程内的锁才够用；改成多 worker 前要先换成文件锁。

管理页（需要密码）每个项目卡片上有「打開自定義術語」：查看、按登记者和状态筛选、批量删除、导出表格。状态是拿每一条和当前的统一术语表比出来的：`已在統一表`（词和译名都对得上，含其他可接受的译法）、`譯名不同`、`未收`。相关接口都挂在已受密码保护的 `/api/projects` 上：

```
GET   /api/projects?myterms=<项目ID>              列表
GET   /api/projects?myterms=<项目ID>&format=csv   导出
PATCH /api/projects   { "myterms": "<项目ID>", "delete": ["<登记者>|<id>", ...] }   批量删除
```

把词收进本地的术语表并上传后，这一条的状态会变成「已在統一表」，组员电脑上的登记也会在下次取术语时自动去掉。

注意：项目密钥现在也能用来提交登记。它会出现在访问日志里、没有 HTTPS 时明文传输，而且不能单独作废；拿到密钥的人可以往这个项目提交登记（有上面的上限约束，管理页可以批量删除）。

## 🛠️ 运维管理

### 启动服务

```bash
./start.sh
```

**检查内容：**
1. Python 环境
2. 依赖包
3. 词库文件
4. 启动后端
5. 测试 API

### 查看状态

```bash
./status.sh
```

**显示信息：**
- 后端进程状态
- API 健康检查
- Nginx 配置状态
- 访问地址
- 日志文件

### 停止服务

```bash
./stop.sh
```

### 重启服务

```bash
./restart.sh
```

### 查看日志

```bash
# 实时查看后端日志
tail -f logs/backend.log

# 查看 Nginx 日志
tail -f /var/log/nginx/transtool_py_access.log
tail -f /var/log/nginx/transtool_py_error.log
```

---

## 📊 性能说明

### 文件大小限制

| 文件大小 | 处理速度 | 说明 |
|---------|---------|------|
| < 10MB  | < 5秒   | 推荐 |
| 10-50MB | 5-30秒  | 可接受 |
| 50-100MB| 30-120秒| 慢但可用 |
| > 100MB | 拒绝    | 超出限制 |

#### 修改文件大小限制

如需调整文件大小限制，需要同步修改以下文件：

1. **config.py** （主配置文件）
   - 路径：`<项目根目录>/config.py`
   - 修改：`MAX_FILE_SIZE_MB = 100`

2. **frontend/js/main.js** （前端验证）
   - 路径：`<项目根目录>/frontend/js/main.js`
   - 第 90 行：`const maxSize = 10 * 1024 * 1024; // 10MB`
   - 第 92 行：错误提示文本

3. **由 nginx.conf.template 生成的 nginx.conf** （Nginx 上传限制）
   - 修改模板或生成后的 `nginx.conf` 中：`client_max_body_size 10M;`
   - 修改后需执行 `./render_nginx.sh`（若改动了依赖 deploy.env 的项），再重载 Nginx：`sudo systemctl reload nginx`

**注意：** 三处配置必须保持一致，否则会导致上传失败。当前配置为：
- 后端支持：100MB（config.py）
- 前端限制：10MB（main.js）
- Nginx 限制：10M（本地生成的 nginx.conf）
- **实际生效：10MB**（取最小值）

### 并发能力

- 单进程：1-2 个并发请求
- 建议使用 Gunicorn 多进程：
  ```bash
  gunicorn -w 4 -b 127.0.0.1:5000 app:app
  ```

---

## 🆚 与前端版本对比

| 特性 | 前端版本 (web/) | 后端版本 (web_py/) |
|-----|----------------|-------------------|
| 格式保留 | ❌ 丢失所有格式 | ✅ 完整保留 |
| 公式 | ❌ 转为值 | ✅ 保留公式 |
| 合并单元格 | ❌ 丢失 | ✅ 保留 |
| 颜色标注 | ❌ 不支持 | ✅ 支持 |
| 图片图表 | ❌ 丢失 | ✅ 保留 |
| 文件上传 | ❌ 本地处理 | ✅ 需上传 |
| 隐私性 | ⭐⭐⭐⭐⭐ | ⭐⭐⭐ |
| 性能 | ⭐⭐⭐⭐⭐ | ⭐⭐⭐⭐ |
| 大文件 | ❌ 易崩溃 | ✅ 稳定处理 |

### 选择建议

**使用前端版本 (web/)：**
- ✅ 注重隐私，不想上传文件
- ✅ 简单文本检查，不需要保留格式
- ✅ 快速检查，无需复杂处理

**使用后端版本 (web_py/)：**
- ✅ 需要保留完整 Excel 格式
- ✅ 需要颜色标注功能
- ✅ 处理复杂或大型文件
- ✅ 团队协作，共享词库

---

## 🔧 故障排查

### 1. 后端启动失败

**检查：**
```bash
# 查看详细错误
cat logs/backend.log

# 检查端口占用
lsof -i:5000

# 检查 Python 依赖
pip3 list | grep -E "Flask|openpyxl|gunicorn"
```

### 2. Nginx 502 错误

**原因：** 后端未启动或连接失败

**解决：**
```bash
# 检查后端状态
./status.sh

# 重启后端
./restart.sh

# 检查 Nginx 配置
sudo nginx -t
```

### 3. 文件上传失败

**检查：**
```bash
# 检查文件权限
ls -la /tmp/transtool_uploads/

# 检查磁盘空间
df -h /tmp

# 检查 Nginx 上传限制
grep client_max_body_size /etc/nginx/nginx.conf
```

### 4. 词库加载失败

**检查：**
```bash
# 验证 JSON 格式
python3 -m json.tool data/projects.json
python3 -m json.tool data/errDict.json

# 检查文件权限
ls -la data/
```

---

## 📈 优化建议

### 1. Gunicorn 与 Systemd

已内置，见上文「启动后端服务」：配置在 `deploy/gunicorn.conf.py` 与 `deploy/transtool-py.service.template`。
机器内存很小（1.6GB），不要调大 worker 数；检查是串行执行的，加 worker 只会增加内存风险。

### 3. 日志轮转

创建 `/etc/logrotate.d/transtool-py`：

```
<项目根目录>/logs/*.log {
    daily
    rotate 7
    compress
    missingok
    notifempty
}
```

---

## 🔐 安全建议

1. **文件上传限制**
   - 已限制文件类型 (.xlsx)
   - 已限制文件大小 (100MB)
   - 建议添加病毒扫描

2. **访问控制**
   - 建议使用 HTTPS
   - 可添加 Basic Auth 或 JWT 认证
   - IP 白名单限制

3. **临时文件清理**
   - 已自动清理处理后的文件
   - 建议定期清理 `/tmp/transtool_uploads/`

---

## 📚 相关文档

- [openpyxl 官方文档](https://openpyxl.readthedocs.io/)
- [Flask 官方文档](https://flask.palletsprojects.com/)
- [Nginx 反向代理配置](https://nginx.org/en/docs/http/ngx_http_proxy_module.html)

---

## 📝 更新日志

### v2.0.0 (2025-10-01)
- ✨ 完整保留 Excel 格式
- ✨ 支持字符级颜色标注
- ✨ 多项目配置支持
- ✨ 后端 API 实现
- ✨ 完善的运维脚本

---

## 💡 常见问题

### Q: 为什么需要上传文件？
A: 因为要使用 openpyxl 保留完整格式，必须在服务器端处理。前端 SheetJS 无法保留格式。

### Q: 上传的文件会保存吗？
A: 不会。处理完成后自动删除临时文件。

### Q: 能否离线使用？
A: 后端版本需要服务器。如需离线，可使用原始 `CHTchecker_v3.0.py` 脚本。

### Q: 支持哪些 Excel 版本？
A: 仅支持 .xlsx 格式（Excel 2007+），不支持 .xls（Excel 97-2003）。

---

**开发者：** 基于 CHTchecker_v3.0.py 改造  
**版本：** 2.0.0  
**最后更新：** 2025-10-01


