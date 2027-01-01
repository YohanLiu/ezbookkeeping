# Android 离线同步 — 从零部署与日常使用手册

本手册面向第一次搭建这套「离线安卓 App + Mac `sync-daemon` + 七牛私有桶」的人，按顺序执行即可完成部署。所有示例中的 `<尖括号>` 内容都需要替换成你自己的值；**不要把真实密钥填进仓库或发给别人**。

---

## 0. 整体架构（30 秒理解各组件在干什么）

```text
Android 手机（离线 App，Capacitor WebView + 本地 SQLite）
   │  ① 离线记/改账 → 本地 outbox → 联网时 PUT 到 S3 桶 outbox/ 前缀
   ▼
七牛云私有桶（S3 兼容接口，唯一中转站）
   │  ② Mac daemon 每 5 分钟拉取 outbox → 调本机后端 REST API 写账 → PUT acks/ 并发布 changes/ 增量
   ▼
Mac（运行 sync-daemon 的电脑，同时跑着 Docker 里的生产 ezBookkeeping）
   ③ 手机再拉 acks/ 把临时负数 ID 换成正式服务端 ID，拉 changes/ 合并其他端改动
```

- **后端服务**：运行在你的 Mac 或局域网 Docker 容器里（本例使用本机生产容器 `ezbookkeeping`，映射端口 **`8081`**）。`sync-daemon` 必须跑在**能访问到生产 API 和生产数据库文件**的那台 Mac 上。
- **Mac 关机/睡眠时**：手机离线照常记账；能连七牛时任务安全堆积在桶里 `outbox/` 中，Mac 醒来下一轮自动回放，不会丢账，也不会盲目重复入账。

---

## 1. 准备环境（Mac 与 Android 手机）

### 1.1 Mac 上需要的工具
| 工具 | 要求 | 检查命令 |
|---|---|---|
| Homebrew / Go | 支持 cgo（macOS 需装 Xcode Command Line Tools：`xcode-select --install`） | `go version` |
| Node.js | 22.x（使用内置 `node:sqlite` 跑单测） | `node -v` |
| JDK | **21**（Capacitor 7 / AGP 8 不兼容 JDK 24） | `/usr/libexec/java_home -v 21` |
| Android SDK | `platforms;android-35`、build-tools、`platform-tools`（`adb`） | `adb version` |
| Docker | 已运行，且容器里跑着生产 `ezbookkeeping` | `docker ps` |

### 1.2 确认生产后端地址与数据库文件位置
- 本机常见映射：容器 `ezbookkeeping` 把 `8080` 映射到宿主机 `8081`（`0.0.0.0:8081->8080/tcp`）。注意别把端口写成别的服务（例如本机 `8080` 若被其他 web 项目占用，API 请求就会打到错误的后端！）。
- 检查生产 API 可达（未带 Token 返回 400/401 都说明是后端在应答）：
  ```bash
  curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8081/api/v1/users/profile/get.json
  ```
- 生产 SQLite 文件路径：本例为仓库下 `<REPO>/docker-data/data/ezbookkeeping.db`（部署前确认文件存在）。
- 生产容器需启用 API Token：确认容器环境变量含 `EBK_SECURITY_ENABLE_API_TOKEN=true`（`docker inspect ezbookkeeping | grep ENABLE_API_TOKEN`）。

### 1.3 Android 真机准备
- 开启「开发者选项」（设置 → 关于手机 → 连续点击「版本号」7 次）。
- 开启「USB 调试」；用 USB 线连到 Mac 后手机上弹「允许 USB 调试吗？」勾选始终允许。
- 验证 Mac 能识别手机：
  ```bash
  adb devices -l
  ```
  - 要看到你的实体手机型号（如 vivo `VxxxxA`、小米等）。
  - 如果列表里只有 `emulator-5554` 且 manufacturer 显示 `YYB`（腾讯应用宝模拟器）或 `haotian`，说明**连的是模拟器不是真机**。

---

## 2. 七牛云配置（桶 + 最小权限子账号 + CORS）

### 2.1 建专用私有桶并记下 3 个参数
1. 进入七牛控制台 **对象存储 Kodo → 空间管理 → 新建空间**：
   - 读写权限选 **私有**（必须私有）。
   - 区域选就近国内区域（例如华东-浙江 `cn-east-1` 或华南-广东 `cn-south-1`）。
