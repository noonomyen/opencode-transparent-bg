import {
  BoxRenderable,
  CodeRenderable,
  LineNumberRenderable,
  DiffRenderable,
  OptimizedBuffer,
  RGBA,
  Renderable,
  ScrollBoxRenderable,
  type BaseRenderable,
  type CliRenderer,
} from "@opentui/core"
import type { Plugin } from "@opencode/plugin/tui"

export default {
  id: "transparent-bg",
  setup(
    api: Pick<Plugin.Context, "renderer" | "theme" | "options"> & {
      themeMode?: Plugin.Context["themeMode"]
      keymap?: Pick<Plugin.Context["keymap"], "mode">
    },
  ) {
    const renderer = api.renderer
    const root = renderer.root
    const transparent = RGBA.fromInts(0, 0, 0, 0)
    const preserveIds = new Set(
      Array.isArray(api.options.preserveIds)
        ? api.options.preserveIds.filter((id): id is string => typeof id === "string")
        : [],
    )
    const transparentOverlays = new Set<Renderable>()
    const suppressedBackdrops = new Map<BoxRenderable, boolean>()
    const backgroundDescriptor = Object.getOwnPropertyDescriptor(renderer, "setBackgroundColor")
    const setBackground = renderer.setBackgroundColor.bind(renderer)
    const initialBackground: unknown = Reflect.get(renderer, "backgroundColor")
    let background: Parameters<CliRenderer["setBackgroundColor"]>[0] =
      initialBackground instanceof RGBA ? initialBackground : api.theme.background.base
    let active = true
    let validated = false
    let themeSignature = ""
    const baseCache = new Map<number, Set<number>>()
    let diffCaches = new WeakMap<DiffRenderable, { signature: string; palettes: Map<number, Set<number>> }>()
    const sample = OptimizedBuffer.create(1, 1, renderer.widthMethod, {
      owner: renderer.nativeScene,
      respectAlpha: true,
    })
    const backdrop = RGBA.fromInts(0, 0, 0)

    function sampleBlend(color: RGBA, opacity: number, bg: RGBA) {
      sample.clear(bg)
      sample.pushOpacity(opacity)
      sample.drawBox({
        x: 0,
        y: 0,
        width: 1,
        height: 1,
        border: false,
        borderColor: transparent,
        backgroundColor: color,
        shouldFill: true,
      })
      sample.popOpacity()
      return colorKey(sample.withBuffers((data) => RGBA.fromArray(data.bg)))
    }

    function colorKeys(color: RGBA, opacity: number) {
      // NativeScene composites translucent surfaces over parent theme backgrounds
      // before post-processing runs. Sample both black and theme backdrops.
      const keys = [colorKey(color), sampleBlend(color, opacity, backdrop)]
      const base = api.theme.background.base
      if (base instanceof RGBA && base.a > 0) keys.push(sampleBlend(color, opacity, base))
      const raised = api.theme.background.raised.base
      if (raised instanceof RGBA && raised.a > 0) keys.push(sampleBlend(color, opacity, raised))
      return keys
    }

    function setBackgroundColor(color: Parameters<CliRenderer["setBackgroundColor"]>[0]) {
      background = color
      setBackground(active ? transparent : color)
    }

    function currentThemeSignature() {
      const theme = api.theme
      const neutral = (theme as { hue?: { neutral?: Record<string, unknown> } }).hue?.neutral
      const neutralKeys = api.themeMode === "light" ? ["50", "100", "200", "300"] : ["700", "800", "900", "950"]
      const colors: unknown[] = [
        theme.background.base,
        ...Object.values(theme.background.raised),
        ...Object.values(theme.background.formfield),
        theme.text.action.primary.selected,
        theme.background.action.primary.focused,
        theme.background.action.primary.selected,
        theme.background.action.destructive.base,
        theme.background.action.destructive.focused,
        theme.background.action.destructive.selected,
        ...feedbackBaseColors(theme),
        ...(neutral ? neutralKeys.map((key) => neutral[key]) : []),
      ]
      return `${api.themeMode ?? "dark"}:${colors
        .map((c) => (c instanceof RGBA ? rgbaTag(c) : ""))
        .join(",")}`
    }

    function syncThemeCache() {
      const sig = currentThemeSignature()
      if (sig === themeSignature) return
      themeSignature = sig
      baseCache.clear()
      diffCaches = new WeakMap()
    }

    function surfaceColors(opacity: number, diff?: DiffRenderable) {
      if (!diff) {
        const cached = baseCache.get(opacity)
        if (cached) return cached
      } else {
        const diffSig = `${themeSignature}|${diffSignature(diff)}`
        const entry = diffCaches.get(diff)
        if (entry && entry.signature === diffSig) {
          const cached = entry.palettes.get(opacity)
          if (cached) return cached
        }
      }

      const theme = api.theme
      const neutral = (theme as { hue?: { neutral?: Record<string, unknown> } }).hue?.neutral
      const neutralKeys = api.themeMode === "light" ? ["50", "100", "200", "300"] : ["700", "800", "900", "950"]
      const neutralSurfaces = neutral
        ? neutralKeys.map((key) => neutral[key]).filter((color): color is RGBA => color instanceof RGBA)
        : []
      const accents = new Set(
        [
          theme.text.action.primary.selected,
          theme.background.action.primary.focused,
          theme.background.action.primary.selected,
          theme.background.action.destructive.base,
          theme.background.action.destructive.focused,
          theme.background.action.destructive.selected,
          ...feedbackBaseColors(theme),
          diff?.selectionBg,
        ]
          .filter((color): color is RGBA => color instanceof RGBA && color.a > 0)
          .flatMap((color) => colorKeys(color, opacity)),
      )
      const surfaces = new Set(
        [
          theme.background.base,
          ...Object.values(theme.background.raised),
          ...Object.values(theme.background.formfield).filter((color): color is RGBA => color instanceof RGBA),
          ...neutralSurfaces,
        ]
          .filter((color): color is RGBA => color instanceof RGBA)
          .flatMap((color) => colorKeys(color, opacity))
          .filter((color) => !accents.has(color)),
      )
      // A theme may reuse added/removed colors for context (for example Nord).
      // Row metadata protects changed lines independently of their RGB values.
      if (diff) {
        const selection = new Set(diff.selectionBg ? colorKeys(diff.selectionBg, opacity) : [])
        for (const color of [diff.contextBg, diff.contextContentBg, diff.lineNumberBg]) {
          if (!(color instanceof RGBA)) continue
          for (const key of colorKeys(color, opacity)) {
            if (!selection.has(key)) surfaces.add(key)
          }
        }
        const diffSig = `${themeSignature}|${diffSignature(diff)}`
        let entry = diffCaches.get(diff)
        if (!entry || entry.signature !== diffSig) {
          entry = { signature: diffSig, palettes: new Map() }
          diffCaches.set(diff, entry)
        }
        entry.palettes.set(opacity, surfaces)
        return surfaces
      }

      baseCache.set(opacity, surfaces)
      return surfaces
    }

    function restoreBackdrops() {
      for (const [node, fill] of suppressedBackdrops) {
        if (!node.isDestroyed) node.shouldFill = fill
      }
      suppressedBackdrops.clear()
    }

    async function beforeFrame() {
      restoreBackdrops()
      if (!active) return
      function suppress(node: BaseRenderable) {
        if (node instanceof Renderable) {
          if (!node.visible || preserveIds.has(node.id)) return
          if (node instanceof BoxRenderable && isBackdrop(node, renderer)) {
            // Skip dimming before alpha blending changes the underlying text.
            // Keep the node visible so the backdrop still receives outside clicks.
            suppressedBackdrops.set(node, node.shouldFill)
            node.shouldFill = false
            return
          }
        }
        for (const child of node.getChildren()) suppress(child)
      }
      for (const child of root.getChildren()) suppress(child)
    }

    function afterScene(buffer: OptimizedBuffer) {
      restoreBackdrops()
      if (!active) return
      const data = buffer.buffers
      if (!validated) {
        if (
          !(data.bg instanceof Uint16Array) ||
          !(data.fg instanceof Uint16Array) ||
          !(data.char instanceof Uint32Array) ||
          data.bg.length !== buffer.width * buffer.height * 4 ||
          data.fg.length !== data.bg.length ||
          data.char.length * 4 !== data.bg.length
        ) {
          cleanup()
          throw new Error("transparent-bg requires OpenTUI's packed RGBA buffer layout (tested on 0.9.12)")
        }
        validated = true
      }

      syncThemeCache()
      transparentOverlays.clear()
      const autocomplete = api.keymap?.mode.current() === "autocomplete"

      const preservedRects: Rect[] = []
      const diffRegions: { rect: Rect; diff: DiffRenderable; rows: Map<number, [number, number][]> }[] = []
      const statusPaddings: { node: BoxRenderable; clip: Rect | undefined }[] = []
      const customBorders: {
        node: BoxRenderable
        rect: Rect
        horizontal: boolean
        vertical: boolean
        opacity: number
      }[] = []
      const opacities = new Set<number>()
      const screenRect: Rect = [0, 0, buffer.width, buffer.height]

      function collect(node: BaseRenderable, inheritedOpacity: number, clip: Rect | undefined) {
        if (node instanceof Renderable) {
          if (!node.visible) return
          const opacity = inheritedOpacity * node.opacity
          if (opacity <= 0) return

          // Fullscreen diff viewers and active completion lists are transparent overlays.
          if (node instanceof BoxRenderable && Reflect.get(node, "_positionType") === "absolute") {
            if (
              node.zIndex >= 2500 &&
              coversScreen(node, renderer) &&
              !isBackdrop(node, renderer) &&
              hasDescendant(node, (d) => d instanceof DiffRenderable)
            ) {
              transparentOverlays.add(node)
            } else if (
              autocomplete &&
              node.zIndex === 100 &&
              node.getChildren().some((child) => child instanceof ScrollBoxRenderable)
            ) {
              transparentOverlays.add(node)
            }
          }

          if (isPreservedSelf(node, preserveIds, transparentOverlays)) {
            const emptyOverlay =
              node instanceof BoxRenderable &&
              !node.border &&
              (!node.shouldFill || node.backgroundColor.a === 0) &&
              node.getChildrenCount() === 0
            if (!emptyOverlay) {
              const rect = nodeRect(node, buffer, clip)
              if (rect) preservedRects.push(rect)
            }
            return
          }

          opacities.add(opacity)

          if (node instanceof DiffRenderable) {
            const rect = nodeRect(node, buffer, clip)
            if (rect) {
              const rows = new Map<number, [number, number][]>()
              protectChangedLines(node, rows, buffer, [rect[0], rect[1], rect[2] - rect[0], rect[3] - rect[1]])
              diffRegions.push({ rect, diff: node, rows })
            }
          }

          if (node.live) {
            const padding = statusPadding(node)
            if (padding && !preserved(padding, preserveIds, transparentOverlays)) {
              statusPaddings.push({ node: padding, clip })
            }
          }

          if (node instanceof BoxRenderable) {
            const horizontal = ["▀", "▄"].includes(node.customBorderChars?.horizontal ?? "")
            const vertical = node.customBorderChars?.vertical === "╹"
            if (horizontal || vertical) {
              const rect = nodeRect(node, buffer, clip)
              if (rect) customBorders.push({ node, rect, horizontal, vertical, opacity })
            }
          }

          const childClip =
            node instanceof ScrollBoxRenderable
              ? intersectRect(clip, boundsRect(node.viewport, buffer))
              : node.overflow === "hidden" || node.overflow === "scroll"
                ? intersectRect(clip, boundsRect(node, buffer))
                : clip
          if (!childClip) return

          for (const child of childrenInPaintOrder(node)) {
            collect(child, opacity, childClip)
          }
          return
        }

        for (const child of node.getChildren()) {
          collect(child, inheritedOpacity, clip)
        }
      }

      for (const child of childrenInPaintOrder(root)) {
        collect(child, root.opacity ?? 1, screenRect)
      }

      const bg = data.bg
      const fg = data.fg
      const ch = data.char
      const width = buffer.width
      const height = buffer.height

      for (let i = 0; i < statusPaddings.length; i++) {
        const { node: padding, clip } = statusPaddings[i]
        const rect = nodeRect(padding, buffer, clip)
        if (!rect) continue
        const [left, top, right, bottom] = rect
        for (let row = top; row < bottom; row++) {
          const rowBase = row * width
          for (let col = left; col < right; col++) {
            const cell = rowBase + col
            const offset = cell * 4
            if ((bg[offset + 3] & 255) === 0 || ch[cell] !== 32) continue
            if (inRects(col, row, preservedRects)) continue
            bg[offset] = 0
            bg[offset + 1] = 0
            bg[offset + 2] = 0
            bg[offset + 3] = 0
          }
        }
      }

      if (opacities.size === 0) opacities.add(1)
      const opacityList = [...opacities]
      const baseSurfaces = mergeSurfaceSets(opacityList.map((op) => surfaceColors(op)))
      const diffPalettes = diffRegions.map((region) => ({
        ...region,
        surfaces: mergeSurfaceSets(opacityList.map((op) => surfaceColors(op, region.diff))),
      }))
      const hasPreserved = preservedRects.length > 0
      const diffCount = diffPalettes.length

      for (let row = 0; row < height; row++) {
        const rowBase = row * width
        for (let col = 0; col < width; col++) {
          const offset = (rowBase + col) * 4
          if ((bg[offset + 3] & 255) === 0) continue
          if (hasPreserved && inRects(col, row, preservedRects)) continue
          const rgb = ((bg[offset] & 255) << 16) | ((bg[offset + 1] & 255) << 8) | (bg[offset + 2] & 255)
          let matchedDiff: (typeof diffPalettes)[number] | undefined
          for (let i = diffCount - 1; i >= 0; i--) {
            const r = diffPalettes[i].rect
            if (col >= r[0] && col < r[2] && row >= r[1] && row < r[3]) {
              matchedDiff = diffPalettes[i]
              break
            }
          }
          if (matchedDiff) {
            const protectedRanges = matchedDiff.rows.get(row)
            if (protectedRanges && inRanges(col, protectedRanges)) continue
            if (matchedDiff.surfaces.has(rgb)) {
              bg[offset] = 0
              bg[offset + 1] = 0
              bg[offset + 2] = 0
              bg[offset + 3] = 0
            }
          } else if (baseSurfaces.has(rgb)) {
            bg[offset] = 0
            bg[offset + 1] = 0
            bg[offset + 2] = 0
            bg[offset + 3] = 0
          }
        }
      }

      for (let i = 0; i < customBorders.length; i++) {
        const { node, rect, horizontal, vertical, opacity } = customBorders[i]
        const [left, top, right, bottom] = rect
        const x = Math.trunc(node.screenX)
        const y = Math.trunc(node.screenY)
        const boxW = Math.trunc(node.width)
        const boxH = Math.trunc(node.height)
        const surfaces = surfaceColors(opacity)
        const hCode = node.customBorderChars?.horizontal?.codePointAt(0)
        const vCode = "╹".codePointAt(0)
        for (let row = top; row < bottom; row++) {
          const rowBase = row * width
          for (let col = left; col < right; col++) {
            const cell = rowBase + col
            const isBorderCell =
              (horizontal && (row === y || row === y + boxH - 1) && ch[cell] === hCode) ||
              (vertical && (col === x || col === x + boxW - 1) && ch[cell] === vCode)
            if (!isBorderCell) continue
            if (hasPreserved && inRects(col, row, preservedRects)) continue
            const offset = cell * 4
            const fgRgb = ((fg[offset] & 255) << 16) | ((fg[offset + 1] & 255) << 8) | (fg[offset + 2] & 255)
            if (surfaces.has(fgRgb)) ch[cell] = 32
          }
        }
      }
    }

    function cleanup() {
      if (!active) return
      active = false
      restoreBackdrops()
      if (renderer.setBackgroundColor === setBackgroundColor) {
        if (backgroundDescriptor) Object.defineProperty(renderer, "setBackgroundColor", backgroundDescriptor)
        if (!backgroundDescriptor) Reflect.deleteProperty(renderer, "setBackgroundColor")
      }
      try {
        renderer.removeFrameCallback(beforeFrame)
        renderer.removePostProcessFn(afterScene)
      } finally {
        transparentOverlays.clear()
        baseCache.clear()
        diffCaches = new WeakMap()
        try {
          sample.destroy()
        } catch {
          // nativeScene may already be torn down when renderer exits.
        }
        if (!renderer.isDestroyed) {
          renderer.setBackgroundColor(background)
          renderer.requestRender()
        }
      }
    }

    try {
      renderer.setBackgroundColor = setBackgroundColor
      renderer.setFrameCallback(beforeFrame)
      renderer.addPostProcessFn(afterScene)
      setBackground(transparent)
      renderer.requestRender()
    } catch (error) {
      try {
        cleanup()
      } catch (rollback) {
        const failure = new AggregateError(
          [error, rollback],
          "transparent-bg setup and background restoration failed",
          {
            cause: rollback,
          },
        )
        throw failure
      }
      throw error
    }
    return cleanup
  },
} satisfies Plugin.Definition

