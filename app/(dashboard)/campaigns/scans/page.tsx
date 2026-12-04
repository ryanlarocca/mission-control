import { Suspense } from "react"
import { ScansTab } from "@/components/widgets/ScansTab"

// /campaigns/scans?campaign=<parent id> — every letter whose QR code was
// scanned. Without ?campaign the first campaign in config/scan-page.json is
// used (the login redirect keeps the path but drops the query).
export default function CampaignScansPage() {
  return (
    <Suspense fallback={<div className="p-4 text-sm text-zinc-500">Loading…</div>}>
      <ScansTab />
    </Suspense>
  )
}
