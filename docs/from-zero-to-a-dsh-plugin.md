# 从零做一个 DSH 插件

如果你想给自己或团队写一个 DeepSeek Harness（DSH）插件，最容易卡住的往往不是业务逻辑，而是包结构：`package.json` 里的导出字段、补丁声明、`files` 白名单，以及客户端面板怎么在没有浏览器的情况下跑测试。

这篇教程以 `dsh-plugin-toolkit@0.23.3` 为准，带你从空目录初始化一个名为 `hello-dsh` 的右侧栏面板插件，走完开发、测试、体检、打包验证的全过程，并拆解三个常见坑在 `0.23.3` 里是怎么处理的。

## 环境要求

- Node.js `>= 18` 与 `npm`
- DeepSeek Harness `>= 0.2.0`（本文校验环境中的 `dsh --version` 输出为 `0.2.2-rc.5`）
- 客户端测试依赖 `jsdom`、`react`、`react-dom`（脚手架会自动写入 `devDependencies`）

## 1. 初始化插件项目

在一个干净的工作目录下，运行脚手架命令创建 `hello-dsh`：

```sh
npx dsh-plugin-toolkit@0.23.3 init ./hello-dsh --name hello-dsh --title "Hello DSH"
```

实际输出（第一行路径会展开为当前工作目录的绝对路径）：

```text
created 8 file(s) in <你的工作目录>/hello-dsh
  .github/workflows/ci.yml
  .gitignore
  README.md
  client.js
  cordis.patch.yml
  index.js
  package.json
  test/panel.test.mjs

next: npm install && npm test && npm run doctor
```

脚手架生成的几个核心文件各自承担不同职责：

- `package.json`：声明了 `"type": "module"`、`engines.dsh: ">=0.2.0"`、`exports["."]`（指向 `./index.js`）、`exports["./client"]`（指向 `./client.js`）、`dsh.bundle.patch` 与 `dsh.client`，以及 `files` 白名单。
- `index.js`：Node 侧入口，导出 `name` 和 `apply()`。纯前端面板通常不需要在这里写逻辑，但这个导出必须存在。
- `client.js`：浏览器侧 bundle，调用 `window.__ModuleLoader__.load({ id, factory })`，向右侧栏注册 `sidebarRightTabs` 类型和 `sidebar.right.pane.tab` 插槽。
- `cordis.patch.yml`：声明插件名称与默认配置，供 DSH 加载器识别。
- `test/panel.test.mjs`：基于 `node:test` 和 `dsh-plugin-toolkit/testkit` 的面板测试。

### 坑 1（首屏流程）：`init` 之后别直接 `verify`

如果参考旧文档或随手复制命令行，很容易在 `init` 之后直接执行 `verify .` 而跳过进入目录和安装依赖。因为 `verify` 需要在本地 `jsdom` + `react` 环境中挂载 `client.js`，依赖未安装时运行会以退出码 `1` 失败，并报：

```text
dsh-plugin verify: stopped at mount
  ✗ mount: the bundle was not tried: testkit needs jsdom where the plugin is installed: run npm install --save-dev jsdom react react-dom in this directory
```

在插件目录之外运行时（例如 `verify hello-dsh`），最后一句换成 `cd hello-dsh && npm install --save-dev jsdom react react-dom`。已发布的 `0.23.2` 及更早版本把同一种情况写成 `the installed bundle does not mount: …`，还带一个解析后的绝对路径；输出虽然停在「挂载」这一步，Bundle 本身并没有问题，照最后一句装上依赖再跑即可。

在 `dsh-plugin-toolkit@0.23.3` 中，包内 `README.md` 首屏已经把完整顺序补齐为：

```sh
npx dsh-plugin-toolkit@latest init ./my-panel --name my-panel
cd my-panel
npm install
npx dsh-plugin-toolkit@latest verify .
```

按提示先进入目录并安装依赖，再执行后续检查即可。

## 2. 安装依赖并运行面板测试

进入插件目录，安装依赖并运行单元测试：

```sh
cd hello-dsh
npm install
npm test
```

`npm test` 实际执行 `node --test`，输出如下（耗时数字因机器而异；开发模式下 React 18 可能在 stderr 打印 `not wrapped in act(...)` 警告，不影响测试通过）：

