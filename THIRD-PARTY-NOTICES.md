# Third-Party Notices

pi-service 分发的构建产物（GitHub Release 中的 `pi-service-web-*.zip`，即 `web/` 目录）
包含以下第三方组件。各组件版权归其各自所有者，此处按许可证要求予以声明。

## OpenCode Web UI

`web/` 目录是 [OpenCode](https://github.com/anomalyco/opencode) 前端 UI 的构建产物
（经 Pi 品牌改造）。

MIT License

Copyright (c) 2025 opencode

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## 字体（SIL Open Font License 1.1）

以下字体以 SIL OFL 1.1 分发（全文见 https://openfontlicense.org ）：

Caladea、Carlito、Comic Relief、DM Sans、DM Serif Display、Gelasio、Heebo、
Inter、KaTeX 数学字体（AMS/Caligraphic/Fraktur/Main/Math/SansSerif/Script/Sizes/Typewriter）、
Liberation Mono/Sans/Serif（Red Hat Liberation 变体）、Montserrat、Noto Naskh Arabic、
Noto Sans Arabic、Noto Sans Hebrew、Open Mono、Open Sans、Oswald、Poppins、Source Sans 3。

## 字体（Apache License 2.0）

Roboto（全文见 https://www.apache.org/licenses/LICENSE-2.0 ）。

## 语法高亮词法

Shiki 及其 TextMate 语法词法（`web/_assets/` 中约 2600 个 chunk），
大多为 MIT 或类似宽松许可证，各词法保留其原始上游许可证。
项目地址：https://github.com/shikijs/shiki

## Office 文档预览 wasm

- `pptx_wasm_bg.wasm` — pptx-wasm，MIT（https://www.npmjs.com/package/pptx-wasm ）
- `docx_parse_bg.wasm` / `docx_edit_bg.wasm` — docx 解析/编辑 wasm（docx-wasm 系，MIT，
  https://www.npmjs.com/package/docx-wasm ）
- `xlsx_wasm_bg.wasm` — xlsx 解析 wasm，随 OpenCode 上游分发，许可证以上游项目为准

## 其他运行时库

前端打包产物中还包含 SolidJS、rolldown 运行时等常见开源库，均为 MIT 或类似
宽松许可证，随产物按各自许可证分发。
