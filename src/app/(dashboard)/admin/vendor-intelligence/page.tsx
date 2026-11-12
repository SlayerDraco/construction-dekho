import { PageHeader } from '@/components/layout/dashboard-layout'
import { VendorIntelligence } from '@/components/vendor-intelligence/vendor-intelligence'

export const metadata = { title: 'Vendor Intelligence' }

// Admin access is enforced by the parent admin layout and, independently, by every API route this page calls.
export default function VendorIntelligencePage() {
  return (
    <>
      <PageHeader title="Vendor Intelligence" description="Discover, review and publish local construction businesses. Runs in the background, costs nothing with the demo source." />
      <div className="mx-auto max-w-7xl px-6 py-6 md:px-8"><VendorIntelligence /></div>
    </>
  )
}
