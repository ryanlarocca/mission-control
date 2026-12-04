import { GuestListView } from "@/components/lists/GuestListView"

// Guest lists (2026-12-04): a call-down list Ryan works from his phone.
// First one: https://mission-control-three-chi.vercel.app/lists/birthday-2026
// Data: /api/lists (table guest_list_people).
export default function GuestListPage({ params }: { params: { key: string } }) {
  return <GuestListView listKey={params.key} />
}