2. 建好后点进该桶的 **概览 / S3 兼容设置** 页，记录：
   - **S3 空间名 / Bucket 名称**：S3 接口真正用的空间名。七牛说明：名称全局唯一时与显示名称相同，不唯一时系统自动生成——**必须从这里抄，不能凭印象填显示名**。
   - **Region（地域代码）**：例如 `cn-east-1`。
   - **S3 Endpoint**：例如 `https://s3.cn-east-1.qiniucs.com`。

### 2.2 建最小权限 IAM 子账号 AK/SK
**不要用主账号 AK/SK。**
1. 控制台右上角头像 → **密钥管理 / AccessKey 管理 → 子账号管理（IAM 用户）** → 新建子用户（编程访问），生成该子用户的 AccessKey / SecretKey（子账号 AK 通常以 `IAM-` 开头）。
2. 给子账号绑定策略，**只允许访问这一个专用桶**，权限只需 `ListBucket`、`GetBucketLocation`（桶级）与 `GetObject`、`PutObject`、`DeleteObject`（对象级）。

策略 JSON 参考模板（把 `<S3空间名>` 换成你的实际 S3 空间名；控制台界面表单授权则对应勾选这几个动作并绑定桶与桶内对象资源）：

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:ListBucket", "s3:GetBucketLocation"],
      "Resource": ["arn:aws:s3:::<S3空间名>"]
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": ["arn:aws:s3:::<S3空间名>/*"]
    }
  ]
}
```

> **权限自查要点**：不要授予 `CreateBucket` 或 `s3:*` 全权限；若你另一个桶也跑别的业务（例如 Joplin），务必确认子账号对其他桶无权限（后面有验证方法）。
> **免费额度提醒**：七牛有按月免费请求额度（与你同账号其他桶共用）。初次 spike/验收时可在控制台记下当月已用请求数做对照，日常每 5 分钟增量轮询量很小。

### 2.3 配置桶 CORS（手机 WebView 直连 S3 必需！）
手机 App 在 WebView 里以 `https://localhost` 为来源调用浏览器 `fetch` 直连 S3。如果桶**没开启 CORS**，浏览器预检 `OPTIONS` 会返回 403 并提示 `CORS is not enabled` / 页面报 `Failed to fetch`。开启 CORS 后 SigV4 签名与私有桶权限保护照旧有效。

1. 在七牛控制台该桶的 **空间设置 / 权限设置 → 跨域设置（CORS）** 中添加规则（或粘贴下面 XML 保存）：
   - 允许来源（AllowedOrigin）：`https://localhost`（如使用 http scheme 可再加 `http://localhost`）
   - 允许方法（AllowedMethod）：`GET, PUT, HEAD, POST, DELETE`（**不要在 AllowedMethod 里填 OPTIONS**）
   - 允许请求头（AllowedHeader）：
     - `authorization`
     - `content-type`
     - `content-md5`
     - `if-match`
     - `if-none-match`
     - `x-amz-*`
   - 暴露响应头（ExposeHeader）：`ETag`、`Content-Length`、`x-amz-request-id`
   - 缓存时间（MaxAgeSeconds）：`600`

2. 验证 CORS 生效（返回 `HTTP 200` 且含 `access-control-allow-origin` 即通过）：
   ```bash
   curl -i -X OPTIONS "https://s3.<region>.qiniucs.com/<S3空间名>/manifest.json" \
     -H "Origin: https://localhost" \
     -H "Access-Control-Request-Method: GET" \
     -H "Access-Control-Request-Headers: authorization,x-amz-date,x-amz-content-sha256"
   ```

---

## 3. 准备 Mac 本地凭据文件（不进 git）

统一放在 `~/.config/ebk-sync/` 下：

```bash
mkdir -p ~/.config/ebk-sync && chmod 700 ~/.config/ebk-sync

cat > ~/.config/ebk-sync/credentials.env <<'EOF'
EBK_QINIU_AK="替换成子账号AK"
EBK_QINIU_SK="替换成子账号SK"
EBK_QINIU_BUCKET="替换成S3空间名"
EBK_QINIU_REGION="cn-east-1"
EBK_QINIU_ENDPOINT="https://s3.cn-east-1.qiniucs.com"
EOF
chmod 600 ~/.config/ebk-sync/credentials.env
```

然后为 daemon 准备一个**调用生产后端 API 的回写 Token**：
- 推荐方式（不用手去网页复制）：通过后端容器自带 CLI 在官方机制下签发一个 API Token，并把输出写入 `~/.config/ebk-sync/ezb.env`（终端里自行执行，不要把打印出来的 Token 发给别人）：

  ```bash
  # 把 <你的登录用户名> 换成 ezBookkeeping 的登录用户名
  docker exec ezbookkeeping /ezbookkeeping/ezbookkeeping userdata user-session-new \
    --username "<你的登录用户名>" --type api --expiresInSeconds 0
  ```
  - 命令输出里 `[NewToken] xxxxx` 后面的字符串就是 Token（`--expiresInSeconds 0` 表示永不过期；也可指定如 `31536000` 表示一年）。
  - 将 Token 写入 `~/.config/ebk-sync/ezb.env`（**权限必须 600**），格式为一行：
    ```bash
    printf 'EBK_API_TOKEN=%s\n' '<粘贴你的Token>' > ~/.config/ebk-sync/ezb.env
    chmod 600 ~/.config/ebk-sync/ezb.env
    ```
  - 该命令只向生产库的官方会话表新增一条 API 令牌记录，**不修改生产容器、不重启容器**。
- 也可以用网页版「设置」里提供的 API Token 功能自行生成后写入 `ezb.env`。

---

## 4. 编译并启动正式 `sync-daemon`

在克隆好的仓库根目录（分支 `android`）下操作。

### 4.1 编译二进制
```bash
export PATH="/opt/homebrew/bin:$PATH"   # Apple Silicon Mac 上的 Homebrew go 路径
mkdir -p ~/.local/bin
(cd sync-daemon && go build -o "$HOME/.local/bin/ebk-sync-daemon" ./cmd/sync-daemon)
```

### 4.2 编写正式配置 `~/.config/ebk-sync/daemon.yaml`
用下面 Python 脚本生成（脚本会自动从 `credentials.env` 读取桶名/region/endpoint；密钥都通过 `envfile` 引用权限 600 的凭据文件，**配置文件里不写明文密钥**）：

```bash
python3 - <<'PY'
import os
home = os.path.expanduser('~')
creds = {}
for line in open(os.path.join(home, '.config/ebk-sync/credentials.env')):
    line = line.strip()
    if line and not line.startswith('#') and '=' in line:
        k, v = line.split('=', 1)
        creds[k] = v.strip().strip('"').strip("'")

lines = [
    'rootPrefix: "ebk-sync/v1"',
    f'endpoint: "{creds["EBK_QINIU_ENDPOINT"]}"',
    f'region: "{creds["EBK_QINIU_REGION"]}"',
    f'bucket: "{creds["EBK_QINIU_BUCKET"]}"',
    'usePathStyle: true',
    'accessKeySource:',
    '  type: envfile',
    '  path: "~/.config/ebk-sync/credentials.env"',
    '  name: "EBK_QINIU_AK"',
    'secretKeySource:',
    '  type: envfile',
    '  path: "~/.config/ebk-sync/credentials.env"',
    '  name: "EBK_QINIU_SK"',
    'apiTokenSource:',
    '  type: envfile',
    '  path: "~/.config/ebk-sync/ezb.env"',
    '  name: "EBK_API_TOKEN"',
    'ezapiBaseURL: "http://127.0.0.1:8081"',  # 你的生产 API 地址；测试环境可指向隔离容器
    'prodDBPath: "/绝对路径/docker-data/data/ezbookkeeping.db"',  # 改成你的生产 SQLite 路径！
    'stateDir: "~/.local/share/ebk-sync"',
    'statusListen: "127.0.0.1:18765"',
    'cronIntervalSec: 300',   # 最小允许 300 秒（5 分钟），低于 300 会拒绝启动
    'httpTimeoutSec: 60',
]
p = os.path.join(home, '.config/ebk-sync/daemon.yaml')
open(p, 'w').write('\n'.join(lines) + '\n')
os.chmod(p, 0o600)
print('written', p)
PY
```

> 修改 `prodDBPath`：把上面脚本里 `prodDBPath` 那行的路径改成你真实的 `ezbookkeeping.db` 路径（可以是容器映射目录里的文件路径）。
> 可选 `mobileMacBaseURL`：如果希望以后手机在 Mac 可达时拉取历史图片（通过局域网或 Tailscale 访问 Mac），可以加上 `mobileMacBaseURL: "http://<Mac局域网地址>:<端口>"` 之类配置。不配也能正常同步文字账目。

### 4.3 首次发布全量初始快照（bootstrap）并自检一轮
```bash
# 1) 导出全量初始数据快照到桶里正式前缀（epoch=1，手机首次导入就靠它）
~/.local/bin/ebk-sync-daemon --export-bootstrap --config ~/.config/ebk-sync/daemon.yaml

# 2) 手动跑一整轮同步周期，确认探查、回放、changes 发布无报错
~/.local/bin/ebk-sync-daemon --once --config ~/.config/ebk-sync/daemon.yaml

# 3) 查看本地状态摘要
~/.local/bin/ebk-sync-daemon --status --config ~/.config/ebk-sync/daemon.yaml
```

### 4.4 配置 macOS LaunchAgent 常驻自启（后台同步项目）
> 直接 shell 里 `&` 后台运行的进程在终端或会话结束后会被杀掉，**必须交给 macOS `launchd`** 才能开机自启、崩溃自拉起。

1. 新建 `~/Library/LaunchAgents/com.yohan.ebk-sync-daemon.plist`：

```bash
mkdir -p ~/.local/share/ebk-sync/logs ~/Library/LaunchAgents
python3 - <<'PY'
import os, plistlib
home = os.path.expanduser('~')
p = os.path.join(home, 'Library/LaunchAgents/com.yohan.ebk-sync-daemon.plist')
d = {
    'Label': 'com.yohan.ebk-sync-daemon',
    'ProgramArguments': [
        os.path.join(home, '.local/bin/ebk-sync-daemon'),
        '--loop',
        '--config',
        os.path.join(home, '.config/ebk-sync/daemon.yaml'),
    ],
    'RunAtLoad': True,
    'KeepAlive': True,
    'ThrottleInterval': 10,
    'WorkingDirectory': home,
    'StandardOutPath': os.path.join(home, '.local/share/ebk-sync/logs/daemon.out.log'),
    'StandardErrorPath': os.path.join(home, '.local/share/ebk-sync/logs/daemon.err.log'),
    'EnvironmentVariables': {'PATH': '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin'},
}
with open(p, 'wb') as f:
    plistlib.dump(d, f)
PY

# 加载并启动
launchctl bootout "gui/$(id -u)/com.yohan.ebk-sync-daemon" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.yohan.ebk-sync-daemon.plist
```

2. 首次注册后，macOS 右上角可能弹出系统通知：**「后台项目已添加 — … 是可在后台运行的项目」**。这是系统正常行为，表示自启服务已生效。你也可以在 **系统设置 → 通用 → 登录项与扩展** 中看到它。

3. 验证与管理命令：
   ```bash
   # 查看运行状态（看到 state = running 即正常）
   launchctl print "gui/$(id -u)/com.yohan.ebk-sync-daemon" | grep -E "state|pid"
   # 浏览器打开本地状态核查页（仅监听 127.0.0.1，外部访问不到）
   open http://127.0.0.1:18765/
   # 重启 daemon（更新代码或改了 daemon.yaml 后执行）
   launchctl kickstart -k "gui/$(id -u)/com.yohan.ebk-sync-daemon"
   # 停止并不再自启
   launchctl bootout "gui/$(id -u)/com.yohan.ebk-sync-daemon"
   # 查看每轮同步报告日志
   tail -n 30 ~/.local/share/ebk-sync/logs/daemon.err.log
   ```

---

## 5. 打包并签名 Android APK、安装到手机

### 5.1 准备签名文件（只需做一次）
仓库把签名密钥放在仓库之外，避免泄密。你可以用 keytool 生成一个自签名证书（仅供自己安装，不上架应用市场）：

```bash
mkdir -p ~/.config/ebk-sync
keytool -genkeypair -v -keystore ~/.config/ebk-sync/release.keystore \
  -alias ezbookkeeping -keyalg RSA -keysize 2048 -validity 10000
chmod 600 ~/.config/ebk-sync/release.keystore

cat > ~/.config/ebk-sync/android-keystore.properties <<'EOF'
storeFile=/Users/你的用户名/.config/ebk-sync/release.keystore
storePassword=<你的keystore密码>
keyAlias=ezbookkeeping
keyPassword=<你的key密码>
EOF
chmod 600 ~/.config/ebk-sync/android-keystore.properties
```

> 如果团队/项目已有测试签名库（例如本项目本机曾在 `.git/ebk-android-keystore/` 下生成过 `local-test.keystore` 与 `android-keystore.properties`），保持使用**同一个** keystore 即可：
> - 同一 keystore 覆盖安装（`adb install -r`）不会丢数据。
> - 若换用不同 keystore 签名，安卓会报 `INSTALL_FAILED_UPDATE_INCOMPATIBLE`，需要先卸载旧包（**会清空手机本地未同步草稿，卸载前务必确认已同步完成**）再装。

### 5.2 构建 release APK
```bash
export JAVA_HOME="$(/usr/libexec/java_home -v 21)"
export ANDROID_HOME="$HOME/Library/Android/sdk"
bash android-app/scripts/make-apk.sh
```
- 脚本会自动执行离线前端构建（`EBK_OFFLINE=1`）→ `cap sync android` → `./gradlew assembleRelease`。
- 成功后 APK 位于：`android-app/android/app/build/outputs/apk/release/app-release.apk`。

### 5.3 安装到手机
```bash
# 查看当前连接的所有 adb 设备序列号（务必确认是你的实体手机，不是 emulator-5554 模拟器）
adb devices -l

# 指定手机序列号安装并启动（-r 表示覆盖升级，保留 App 已有数据）
ANDROID_SERIAL=<你的手机序列号> bash android-app/scripts/install-apk.sh
```
如果手机屏幕弹出「允许通过 USB 安装应用」提示，在手机上点击**允许/继续安装**。

> 以后更新 App 代码：重新跑 `make-apk.sh` 和 `install-apk.sh`（`-r` 覆盖安装）即可，**不要清除 App 数据**，手机上已导入的配置和本地未同步草稿都会保留。

---

## 6. 在手机端导入配置、完成首次建库

App 首次启动会显示 **「本地账本 · 首次同步设置」** 页面，提供「粘贴 JSON」「导入 JSON 文件」「扫码」三种方式。

> **为什么推荐 JSON 文件导入 / 粘贴导入**：
> - 本项目已拍板**不专门补自研摄像头扫码解码逻辑**（默认通过其他方式导入；面板中扫码按钮依赖系统 `BarcodeDetector` 支持）。
> - daemon 状态页 `/qr`（如 `http://127.0.0.1:18765/qr`）显示的二维码内容目前包含 `s3Endpoint`、`s3Region`、`bucket`、`sync-daemon` 的 `rootPrefix`、`accessKey`、`secretKey`，**但缺了手机必填的 `deviceId` 字段**！因此建议直接用下面生成的完整 JSON 做文件导入最稳妥（粘贴到手机文本框也行）。

### 6.1 生成手机导入 JSON 并推到手机 Download 目录
下面脚本会生成带**新手机 `deviceId`** 的配置 JSON（同一前缀下每台手机用独立 `deviceId`）：

```bash
python3 - <<'PY'
import os, json, secrets, sqlite3
home = os.path.expanduser('~')
cred_dir = os.path.join(home, '.config/ebk-sync')
creds = {}
for line in open(os.path.join(cred_dir, 'credentials.env')):
    line = line.strip()
    if line and not line.startswith('#') and '=' in line:
        k, v = line.split('=', 1)
        creds[k] = v.strip().strip('"').strip("'")

cfg = {
    'v': 1,
    's3Endpoint': creds['EBK_QINIU_ENDPOINT'],
    's3Region': creds['EBK_QINIU_REGION'],
    'bucket': creds['EBK_QINIU_BUCKET'],
    'rootPrefix': 'ebk-sync/v1',        # 必须与 daemon.yaml 中的 rootPrefix 完全一致
    'deviceId': 'dev-' + secrets.token_hex(4),  # 只允许字母数字、下划线、短横线
    'accessKey': creds['EBK_QINIU_AK'],
    'secretKey': creds['EBK_QINIU_SK'],
}
p = os.path.join(cred_dir, 'phone-config.json')
with open(p, 'w') as f:
    json.dump(cfg, f, ensure_ascii=False, indent=2)
os.chmod(p, 0o600)
print('saved:', p, 'deviceId:', cfg['deviceId'])
PY

# 推到手机公共 Download 目录（把 <手机序列号> 换成你的）
adb -s <手机序列号> push ~/.config/ebk-sync/phone-config.json /sdcard/Download/phone-config.json
```

### 6.2 手机上操作（首次导入需保持手机联网）
1. 在手机上打开 App，停留在「本地账本 · 首次同步设置」页。
2. 点 **方式②「选择文件」** → 在系统文件选择器里打开 **Download（下载）** 目录，选中 **`phone-config.json`**。
   - 找不到文件时，可在文件选择器左上角菜单选「下载 / Download」，或在右上角菜单开启「显示内部存储文件」。
   - 习惯手动粘贴的也可以把 Mac 上 `~/.config/ebk-sync/phone-config.json` 的内容粘贴到方式①文本框，再点「导入并建库」。
3. 选中后自动开始导入：下载初始快照（含你全部历史账目）并写入手机本地 SQLite。几千条流水一般需要 **10～30 秒**，期间按钮显示「正在导入…」，请保持前台不要切后台。
4. 成功后自动刷新进入首页。此后密钥只保存在 App 安全加密存储（SecureStore）里。
5. **安全清理（重要）**：导入成功后，把明文 JSON 从手机删掉：
   ```bash
   adb -s <手机序列号> shell rm -f /sdcard/Download/phone-config.json
   ```

---

## 7. 验收与日常使用

### 7.1 快速验证四步（真机实测通过的标准流程）
1. **离线冷启动**：手机上拉通知栏开启**飞行模式** → 杀掉 App（在后台卡片划掉，或电脑执行 `adb shell am force-stop dev.yohan.ezbookkeeping`）→ 重新打开 App。应在几秒内看到全量首页金额（连历史月度数据都在）、无报错弹窗 toast。测完关掉飞行模式。
2. **数据库自检（大整数与二进制字段）**：点首页右下角 **「本地同步」** 浮标 → 在面板点 **「运行本地库自检」**，下方出现「本地 SQLite 自检全部通过（4/4）」即通过。
3. **同步链路闭环（建议先用一笔小额测试账验证）**：
   - 手机在 App 里新建一笔小额支出 → 回到「本地同步」面板点 **「立即同步一轮」**（或等 1 个同步周期）。
   - 正常时手机本地临时负 ID 会变成正式服务端 ID，`可改草稿` 等计数回落；几秒到 5 分钟内 **Mac 上的网页版** 刷新能看到这笔账（Mac daemon 每 5 分钟跑一轮回放）。
4. **日常同步节奏**：
   - 手机联网（Wi-Fi 或移动数据能上七牛）就会把 outbox 推到桶里。
   - Mac 上的 daemon 每 5 分钟跑一轮（也可在 daemon 本地状态页 http://127.0.0.1:18765 查看详情，或在面板点「立即同步一轮」立即拉云端新数据）。
   - 手机提示「桶连接状态：未连接（Mac 不可达）」是指 **`macReachable` 指标**（探测 Mac 本机图片/会话服务的可达性，取决于 `mobileMacBaseURL` 配置）；只要上面「最近同步时间」在更新且没有红色 `最近错误`，说明和 S3 桶的同步是正常的。
   - 首页分类排行与「统计」页的分类统计饼图/条形图、收支趋势均已本地实时计算可用；仅「资产趋势」仍未本地计算（提示「请回网页版查看完整统计」）。
   - **导出 CSV 快捷入口**：在右下角「本地同步」面板点击 **「导出流水 CSV」**，会把已确认的流水导出为 `ezbookkeeping-<日期时间>.csv` 到手机公共 **`Documents`（文档）目录**（「文件管理 → 文档」里可见；默认无 BOM、格式与网页版 CSV 导出一致；未确认草稿自动剔除并在提示里注明笔数）。

### 7.2 多设备 / 重装注意
- 新增第二台手机时：用同一桶和 `rootPrefix`、**全新的 `deviceId`** 生成一份新 JSON 导入即可，两台手机之间的改动会通过 daemon 发布的 `changes/` 互相合并。
- 绝对不要在两台正在用的手机上**同时共用同一个 `deviceId`**，否则 seq 序列会互相踩踏。

---

## 8. 常见问题与踩坑速查（FAQ）

以下均是项目真机实测遇到过的问题，前 6 项代码已修复并合入 `android`，如果你拉的是最新 `android` 代码，理论上不会再遇到；记录下来是为了方便判断旧包或定位同类现象：

| 现象 / 报错 | 真实原因 | 处理办法 / 状态 |
|---|---|---|
| 点导入报 `Failed to fetch`，但手机网络正常 | 七牛桶没开启 CORS，WebView `fetch` 的 OPTIONS 预检被 403 拒绝 | 按 **§2.3** 配好桶 CORS 并用 curl 验证 200；纯桶配置，不用重装 App |
| `CreateConnection: Connection ebk_offline already exists` | 代码曾把原生 `CapacitorSQLite.createConnection()` 的返回值（实际是 `void`）当成连接对象 | **已修复**（`485ddf19`，改用官方 `SQLiteConnection` 管理类与 `SQLiteDBConnection`）。更新到最新代码重打 APK |
| `Run: Failed in beginTransactionAlready in transaction` | 插件 `connection.run()` 默认每条 SQL 自动包事务（`transaction=true`），和外层事务冲突 | **已修复**（`0a973909`，事务内外单条 run/execute 均传 `transaction=false`）。更新重打 APK |
| `Run: No value for type`（导入到写 BLOB 数据时报错） | 原生插件 BLOB 参数只接受 `{type:'Buffer', data:[...]}`，直接传 `Uint8Array` 被序列化成普通对象 | **已修复**（`da7b77ea`，入参转 Buffer JSON；查询返回字节数组自动转 `Uint8Array`）。更新重打 APK |
| 导出 bootstrap 报 `no such table: transaction_notes` | 生产服务端版本较旧/未开启备注子表，库中无 `transaction_notes` 表，原代码当作必存在表硬查 | **已修复**（`1e4e4eb4`，可选备注表不存在时按空表处理，表存在时列校验仍严格） |
| 悬浮「本地同步」条变成横跨屏幕宽条、面板标题折行、「关闭」按钮变形 | Framework7 全局样式 `button { width: 100% }` 作用到了未指定宽度的 `<button>` 上 | **已修复**（`5c5e7479`，加 `width: auto` 与防折行） |
| 跨桶权限测试：GET 别的桶返回 `404` 而不是 `403` | S3 标准防探测语义：无目标桶 `ListBucket` 权限时，请求一个不存在的对象返回 404 隐藏其存在性 | 用**只读 LIST（ListObjects）** 测跨桶权限更准：返回 `403 AccessDenied` 即证明隔离生效 |
| `PutBucketCORS` 脚本报 `Missing required header: Content-MD5` | S3 修改桶配置类接口强制要求请求头带 `Content-MD5` 且参与 SigV4 签名 | 走七牛控制台网页配置最省事，或使用官方 SDK/带完整 SigV4 签名的脚本 |
| 调用 `http://127.1:8080` 报 `not found` JSON 或打到了别的应用 | Mac 上别的 Docker 服务占用了 `8080`（如本机 8080 被另一个 web 项目占用） | `docker ps --format '{{.Names}} {{.Ports}}'` 查清端口映射，确认后端真实端口（如 `8081`） |
| APK 覆盖安装失败 `INSTALL_FAILED_UPDATE_INCOMPATIBLE` | 手机上旧包签名和新 APK keystore 不一致 | 确认无未同步本地草稿后备份必要数据，卸载旧包重装；并沿用同一个 keystore |
| `adb devices` 只看到 `emulator-5554` | 当前挂着的是电脑上的模拟器（如应用宝模拟器），真机 USB 没授权/没识别 | 检查数据线、手机上重新点「允许 USB 调试」；脚本中用 `ANDROID_SERIAL` 明确指定真机序列号，避免误装模拟器 |
| 手机上「本地同步」面板显示 `manifest: Failed to fetch` 红字 | 飞行模式/断网时后台自动同步尝试访问桶失败留下的 `lastError` | 恢复网络后在面板点「立即同步一轮」，成功一轮后红字自动清除（不是弹窗，也不影响本地离线使用） |
| Online Backup 在极端并发写下超时 | 默认 3 秒锁等待上限内抢不到读锁 | **已内置增强**（`23cbbb3c`）：daemon 快照遇 Online Backup 失败会自动回退一次 `VACUUM INTO`，日志会打印 fallback 提示 |
| 列表金额不显示、标题显示成「支出」、点详情报 `Transaction not found: <大数尾号00>` | `SELECT t.*` 未给 ID 列加 `CAST AS TEXT`，63 位 ID（>2^53）被原生桥 float64 舍入，导致与账户/分类表键不匹配、详情按错 ID 查库 | **已修复**：列表/月/详情查询改为对 `kind===id` 列统一 `CAST(... AS TEXT)`，并补了非 float64 精确值 ID 回归测试。重新打 APK 覆盖安装即可（数据保留） |

| 统计页饼图/趋势显示「没有数据」（未升级或查看资产趋势） | 2027-01 之前旧包未做本地统计；或当前在看**资产趋势**（本期仍未本地适配） | 更新到最新 `android` 代码重打 APK 后，分类统计与收支趋势均已本地支持；资产趋势请回网页版查看 |
| 面板点「导出流水 CSV」提示「本地暂无可导出的流水」 | 本地已确认主腿流水为 0 笔（或仅剩负数临时 ID 的未确认草稿） | 属保护性设计：0 行不写空 CSV（空表头文件回导默认导入器会报 Time 解析错）。先在联网下同步或记几笔已确认流水再导 |
| 导出成功但找不到文件 / 提示「Android 12 及以下可能缺少存储权限」 | 文件写入的是公共 **`Documents`（文档）目录** 而不是 `Download`；Android 12 及以下插件会检查存储权限而清单未声明 | 在「文件管理 → 文档」查看；正式支持基线为 **Android 13+**（目标机 Android 16 无权限弹窗）。导出默认无 BOM，中文可在导入向导按 UTF-8 打开 |

## 8.5 本地新增只读能力与网页版的口径 / 有意差异（2027-01 更新）

以下三项只读功能已支持本地离线使用（详见 `plans/2027-01-android-offline-readonly-extensions.md`）：分类统计（饼图/条形图）+ 收支趋势、计划交易本月发生时间推算、`getAllTransactions` 全量流水查询与面板导出 CSV。口径与上游的差异说明如下（已单测覆盖）：

1. **统计时区归属口径（与上游对齐，非差异）**：`useTransactionTimezone=false`（设备时区）按紧区间过滤，与上游等价；`useTransactionTimezone=true`（交易时区）按「粗窗口 + 每行自身 `timezone_utc_offset` 的本地日期时间二次过滤」，归属结果与网页版同设置一致。趋势按每行自身时区（或设备时区，随设置开关）决定归属年月。外币账户在无本地汇率表时，前端 `statistics.ts` 对 `amountInDefaultCurrency=null` 的项按上游逻辑不计入默认币种汇总（可在网页版补汇率口径）。
2. **趋势年月参数**：`startYearMonth`/`endYearMonth` **空串或缺省表示该侧不限**（对齐上游 `GetNumericYearMonthRange`）；仅格式非法（非 `YYYY-M`/`YYYY-MM`）时本地降级返回 `[]` 不抛错（上游返回报错）。
3. **非法 `tagFilter`**：格式错误项（非两段、`type` 非 0–3、标签 ID 非整数）上游返回 **HTTP 400**；本地为保证页面不崩与路由空参数安全，静默 `console.debug` 跳过该非法项，展示未应用该项过滤的结果。
4. **`keyword`**：上游不 `trim()`（直接拼 `%kw%` 且只匹配 `comment` 列）；本地对关键词先 `trim()`（避免只输入空格时误匹配全表），仅匹配 `comment`（不含 `transaction_notes`），与上游一致。`tagFilter` 支持 0–3 类型与 `none`，子查询带时间窗口且加 `transaction_id IS NOT NULL` 防 NULL 丢行。
5. **本地未确认草稿（负数临时 ID）**：统计、趋势与 `getAllTransactions` **包含**本地未确认草稿（保证离线视图自身一致，与网页版对拍会存在未确认差额）；**CSV 导出排除**负数临时 ID 草稿，并在成功提示中注明「另有 N 笔本地未确认草稿未导出」，避免导出幻影行。
6. **CSV 格式与 0 行边界**：CSV 与上游一致的 14 列、`\n` 换行、**默认无 BOM**（可回导 ezbookkeeping 默认 CSV 导入器），文本字段按上游 `ReplaceDelimiters` 把换行和英文逗号替换成单个空格（不做 RFC4180 引号包裹，`"` 原样保留），排序补了 `transaction_id DESC` 次级键（上游仅按时间排序）属有意稳定化。**0 笔可导出流水时不写文件**并提示「本地暂无可导出的流水」。
7. **返回顺序与性能**：统计 `items` 顺序上游为 Go map 随机遍历、本地为 SQL 确定顺序，前端不依赖顺序；趋势会拉回粗窗口内行到 JS 按月聚合（个人账本毫秒级），`getAllTransactions` 的 `withPictures` 逐笔解析图片在超大账本首屏可能有额外耗时（Explorer 页观察项）。


---

## 9. 安全红线清单（部署给别人时也请一并告知）

1. 桶必须**私有读写**，CORS 只放行手机 WebView 的 origin（`https://localhost`），不要图省事设成 `*` 或把桶改公开。
2. 只用**最小权限 IAM 子账号 AK/SK**，绝不用主账号 AK/SK；`credentials.env`、`ezb.env`、`daemon.yaml`、`android-keystore.properties` 权限统一 `chmod 600`。
3. 含 AK/SK 的 `phone-config.json` 导入完手机后，**同时删除手机 Download 里的副本**；Mac 本地如不需要保留导入文件也可一并删除（以后重装 App 可重新生成）。
4. `sync-daemon` 回写只调官方 API，绝不直接写生产 SQLite；生产快照只读 Online Backup（失败回退 `VACUUM INTO`），绝不删除生产库 journal、不随意重启生产容器。
5. 本仓库公开在 GitHub 时，**不要**把真实桶名、AK/SK、Token、Tailscale 内网域名或真实账目截图提交进 git。项目自带 `sync-daemon/scripts/check-privacy.sh` 可做提交前扫描。
