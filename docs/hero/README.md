# Formicand README 横幅 / README banner

[中文 README](../../README.zh-CN.md) 和 [English README](../../README.md) 共用两张 2560 × 800 的静态 WebP 图片。支持 `prefers-color-scheme` 的阅读器按明暗偏好选图，其他阅读器显示浅色版。打开 [index.html](index.html) 可在浏览器中预览排版。

[浅色版](../assets/readme-hero-light.webp) · [深色版](../assets/readme-hero-dark.webp) · [工作区金属环](../../web/assets/brand/team.webp) · [官网 Inter 字体许可](../../site/assets/fonts/Inter-LICENSE.txt)

## 重新导出 / Rebuild

在仓库根目录运行。已安装项目依赖和 Playwright Chromium 时，只需最后一行。

Run from the repository root. If the project dependencies and Playwright Chromium are already installed, run just the last command.

```sh
npm ci
npx playwright install chromium
node docs/hero/render.mjs
```

[导出脚本](render.mjs) 用仓库里的字体和工作区插图渲染两种配色。更新素材后，检查两张图里的字标、金属环边缘和透明圆角，再同时核对两份 README。

Both READMEs share two static 2560 × 800 WebP images. The [renderer](render.mjs) loads the local Inter font and the desktop app’s metal ring artwork. Open [index.html](index.html) to preview the layout. Check the wordmark, the edges of the ring and the transparent corners in both themes. Readers without color scheme support display the light version.