```text
✔ the panel renders and its button counts (<耗时因机器而异>)
ℹ tests 1
ℹ suites 0
ℹ pass 1
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms <耗时因机器而异>
```

`test/panel.test.mjs` 的内容很短，适合直接作为后续开发新面板的起点：

```js
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { mountClient } from 'dsh-plugin-toolkit/testkit';

const here = path.dirname(fileURLToPath(import.meta.url));

test('the panel renders and its button counts', async () => {
  const panel = await mountClient({
    file: path.join(here, '..', 'client.js'),
    copy: { 'hello-dsh': { tabTitle: 'Hello DSH', title: 'Hello DSH', body: 'This panel came from dsh-plugin init.', clicks: 'Clicks' } },
  });
  assert.match(panel.text(), /Hello DSH/);
  await panel.click('button');
  assert.match(panel.text(), /Clicks: 1/);
  await panel.unmount();
});
```

如果你只想快速看一眼面板渲染出来的纯文本，也可以运行：

```sh
npx dsh-plugin mount ./client.js
```

输出：

```text
Hello DSH This panel came from dsh-plugin init. Clicks: 0
```

## 3. 静态体检与打包前验证

先运行静态检查：

```sh
npm run doctor
```

输出：

```text
ok  hello-dsh@0.1.0 (host >=0.2.0)
```

`doctor` 会核对 `package.json`、`cordis.patch.yml`、`README.md` 以及导出声明，但它只读当前工作目录。真正发布或安装前，必须再跑一次 `verify`：

```sh
npx dsh-plugin verify .
```

输出：

```text
ok  packed 5 file(s), installed the tarball, mounted the panel
    Hello DSH This panel came from dsh-plugin init. Clicks: 0
```

`verify` 之所以不能被 `doctor` 替代，是因为它按真实安装路径走了一遍：

1. 先执行一次打包，读的是 tarball 里的文件清单，而不是本地工作目录；
2. 把打出来的 `.tgz` 安装进临时目录，并用包名（bare specifier）导入根导出；
3. 在 `jsdom` 中真正执行 `client.js` 并挂载面板，确认没有未声明的服务访问或运行时报错。

### 坑 2（React 18 生产模式 `verify` 崩溃）：`0.23.1` 及更早存在，`0.23.2` 已修复

- **为什么发生**：脚手架默认安装的依赖是 `react@^18.3.1`。在 React 18 的生产构建（`NODE_ENV=production`）下，`React.act` 依然作为一个函数存在于导出对象上，但只要调用它就会抛出 `act(...) is not supported in production builds of React`。`0.23.1` 及更早版本只检查了 `typeof React.act === 'function'`，于是在生产模式下把 `React.act` 当成可用函数调用，导致 `verify` 直接崩溃。
- **如何发现**：在 CI 或本地环境设置 `NODE_ENV=production` 后运行 `dsh-plugin verify .` 时稳定复现（对应 Issue #274）。
- **`0.23.2` 的处理方式**：`lib/testkit/mount.mjs` 针对 React 18 且 `NODE_ENV === 'production'` 的情况增加了探针调用——捕获到 `not supported in production builds of React` 这条报错时，自动回退到原有的 `setImmediate` 调度等待逻辑；其他 `act` 异常仍原样抛出。

使用 `0.23.2` 及更高版本时，可以用下面这条命令自行确认生产模式下的 `verify` 已经正常通过：

```sh
NODE_ENV=production npx dsh-plugin verify .
```

输出：

```text
ok  packed 5 file(s), installed the tarball, mounted the panel
    Hello DSH This panel came from dsh-plugin init. Clicks: 0
```

## 4. 检查打包内容与 `files` 白名单

执行 `npm pack --dry-run`，确认最终打进发布包的文件：

```sh
npm pack --dry-run
```

输出：

```text
npm notice 📦  hello-dsh@0.1.0
npm notice Tarball Contents
npm notice 577B README.md
npm notice 2.1kB client.js
npm notice 73B cordis.patch.yml
npm notice 123B index.js
npm notice 846B package.json
npm notice Tarball Details
npm notice name: hello-dsh
npm notice version: 0.1.0
npm notice filename: hello-dsh-0.1.0.tgz
npm notice package size: 1.8 kB
npm notice unpacked size: 3.7 kB
npm notice total files: 5
hello-dsh-0.1.0.tgz
```