function feedbackBaseColors(theme: Plugin.Context["theme"]) {
  return Object.values(theme.text.feedback).map((entry) =>
    entry && typeof entry === "object" && "base" in entry ? entry.base : undefined,
  )
}

function colorKey(color: RGBA) {
  return ((color.buffer[0] & 255) << 16) | ((color.buffer[1] & 255) << 8) | (color.buffer[2] & 255)
}

function rgbaTag(color: RGBA) {
  return `${color.buffer[0] & 255}:${color.buffer[1] & 255}:${color.buffer[2] & 255}:${color.buffer[3] & 255}`
}

function diffSignature(diff: DiffRenderable) {
  return [diff.contextBg, diff.contextContentBg, diff.lineNumberBg, diff.selectionBg]
    .map((c) => (c instanceof RGBA ? rgbaTag(c) : ""))
    .join(",")
}

function coversScreen(node: Renderable, renderer: CliRenderer) {
  return (
    node.screenX <= 0 &&
    node.screenY <= 0 &&
    node.screenX + node.width >= renderer.width &&
    node.screenY + node.height >= renderer.height
  )
}

function hasDescendant(node: BaseRenderable, predicate: (node: BaseRenderable) => boolean): boolean {
  for (const child of node.getChildren()) {
    if (child instanceof Renderable && !child.visible) continue
    if (predicate(child) || hasDescendant(child, predicate)) return true
  }
  return false
}

