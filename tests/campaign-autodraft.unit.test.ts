import { describe, it, expect } from "vitest"
import { isOwnEmailImage, autoDraftGuidance } from "@/lib/campaignInbox"

describe("isOwnEmailImage", () => {
  it("skips our signature photo, logo and warm-email header cards", () => {
    for (const f of ["ryan-larocca.jpg", "lrg-homes.png", "warm-2026-12-christmas.png", "Warm-2027-01-newyear.JPG"]) expect(isOwnEmailImage(f)).toBe(true)
  })
  it("keeps the agent's own files", () => {
    for (const f of ["707 Hyde flyer.pdf", "image001.png", "IMG_4412.jpeg", "warmup.pdf", "ryan-larocca-offer.pdf"]) expect(isOwnEmailImage(f)).toBe(false)
  })
})

describe("autoDraftGuidance", () => {
  it("carries the triage read and the no-pitch rule", () => {
    const g = autoDraftGuidance({ label: "deal", summary: "her listing at 1303 Sylvia sold for $1.268M" })
    expect(g).toContain("1303 Sylvia")
    expect(g).toMatch(/No pitch/)
  })
  it("works with no triage", () => {
    expect(autoDraftGuidance(null)).toMatch(/short, warm reply/)
  })
})
