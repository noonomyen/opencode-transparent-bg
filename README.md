# OpenCode Transparent Background

Make OpenCode transparent with any theme, using your terminal's transparency
through its default background. Text, selected rows, added/removed highlights,
and dialog surfaces keep their theme colors. No OpenCode source changes are needed.

## Installation

Add the plugin to the `plugins` array in `~/.config/opencode/cli.json`:

```jsonc
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": ["github:noonomyen/opencode-transparent-bg"]
}
```

### Options

You can preserve specific renderable IDs by passing an options object instead of
a plain string:

```jsonc
{
  "plugins": [
    {
      "package": "github:noonomyen/opencode-transparent-bg",
      "options": {
        "preserveIds": ["custom-panel"]
      }
    }
  ]
}
```

## How it works

```mermaid
flowchart TD
  A[Frame callback before native paint] --> B[Suppress modal dimmer fills]
  B --> C[NativeScene paints UI]
  C --> D[Post-process framebuffer]
  D --> E{Region}
  E -->|Main UI, tab/footer bars, autocomplete or diff context| F[Clear background to RGBA 0,0,0,0]
  F --> G[Terminal default background]
  G --> H[Your terminal transparency]
  E -->|Dialogs, overlays or changed diff lines| I[Keep theme background]
```

The plugin follows native ancestor clipping (`ScrollBoxRenderable` viewports and
`overflow` bounds) and opacity, and restores its callbacks and background on unload.
Transparency strength is controlled by your terminal.

Tested with OpenCode V2 `2.4.3` and OpenTUI `0.9.12`; renderer internals can change
between versions.