function childrenInPaintOrder(node: BaseRenderable): BaseRenderable[] {
  const children = node.getChildren()
  if (children.length < 2) return children
  let needsSort = false
  for (let i = 0; i < children.length; i++) {
    const child = children[i]
    if (child instanceof Renderable && child.zIndex !== 0) {
      needsSort = true
      break
    }
  }
  if (!needsSort) return children
  return children.slice().sort((a, b) => {
    const za = a instanceof Renderable ? a.zIndex : 0
    const zb = b instanceof Renderable ? b.zIndex : 0
    return za - zb
  })
}

type Rect = readonly [left: number, top: number, right: number, bottom: number]

function boundsRect(
  bounds: { screenX: number; screenY: number; width: number; height: number },
  buffer: OptimizedBuffer,
): Rect | undefined {
  const left = Math.max(0, Math.trunc(bounds.screenX))
  const top = Math.max(0, Math.trunc(bounds.screenY))
  const right = Math.min(buffer.width, Math.trunc(bounds.screenX) + Math.trunc(bounds.width))
  const bottom = Math.min(buffer.height, Math.trunc(bounds.screenY) + Math.trunc(bounds.height))
  if (right <= left || bottom <= top) return undefined
  return [left, top, right, bottom]
}

function intersectRect(a: Rect | undefined, b: Rect | undefined): Rect | undefined {
  if (!a || !b) return undefined
  const left = Math.max(a[0], b[0])
  const top = Math.max(a[1], b[1])
  const right = Math.min(a[2], b[2])
  const bottom = Math.min(a[3], b[3])
  if (right <= left || bottom <= top) return undefined
  return [left, top, right, bottom]
}

