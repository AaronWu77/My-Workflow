# Third-Party Notices & Upstream Attributions

## 1. Embedded Third-Party Open-Source Assets

This project embeds offline vector icon paths from the following third-party open-source package.

### `@lobehub/icons-static-svg@1.107.0`

- **Repository**: `https://github.com/lobehub/lobe-icons`
- **Package**: `@lobehub/icons-static-svg@1.107.0`
- **License**: MIT License
- **Embedded SVG assets**:
  - `gemini-color.svg`
  - `claude-color.svg`
  - `openai.svg`
  - `deepseek-color.svg`
  - `openrouter.svg`

```text
MIT License

Copyright (c) 2023 LobeHub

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
```

---

## 2. Upstream Architecture & Design Inspirations

The following open-source repositories inspired My Workflow's Codex integration architecture, UI design language, and interaction patterns (all UI components and workflow orchestration code in this repository are independently implemented under the MIT License):

1. **`vacuityv/codex-plugin-antigravity`** (MIT License)
   - **Repository**: `https://github.com/vacuityv/codex-plugin-antigravity`
   - **Contribution**: Upstream Antigravity Codex runner, slash commands, skills, and subagent integration architecture.
2. **`openai/codex-plugin-cc`**
   - **Repository**: `https://github.com/openai/codex-plugin-cc`
   - **Contribution**: Original inspiration for integrating OpenAI Codex CLI into agentic coding hosts.
3. **`trynewthin/oh-my-tab`**
   - **Repository**: `https://github.com/trynewthin/oh-my-tab`
   - **Contribution**: Visual design language inspiration for minimalist Dark/Light floating cards, 4 matched neutral palettes, Matte / Liquid Glass surfaces, electronic dot-matrix LED banners, and topographic contour backdrops.
4. **`RMvdesi/obsidian-prism`**
   - **Repository**: `https://github.com/RMvdesi/obsidian-prism`
   - **Contribution**: Interaction inspiration for earlier popover and capsule selector ergonomics (the current reasoning-effort control is My Workflow's original dot-matrix LED fader).
5. **`deepseek-ai/deepseek-harness`**
   - **Repository**: `https://github.com/deepseek-ai/deepseek-harness`
   - **Contribution**: Interaction inspiration for per-model multi-select reasoning effort configuration.
