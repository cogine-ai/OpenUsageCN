import { describe, expect, it, vi } from "vitest"
import { Image } from "@tauri-apps/api/image"
import { buildTrayPinsSvg, renderTrayPinsIcon, type TrayPinReading } from "@/lib/tray-pins-icon"

vi.mock("@tauri-apps/api/image", () => ({ Image: { new: vi.fn() } }))

function pin(providerId: string, text: string): TrayPinReading {
  const logo = '<svg xmlns="http://www.w3.org/2000/svg"><circle cx="5" cy="5" r="5"/></svg>'
  return { providerId, iconUrl: "data:image/svg+xml;base64," + btoa(logo), label: "Usage", text }
}

function preview(readings: TrayPinReading[], size = 36) {
  const svg = buildTrayPinsSvg(readings, size)
  const doc = new DOMParser().parseFromString(svg, "image/svg+xml")
  expect(doc.querySelector("parsererror")).toBeNull()
  return doc.documentElement
}

describe("pinned menu bar metrics", () => {
  it("stacks the first two providers with their values in a single column", () => {
    const svg = preview([pin("codex", "100%"), pin("deepseek", "¥9.05")])
    const values = Array.from(svg.querySelectorAll("text"))
    expect(values.map((node) => node.textContent)).toEqual(["100%", "¥9.05"])
    expect(values[0].getAttribute("x")).toBe(values[1].getAttribute("x"))
    expect(Number(values[0].getAttribute("y"))).toBeLessThan(18)
    expect(Number(values[1].getAttribute("y"))).toBeGreaterThan(18)
    expect(svg.querySelectorAll("image")).toHaveLength(2)
  })

  it("starts the next column after the longest balance and stops at four readings", () => {
    const svg = preview([
      pin("xai", "$1234.56"), pin("codex", "2%"), pin("claude", "0%"),
      pin("deepseek", " "), pin("extra", "90%"),
    ])
    const values = Array.from(svg.querySelectorAll("text"))
    expect(values.map((node) => node.textContent)).toEqual(["$1234.56", "2%", "0%", "–"])
    const logos = Array.from(svg.querySelectorAll("image"))
    expect(logos).toHaveLength(4)
    expect(Number(logos[2].getAttribute("x"))).toBeGreaterThan(Number(values[0].getAttribute("x")) + 80)
    expect(values[2].getAttribute("y")).toBe(values[0].getAttribute("y"))
    expect(values[3].getAttribute("y")).toBe(values[1].getAttribute("y"))
    expect(values[3].getAttribute("x")).toBe(values[2].getAttribute("x"))
  })

  it("uses one full-height brand for a single metric or a pair from the same provider", () => {
    const first = pin("codex", "95%")
    const single = preview([first])
    const group = preview([first, pin("codex", "23%"), pin("claude", "0%")])
    const images = Array.from(group.querySelectorAll("image"))
    expect(images).toHaveLength(2)
    expect(Number(images[0].getAttribute("height"))).toBeGreaterThan(18)
    expect(images[0].getAttribute("height")).toBe(single.querySelector("image")?.getAttribute("height"))
    expect(Number(images[1].getAttribute("height"))).toBeLessThanOrEqual(18)
    expect(Number(single.getAttribute("font-size"))).toBeGreaterThan(Number(group.getAttribute("font-size")))
    expect(group.querySelectorAll("text")).toHaveLength(3)
  })

  it("keeps plugin input as plain text and ignores external or malformed image URLs", () => {
    const text = '<b>$1 & "2"</b>'
    const svg = preview([
      { ...pin("a", text), iconUrl: "https://example.invalid/icon.svg", label: "<script/>" },
      { ...pin("b", "42%"), iconUrl: 'data:image/svg+xml;base64,a" onload="foo()' },
    ])
    expect(svg.querySelector("text")?.textContent).toBe(text)
    expect(svg.querySelector("b, script, image, [onload]")).toBeNull()
    expect(svg.querySelectorAll("circle")).toHaveLength(2)
  })

  it("preserves normal balances but bounds the menu bar width for oversized values", () => {
    const svg = preview([pin("xai", "$12,345.67"), pin("other", "9".repeat(2048))])
    expect(Array.from(svg.querySelectorAll("text"), node => node.textContent)).toEqual(["$12,345.67", "–"])
    expect(Number(svg.getAttribute("width"))).toBeLessThan(180)
  })

  it.each([18, 36])("leaves the full percent sign visible after a single digit at %ipx", size => {
    const svg = preview([pin("codex", "9%")], size)
    const textX = Number(svg.querySelector("text")?.getAttribute("x"))
    const space = Number(svg.getAttribute("width")) - textX
    // The system font needs about 1.65 em for this string in Chromium and WebKit.
    expect(space).toBeGreaterThan(1.65 * Number(svg.getAttribute("font-size")))
  })

  it.each([18, 36])("uses the preview dimensions in the %ipx native template", async (size) => {
    const readings = [pin("codex", "55%"), pin("claude", "40%"), pin("xai", "$105.43")]
    const svg = preview(readings, size)
    const width = Number(svg.getAttribute("width"))
    expect(svg.getAttribute("viewBox")).toBe(`0 0 ${width} ${size}`)
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      clearRect: vi.fn(),
      drawImage: vi.fn(),
      getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    } as unknown as CanvasRenderingContext2D)
    vi.stubGlobal("Image", class {
      onload?: () => void
      set src(_url: string) { this.onload?.() }
    })
    try {
      await renderTrayPinsIcon(readings, size)
      expect(Image.new).toHaveBeenLastCalledWith(expect.any(Uint8Array), width, size)
      expect(vi.mocked(Image.new).mock.lastCall?.[0]).toHaveLength(width * size * 4)
    } finally {
      canvas.mockRestore()
      vi.unstubAllGlobals()
    }
  })
})