### 坑 3（`files` 白名单）：哪些该进包、哪些不该进

- **为什么重要**：`package.json` 的 `files` 字段决定了哪些文件会被 `npm pack` 打包发布。如果漏掉 `client.js` 或 `cordis.patch.yml`，本地测试和 `doctor` 看工作区文件都在，但用户安装后的包里缺文件，面板会直接加载失败；反过来，如果把测试夹具或内部文档写进 `files`，又会把无关文件一起发布出去。
- **如何发现**：发布前跑 `npm pack --dry-run` 查看 `Tarball Contents`，或者像 `dsh-plugin-toolkit` 那样把安装后的 tarball 作为测试边界来检查。
- **`0.23.2` 起的处理方式**：`hello-dsh` 脚手架生成的 `files` 白名单默认只包含运行所需的 4 个文件（`index.js`、`client.js`、`cordis.patch.yml`、`README.md`，外加 npm 自动包含的 `package.json`），不会把 `test/` 或 `.github/` 打进包里；同时 `dsh-plugin-toolkit` 自身从 `0.23.2` 起也从 `package.json` 的 `files` 列表里移除了 6 个 `fixtures/` 测试夹具文件和内部审计文件 `docs/ecosystem-audit-2026-11-03.txt`。
- **两个 `0.23.2` 还不会提醒的情况（`0.23.3` 已补上）**：① `files` 写成 `["."]` 或 `["./"]` 看着像「全部打包」，实际一个文件都匹配不上（`"."` 在 npm 8–11 下都是如此，`"./"` 至少在 Node 18 自带的 npm 8 下如此），包里只剩 npm 总是包含的那几个文件。`doctor` 报缺文件时会附上这个原因，并建议列明文件或改用 `"**/*"`。② `files` 写得太宽时，测试、CI 配置和内部文档会跟着发布，而 `doctor` 只看工作区、看不出来。`verify` 会真实打包，并对包里疑似不该发布的文件给一行 `! also packed: …` 提示；它只是提示，不判失败。发布前跑一次 `verify` 就能看到。

## 5. 安装到 DSH 与后续发布（未在本机实际运行）

> **说明**：本节命令仅依据本机 `dsh --help`、`dsh plugin --help`、`npx dsh-plugin --help` 与工具 `README.md` 整理，**未在当前机器实际运行**（未修改 `~/.dsh` 配置，也未执行真实发布）。实际安装前请以你本机所用 DSH 版本的帮助信息或官方文档为准。

将插件安装到指定 profile 的命令格式为（将 `<name>` 替换为你实际使用的 profile 名称，例如 `desktop` 或 `dsh-tui`；按 `dsh plugin --help` 说明，`--profile <name>` 首次使用不存在的名称时会新建 profile）：

```sh
dsh plugin --profile <name> add <package-or-path>
```

工具 README 中也给出了默认 profile 的简写形式：

```sh
dsh plugin add <package>
```

如果你已经准备好发布到 npm 并提交到市场索引，可以按 `npx dsh-plugin --help` 的说明先用预览模式检查发布步骤：

```sh
npx dsh-plugin release . --dry-run
```

## 常用命令速查

| 阶段 | 命令 | 作用 |
| --- | --- | --- |
| 初始化 | `npx dsh-plugin-toolkit@0.23.3 init ./hello-dsh --name hello-dsh --title "Hello DSH"` | 生成可直接通过检查的插件骨架 |
| 单元测试 | `npm test` | 在 `jsdom` 中挂载 `client.js` 并测试交互 |
| 快速预览 | `npx dsh-plugin mount ./client.js` | 在终端打印面板渲染文本 |
| 静态体检 | `npm run doctor` | 检查 manifest、导出、补丁与 README |
| 打包验证 | `npx dsh-plugin verify .` | 打包、安装 tarball 并实际挂载面板 |
| 生产模式自检 | `NODE_ENV=production npx dsh-plugin verify .` | 确认生产构建下同样可挂载通过 |
| 清单核对 | `npm pack --dry-run` | 检查最终进入 `.tgz` 的文件白名单 |