function nodeRect(node: Renderable, buffer: OptimizedBuffer, clip: Rect | undefined): Rect | undefined {
  return intersectRect(boundsRect(node, buffer), clip)
}

function inRects(col: number, row: number, rects: Rect[]) {
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i]
    if (col >= r[0] && col < r[2] && row >= r[1] && row < r[3]) return true
  }
  return false
}

function inRanges(col: number, ranges: [number, number][]) {
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i]
    if (col >= range[0] && col < range[1]) return true
  }
  return false
}

function mergeSurfaceSets(sets: Set<number>[]) {
  if (sets.length === 1) return sets[0]
  const merged = new Set<number>()
  for (const set of sets) {
    for (const key of set) merged.add(key)
  }
  return merged
}

function statusPadding(node: Renderable): BoxRenderable | undefined {
  // Match pulse and title properties instead of bundled class names.
  // Only the body pulse has a sibling row containing the status and title.
  if (
    !("outerPromptPulse" in node) ||
    !("outerCompletionColor" in node) ||
    typeof Reflect.get(node, "emitLevel") !== "function"
  )
    return undefined
  for (const sibling of node.parent?.getChildren() ?? []) {
    if (!(sibling instanceof BoxRenderable) || !sibling.visible) continue
    const children = sibling.getChildren()
    const title = children.findIndex((child) => "rename" in child && "backdrop" in child)
    const padding = children[title - 1]
    if (padding instanceof BoxRenderable && padding.visible) return padding
  }
  return undefined
}

