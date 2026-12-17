import { tokens } from "./state"

// The picture a miner shares to Farcaster: 1200×800 (the 3:2 a mini app embed needs), drawn in the browser.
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
  const [digby, logo] = await Promise.all([loadImage("/digby-payday.png"), loadImage("/minecast-logo.png")])
  const canvas = document.createElement("canvas")
  canvas.width = W; canvas.height = H
  const ctx = canvas.getContext("2d")
  if (!ctx) throw Error("This device cannot draw the share card.")
  ctx.fillStyle = "#0b0f17"; ctx.fillRect(0, 0, W, H)
  const glow = ctx.createRadialGradient(920, 330, 40, 920, 330, 540)
  glow.addColorStop(0, "rgba(125, 85, 204, 0.42)"); glow.addColorStop(1, "rgba(125, 85, 204, 0)")
  ctx.fillStyle = glow; ctx.fillRect(0, 0, W, H)
  rounded(ctx, 24, 24, W - 48, H - 48, 40); ctx.strokeStyle = "#2a2540"; ctx.lineWidth = 2; ctx.stroke()

  ctx.drawImage(logo, 80, 70, 56, 56)
  ctx.fillStyle = "#f4ecff"; ctx.font = `700 32px ${FONT}`; ctx.fillText("MineCast", 152, 110)
  ctx.drawImage(digby, 700, 100, 440, 440)

  const who = `@${card.username} has mined`
  ctx.fillStyle = "#b7aec6"; fit(ctx, who, 500, 38, 600); ctx.fillText(who, 80, 246)
  const amount = tokens(card.amount, 0)
  ctx.fillStyle = "#f6c453"; fit(ctx, amount, 800, 136, 600); ctx.fillText(amount, 76, 384)
  ctx.fillStyle = "#f4ecff"; ctx.font = `700 52px ${FONT}`; ctx.fillText("$CAST", 80, 456)

  const stats: [string, string][] = [
    [card.casts.toLocaleString("en-US"), card.casts === 1 ? "rewarded cast" : "rewarded casts"],
    [card.reactions.toLocaleString("en-US"), "likes & recasts"],
    ...(card.rank && card.month ? [[`#${card.rank}`, `in ${card.month}`] as [string, string]] : []),
  ]
  let x = 80
  for (const [value, label] of stats) {
    ctx.font = `800 30px ${FONT}`; const valueWidth = ctx.measureText(value).width
    ctx.font = `500 26px ${FONT}`; const width = 56 + valueWidth + 10 + ctx.measureText(label).width
    if (x + width > W - 80) break // shortcut: a stat that does not fit is left off; three short ones always fit
    rounded(ctx, x, 560, width, 66, 33); ctx.fillStyle = "#141923"; ctx.fill(); ctx.strokeStyle = "#2a2540"; ctx.stroke()
    ctx.fillStyle = "#f6c453"; ctx.font = `800 30px ${FONT}`; ctx.fillText(value, x + 28, 604)
    ctx.fillStyle = "#d4cce3"; ctx.font = `500 26px ${FONT}`; ctx.fillText(label, x + 38 + valueWidth, 603)
    x += width + 14
  }

  ctx.fillStyle = "#b7aec6"; ctx.font = `500 28px ${FONT}`; ctx.fillText("Your casts can mine $CAST too", 80, 714)
  ctx.textAlign = "right"; ctx.fillStyle = "#c9aafa"; ctx.fillText("minecastfc.xyz", W - 80, 714)
  return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(Error("Could not draw the share card.")), "image/png"))
}
