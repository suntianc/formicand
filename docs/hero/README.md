# README 动图 / README animations

[中文 README](../../README.zh-CN.md) 和 [English README](../../README.md) 里的动图都由这里的网页逐帧导出。每个网页是一段动画，用仓库里的字体、图标、头像和真实界面截图拼成，不需要录屏。

| 网页                                                   | 内容                                        | 导出               |
| ------------------------------------------------------ | ------------------------------------------- | ------------------ |
| [hero](motion/hero.html)                               | 字标和[官网的金属环](../../site/kinetic.js) | 明暗两版           |
| [themes](motion/themes.html)                           | 同一个窗口换四套主题                        | 中英文             |
| [build](motion/build.html)                             | 从一句话到合入                              | 中英文，各明暗两版 |
| [queen](motion/queen.html)                             | Queen 派活                                  | 中英文，各明暗两版 |
| [reply](motion/reply.html)                             | 可以拖动的回答                              | 中英文，各明暗两版 |
| [browser](motion/browser.html)                         | 浏览器侧栏和引用                            | 中英文，各明暗两版 |
| [models](motion/models.html)                           | 每个角色换模型                              | 明暗两版           |
| [fonts](motion/fonts.html)、[icons](motion/icons.html) | 自家字体和图标                              | 明暗两版           |

## 修改和导出

在仓库根目录运行。需要已安装项目依赖和 Playwright Chromium（`npx playwright install chromium`）。

```sh
node docs/hero/motion.mjs --preview                       # 在浏览器里实时播放
node docs/hero/motion.mjs build --sheet=.tmp --lang=zh     # 导出一张分镜图，快速检查
node docs/hero/motion.mjs build                           # 导出一个场景
node docs/hero/motion.mjs                                 # 全部导出，约两分钟
```

- **时间轴。** [stage.js](motion/stage.js) 按毫秒定格，同一时刻总是同一画面。`scene(时长, 封面时刻)` 里的封面是动图的第一帧，不支持动图的阅读器只显示这一帧。
- **体积。** [webp.mjs](webp.mjs) 只重发变化的 16 像素小块。持续微动的大图会让每帧都重新编码，尽量让画面在两段动作之间停住。单个动图控制在 2 MB 左右。
- **文字。** README 里会缩到约三分之二，画布上的字不小于 20 像素。
- **主题截图。** [motion/themes](motion/themes) 是同一个会话在四套主题下的截图，窗口 1360 × 820 点，1.5 倍像素，按 `语言-主题.webp` 命名。界面改版后换掉这八张再导出 `themes`。

Each page in [motion](motion) is a short animation built from the app’s own fonts, icons, portraits and screenshots. [motion.mjs](motion.mjs) draws it frame by frame and [webp.mjs](webp.mjs) packs the frames into an animated WebP. Run the commands above from the repository root. The first frame is the poster, which readers without animation support show as a still picture.

## 按钮、头像和截图 / Button, portraits and screenshots

[parts.mjs](parts.mjs) 生成 [docs/assets/readme](../assets/readme) 里的下载按钮和角色头像。素材取自工作区插图和[图标库](../../design/exports/formicand-icons/index.html)。按钮文字使用系统字体，请在 macOS 上导出。

更新使用手册里的应用截图时，在 1440 点宽的窗口截图，按 `页面-语言-light` 或 `页面-语言-dark` 命名，例如 `queen-zh-light.png`。把原始截图传给脚本，它会加上圆角和细边框，写入 [docs/assets/screenshots](../assets/screenshots)。

[parts.mjs](parts.mjs) renders the download button and role portraits. Run it on macOS because the button uses the system font. To replace screenshots in the user guides, capture a 1440-point-wide window, name each file like `queen-en-dark.png` and pass the raw captures as arguments. The script adds the rounded frame.

```sh
node docs/hero/parts.mjs
node docs/hero/parts.mjs path/to/captures/*.png
```