function protectChangedLines(
  diff: DiffRenderable,
  highlights: Map<number, [number, number][]>,
  buffer: OptimizedBuffer,
  clip?: Parameters<OptimizedBuffer["pushScissorRect"]>,
) {
  for (const side of diff.getChildren()) {
    if (!(side instanceof LineNumberRenderable) || !side.visible) continue
    const code = side.getChildren().find((child): child is CodeRenderable => child instanceof CodeRenderable)
    if (!code) continue
    const y = Math.trunc(side.screenY)
    const top = Math.max(0, y, clip?.[1] ?? 0)
    const bottom = Math.min(buffer.height, y + Math.trunc(side.height), clip ? clip[1] + clip[3] : buffer.height)
    const left = Math.max(0, Math.trunc(side.screenX), clip?.[0] ?? 0)
    const right = Math.min(
      buffer.width,
      Math.trunc(side.screenX) + Math.trunc(side.width),
      clip ? clip[0] + clip[2] : buffer.width,
    )
    if (bottom <= top || right <= left) continue
    const sources = code.getLineSources(Math.trunc(code.scrollY) + top - y, bottom - top)
    const signs = side.getLineSigns()
    sources.forEach((source, index) => {
      const sign = signs.get(source)?.after?.trim()
      if (sign !== "+" && sign !== "-") return
      const row = top + index
      const ranges = highlights.get(row) ?? []
      ranges.push([left, right])
      highlights.set(row, ranges)
    })
  }
}

