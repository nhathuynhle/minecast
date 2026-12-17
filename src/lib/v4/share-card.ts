import { tokens } from "./state"

// The picture a miner shares to Farcaster: 1200×800 (the 3:2 a mini app embed needs), drawn in the browser
// over /share-card-bg.png, the cave with Digby swinging at a CAST coin on the right.
export type ShareCard = { username: string; amount: bigint; casts: number; reactions: number; rank?: number; month?: string }

const W = 1200, H = 800
const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'
type Ctx = CanvasRenderingContext2D

function loadImage(src: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(Error(`Could not load ${src}`))
    image.src = src
  })
}
function rounded(ctx: Ctx, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath(); ctx.moveTo(x + r, y)
  ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath()
}
// Sets the largest font up to `max` px at which `text` fits in `width`.
function fit(ctx: Ctx, text: string, weight: number, max: number, width: number) {
  let size = max
  do ctx.font = `${weight} ${size}px ${FONT}`; while (ctx.measureText(text).width > width && (size -= 4) > 24)
}

export async function drawShareCard(card: ShareCard): Promise<Blob> {
  const [scene, logo] = await Promise.all([loadImage("/share-card-bg.png"), loadImage("/minecast-logo.png")])
  const canvas = document.createElement("canvas")
  canvas.width = W; canvas.height = H
  const ctx = canvas.getContext("2d")
  if (!ctx) throw Error("This device cannot draw the share card.")
  ctx.drawImage(scene, 0, 0, W, H)
  ctx.drawImage(logo, 80, 66, 52, 52)
  ctx.fillStyle = "#f4ecff"; ctx.font = `700 32px ${FONT}`; ctx.fillText("MineCast", 146, 103)

  const who = `@${card.username} has mined`
  ctx.fillStyle = "#c8bfd8"; fit(ctx, who, 500, 34, 560); ctx.fillText(who, 80, 236)
  // Sticker lettering like Digby's: light edge, ink outline, gold fill.
  const amount = tokens(card.amount, 0)
  fit(ctx, amount, 900, 116, 540); ctx.lineJoin = "round"
  ctx.lineWidth = 22; ctx.strokeStyle = "#f4ecff"; ctx.strokeText(amount, 82, 358)
  ctx.lineWidth = 12; ctx.strokeStyle = "#241a3d"; ctx.strokeText(amount, 82, 358)
  ctx.fillStyle = "#f6c453"; ctx.fillText(amount, 82, 358)
  ctx.fillStyle = "#f4ecff"; ctx.font = `800 48px ${FONT}`; ctx.fillText("$CAST", 82, 430)

  const stats: [string, string][] = [
    [card.casts.toLocaleString("en-US"), card.casts === 1 ? "rewarded cast" : "rewarded casts"],
    [card.reactions.toLocaleString("en-US"), "likes & recasts"],
    ...(card.rank && card.month ? [[`#${card.rank}`, `in ${card.month}`] as [string, string]] : []),
  ]
  stats.forEach(([value, label], i) => {
    const y = 476 + i * 70
    ctx.font = `800 26px ${FONT}`; const valueWidth = ctx.measureText(value).width
    ctx.font = `500 22px ${FONT}`; const width = 48 + valueWidth + 10 + ctx.measureText(label).width
    rounded(ctx, 80, y, width, 56, 28); ctx.fillStyle = "rgba(20, 16, 40, 0.85)"; ctx.fill()
    ctx.strokeStyle = "#3d3260"; ctx.lineWidth = 2; ctx.stroke()
    ctx.fillStyle = "#f6c453"; ctx.font = `800 26px ${FONT}`; ctx.fillText(value, 104, y + 37)
    ctx.fillStyle = "#e4dcf2"; ctx.font = `500 22px ${FONT}`; ctx.fillText(label, 114 + valueWidth, y + 36)
  })

  ctx.fillStyle = "#c8bfd8"; ctx.font = `500 26px ${FONT}`; ctx.fillText("Your casts can mine $CAST too", 80, 760)
  ctx.textAlign = "right"; ctx.fillStyle = "#c9aafa"; ctx.font = `600 26px ${FONT}`; ctx.fillText("minecastfc.xyz", W - 80, 760)
  return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(Error("Could not draw the share card.")), "image/png"))
}