function isBackdrop(node: Renderable, renderer: CliRenderer): node is BoxRenderable {
  return (
    node instanceof BoxRenderable &&
    Reflect.get(node, "_positionType") === "absolute" &&
    coversScreen(node, renderer) &&
    node.backgroundColor.r === 0 &&
    node.backgroundColor.g === 0 &&
    node.backgroundColor.b === 0 &&
    node.backgroundColor.a > 0 &&
    node.backgroundColor.a < 1
  )
}

function isPreservedSelf(
  node: Renderable,
  ids: Set<string>,
  transparentOverlays: Set<Renderable>,
  explicit = false,
): boolean {
  if (ids.has(node.id)) return true
  // OpenTUI exposes position as a setter only. Its stored value distinguishes
  // overlays from ordinary docked UI, including the sidebar and tab bar.
  return (
    !explicit &&
    !transparentOverlays.has(node) &&
    ((Reflect.get(node, "_positionType") === "absolute" && node.zIndex >= 10) || node.zIndex >= 2500)
  )
}

function preserved(
  node: Renderable,
  ids: Set<string>,
  transparentOverlays: Set<Renderable>,
  explicit = false,
): boolean {
  if (isPreservedSelf(node, ids, transparentOverlays, explicit)) return true
  return node.parent ? preserved(node.parent, ids, transparentOverlays, explicit) : false
}
